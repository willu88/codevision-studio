'use strict';
const { send, readBody } = require('../http');
const { DebuggerService } = require('../services/debugger');

function registerDebug(router, ctx) {
  const svc = new DebuggerService(ctx.session);
  ctx.debugger = svc;
  svc.on('event', (type, data) => ctx.broadcast && ctx.broadcast(type, data));

  router.post('/api/debug/start', async ({ req, res, body: _b }) => {
    const b = _b || {};
    try { const r = await svc.start({ target: b.target || 'node', file: b.file, url: b.url, cwd: ctx.session.root, args: b.args }); send(res, 200, r); }
    catch (e) { send(res, 500, { error: e.message }); }
  });
  router.post('/api/debug/breakpoint', async ({ req, res, body: _b }) => {
    const b = _b || {};
    try { send(res, 200, await svc.setBreakpoint(b)); } catch (e) { send(res, 500, { error: e.message }); }
  });
  router.delete('/api/debug/breakpoint', async ({ req, res, query: q }) => {
    try { send(res, 200, await svc.removeBreakpoint({ breakpointId: q.breakpointId, url: q.url, line: Number(q.line) })); } catch (e) { send(res, 500, { error: e.message }); }
  });
  ['resume','pause','stepOver','stepInto','stepOut'].forEach((a) => {
    router.post('/api/debug/' + a, async ({ req, res, body: _b }) => { try { send(res, 200, await svc[a]()); } catch (e) { send(res, 500, { error: e.message }); } });
  });
  router.post('/api/debug/evaluate', async ({ req, res, body: _b }) => {
    const b = _b || {};
    try { send(res, 200, await svc.evaluate(b.expression, b.frameId)); } catch (e) { send(res, 500, { error: e.message }); }
  });
  router.get('/api/debug/scripts', async ({ req, res, body: _b }) => { try { send(res, 200, { scripts: await svc.listScripts() }); } catch (e) { send(res, 500, { error: e.message }); } });
  router.post('/api/debug/stop', async ({ req, res, body: _b }) => { try { await svc.stop(); send(res, 200, { ok: true }); } catch (e) { send(res, 500, { error: e.message }); } });
}
module.exports = { registerDebug };
