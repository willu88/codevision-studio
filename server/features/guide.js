'use strict';
/**
 * guide.js — S3「看懂代码」三件事，全部零 token、离线、确定性
 *
 *   1. GET  /api/guide/file?path=   本篇导读：这是什么文件、导出什么、谁在用它、哪里复杂
 *   2. GET  /api/guide/map          仓库地图：按「被引用次数」排序的文件 + 导出符号（Context 选择器）
 *   3. POST /api/guide/stack        报错粘贴即定位：栈 → 文件:行 → 谁调用了它（两层）
 *
 * 数据来源：services/codeviz/parse（符号级）+ services/graph（真实 import 关系）
 * 设计原则：不调模型、不猜；拿不到证据就直说「没找到」。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { send } = require('../http');
const { analyzeSource } = require('../services/codeviz/parse');
const { analyze: analyzeGraph, scanFiles, IGNORE_DIRS } = require('../services/graph');

const ANALYZABLE = /\.(js|mjs|cjs|jsx|ts|tsx|vue|html|htm)$/i;
const MAX_FILE_BYTES = 512 * 1024;
const CACHE_TTL = 15000;

function safeAbs(root, rel) {
  if (!root) return null;
  const abs = path.resolve(root, String(rel || '').replace(/\\/g, '/'));
  const r = path.resolve(root);
  if (abs !== r && !abs.startsWith(r + path.sep)) return null;
  return abs;
}

function readSmall(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch (_) { return null; }
}

/* ------------------------------------------------------------------ *
 * 项目级缓存：图 + 每个文件的符号（15 秒内复用，避免每次点击都全量扫）
 * ------------------------------------------------------------------ */
const cache = new Map(); // root -> { at, graph, perFile, texts, inDegree }

async function loadProject(root, opts = {}) {
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit;

  const graph = await analyzeGraph(root);
  const inDegree = new Map();
  const outDegree = new Map();
  for (const e of graph.edges) {
    if (e.external) continue;
    inDegree.set(e.to, (inDegree.get(e.to) || 0) + 1);
    outDegree.set(e.from, (outDegree.get(e.from) || 0) + 1);
  }

  const maxFiles = Math.min(200, Math.max(10, Number(opts.maxFiles) || 120));
  const codeFiles = graph.nodes
    .filter((n) => ANALYZABLE.test(n.id))
    .sort((a, b) => (inDegree.get(b.id) || 0) - (inDegree.get(a.id) || 0))
    .slice(0, maxFiles);

  const perFile = new Map();
  const texts = new Map();
  for (const n of codeFiles) {
    const abs = path.join(root, n.id);
    const text = readSmall(abs);
    if (text == null) continue;
    texts.set(n.id, text);
    try { perFile.set(n.id, analyzeSource(text, n.id)); } catch (_) {}
  }

  const rec = { at: Date.now(), graph, perFile, texts, inDegree, outDegree };
  cache.set(root, rec);
  return rec;
}

/* ------------------------------------------------------------------ *
 * 导出识别：CodeViz 只认 ESM 的 export 标记，CJS 的 module.exports 需要自己补
 * （这正是 v2 反复踩的坑：node_modules 时代以前的代码几乎全是 CJS）
 * ------------------------------------------------------------------ */
function cjsExportNames(text) {
  const src = String(text || '');
  const out = [];
  for (const m of src.matchAll(/module\.exports\s*=\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const nm = part.split(':')[0].trim().replace(/^['"]|['"]$/g, '');
      if (/^[A-Za-z_$][\w$]*$/.test(nm)) out.push(nm);
    }
  }
  for (const m of src.matchAll(/(?:^|\n)\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) out.push(m[1]);
  const fn = src.match(/module\.exports\s*=\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/);
  if (fn) out.push(fn[1]);
  const cls = src.match(/module\.exports\s*=\s*class\s+([A-Za-z_$][\w$]*)/);
  if (cls) out.push(cls[1]);
  return [...new Set(out)];
}

function exportNamesOf(text, nodes) {
  const esm = (nodes || []).filter((n) => n.exported).map((n) => n.name);
  const cjs = cjsExportNames(text);
  const names = [...new Set([...esm, ...cjs])].filter(Boolean);
  // CJS 导出的名字，即使 CodeViz 没打 exported 标记，也算对外符号
  for (const n of nodes || []) if (cjs.includes(n.name)) n.exported = true;
  return names;
}

/* ------------------------------------------------------------------ *
 * 1. 本篇导读
 * ------------------------------------------------------------------ */
function roleOf(rel, text, nodes, graph, root) {
  const ext = path.extname(rel).toLowerCase();
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch (_) {}
  const scripts = (pkg && pkg.scripts) || {};
  const mainEntry = (pkg && pkg.main) || '';
  const isEntryByPkg = [mainEntry, scripts.start, scripts.dev, scripts.serve].filter(Boolean)
    .some((s) => String(s).includes(rel));
  const importedBy = graph.edges.filter((e) => e.to === rel && !e.external);
  const exportsCount = exportNamesOf(text, nodes).length;

  if (/\.(test|spec)\.[a-z]+$/i.test(rel) || /(^|\/)(test|tests|__tests__)\//.test(rel)) return { role: '测试文件', why: '文件名/目录是测试约定，改动它不会影响线上行为' };
  if (ext === '.css' || ext === '.scss' || ext === '.less') return { role: '样式文件', why: '定义视觉样式，被页面通过 <link> 或 import 引用' };
  if (ext === '.html' || ext === '.htm') return { role: '页面', why: '浏览器直接打开的入口页，里面通过 <script>/<link> 挂载脚本和样式' };
  if (ext === '.json') {
    if (path.basename(rel) === 'package.json') return { role: '项目配置', why: '定义依赖、脚本与入口，npm 的所有命令都读它' };
    return { role: '配置文件', why: '纯数据配置，通常被代码 require/import 读取' };
  }
  if (ext === '.vue') return { role: 'Vue 组件', why: '单文件组件：模板 + 脚本 + 样式' };
  if (isEntryByPkg) return { role: '启动入口', why: 'package.json 的 main/start 指向它，npm start 就是跑这个文件' };
  if (!importedBy.length && exportsCount === 0 && /require\(|^import\s/m.test(text)) return { role: '入口脚本', why: '没有被别的文件引用，但自己 require/import 了其它模块——它是最外层' };
  if (exportsCount > 0) return { role: '模块（对外提供能力）', why: `有 ${exportsCount} 个导出，被 ${importedBy.length} 个文件引用` };
  return { role: '脚本 / 工具', why: '独立执行或辅助用，没有对外导出' };
}

function firstComment(text) {
  const lines = String(text).split(/\r?\n/).slice(0, 20);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || /^['"]use strict['"];?$/.test(l) || /^#!/.test(l)) continue;
    if (l.startsWith('//')) return l.replace(/^\/\/\s?/, '').slice(0, 160);
    if (l.startsWith('/*')) {
      const buf = [];
      for (let k = i; k < Math.min(lines.length, i + 8); k++) {
        const s = lines[k].replace(/^\s*\/\*+/, '').replace(/\*\/\s*$/, '').replace(/^\s*\*\s?/, '');
        if (s.trim()) buf.push(s.trim());
        if (/\*\//.test(lines[k])) break;
      }
      return buf.join(' ').replace(/\s+/g, ' ').slice(0, 160);
    }
    break;                       // 第一条有效语句不是注释 → 不再往后找
  }
  return '';
}

async function fileBrief(root, relRaw) {
  if (!root) return { ok: false, error: '未打开项目' };
  const rel = String(relRaw || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel) return { ok: false, error: '缺少 path' };
  const abs = safeAbs(root, rel);
  if (!abs) return { ok: false, error: '路径越界' };
  const text = readSmall(abs);
  if (text == null) return { ok: false, error: '文件不可读（>512KB 或不存在）' };

  const proj = await loadProject(root);
  const parsed = proj.perFile.get(rel) || (ANALYZABLE.test(rel) ? analyzeSource(text, rel) : { nodes: [], edges: [] });
  const nodes = parsed.nodes || [];
  const fns = nodes.filter((n) => n.kind !== 'class');
  const role = roleOf(rel, text, nodes, proj.graph, root);

  const imports = proj.graph.edges.filter((e) => e.from === rel)
    .map((e) => ({ to: e.to, external: !!e.external, missing: !!e.missing, pkg: !!e.pkg }));
  const importedBy = proj.graph.edges.filter((e) => e.to === rel && !e.external).map((e) => e.from);

  const lines = text.split(/\r?\n/).length;
  const exportsList = exportNamesOf(text, nodes).slice(0, 12);
  const keyFns = [...fns].sort((a, b) => (b.lines || 0) - (a.lines || 0)).slice(0, 5)
    .map((n) => ({ name: n.name, line: n.startLine, lines: n.lines, complexity: n.complexity, exported: !!n.exported }));

  const bullets = [];
  bullets.push({ label: '它是什么', text: `${role.role} —— ${role.why}` });
  const fc = firstComment(text);
  if (fc) bullets.push({ label: '文件开头写了', text: fc });
  bullets.push({
    label: '对外提供什么',
    text: exportsList.length ? exportsList.join('、') : '没有导出（只在自己内部用，或被当作入口直接执行）',
  });
  if (keyFns.length) {
    bullets.push({
      label: '关键函数（按长度）',
      text: keyFns.map((f) => `${f.name}() 第 ${f.line} 行${f.lines ? `（${f.lines} 行）` : ''}`).join('；'),
    });
  }
  bullets.push({
    label: '它依赖谁',
    text: imports.length ? imports.slice(0, 8).map((i) => i.to + (i.external ? '（外部包）' : '') + (i.missing ? ' ⚠️不存在' : '')).join('、') : '没有引用项目内其它文件',
  });
  bullets.push({
    label: '谁在用它',
    text: importedBy.length ? importedBy.slice(0, 8).join('、') : '没有文件引用它（可能是入口或被页面直接加载）',
  });

  const hints = [];
  const bigFn = fns.filter((n) => (n.lines || 0) > 80).sort((a, b) => b.lines - a.lines)[0];
  if (bigFn) hints.push(`${bigFn.name}() 有 ${bigFn.lines} 行，超过 80 行时人很难一次读完，考虑拆开`);
  const hotFn = fns.filter((n) => (n.complexity || 0) >= 12).sort((a, b) => b.complexity - a.complexity)[0];
  if (hotFn) hints.push(`${hotFn.name}() 分支复杂度 ${hotFn.complexity}（≥12 属于难测），改它之前先看它的调用方`);
  if (lines > 300) hints.push(`文件 ${lines} 行，偏长；新手建议先只看「关键函数」里的 3 个`);
  const missing = imports.filter((i) => i.missing);
  if (missing.length) hints.push(`有 ${missing.length} 个 import 指向不存在的文件：${missing.map((m) => m.to).join('、')}`);

  return {
    ok: true, file: rel, role: role.role, headline: `${role.role} · ${lines} 行 · ${fns.length} 个函数 · 被 ${importedBy.length} 个文件引用`,
    bullets, hints,
    symbols: nodes.map((n) => ({ name: n.name, kind: n.kind, line: n.startLine, endLine: n.endLine, lines: n.lines, complexity: n.complexity, exported: !!n.exported, params: n.params || [] })).slice(0, 60),
    imports, importedBy,
    stats: { lines, nodes: nodes.length, functions: fns.length, classes: nodes.filter((n) => n.kind === 'class').length, exports: exportsList.length },
  };
}

/* ------------------------------------------------------------------ *
 * 2. 仓库地图 / 上下文选择器
 * ------------------------------------------------------------------ */
async function repoMap(root, opts = {}) {
  if (!root) return { ok: false, error: '未打开项目' };
  const proj = await loadProject(root);
  const maxFiles = Math.min(60, Math.max(5, Number(opts.maxFiles) || 30));

  const files = [];
  for (const [rel, parsed] of proj.perFile) {
    const nodes = parsed.nodes || [];
    const text = proj.texts.get(rel) || '';
    const ex = exportNamesOf(text, nodes).slice(0, 10);
    files.push({
      file: rel,
      role: roleOf(rel, text, nodes, proj.graph, root).role,
      inDegree: proj.inDegree.get(rel) || 0,
      outDegree: proj.outDegree.get(rel) || 0,
      exports: ex,
      symbols: nodes.length,
      lines: (proj.texts.get(rel) || '').split('\n').length,
    });
  }
  const score = (f) => f.inDegree * 3 + f.exports.length * 2 + (/入口|页面/.test(f.role) ? 6 : 0);
  files.sort((a, b) => score(b) - score(a) || b.symbols - a.symbols);

  return {
    ok: true,
    totals: {
      files: proj.graph.nodes.length, analyzed: proj.perFile.size,
      symbols: [...proj.perFile.values()].reduce((a, r) => a + (r.nodes || []).length, 0),
      edges: proj.graph.edges.filter((e) => !e.external).length,
      cycles: (proj.graph.cycles || []).length,
    },
    files: files.slice(0, maxFiles),
    hint: '按「被引用次数」排序。点一个文件看导读；把它加进上下文，就是最省 token 的提问方式。',
  };
}

function tokensOf(q) {
  const out = new Set();
  for (const raw of String(q || '').split(/[^A-Za-z0-9_$\u4e00-\u9fa5]+/)) {
    if (!raw) continue;
    const s = raw.toLowerCase();
    if (s.length >= 2) out.add(s);
    for (const part of raw.split(/(?=[A-Z])/)) {
      const p = part.toLowerCase();
      if (p.length >= 3) out.add(p);
    }
  }
  return [...out].slice(0, 12);
}

async function selectContext(root, opts = {}) {
  if (!root) return { ok: false, error: '未打开项目' };
  const q = String(opts.query || '').trim();
  if (!q) return { ok: false, error: '缺少 query' };
  const k = Math.min(12, Math.max(3, Number(opts.k) || 8));
  const proj = await loadProject(root);
  const toks = tokensOf(q);

  const picked = [];
  for (const [rel, parsed] of proj.perFile) {
    const text = proj.texts.get(rel) || '';
    const textLines = text.split('\n');
    for (const n of parsed.nodes || []) {
      const name = String(n.name || '').toLowerCase();
      let s = 0;
      for (const t of toks) {
        if (name === t) s += 6;
        else if (name.includes(t)) s += 4;
        if (rel.toLowerCase().includes(t)) s += 2;
      }
      if (!s) continue;
      if (n.exported) s += 1;
      picked.push({
        file: rel, line: n.startLine, endLine: n.endLine, name: n.name, kind: n.kind,
        lines: n.lines, complexity: n.complexity, exported: !!n.exported, score: s,
        sig: String(textLines[n.startLine - 1] || '').trim().slice(0, 160),
      });
    }
  }
  picked.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const top = picked.slice(0, k);

  return {
    ok: true, query: q, tokens: toks, picked: top, matched: picked.length,
    note: top.length ? `命中 ${picked.length} 个符号，已选最相关的 ${top.length} 个（带 file:line，可直接贴给任何模型）` : '没命中符号。换个函数名/文件名再试，或用「仓库地图」。',
  };
}

/* ------------------------------------------------------------------ *
 * 3. 报错粘贴即定位
 * ------------------------------------------------------------------ */
const FRAME_RE = [
  /\((.*?):(\d+):(\d+)\)\s*$/,
  /at\s+(?:async\s+)?(.*?):(\d+):(\d+)\s*$/,
  /(?:^|\s)(.*?):(\d+):(\d+)\s*$/,
];

function parseFrames(root, stack) {
  const rootAbs = path.resolve(root);
  const out = [];
  for (const rawLine of String(stack || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.length > 500) continue;
    let m = null;
    for (const re of FRAME_RE) { m = line.match(re); if (m) break; }
    if (!m) continue;

    let file = String(m[1] || '').replace(/^file:\/\/\/?/, '').replace(/\\/g, '/');
    if (!/[/\\.]/.test(file)) continue;                 // 纯函数名不算帧
    const lineNo = Number(m[2]), col = Number(m[3]);
    if (!lineNo) continue;

    let rel = '';
    const absNorm = path.resolve(file);
    if (absNorm === rootAbs || absNorm.startsWith(rootAbs + path.sep)) rel = path.relative(rootAbs, absNorm).replace(/\\/g, '/');
    else if (!/^[a-zA-Z]:|^\//.test(file)) rel = file.replace(/^\.\//, '');
    else rel = '';

    const fn = (line.match(/\bat\s+([^(\s]+)\s*\(/) || [])[1] || '';
    out.push({ file, rel, line: lineNo, col, fn: fn.replace(/^(?:new|async)\s+/, ''), isProject: !!rel });
    if (out.length >= 30) break;
  }
  return out;
}

async function locateStack(root, opts = {}) {
  if (!root) return { ok: false, error: '未打开项目' };
  const stack = String(opts.stack || '');
  if (!stack.trim()) return { ok: false, error: '把报错整段粘进来' };

  const frames = parseFrames(root, stack);
  if (!frames.length) return { ok: false, error: '没在里面找到 文件:行:列。Node 报错通常长这样：at fn (/path/a.js:12:5)' };

  const focusFrame = frames.find((f) => f.isProject) || null;
  if (!focusFrame) {
    return {
      ok: false,
      error: '这些栈帧都不在你打开的项目里（可能来自 node_modules 或浏览器内核）。把报错里属于你代码的那几行也贴上',
      frames: frames.slice(0, 8),
    };
  }

  const proj = await loadProject(root);
  const text = proj.texts.get(focusFrame.rel) || readSmall(safeAbs(root, focusFrame.rel)) || '';
  const lines = text.split(/\r?\n/);
  const code = String(lines[focusFrame.line - 1] || '').trim();
  const fnName = focusFrame.fn && focusFrame.fn !== '<anonymous>' ? focusFrame.fn.split('.').pop() : '';

  // 谁调用了它：反查符号级调用边，最多两层
  const callers = [];
  const seen = new Set();
  const queue = fnName ? [{ name: fnName, depth: 1 }] : [];
  while (queue.length) {
    const { name, depth } = queue.shift();
    if (depth > 2) continue;
    for (const [rel, parsed] of proj.perFile) {
      for (const n of parsed.nodes || []) {
        if (!(n.calls || []).includes(name)) continue;
        const key = rel + ':' + n.startLine + ':' + n.name;
        if (seen.has(key)) continue;
        seen.add(key);
        callers.push({ file: rel, line: n.startLine, name: n.name, calls: name, depth });
        if (depth < 2) queue.push({ name: n.name, depth: depth + 1 });
      }
    }
    if (callers.length > 24) break;
  }

  const fileFns = (proj.perFile.get(focusFrame.rel) || { nodes: [] }).nodes || [];
  return {
    ok: true,
    frames: frames.slice(0, 10),
    focus: {
      file: focusFrame.rel, line: focusFrame.line, col: focusFrame.col, fn: fnName,
      code, endLine: null,
    },
    callers: callers.slice(0, 20),
    siblings: fileFns.filter((n) => Math.abs(n.startLine - focusFrame.line) <= 60)
      .slice(0, 8).map((n) => ({ name: n.name, line: n.startLine, calls: (n.calls || []).slice(0, 6) })),
    note: fnName
      ? `出错位置在 ${focusFrame.rel}:${focusFrame.line}（函数 ${fnName}）。改之前先看「谁调用了它」——入参往往在这里被传坏。`
      : `出错位置在 ${focusFrame.rel}:${focusFrame.line}。`,
  };
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */
function registerGuide(router, ctx) {
  const rootOf = () => (ctx.session && ctx.session.root) || null;

  router.get('/api/guide/file', async ({ res, query }) => {
    const r = await fileBrief(rootOf(), query && (query.path || query.file));
    send(res, r.ok ? 200 : 400, r);
  });

  router.get('/api/guide/map', async ({ res, query }) => {
    const r = await repoMap(rootOf(), { maxFiles: query && query.maxFiles });
    send(res, r.ok ? 200 : 400, r);
  });

  router.post('/api/guide/context', async ({ res, body }) => {
    const b = body || {};
    const r = await selectContext(rootOf(), { query: b.query, k: b.k });
    send(res, r.ok ? 200 : 400, r);
  });

  router.post('/api/guide/stack', async ({ res, body }) => {
    const b = body || {};
    const r = await locateStack(rootOf(), { stack: b.stack });
    send(res, r.ok ? 200 : 400, r);
  });
}

module.exports = { registerGuide, fileBrief, repoMap, selectContext, locateStack, parseFrames };
