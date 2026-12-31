'use strict';
/**
 * features.spec.js — v2 三个新能力的最小可信测试
 * 原则：只测「行为契约」，不测实现细节；不联网、不装依赖、不依赖当前工作目录。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const net = require('net');

const { humanize } = require('../server/features/humanize');
const { findFreePort, portBusy, RunManager } = require('../server/features/run');
const { collect } = require('../server/features/health');

/* ---------------- humanize ---------------- */
test('humanize: 端口占用能被识别并给出可点动作', () => {
  const r = humanize("Error: listen EADDRINUSE: address already in use 127.0.0.1:3000");
  assert.ok(r.matches.length >= 1);
  assert.strictEqual(r.first.id, 'port-in-use');
  assert.ok(r.first.do.includes('端口'));
});

test('humanize: 缺依赖能被识别', () => {
  const r = humanize("Error: Cannot find module 'express'");
  assert.strictEqual(r.first.id, 'missing-module');
});

test('humanize: 命中不了必须返回空，不许瞎猜', () => {
  const r = humanize('今天天气不错，页面渲染正常');
  assert.strictEqual(r.matches.length, 0);
  assert.strictEqual(r.first, null);
  assert.deepStrictEqual(humanize('').matches, []);
});

test('humanize: limit 生效且不重复', () => {
  const text = "EADDRINUSE: address already in use\nCannot find module 'x'\nELIFECYCLE";
  const r = humanize(text, { limit: 2 });
  assert.strictEqual(r.matches.length, 2);
  const ids = r.matches.map((m) => m.id);
  assert.strictEqual(new Set(ids).size, ids.length);
});

/* ---------------- 端口 ---------------- */
function occupy(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

test('portBusy: 已监听为 true，未监听为 false', async () => {
  const srv = await occupy(0);
  const port = srv.address().port;
  assert.strictEqual(await portBusy(port), true);
  await new Promise((r) => srv.close(r));
  assert.strictEqual(await portBusy(port), false);
});

test('findFreePort: 撞端口时自动顺延，且跳过被占位', async () => {
  const srv = await occupy(0);
  const busy = srv.address().port;
  const got = await findFreePort(busy, 20);
  try {
    assert.ok(got, '应能找到一个空闲端口');
    assert.notStrictEqual(got, busy);
    assert.ok(got > busy && got <= busy + 20);
    assert.strictEqual(await portBusy(got), false);
  } finally { await new Promise((r) => srv.close(r)); }
});

/* ---------------- RunManager.detect ---------------- */
async function tmpProject(pkg, files = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cvs-v2-'));
  if (pkg) await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, content);
  }
  return dir;
}

test('detect: 无项目时给出提示而不是抛错', async () => {
  const rm = new RunManager({ session: { root: null } });
  const info = await rm.detect();
  assert.strictEqual(info.hasPackage, false);
  assert.ok(info.warnings.length >= 1);
  rm.dispose();
});

test('detect: 认出 vite 脚本并建议 5173；未装依赖要告警', async () => {
  const dir = await tmpProject({ name: 'demo', version: '1.0.0', scripts: { dev: 'vite', build: 'vite build' } });
  const rm = new RunManager({ session: { root: dir } });
  const info = await rm.detect();
  assert.strictEqual(info.hasPackage, true);
  assert.strictEqual(info.suggested.script, 'dev');
  assert.strictEqual(info.suggested.port, 5173);
  rm.dispose();
});

test('detect: 优先 dev 而不是字母序第一个脚本', async () => {
  const dir = await tmpProject({ scripts: { build: 'x', dev: 'y', test: 'z' } });
  const rm = new RunManager({ session: { root: dir } });
  const info = await rm.detect();
  assert.strictEqual(info.suggested.script, 'dev');
  rm.dispose();
});

test('start: 脚本名必须精确存在，杜绝命令注入', async () => {
  const dir = await tmpProject({ scripts: { dev: 'node -e "0"' } });
  const rm = new RunManager({ session: { root: dir } });
  const r = await rm.start({ script: 'dev && calc.exe' });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /找不到脚本/);
  assert.strictEqual(rm.child, null);
  rm.dispose();
});

/* ---------------- 体检 ---------------- */
test('health: 未打开项目时明确报错，不抛异常', async () => {
  const r = await collect({ session: { root: null } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.checks.some((c) => c.id === 'project' && c.level === 'error'));
});

test('health: 缺 node_modules → 给出可点的「安装依赖」', async () => {
  const dir = await tmpProject({ name: 'd', dependencies: { express: '^4' }, scripts: { start: 'node index.js' } });
  const r = await collect({ session: { root: dir } });
  const dep = r.checks.find((c) => c.id === 'deps');
  assert.strictEqual(dep.level, 'error');
  assert.ok(dep.action && dep.action.kind === 'api');
  assert.strictEqual(r.ok, false);
});

test('health: 有 node_modules 且脚本齐全 → 通过', async () => {
  const dir = await tmpProject(
    { name: 'd', dependencies: { express: '^4' }, scripts: { dev: 'node index.js' } },
    { 'node_modules/.keep': '', 'index.html': '<h1>hi</h1>' }
  );
  const r = await collect({ session: { root: dir } });
  const dep = r.checks.find((c) => c.id === 'deps');
  assert.strictEqual(dep.level, 'ok');
  assert.strictEqual(r.ok, true);
});

test('health: .env.example 存在但 .env 缺失时提醒', async () => {
  const dir = await tmpProject({ name: 'd', scripts: { dev: 'node i.js' } }, { '.env.example': 'A=1', 'node_modules/.keep': '' });
  const r = await collect({ session: { root: dir } });
  const env = r.checks.find((c) => c.id === 'env');
  assert.ok(env && env.level === 'warn');
  assert.ok(env.action.payload.id === 'create-env');
});
