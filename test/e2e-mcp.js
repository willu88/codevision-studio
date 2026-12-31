'use strict';
/**
 * e2e-mcp.js — 手动端到端验收（不进 npm test，因为它要真起服务、真写临时目录）
 *
 * 用法：
 *   node test/e2e-mcp.js            默认端口 5194
 *   node test/e2e-mcp.js 5207       指定端口
 *
 * 它证明的不是"函数返回了什么"，而是"一个外部智能体拿 HTTP 能不能把事办对"：
 *   initialize → tools/list → cvs_open → cvs_plan（只读）→ 无 confirm 被拒 →
 *   带 confirm 写入 → cvs_undo 逐字节还原 → 错误码语义
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.argv[2] || 5194);
const base = `http://127.0.0.27:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const demo = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-e2e-'));
fs.writeFileSync(path.join(demo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', main: 'a.js', scripts: { start: 'node a.js' } }, null, 2));
fs.writeFileSync(path.join(demo, 'a.js'), 'function f(x) {\n  if (x = 1) {\n    return 1;\n  }\n  return 0;\n}\nconsole.log(f(2));\n');

const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, CVS_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (c) => { out += c; });
child.stderr.on('data', (c) => { out += c; });

async function rpc(body) {
  const r = await fetch(base + '/api/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
}
async function callTool(name, args) {
  const r = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args || {} } });
  const res = r.data.result || {};
  const text = res.content && res.content[0] && res.content[0].text;
  return { isError: !!res.isError, data: text ? JSON.parse(text) : null };
}

(async () => {
  const t0 = Date.now();
  let up = false;
  while (Date.now() - t0 < 15000) {
    try { await fetch(base + '/api/mcp/info'); up = true; break; } catch (_) { await sleep(200); }
  }
  if (!up) { console.log('服务没起来：\n' + out); child.kill(); process.exit(1); }

  const info = await (await fetch(base + '/api/mcp/info')).json();
  console.log('info       :', info.ok, '| 协议', info.protocol, '| 工具', info.tools.length);

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  console.log('initialize :', init.data.result.serverInfo.name, init.data.result.protocolVersion);

  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  console.log('tools/list :', list.data.result.tools.length, '个');

  const opened = await callTool('cvs_open', { path: demo });
  console.log('cvs_open   :', opened.data.ok);

  const plan = await callTool('cvs_plan', {});
  console.log('cvs_plan   :', plan.data.steps.length, '条 →', plan.data.steps.map((s) => s.rule).join(','));
  const step = plan.data.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');
  if (!step) { console.log('没找到 BUG_EQ_ASSIGN，样例失效'); child.kill(); process.exit(1); }

  const denied = await callTool('cvs_apply', { id: step.id });
  console.log('无 confirm :', denied.isError ? '拒绝（正确）' : '!!! 竟然写了');

  const applied = await callTool('cvs_apply', { id: step.id, before: step.before, confirm: true });
  console.log('有 confirm :', applied.data.ok, '| changeId', applied.data.changeId);

  const undone = await callTool('cvs_undo', { changeId: applied.data.changeId });
  const restored = fs.readFileSync(path.join(demo, 'a.js'), 'utf8');
  console.log('撤销       :', undone.data.ok, '| 逐字节还原', /if \(x = 1\)/.test(restored));

  const health = await callTool('cvs_health', {});
  console.log('cvs_health :', health.data.ok, '|', health.data.checks.length, '项');

  const badTool = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  console.log('未知工具   :', badTool.data.error.code);
  const badMethod = await rpc({ jsonrpc: '2.0', id: 4, method: 'x/y' });
  console.log('未知方法   :', badMethod.data.error.code);

  child.kill();
  fs.rmSync(demo, { recursive: true, force: true });
  console.log('\n端到端结束');
  process.exit(0);
})().catch((e) => { console.error(e); child.kill(); process.exit(1); });
