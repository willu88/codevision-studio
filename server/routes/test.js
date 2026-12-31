'use strict';
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { send, readBody } = require('../http');
const { TestRunner } = require('../services/testrunner');

function registerTest(router, ctx) {
  const { session } = ctx;
  const runner = new TestRunner();
  ctx.testRunner = runner;
  runner.on('event', (type, data) => ctx.broadcast && ctx.broadcast(type, data));
  const needRoot = (res) => { if (!session.root) { send(res, 400, { error: '未打开项目' }); return false; } return true; };

  // 发现测试文件
  router.get('/api/test/files', async ({ req, res, body: _b }) => {
    if (!needRoot(res)) return;
    try { send(res, 200, { files: await runner.discover(session.root) }); }
    catch (e) { send(res, 500, { error: e.message }); }
  });

  // 运行测试：{ files?:[], pattern?:string, timeout?:number }
  router.post('/api/test/run', async ({ req, res, body: _b }) => {
    if (!needRoot(res)) return;
    const b = _b || {};
    try { send(res, 200, await runner.run(session.root, b)); }
    catch (e) { send(res, 500, { error: e.message }); }
  });

  // SSE：测试进度流
  router.get('/api/test/stream', async ({ req, res, body: _b }) => {
    if (!needRoot(res)) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const onEvt = (type, data) => {
      try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
    };
    runner.on('event', onEvt);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
    req.on('close', () => { clearInterval(ping); runner.off && runner.off('event', onEvt); });
  });

  // 覆盖率（基于 node --coverage，生成后读取摘要）
  router.post('/api/test/coverage', async ({ req, res, body: _b }) => {
    if (!needRoot(res)) return;
    const b = _b || {};
    const outDir = path.join(session.root, '.cvs', 'coverage');
    try {
      const list = await runner.discover(session.root);
      if (!list.length) return send(res, 200, { ok: true, message: '未发现测试文件', files: [] });
      const entry = path.join(session.root, '.cvs', '__cov__.js');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, list.map((f) => `require(${JSON.stringify(f.abs)});`).join('\n'), 'utf8');
      const tmpData = path.join(session.root, '.cvs', 'cov-data');
      fs.rmSync(tmpData, { recursive: true, force: true }); fs.mkdirSync(tmpData, { recursive: true });
      const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['--experimental-vm-modules', '--cov', '--cov-dir=' + tmpData, entry], { cwd: session.root, stdio: ['ignore', 'pipe', 'pipe'] });
        let o = ''; child.stderr.on('data', (b) => (o += b)); child.stdout.on('data', (b) => (o += b));
        child.on('close', (c) => resolve(c === 0 ? 0 : 1));
        setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, Number(b.timeout || 60000));
      });
      // 解析 node 覆盖率输出（v22+ 生成 coverage/ 摘要）
      let summary = null;
      try {
        const idx = fs.readdirSync(tmpData).find((f) => f.endsWith('.json'));
        if (idx) { const j = JSON.parse(fs.readFileSync(path.join(tmpData, idx), 'utf8')); summary = summarizeCov(j); }
      } catch (_) {}
      send(res, 200, { ok: code === 0, summary, outDir: '.cvs/coverage', message: code === 0 ? '覆盖率采集完成' : '部分测试失败，覆盖率可能不完整' });
    } catch (e) { send(res, 500, { error: e.message }); }
  });

  // 直接用框架跑（若项目自带 jest/vitest/mocha）
  router.post('/api/test/npm', async ({ req, res, body: _b }) => {
    if (!needRoot(res)) return;
    const b = _b || {};
    const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const child = spawn(cmd, ['test', '--', ...(b.args || [])], { cwd: session.root, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (x) => { out += x; ctx.broadcast && ctx.broadcast('test:output', String(x).slice(0, 4000)); });
    child.stderr.on('data', (x) => { out += x; ctx.broadcast && ctx.broadcast('test:output', String(x).slice(0, 4000)); });
    child.on('close', (c) => ctx.broadcast && ctx.broadcast('test:done', { exitCode: c, runner: 'npm test' }));
    send(res, 200, { ok: true, message: '已启动 npm test（结果通过 WebSocket 推送）', pid: child.pid });
  });
}
function summarizeCov(j) {
  try {
    const f = j.files || j.functions || [];
    let tS = 0, cS = 0, tB = 0, cB = 0, tF = 0, cF = 0, tL = 0, cL = 0;
    for (const file of (j.files || [])) {
      const s = file.summary || {};
      tS += s.statements?.total || 0; cS += s.statements?.covered || 0;
      tB += s.branches?.total || 0; cB += s.branches?.covered || 0;
      tF += s.functions?.total || 0; cF += s.functions?.covered || 0;
      tL += s.lines?.total || 0; cL += s.lines?.covered || 0;
    }
    const p = (a, b) => (b ? Math.round((a / b) * 10000) / 100 : 100);
    return { statements: p(cS, tS), branches: p(cB, tB), functions: p(cF, tF), lines: p(cL, tL), total: { statements: tS, branches: tB, functions: tF, lines: tL } };
  } catch (_) { return null; }
}
module.exports = { registerTest };
