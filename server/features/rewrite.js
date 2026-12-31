'use strict';
/**
 * rewrite.js — AI 改写（S2-6，已获 Owner 授权，但**必须有人点确认**）
 *
 * 与「确定性补丁」的区别：模型输出无法保证可预期，所以这里多三道闸：
 *   1. 提案（propose）只生成、不写盘；写盘只在 apply 且显式 confirm === true 时发生
 *   2. 提案里记下原文件 sha；确认时若文件已被改动 → 判定过期，拒绝写入
 *   3. 写入前先做语法检查（node --check / JSON.parse），写入后立刻 lint 复验；
 *      新错误变多 → 自动回滚，文件保持原样
 * 改动记录写进与 plan 同一个 journal，因此「撤销这次改动」对 AI 改动同样有效。
 *
 * S4-3：模型选择交给 services/modelroute（本地/云端双模、一次只用一个模型），
 *       并把选路理由随提案一起返回，方便在界面和 MCP 工具输出里说清"为什么走这条路"。
 */
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { send, postJSON } = require('../http');
const { lintFile } = require('../services/linter');
const modelroute = require('../services/modelroute');
const lines = require('../integrations/lines');
const { readJournal, writeJournal, safeJoin, readIfSmall, sha, backupDir } = require('./plan');

const DATA_DIR = '.cvs';
const MAX_FILE_BYTES = 256 * 1024;
const MAX_OUT_BYTES = 512 * 1024;
const PROPOSAL_TTL = 2 * 3600 * 1000;
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.json', '.css', '.html', '.htm']);

const proposalDir = (root) => path.join(root, DATA_DIR, 'proposals');
const proposalFile = (root, id) => path.join(proposalDir(root), id + '.json');

const NO_AI = {
  code: 'NO_AI',
  error: '还没配置模型。任选一种：① 本机装 Ollama 后设 CVS_AI_PROVIDER=ollama；② 在项目根目录放 cvs.ai.json（见下）',
  howto: {
    file: 'cvs.ai.json',
    example: { provider: 'doubao', apiKey: '你的密钥', model: '你的接入点ID' },
    env: ['CVS_AI_PROVIDER=ollama', 'CVS_AI_BASE_URL=...', 'CVS_AI_MODEL=...', 'CVS_AI_API_KEY=...'],
  },
};

/* ------------------------------------------------------------------ *
 * 输出清洗与校验
 * ------------------------------------------------------------------ */
/** 去掉模型常加的 ``` 围栏与前后寒暄 */
function cleanModelText(raw) {
  let t = String(raw || '').replace(/\r\n/g, '\n');
  const fence = t.match(/```[a-zA-Z0-9_+-]*\n([\s\S]*?)```/);
  if (fence) t = fence[1];
  t = t.replace(/^\s*```[a-zA-Z0-9_+-]*\s*\n?/, '').replace(/\n?```\s*$/, '');
  return t.replace(/\s+$/, '') + '\n';
}

/** 语法检查：js 家族用 node --check（ESM 用 .mjs 再试一次），json 用 JSON.parse */
function syntaxCheck(rel, code) {
  const ext = path.extname(rel).toLowerCase();
  if (!CODE_EXT.has(ext)) return { ok: true, skipped: true };
  if (ext === '.json') {
    try { JSON.parse(code); return { ok: true }; } catch (e) { return { ok: false, error: 'JSON 不合法：' + e.message }; }
  }
  if (!/\.(js|mjs|cjs|jsx|ts|tsx|vue)$/.test(ext)) return { ok: true, skipped: true };

  const tries = ext === '.mjs' ? ['.mjs'] : [ext, '.mjs'];
  let last = null;
  for (const e of tries) {
    const tmp = path.join(os.tmpdir(), `cvs-rw-${process.pid}-${Date.now()}${e}`);
    try {
      fs.writeFileSync(tmp, code, 'utf8');
      const r = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8', timeout: 15000 });
      if (r.status === 0) return { ok: true };
      last = String(r.stderr || r.stdout || '').split('\n').filter(Boolean).slice(0, 4).join(' / ');
    } catch (e) {
      last = e.message;
    } finally {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  }
  return { ok: false, error: '语法检查不通过：' + (last || '未知原因') };
}

/** 行级差异：公共前缀/后缀收缩到变更块，避免大文件把界面拖死 */
function diffLines(before, after, maxRows = 160) {
  const A = String(before).split('\n');
  const B = String(after).split('\n');
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0;
  while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;

  const del = A.slice(p, A.length - s);
  const add = B.slice(p, B.length - s);
  const rows = [];
  const push = (n, text, type) => { if (rows.length < maxRows) rows.push({ n, text, type }); };
  for (let i = Math.max(0, p - 2); i < p; i++) push(i + 1, A[i], 'ctx');
  del.forEach((t, i) => push(p + i + 1, t, 'del'));
  add.forEach((t, i) => push(p + i + 1, t, 'add'));
  const tailFrom = A.length - s;
  for (let i = tailFrom; i < Math.min(A.length, tailFrom + 2); i++) push(i + 1, A[i], 'ctx');

  return {
    rows,
    truncated: del.length + add.length > maxRows,
    stats: { removed: del.length, added: add.length, startLine: p + 1 },
  };
}

/* ------------------------------------------------------------------ *
 * 提案
 * ------------------------------------------------------------------ */
function buildMessages(rel, goal, text, extra) {
  const system = [
    '你是资深 Node/前端工程师。任务：按用户指令改写「一个文件」，输出完整的新文件内容。',
    '硬性要求：',
    '1. 只输出文件内容本身：不要解释、不要 Markdown 围栏、不要任何前后缀说明。',
    '2. 保持原有风格（缩进、引号、分号习惯），不要格式化整个文件。',
    '3. 只做与指令相关的最小改动；不要顺手重构其它部分，不要删除你没看懂的代码。',
    '4. 不引入新的第三方依赖，除非指令明确要求。',
    '5. 保持既有导出与函数签名，除非指令明确要求改。',
  ].join('\n');
  const user = [
    `文件路径：${rel}`,
    `改写指令：${goal}`,
    extra ? `补充信息：${extra}` : '',
    '当前完整内容（<<<<FILE 与 FILE 之间就是文件原文）：',
    '<<<<FILE',
    text,
    'FILE',
  ].filter(Boolean).join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function propose(root, opts = {}) {
  if (!root) return { ok: false, code: 'NO_ROOT', error: '未打开项目' };
  const rel = String(opts.file || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const goal = String(opts.goal || '').trim();
  if (!rel) return { ok: false, code: 'NO_FILE', error: '请先选择要改的文件' };
  if (!goal) return { ok: false, code: 'NO_GOAL', error: '请先写一句「想让它做什么」' };
  if (!CODE_EXT.has(path.extname(rel).toLowerCase())) return { ok: false, code: 'BAD_EXT', error: '只支持文本类代码文件' };

  const abs = safeJoin(root, rel);
  if (!abs) return { ok: false, code: 'OUT_OF_ROOT', error: '路径越界' };
  const before = readIfSmall(abs);
  if (before == null) return { ok: false, code: 'UNREADABLE', error: '文件不可读或超过 256KB' };

  const bytes = Buffer.byteLength(before, 'utf8');
  // 显式选线优先（local / tangyuan / cloud），否则交给 auto 判据
  const wantLine = ['local', 'tangyuan', 'cloud'].includes(opts.mode) ? opts.mode : undefined;
  const route = modelroute.pick({ bytes, kind: opts.kind || 'rewrite', line: wantLine });
  if (route.mode === 'none' || !route.url) return Object.assign({ ok: false }, NO_AI, { routeReason: route.reason, line: route.line });

  const messages = buildMessages(rel, goal, before, opts.extra);
  const headers = { 'Content-Type': 'application/json' };
  if (route.apiKey) headers.Authorization = 'Bearer ' + route.apiKey;

  let j;
  try {
    j = await postJSON(route.url, headers, {
      model: opts.model || route.model,
      messages,
      temperature: 0.1,
      max_tokens: Number(opts.maxTokens) || 8000,
      stream: false,
    }, 180000);
  } catch (e) {
    return { ok: false, code: 'UPSTREAM', error: `模型调用失败（${route.mode} / ${route.url}）：` + e.message };
  }

  const raw = (j && j.choices && j.choices[0] && (j.choices[0].message ? j.choices[0].message.content : j.choices[0].text)) || '';
  const after = cleanModelText(raw);
  if (!after.trim()) return { ok: false, code: 'EMPTY', error: '模型没有返回内容，换个说法再试' };
  if (Buffer.byteLength(after, 'utf8') > MAX_OUT_BYTES) return { ok: false, code: 'TOO_BIG', error: '模型返回内容过大（>512KB），已拒绝' };
  if (after === before) return { ok: false, code: 'NO_CHANGE', error: '模型认为不需要改动（或没改成功）。把指令说得更具体再试' };

  const syn = syntaxCheck(rel, after);
  if (!syn.ok) {
    return {
      ok: false, code: 'SYNTAX', error: '模型给的新代码语法不通过，已拦在提案阶段（没有写任何文件）',
      detail: syn.error, rejected: { preview: after.split('\n').slice(0, 40).join('\n') },
    };
  }

  const d = diffLines(before, after);
  const id = sha(`${rel}:${Date.now()}:${after.length}`);
  const proposal = {
    id, file: rel, goal, model: opts.model || route.model, mode: route.mode, routeReason: route.reason,
    beforeSha: sha(before), beforeBytes: bytes,
    stats: d.stats, createdAt: Date.now(), at: new Date().toISOString(),
    after,
  };
  await fsp.mkdir(proposalDir(root), { recursive: true });
  await fsp.writeFile(proposalFile(root, id), JSON.stringify(proposal, null, 2), 'utf8');

  return {
    ok: true,
    proposal: {
      id, file: rel, goal, model: proposal.model, mode: route.mode, routeReason: route.reason,
      beforeSha: proposal.beforeSha, stats: d.stats,
      diff: d.rows, truncated: d.truncated,
      beforeLines: before.split('\n').length,
      afterLines: after.split('\n').length,
      requiresConfirm: true,
      confirmHint: '这是提案，还没有写盘。确认无误后点「确认执行」（或调用 apply 并传 confirm:true）才会改写文件（可撤销）。',
    },
  };
}

/* ------------------------------------------------------------------ *
 * 落盘（必须显式确认）
 * ------------------------------------------------------------------ */
async function applyProposal(root, id, opts = {}) {
  if (!root) return { ok: false, error: '未打开项目' };
  if (!id) return { ok: false, error: '缺少 proposalId' };
  if (opts.confirm !== true) {
    return { ok: false, code: 'NEED_CONFIRM', error: 'AI 改动必须由你点「确认执行」才会写入（confirm:true）' };
  }

  let p;
  try { p = JSON.parse(await fsp.readFile(proposalFile(root, String(id)), 'utf8')); } catch (_) {
    return { ok: false, code: 'NOT_FOUND', error: '提案已失效，请重新生成' };
  }
  if (Date.now() - (p.createdAt || 0) > PROPOSAL_TTL) {
    return { ok: false, code: 'EXPIRED', error: '提案超过 2 小时，已失效，请重新生成' };
  }
  if (opts.beforeSha && String(opts.beforeSha) !== p.beforeSha) {
    return { ok: false, code: 'STALE', error: '提案对不上原文（可能已改过），请重新生成' };
  }

  const abs = safeJoin(root, p.file);
  if (!abs) return { ok: false, error: '路径越界' };
  const cur = readIfSmall(abs);
  if (cur == null) return { ok: false, error: '文件不可读或过大' };
  if (sha(cur) !== p.beforeSha) {
    return { ok: false, code: 'STALE', error: '文件在你确认前已被改动，为免覆盖，请重新生成提案' };
  }

  const syn = syntaxCheck(p.file, p.after);
  if (!syn.ok) return { ok: false, code: 'SYNTAX', error: syn.error };

  const beforeDiag = lintFile(p.file, cur);
  const afterDiag = lintFile(p.file, p.after);
  const errBefore = beforeDiag.filter((x) => x.severity === 'error').length;
  const errAfter = afterDiag.filter((x) => x.severity === 'error').length;

  const changeId = sha(`ai:${p.file}:${Date.now()}`);
  const bak = path.join(backupDir(root), `${changeId}__${p.file.replace(/[\\/]/g, '__')}`);
  await fsp.mkdir(path.dirname(bak), { recursive: true });
  await fsp.writeFile(bak, cur, 'utf8');

  if (errAfter > errBefore) {
    try { await fsp.unlink(proposalFile(root, String(id))); } catch (_) {}
    return {
      ok: false, code: 'REGRESS', rolledBack: true,
      error: `应用后错误数从 ${errBefore} 变成 ${errAfter}，已自动回滚（未写入任何内容）`,
      lint: afterDiag.slice(0, 6),
    };
  }

  await fsp.writeFile(abs, p.after, 'utf8');

  const rec = {
    changeId, file: p.file, rule: 'AI_REWRITE', line: 0,
    before: `(整文件改写：${p.goal})`, after: `+${(p.stats && p.stats.added) || 0}/-${(p.stats && p.stats.removed) || 0} 行`,
    at: Date.now(), kind: 'ai', goal: p.goal, model: p.model, mode: p.mode,
    lint: { before: errBefore, after: errAfter }, backup: path.relative(root, bak),
  };
  const list = await readJournal(root);
  list.push(rec);
  await writeJournal(root, list);
  try { await fsp.unlink(proposalFile(root, String(id))); } catch (_) {}

  return {
    ok: true, changeId, file: p.file,
    lint: { error: errAfter, diagnostics: afterDiag.slice(0, 6) },
    message: '已按提案改写（可一键撤销）',
  };
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */
function registerRewrite(router, ctx) {
  const rootOf = () => (ctx.session && ctx.session.root) || null;

  router.get('/api/rewrite/config', async ({ res }) => {
    const d = modelroute.describe();
    const r = modelroute.pick({ bytes: 20 * 1024, kind: 'rewrite' });
    // 本机是否真的有模型在跑：只探一下，不擅自改路由（用户没说要走哪条线）
    let localDetected = false;
    try { localDetected = (await lines.probe('local', 1200)).reachable; } catch (_) {}
    send(res, 200, {
      ready: d.ready || r.mode !== 'none', provider: d.provider, model: r.model, hasKey: !!r.apiKey,
      baseUrl: r.url.replace(/\/(v1\/)?chat\/completions$/, ''),
      mode: r.mode, line: r.line, reason: r.reason, route: d,
      localDetected,
      localHint: localDetected ? '检测到本机模型在跑（11434）：想用它就设 CVS_AI_LINE=local 或 CVS_AI_PROVIDER=ollama' : '',
      note: '零依赖模式下模型由你自带：cvs.ai.json / CVS_AI_*（本机 Ollama 免密钥）／本地网关（CVS_AI_LINE=tangyuan）',
    });
  });

  router.post('/api/rewrite/propose', async ({ res, body }) => {
    const b = body || {};
    const r = await propose(rootOf(), { file: b.file, goal: b.goal, extra: b.extra, model: b.model, mode: b.mode });
    if (r.ok && ctx.broadcast) ctx.broadcast('rewrite:proposed', { id: r.proposal.id, file: r.proposal.file });
    send(res, r.ok ? 200 : 400, r);
  });

  router.post('/api/rewrite/apply', async ({ res, body }) => {
    const b = body || {};
    const r = await applyProposal(rootOf(), String(b.proposalId || ''), { confirm: b.confirm === true, beforeSha: b.beforeSha });
    if (r.ok && ctx.broadcast) ctx.broadcast('rewrite:applied', { changeId: r.changeId, file: r.file });
    send(res, r.ok ? 200 : 400, r);
  });
}

module.exports = { registerRewrite, propose, applyProposal, diffLines, cleanModelText, syntaxCheck };
