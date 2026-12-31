'use strict';
/**
 * mcp.spec.js — 对外互操作（S4）的契约测试
 *
 * 守的是"别的智能体能不能安全地用这套能力"：
 *   1. 协议合规：initialize / tools/list / tools/call / 未知方法 -32601 / 坏 JSON -32700
 *   2. 工具面：读工具齐全，写工具都在
 *   3. 红线：写工具不传 confirm 必须失败；传了才写；写完能撤销
 *   4. stdio 通道真的能用（子进程实测，不是"应该能"）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { createMcpServer, handleLine } = require('../server/mcp/server');
const { RunManager } = require('../server/features/run');

const BAD = ['function f(x) {', '  if (x = 1) {', '    return 1;', '  }', '  return 0;', '}', ''].join('\n');
const CALC = "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n";
const APP = "const { add } = require('./calc');\nfunction main() {\n  return add(1, 2);\n}\nmain();\n";

async function proj() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cvs-mcp-'));
  const files = {
    'package.json': JSON.stringify({ name: 'mcp-demo', version: '1.0.0', main: 'app.js', scripts: { start: 'node app.js' } }, null, 2),
    'app.js': APP,
    'calc.js': CALC,
    'bad.js': BAD,
  };
  for (const [rel, text] of Object.entries(files)) await fsp.writeFile(path.join(dir, rel), text);
  return dir;
}

function mk(dir) {
  const session = { root: dir, pushRecent() {} };
  const runManager = new RunManager({ session });
  const ctx = { session, runManager, broadcast: () => {} };
  return { ctx, server: createMcpServer(ctx), runManager };
}

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

test('mcp: initialize 返回协议版本、tools 能力与服务器信息', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const r = await server.handle(rpc(1, 'initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 't' } }));
  assert.strictEqual(r.result.protocolVersion, '2024-11-05');
  assert.ok(r.result.capabilities.tools);
  assert.strictEqual(r.result.serverInfo.name, 'codevision-studio');
  assert.ok(r.result.instructions.includes('confirm:true'));
});

test('mcp: 通知帧不回复；未知方法回 -32601；坏 JSON 回 -32700', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  assert.strictEqual(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const bad = await server.handle(rpc(2, 'no/such/method'));
  assert.strictEqual(bad.error.code, -32601);

  const parsed = await handleLine(server, '{not json');
  assert.strictEqual(parsed.reply.error.code, -32700);
});

test('mcp: tools/list 给出 13 个工具，读写工具都在，schema 合法', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const r = await server.handle(rpc(3, 'tools/list'));
  const names = r.result.tools.map((t) => t.name);
  for (const n of ['cvs_open', 'cvs_status', 'cvs_health', 'cvs_plan', 'cvs_apply', 'cvs_undo',
    'cvs_brief', 'cvs_graph', 'cvs_context', 'cvs_locate', 'cvs_lint', 'cvs_run',
    'cvs_rewrite', 'cvs_rewrite_apply']) {
    assert.ok(names.includes(n), '缺少工具 ' + n);
  }
  for (const t of r.result.tools) {
    assert.strictEqual(t.inputSchema.type, 'object');
    assert.ok(t.description && t.description.length > 10, t.name + ' 缺描述');
  }
  const apply = r.result.tools.find((t) => t.name === 'cvs_apply');
  assert.strictEqual(apply.annotations.requiresConfirmation, true);
});

test('mcp: cvs_status 能说清项目、模型路由与写操作红线', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const r = await server.handle(rpc(4, 'tools/call', { name: 'cvs_status', arguments: {} }));
  const data = JSON.parse(r.result.content[0].text);
  assert.strictEqual(data.root, dir);
  assert.ok(data.node);
  assert.ok(data.guard.includes('confirm:true'));
});

test('mcp: cvs_plan 只读（不改文件），cvs_apply 不传 confirm 必须失败', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const plan = await server.handle(rpc(5, 'tools/call', { name: 'cvs_plan', arguments: {} }));
  const p = JSON.parse(plan.result.content[0].text);
  assert.ok(p.steps.length > 0, '样例里应能识别 if (x = 1)');
  assert.strictEqual(await fsp.readFile(path.join(dir, 'bad.js'), 'utf8'), BAD, 'plan 不能改文件');

  const step = p.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');
  const denied = await server.handle(rpc(6, 'tools/call', {
    name: 'cvs_apply', arguments: { id: step.id },
  }));
  assert.strictEqual(denied.result.isError, true);
  assert.match(denied.result.content[0].text, /NEED_CONFIRM/);
  assert.strictEqual(await fsp.readFile(path.join(dir, 'bad.js'), 'utf8'), BAD, '没确认不能写');
});

test('mcp: cvs_apply（confirm + before）写入，cvs_undo 逐字节还原', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const plan = JSON.parse((await server.handle(rpc(7, 'tools/call', { name: 'cvs_plan', arguments: {} }))).result.content[0].text);
  const step = plan.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');

  const applied = JSON.parse((await server.handle(rpc(8, 'tools/call', {
    name: 'cvs_apply', arguments: { id: step.id, before: step.before, confirm: true },
  }))).result.content[0].text);
  assert.strictEqual(applied.ok, true);
  assert.ok(applied.changeId);
  assert.match(await fsp.readFile(path.join(dir, 'bad.js'), 'utf8'), /===/);

  const undone = JSON.parse((await server.handle(rpc(9, 'tools/call', {
    name: 'cvs_undo', arguments: { changeId: applied.changeId },
  }))).result.content[0].text);
  assert.strictEqual(undone.ok, true);
  assert.strictEqual(await fsp.readFile(path.join(dir, 'bad.js'), 'utf8'), BAD);
});

test('mcp: cvs_apply 的 before 过期 → 拒绝，不覆盖用户改动', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const plan = JSON.parse((await server.handle(rpc(10, 'tools/call', { name: 'cvs_plan', arguments: {} }))).result.content[0].text);
  const step = plan.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');
  await fsp.writeFile(path.join(dir, 'bad.js'), BAD.replace('x = 1', 'x = 9'));

  const r = await server.handle(rpc(11, 'tools/call', {
    name: 'cvs_apply', arguments: { id: step.id, before: step.before, confirm: true },
  }));
  assert.strictEqual(r.result.isError, true);
  assert.match(await fsp.readFile(path.join(dir, 'bad.js'), 'utf8'), /x = 9/);
});

test('mcp: 导读 / 地图 / 上下文 / 栈定位 / 单文件诊断都能用', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const call = async (name, args) => JSON.parse((await server.handle(rpc(12, 'tools/call', { name, arguments: args }))).result.content[0].text);

  const brief = await call('cvs_brief', { path: 'calc.js' });
  assert.match(brief.role, /模块/);
  assert.ok(brief.importedBy.includes('app.js'));

  const map = await call('cvs_graph', { maxFiles: 10 });
  assert.ok(map.totals.files >= 3);

  const ctxr = await call('cvs_context', { query: 'add 做了什么' });
  assert.ok(ctxr.picked.some((x) => x.name === 'add'));

  const loc = await call('cvs_locate', {
    stack: `Error\n    at main (${path.join(dir, 'app.js')}:3:10)`,
  });
  assert.strictEqual(loc.focus.file, 'app.js');

  const lint = await call('cvs_lint', { path: 'bad.js' });
  assert.ok(lint.errors >= 1, 'bad.js 含 if (x = 1)，应有错误');
});

test('mcp: cvs_run detect 能列出脚本（不执行任意命令）', async () => {
  const dir = await proj();
  const { server, runManager } = mk(dir);
  const r = await server.handle(rpc(13, 'tools/call', { name: 'cvs_run', arguments: { action: 'detect' } }));
  const data = JSON.parse(r.result.content[0].text);
  assert.ok(Array.isArray(data.scripts) && data.scripts.some((s) => s.name === 'start'));
  runManager.dispose();
});

test('mcp: 未知工具回 -32602 并附可用清单', async () => {
  const dir = await proj();
  const { server } = mk(dir);
  const r = await server.handle(rpc(14, 'tools/call', { name: 'cvs_nope', arguments: {} }));
  assert.strictEqual(r.error.code, -32602);
  assert.ok(Array.isArray(r.error.data.available));
});

test('mcp: stdio 子进程真能跑（initialize → tools/list → tools/call）', async () => {
  const dir = await proj();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'mcp', 'stdio.js'), '--root', dir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lines = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    buf += c;
    const parts = buf.split('\n');
    buf = parts.pop() || '';
    for (const p of parts) if (p.trim()) lines.push(p);
  });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  send(rpc(1, 'initialize', { protocolVersion: '2024-11-05' }));
  send(rpc(2, 'tools/list'));
  send(rpc(3, 'tools/call', { name: 'cvs_health', arguments: {} }));

  const deadline = Date.now() + 15000;
  while (lines.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  child.kill();

  assert.strictEqual(lines.length >= 3, true, 'stdio 应回 3 帧，实际：' + lines.length);
  const init = JSON.parse(lines[0]);
  const list = JSON.parse(lines[1]);
  const health = JSON.parse(lines[2]);
  assert.strictEqual(init.result.serverInfo.name, 'codevision-studio');
  assert.ok(list.result.tools.length >= 13);
  const h = JSON.parse(health.result.content[0].text);
  assert.strictEqual(h.ok, true, '体检应成功');
  assert.ok(Array.isArray(h.checks) && h.checks.length >= 4);
  // 关键：stdout 里不能混进任何日志行
  for (const l of lines) assert.doesNotThrow(() => JSON.parse(l), 'stdout 只允许 JSON 帧：' + l.slice(0, 80));
});
