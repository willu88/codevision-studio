'use strict';
/** 节点↔源码映射扫描 + 审计智能体接口
 *  POST /api/cvsmap/scan    {doc} → 扫描源码里的 data-cvs-id/@cvs-id，与画布节点对账
 *  POST /api/audit          {ai?,files?} → 触发审计（增量/全量）
 *  GET  /api/audit/issues   最近一次报告
 *  POST /api/audit/baseline 接受当前问题为基线
 *  GET  /api/audit/trends   体量/复杂度趋势（防屎山）
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { send, readBody } = require('../http');
const { AuditAgent } = require('../services/audit/agent');

const MP = require('../../public/js/cvsmap');
const { parseMapFromFile, reconcile, IGNORE_DIRS, SCAN_EXT } = MP;

async function walk(dir, out, depth) {
  if (depth < 0 || out.length > 4000) return;
  let ents = [];
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of ents) {
    if (e.name.startsWith('.') && e.name !== '.') { if (IGNORE_DIRS.has(e.name)) continue; }
    if (IGNORE_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, out, depth - 1);
    else if (SCAN_EXT.test(e.name) && e.name !== 'cvsmap.js') out.push(full);
  }
}

function registerMapAudit(router, ctx) {
  let agent = null;
  const getAgent = () => {
    if (!agent) {
      agent = new AuditAgent(ctx.session.root, { ai: true });
      agent.on('report', (r) => ctx.broadcast && ctx.broadcast('audit:report', { summary: r.summary, issues: (r.issues || []).slice(0, 300), trends: r.trends }));
      agent.on('autofix', (e) => ctx.broadcast && ctx.broadcast('audit:autofix', e));
    }
    return agent;
  };
  // 项目切换时重建
  const origOpen = ctx.session && ctx.session.open;
  router.get('/api/cvsmap/scan', async ({ req, res }) => {
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    let doc = { nodes: [], edges: [] };
    try {
      const u = new URL(req.url, 'http://x');
      if (u.searchParams.get('doc')) doc = JSON.parse(u.searchParams.get('doc'));
    } catch (_) {}
    const files = []; await walk(ctx.session.root, files, 10);
    const map = [];
    for (const f of files) {
      const txt = await fsp.readFile(f, 'utf8').catch(() => '');
      if (!txt || (!txt.includes('data-cvs-id') && !txt.includes('@cvs-id'))) continue;
      map.push(...parseMapFromFile(path.relative(ctx.session.root, f).replace(/\\/g, '/'), txt));
    }
    const r = reconcile(doc, map);
    send(res, 200, { root: ctx.session.root, scannedFiles: files.length, mapCount: map.length,
      rows: r.rows, orphan: r.orphan, orphanCount: r.orphan.length, total: r.total, linked: r.linked, rate: r.rate });
  });
  router.post('/api/cvsmap/scan', async ({ res, body }) => {
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    const files = []; await walk(ctx.session.root, files, 10);
    const map = [];
    for (const f of files) {
      const txt = await fsp.readFile(f, 'utf8').catch(() => '');
      if (!txt || (!txt.includes('data-cvs-id') && !txt.includes('@cvs-id'))) continue;
      map.push(...parseMapFromFile(path.relative(ctx.session.root, f).replace(/\\/g, '/'), txt));
    }
    const r = reconcile(body && body.doc ? body.doc : { nodes: [], edges: [] }, map);
    send(res, 200, { root: ctx.session.root, scannedFiles: files.length, mapCount: map.length,
      rows: r.rows, orphan: r.orphan, orphanCount: r.orphan.length, total: r.total, linked: r.linked, rate: r.rate });
  });
  router.post('/api/audit', async ({ req, res, body }) => {
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    const b = body || {};
    const a = getAgent();
    if (Array.isArray(b.files) && b.files.length) a.notify(b.files, 'manual');
    const r = await a.run(b.reason || 'manual');
    send(res, 200, { summary: r.summary, issues: r.issues.slice(0, 500), duplicates: r.duplicates, trends: r.trends, verdict: r.verdict });
  });
  router.get('/api/audit/issues', async ({ res }) => {
    send(res, 200, agent && agent.lastReport ? agent.lastReport : { summary: null, issues: [] });
  });
  router.post('/api/audit/baseline', async ({ res }) => {
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    const f = await getAgent().acceptBaseline();
    send(res, 200, { ok: true, file: f });
  });
  router.get('/api/audit/trends', async ({ res }) => {
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    const { AuditScanner } = require('../services/audit/scanner');
    send(res, 200, await new AuditScanner(ctx.session.root).trends());
  });
  // 文件保存/图形改动通知（供前端 changebus 调用）
  router.post('/api/audit/notify', async ({ res, body }) => {
    if (ctx.session.root) { getAgent().notify((body && body.files) || [], (body && body.reason) || 'change'); }
    send(res, 200, { ok: true });
  });
}

module.exports = { registerMapAudit };
