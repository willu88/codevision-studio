'use strict';
/**
 * plan.js — 「只修 3 条」：体检 → 提案 → 人工点应用 → 自动验证 → 可撤销
 *
 * 这是 v2 与"AI 一把梭"最本质的区别，四条硬约束：
 *   1. 每轮最多 3 条，且同一文件最多 1 条（控制爆炸半径）
 *   2. 只做「确定性补丁」：能一句话说清 before → after，且条件不满足就拒绝（绝不猜）
 *   3. 落盘前必须命中 before 原文，落盘后立刻 lint 复验；一旦新错误变多 → 自动回滚
 *   4. 每次改动留 changeId + 原文件备份，撤销一步到位
 *
 * 没有确定性补丁的问题，只给「怎么改」的建议（kind: 'guide'），绝不代替用户改业务逻辑。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { send } = require('../http');
const { lintFile } = require('../services/linter');
const { AuditScanner } = require('../services/audit/scanner');

const MAX_STEPS = 3;
const MAX_BYTES = 512 * 1024;
const DATA_DIR = '.cvs';
const PATCHABLE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json']);

/* ------------------------------------------------------------------ *
 * 确定性补丁器：每个都必须自带"前置条件"，条件不满足返回 null
 * ------------------------------------------------------------------ */

/**
 * 这个变量在附近是不是被拼成了 HTML 字符串（`h += '<div>'` / `h = '<li>'`）？
 * 用途：阻止把"我自己拼出来的 HTML"误判成 XSS 而改成 textContent（那会把页面写坏）。
 */
function builtAsHtmlNear(lines, idx, name) {
  const safe = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^\\w.$])${safe}\\s*(\\+=|=)\\s*['"\`]\\s*<`);
  const from = Math.max(0, idx - 60);
  for (let i = from; i < Math.min(lines.length, idx + 1); i++) {
    if (i === idx) continue;
    if (re.test(lines[i])) return true;
  }
  return false;
}

const FIXERS = [
  {
    rule: 'BUG_EQ_ASSIGN',
    title: '条件里的等号写成了赋值',
    why: 'if (x = 1) 会把 1 赋给 x 再判断，几乎从来不是本意。',
    apply(lines, idx) {
      const line = lines[idx];
      const m = line.match(/(\bif\s*\(\s*[\w$.\[\]]+\s*)=\s*([^=])/);
      if (!m) return null;
      const after = line.replace(m[0], `${m[1]}=== ${m[2]}`);
      return { line: idx, before: line, after };
    },
  },
  {
    rule: 'SEC_XSS_INNERHTML',
    title: '用 innerHTML 写入变量',
    why: '变量里一旦含 HTML，就是一个 XSS 入口；纯文本用 textContent 即可。',
    apply(lines, idx) {
      const line = lines[idx];
      const m = line.match(/^(\s*[\w$.[\]'"]*?\w[\w$.\[\]]*)\.innerHTML\s*=\s*([A-Za-z_$][\w$.\[\]]*)\s*;?\s*$/);
      if (!m) return null;                 // 只处理"整行赋值 + 右侧是纯标识符"
      // 对抗式复核：若这个变量在本函数附近是用字符串拼出来的 HTML，改成 textContent 会把
      // 页面变成一堆 "<div class=...>" 源码。这种情况宁可不修 —— 修错比不修更伤害信任。
      if (builtAsHtmlNear(lines, idx, m[2])) return null;
      const after = line.replace('.innerHTML', '.textContent');
      return { line: idx, before: line, after };
    },
  },
];

/** 端口写死：独立检测（不进 audit 规则表，避免动到规则基线） */
function findHardcodedPort(root, rel) {
  const abs = safeJoin(root, rel);
  if (!abs) return null;
  const text = readIfSmall(abs);
  if (text == null || text.includes('process.env.PORT')) return null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/\.listen\(\s*(\d{2,5})\s*([,)])/);
    if (!m) continue;
    const after = lines[i].replace(m[0], `.listen(process.env.PORT || ${m[1]}${m[2] === ')' ? ')' : ','}`);
    return { line: i, before: lines[i], after, lines };
  }
  return null;
}

/** package.json 没有 start 脚本，但仓库里有显而易见的入口 → 补一条 */
function fixPackageStart(root, pkgText) {
  let pkg;
  try { pkg = JSON.parse(pkgText); } catch (_) { return null; }
  if (!pkg || typeof pkg !== 'object') return null;
  if (pkg.scripts && pkg.scripts.start) return null;
  const candidates = ['server.js', 'index.js', 'app.js', 'main.js', 'src/index.js', 'src/server.js'];
  const entry = candidates.find((f) => { try { return fs.statSync(path.join(root, f)).isFile(); } catch (_) { return false; } });
  if (!entry) return null;
  const next = JSON.parse(pkgText);
  next.scripts = Object.assign({}, next.scripts, { start: `node ${entry}` });
  return {
    file: 'package.json',
    before: JSON.stringify(pkg, null, 2),
    after: JSON.stringify(next, null, 2),
    why: `package.json 里没有 start 脚本，但仓库里有 ${entry}，可以直接用它作为启动入口。`,
  };
}

/* ------------------------------------------------------------------ *
 * 计划生成
 * ------------------------------------------------------------------ */
const sha = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
const stepId = (file, rule, line) => sha(`${file}:${rule}:${line}`);

function safeJoin(root, rel) {
  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

function readIfSmall(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch (_) { return null; }
}

/** 生成 diff 视图（只给上下文 2 行，够看懂，不淹没） */
function makeDiff(lines, lineIdx, after) {
  const out = [];
  const from = Math.max(0, lineIdx - 2);
  const to = Math.min(lines.length - 1, lineIdx + 2);
  for (let i = from; i <= to; i++) {
    out.push({ n: i + 1, text: lines[i], type: i === lineIdx ? 'del' : 'ctx' });
    if (i === lineIdx) out.push({ n: i + 1, text: after, type: 'add' });
  }
  return out;
}

async function buildPlan(root, opts = {}) {
  if (!root) return { ok: false, error: '未打开项目', steps: [], pool: 0 };
  const limit = Math.max(1, Math.min(MAX_STEPS, Number(opts.limit) || MAX_STEPS));
  const candidates = [];

  /* ---- 1. 静态规则里能确定性修的 ---- */
  const scanner = new AuditScanner(root, { useBaseline: false, duplicates: false, maxFiles: 800 });
  let scan;
  try { scan = await scanner.scan(); } catch (e) { scan = { issues: [] }; }

  const usedFiles = new Set();
  for (const issue of scan.issues) {
    const fixer = FIXERS.find((f) => f.rule === issue.rule);
    if (!fixer) continue;
    const ext = path.extname(issue.file).toLowerCase();
    if (!PATCHABLE_EXT.has(ext)) continue;
    const abs = safeJoin(root, issue.file);
    if (!abs) continue;
    const text = readIfSmall(abs);
    if (text == null) continue;
    const lines = text.split(/\r?\n/);
    const idx = issue.line - 1;
    if (idx < 0 || idx >= lines.length) continue;
    const p = fixer.apply(lines, idx, { text, rel: issue.file });
    if (!p) continue;
    candidates.push({
      id: stepId(issue.file, fixer.rule, issue.line),
      kind: 'patch',
      severity: issue.severity || 'warning',
      rule: fixer.rule,
      title: fixer.title,
      why: fixer.why,
      file: issue.file,
      line: issue.line,          // issue.line 已是 1-based，直接沿用（曾在此 +1 造成错行）
      before: p.before,
      after: p.after,
      diff: makeDiff(lines, idx, p.after),
      canApply: true,
    });
  }

  /* ---- 1.5 端口写死（例如 app.listen(3000)，撞端口就起不来） ---- */
  let portHits = 0;
  for (const rel of (scan.scanned || [])) {
    if (portHits >= 3) break;
    if (!/\.(js|mjs|cjs)$/.test(rel)) continue;
    const hit = findHardcodedPort(root, rel);
    if (!hit) continue;
    portHits++;
    candidates.push({
      id: stepId(rel, 'PORT_HARDCODED', hit.line + 1),
      kind: 'patch',
      severity: 'warning',
      rule: 'PORT_HARDCODED',
      title: '端口写死了',
      why: '端口被占用时项目会直接起不来；改成读环境变量即可自动让位。',
      file: rel,
      line: hit.line + 1,
      before: hit.before,
      after: hit.after,
      diff: makeDiff(hit.lines, hit.line, hit.after),
      canApply: true,
    });
  }

  /* ---- 2. 项目级确定性补丁：package.json 缺 start ---- */  const pkgAbs = path.join(root, 'package.json');
  const pkgText = readIfSmall(pkgAbs);
  if (pkgText) {
    const fix = fixPackageStart(root, pkgText);
    if (fix) {
      candidates.push({
        id: stepId(fix.file, 'MISSING_START_SCRIPT', 1),
        kind: 'patch',
        severity: 'warning',
        rule: 'MISSING_START_SCRIPT',
        title: '补一条 start 脚本',
        why: fix.why,
        file: fix.file,
        line: 0,
        before: '',
        after: `"start": "node ${JSON.parse(fix.after).scripts.start.replace('node ', '')}"`,
        fullRewrite: true,
        diff: [],
        canApply: true,
      });
    }
  }

  /* ---- 3. 只能给建议的（kind: guide / action） ---- */
  const has = (f) => { try { return fs.existsSync(path.join(root, f)); } catch (_) { return false; } };
  let pkg = null;
  if (pkgText) { try { pkg = JSON.parse(pkgText); } catch (_) {} }
  const deps = pkg ? Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length : 0;
  if (deps && !has('node_modules')) {
    candidates.push({
      id: stepId('package.json', 'NO_NODE_MODULES', 1),
      kind: 'action',
      severity: 'error',
      rule: 'NO_NODE_MODULES',
      title: `依赖未安装（${deps} 个声明）`,
      why: '缺 node_modules，运行必然报 Cannot find module。',
      file: 'package.json',
      line: 0,
      before: '', after: '',
      action: { label: '安装依赖', api: '/api/health/fix', payload: { id: 'install-deps' } },
      canApply: false,
    });
  }
  if (has('.env.example') && !has('.env')) {
    candidates.push({
      id: stepId('.env.example', 'NO_ENV', 1),
      kind: 'action',
      severity: 'warn',
      rule: 'NO_ENV',
      title: '缺 .env 配置文件',
      why: '项目提供了 .env.example 但没有 .env，部分功能会读不到配置。',
      file: '.env.example',
      line: 0,
      before: '', after: '',
      action: { label: '从示例创建 .env', api: '/api/health/fix', payload: { id: 'create-env' } },
      canApply: false,
    });
  }

  /* ---- 4. 选 3 条：error 优先、动作优先、同一文件只留一条 ---- */
  const rank = (c) => (c.severity === 'error' ? 0 : c.severity === 'warning' ? 1 : 2) * 10 + (c.kind === 'action' ? 0 : 1);
  candidates.sort((a, b) => rank(a) - rank(b) || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));

  const picked = [];
  const filesUsed = new Set();
  for (const c of candidates) {
    if (picked.length >= limit) break;
    const key = `${c.file}#${c.kind}`;          // 同一文件同类问题一轮只出一条
    if (filesUsed.has(key)) continue;
    filesUsed.add(key);
    picked.push(c);
  }

  return {
    ok: true,
    root,
    steps: picked,
    pool: candidates.length,
    summary: {
      scannedFiles: (scan.summary && scan.summary.files) || 0,
      issues: (scan.issues || []).length,
      health: (scan.summary && scan.summary.health) || null,
      patchable: candidates.filter((c) => c.kind === 'patch').length,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 落盘 / 撤销
 * ------------------------------------------------------------------ */
const dataDir = (root) => path.join(root, DATA_DIR);
const backupDir = (root) => path.join(dataDir(root), 'backups');
const journalFile = (root) => path.join(dataDir(root), 'changes.json');

async function readJournal(root) {
  try { return JSON.parse(await fsp.readFile(journalFile(root), 'utf8')); } catch (_) { return []; }
}
async function writeJournal(root, list) {
  await fsp.mkdir(dataDir(root), { recursive: true });
  await fsp.writeFile(journalFile(root), JSON.stringify(list.slice(-200), null, 2), 'utf8');
}

async function applyStep(root, id, opts = {}) {
  if (!root) return { ok: false, error: '未打开项目' };
  const plan = await buildPlan(root, { limit: MAX_STEPS });
  const step = plan.steps.find((s) => s.id === id);
  if (!step) return { ok: false, error: '这条建议已失效，请重新体检' };
  if (step.kind !== 'patch') return { ok: false, error: '这一条需要你手动确认动作，不能自动落盘' };

  // 前端会把"用户看到的那一行"带回来：文件在他点之前已经改过 → 拒绝，避免按过期 diff 覆盖
  if (opts.expectBefore != null && !step.fullRewrite &&
      String(opts.expectBefore).trim() !== String(step.before).trim()) {
    return { ok: false, error: '这条建议已过期（文件内容已变化），请重新体检后再应用' };
  }

  const abs = safeJoin(root, step.file);
  if (!abs) return { ok: false, error: '路径越界' };
  const text = readIfSmall(abs);
  if (text == null) return { ok: false, error: '文件不可读或过大' };

  const lines = text.split(/\r?\n/);
  let next;
  if (step.fullRewrite) {
    const fix = fixPackageStart(root, text);
    if (!fix) return { ok: false, error: 'package.json 已经不是当时的样子，请重新体检' };
    next = fix.after;
  } else {
    const idx = step.line - 1;
    const cur = lines[idx];
    if (String(cur).trim() !== String(step.before).trim()) {
      return { ok: false, error: '该行内容已变化（可能你刚改过），请重新体检' };
    }
    lines[idx] = step.after;
    next = lines.join('\n');
  }

  // 落盘前复验：新内容不能比旧内容更糟
  const before = lintFile(step.file, text);
  const after = lintFile(step.file, next);
  const errBefore = before.filter((d) => d.severity === 'error').length;
  const errAfter = after.filter((d) => d.severity === 'error').length;

  const changeId = sha(`${step.file}:${step.rule}:${Date.now()}`);
  const bak = path.join(backupDir(root), `${changeId}__${step.file.replace(/[\\/]/g, '__')}`);
  await fsp.mkdir(path.dirname(bak), { recursive: true });
  await fsp.writeFile(bak, text, 'utf8');

  if (errAfter > errBefore) {
    return {
      ok: false, rolledBack: true,
      error: `应用后错误数从 ${errBefore} 变成 ${errAfter}，已自动回滚（未写入任何内容）`,
      lint: after.slice(0, 5),
    };
  }

  await fsp.writeFile(abs, next, 'utf8');

  const rec = {
    changeId, file: step.file, rule: step.rule, line: step.line,
    before: step.before, after: step.after, at: Date.now(),
    lint: { before: errBefore, after: errAfter }, backup: path.relative(root, bak),
  };
  const list = await readJournal(root);
  list.push(rec);
  await writeJournal(root, list);

  return { ok: true, changeId, file: step.file, applied: step.after, lint: { error: errAfter, diagnostics: after.slice(0, 8) }, step };
}

async function undoChange(root, changeId) {
  if (!root) return { ok: false, error: '未打开项目' };
  const list = await readJournal(root);
  const rec = list.find((r) => r.changeId === changeId);
  if (!rec) return { ok: false, error: '找不到这条变更记录' };
  const bak = path.join(root, rec.backup);
  let original;
  try { original = await fsp.readFile(bak, 'utf8'); } catch (e) { return { ok: false, error: '备份文件已丢失：' + e.message }; }
  const abs = safeJoin(root, rec.file);
  if (!abs) return { ok: false, error: '路径越界' };
  await fsp.writeFile(abs, original, 'utf8');
  const rest = list.filter((r) => r.changeId !== changeId);
  await writeJournal(root, rest);
  return { ok: true, file: rec.file, changeId, message: '已恢复到改动前的原文' };
}

/* ------------------------------------------------------------------ *
 * HTTP 路由
 * ------------------------------------------------------------------ */
function registerPlan(router, ctx) {
  const rootOf = () => (ctx.session && ctx.session.root) || null;

  router.get('/api/plan', async ({ res, query }) => {
    const r = await buildPlan(rootOf(), { limit: query && query.limit });
    send(res, r.ok ? 200 : 400, r);
  });

  router.post('/api/plan/apply', async ({ res, body }) => {
    const b = body || {};
    if (!b.id) return send(res, 400, { error: '缺少 id' });
    const r = await applyStep(rootOf(), String(b.id), { expectBefore: b.before });
    if (r.ok && ctx.broadcast) ctx.broadcast('plan:applied', { changeId: r.changeId, file: r.file });
    send(res, r.ok ? 200 : 400, r);
  });

  router.post('/api/plan/undo', async ({ res, body }) => {
    const b = body || {};
    if (!b.changeId) return send(res, 400, { error: '缺少 changeId' });
    const r = await undoChange(rootOf(), String(b.changeId));
    if (r.ok && ctx.broadcast) ctx.broadcast('plan:undo', { changeId: r.changeId, file: r.file });
    send(res, r.ok ? 200 : 400, r);
  });

  router.get('/api/plan/journal', async ({ res }) => {
    const root = rootOf();
    if (!root) return send(res, 400, { error: '未打开项目' });
    const list = await readJournal(root);
    send(res, 200, { changes: list.slice(-30).reverse() });
  });
}

module.exports = {
  registerPlan, buildPlan, applyStep, undoChange, FIXERS,
  // 共用工具（rewrite.js 复用，保证 AI 改动与确定性补丁用同一套 journal / 备份 / 撤销）
  readJournal, writeJournal, safeJoin, readIfSmall, sha, backupDir,
};
