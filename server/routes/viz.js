'use strict';
/**
 * CodeViz 路由 — 代码图（调用关系 / 结构 / 复杂度）
 * 解析器：server/services/codeviz/parse.js（单遍词法作用域扫描）
 *
 * 2026-12-25 修复：
 *  1. 原先写的是 `const session = require('../services/session')`（模块对象），
 *     永远拿不到 root，所有 CodeViz 接口必然 400 → 改为从 ctx.session 取当前会话
 *  2. index.js 调的是 registerViz(router, ctx)，旧文件只导出 route → 进程启动即崩
 *     → 本文件导出 route 与 registerViz 两个入口，二者共用同一实现
 *  3. 跨文件调用边原先用 t.file !== n.file 判定，但解析器不给节点写 file，
 *     undefined !== undefined 恒为 false → 现在 file 由 parse.js 写入，跨文件边才真正成立
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { send } = require('../http');
const { analyzeSource, summarize } = require('../services/codeviz/parse');
const { scanFiles, IGNORE_DIRS } = require('../services/graph');

const ANALYZABLE = /\.(js|mjs|cjs|jsx|ts|tsx|vue|html|htm)$/i;
const MAX_FILE_BYTES = 512 * 1024;

function safeAbs(root, rel) {
  if (!root) return null;
  const abs = path.resolve(root, String(rel || '').replace(/\\/g, '/'));
  const r = path.resolve(root);
  if (abs !== r && !abs.startsWith(r + path.sep)) return null;
  return abs;
}

async function analyzeOne(abs, rel) {
  let st; try { st = await fsp.stat(abs); } catch (_) { return null; }
  if (!st.isFile() || st.size > MAX_FILE_BYTES || !ANALYZABLE.test(rel)) return null;
  let txt; try { txt = await fsp.readFile(abs, 'utf8'); } catch (_) { return null; }
  const res = analyzeSource(txt, rel);
  return { file: rel, nodes: res.nodes, edges: res.edges, summary: summarize(res) };
}

/** 单文件分析：body.content 优先（不落盘），否则 body.path / query.path 读项目内文件 */
async function analyzeHandler(ctx) {
  const { res, body, query } = ctx;
  const b = body || {};
  if (typeof b.content === 'string') {
    const r = analyzeSource(b.content, b.file || 'inline.js');
    return send(res, 200, { ok: true, inline: true, nodes: r.nodes, edges: r.edges, summary: summarize(r) });
  }
  const root = ctx.session && ctx.session.root;
  if (!root) return send(res, 400, { ok: false, error: '未打开项目' });
  const rel = b.path || query.path || '';
  if (!rel) return send(res, 400, { ok: false, error: '缺少 path 或 content' });
  const abs = safeAbs(root, rel);
  if (!abs) return send(res, 400, { ok: false, error: '路径越界' });
  const out = await analyzeOne(abs, rel.replace(/\\/g, '/'));
  if (!out) return send(res, 404, { ok: false, error: '文件不可分析' });
  return send(res, 200, Object.assign({ ok: true }, out));
}

/** 整项目分析：解析 → 汇总 → 跨文件同名导出粗连 */
async function projectHandler(ctx) {
  const { res, query } = ctx;
  const root = ctx.session && ctx.session.root;
  if (!root) return send(res, 400, { ok: false, error: '未打开项目' });
  const maxFiles = Math.min(400, Math.max(1, Number(query.maxFiles || 80)));
  const files = (await scanFiles(root))
    .filter((f) => ANALYZABLE.test(f.rel) && !IGNORE_DIRS.has(f.rel.split('/')[0]))
    .slice(0, maxFiles);

  const per = []; let nodes = 0, edges = 0;
  for (const f of files) {
    const r = await analyzeOne(f.abs, f.rel);
    if (r && r.nodes.length) { per.push(r); nodes += r.nodes.length; edges += r.edges.length; }
  }

  // 跨文件调用边：按“同名导出”粗连
  const index = new Map();
  for (const r of per) for (const n of r.nodes) if (n.name && n.exported) {
    if (!index.has(n.name)) index.set(n.name, []);
    index.get(n.name).push(n);
  }
  let cross = 0;
  for (const r of per) for (const n of r.nodes) for (const c of new Set(n.calls || [])) {
    const tg = index.get(c); if (!tg) continue;
    for (const t of tg) if (t.file !== n.file) { edges++; cross++; }
  }

  const allNodes = per.flatMap((r) => r.nodes);
  const fns = allNodes.filter((n) => n.kind !== 'class');
  return send(res, 200, {
    ok: true, root, files: per.length, scanned: files.length, nodes, edges, crossEdges: cross,
    summary: {
      counts: {
        total: allNodes.length,
        functions: fns.filter((n) => n.kind === 'function').length,
        arrows: fns.filter((n) => n.kind === 'arrow').length,
        methods: fns.filter((n) => n.kind === 'method').length,
        classes: allNodes.filter((n) => n.kind === 'class').length,
        edges,
      },
      avgLines: fns.length ? Math.round(fns.reduce((a, n) => a + n.lines, 0) / fns.length) : 0,
      avgComplexity: fns.length ? Math.round((fns.reduce((a, n) => a + n.complexity, 0) / fns.length) * 10) / 10 : 0,
      maxComplexity: fns.length ? Math.max(...fns.map((n) => n.complexity)) : 0,
      hotSpots: [...fns].sort((a, b) => b.complexity - a.complexity).slice(0, 12)
        .map((n) => ({ id: n.id, name: n.name, file: n.file, line: n.startLine, lines: n.lines, complexity: n.complexity })),
      bigFns: [...fns].sort((a, b) => b.lines - a.lines).slice(0, 10)
        .map((n) => ({ id: n.id, name: n.name, file: n.file, line: n.startLine, lines: n.lines })),
    },
    files_detail: per.map((r) => ({ file: r.file, nodes: r.nodes.length, edges: r.edges.length, summary: r.summary })),
  });
}

/** 旧式手写路由入口（保留兼容） */
async function route(req, res, url) {
  const p = url.pathname;
  const ctx = { req, res, url, body: req.body || {}, query: Object.fromEntries(url.searchParams), session: (req.session || null) };
  if (p === '/api/viz/analyze' && (req.method === 'POST' || req.method === 'GET')) return analyzeHandler(ctx);
  if (p === '/api/viz/project' && req.method === 'GET') return projectHandler(ctx);
  return false;
}

/** index.js 使用的注册入口 */
function registerViz(router, ctx) {
  const session = ctx && ctx.session;
  router.add('POST', '/api/viz/analyze', (c) => analyzeHandler(Object.assign(c, { session })));
  router.get('/api/viz/analyze', (c) => analyzeHandler(Object.assign(c, { session })));
  router.get('/api/viz/project', (c) => projectHandler(Object.assign(c, { session })));
}

module.exports = { route, registerViz, analyzeSource, summarize };
