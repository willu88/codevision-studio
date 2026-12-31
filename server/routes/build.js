'use strict';
const path = require('path');
const fs = require('fs');
const { send, readBody } = require('../http');
const { BuildService } = require('../services/build');

function registerBuild(router, ctx) {
  const svc = new BuildService(ctx.session);
  ctx.buildService = svc;
  svc.on('event', (t, d) => ctx.broadcast && ctx.broadcast(t, d));
  const root = () => ctx.session.root;

  router.post('/api/build', async ({ req, res, body: _b }) => {
    if (!root()) return send(res, 400, { error: '未打开项目' });
    const b = _b || {};
    try { send(res, 200, await svc.build(b)); } catch (e) { send(res, 500, { error: e.message, stack: String(e.stack||'').split('\n').slice(0,8).join('\n') }); }
  });
  router.get('/api/build/watch', async ({ req, res, body: _b }) => {
    if (!root()) return send(res, 400, { error: '未打开项目' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const off = svc.on('event', (t, d) => { try { res.write(`event: ${t}\ndata: ${JSON.stringify(d)}\n\n`); } catch (_) {} });
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
    res.write('retry: 2000\n\n');
    req.on('close', () => { clearInterval(ping); typeof off === 'function' && off(); });
  });
  // 预览用：构建产物静态文件
  router.get('/api/build/files', async ({ req, res, query: q }) => {
    if (!root()) return send(res, 400, { error: '未打开项目' });
    const base = svc.distDir;
    const abs = path.join(base, (q.path || 'index.html').replace(/^[/\\]+/, ''));
    if (!abs.startsWith(base)) return send(res, 403, { error: '禁止访问' });
    fs.createReadStream(abs).on('error', () => send(res, 404, { error: '文件不存在，请先构建' })).pipe(res);
  });
}
module.exports = { registerBuild };
