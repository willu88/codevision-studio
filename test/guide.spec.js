'use strict';
/**
 * guide.spec.js — S3「看懂代码」的契约测试
 *
 * 这里守的是「说得对不对」：
 *   1. 导读必须指出真实角色、真实导出、真实引用者（不能编）
 *   2. 仓库地图按被引用次数排序，能当上下文选择器用
 *   3. 报错栈能落到 文件:行，并反查到调用它的函数
 *   4. 拿不到证据时明确说没找到，而不是瞎猜
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const { fileBrief, repoMap, selectContext, locateStack, parseFrames } = require('../server/features/guide');

const A = "function helper(x) {\n  return x + 1;\n}\nmodule.exports = { helper };\n";
const B = [
  "const { helper } = require('./a');",
  'function load() {',
  '  return helper(1);',
  '}',
  'function main() {',
  '  return load();',
  '}',
  'main();',
  '',
].join('\n');
const PKG = JSON.stringify({ name: 'demo', version: '1.0.0', main: 'b.js', scripts: { start: 'node b.js' } }, null, 2);

async function proj() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cvs-guide-'));
  for (const [rel, content] of Object.entries({ 'a.js': A, 'b.js': B, 'package.json': PKG })) {
    await fsp.writeFile(path.join(dir, rel), content);
  }
  return dir;
}

test('guide: 模块文件的导读指出导出与「谁在用它」', async () => {
  const dir = await proj();
  const r = await fileBrief(dir, 'a.js');
  assert.strictEqual(r.ok, true, r.error);
  assert.match(r.role, /模块/);
  const provides = r.bullets.find((b) => b.label === '对外提供什么');
  assert.match(provides.text, /helper/);
  assert.ok(r.importedBy.includes('b.js'), '应知道 b.js 引用了 a.js');
  assert.ok(r.symbols.some((s) => s.name === 'helper' && s.line === 1));
});

test('guide: package.json 的 main 指向的文件被识别为启动入口', async () => {
  const dir = await proj();
  const r = await fileBrief(dir, 'b.js');
  assert.strictEqual(r.ok, true, r.error);
  assert.match(r.role, /启动入口|入口/);
  assert.ok(r.imports.some((i) => i.to === 'a.js' && !i.external), '应知道 b.js 依赖 a.js');
});

test('guide: 路径越界与不存在都被拒绝，不抛 500', async () => {
  const dir = await proj();
  const bad = await fileBrief(dir, '../../etc/passwd');
  assert.strictEqual(bad.ok, false);
  const none = await fileBrief(dir, 'nope.js');
  assert.strictEqual(none.ok, false);
});

test('guide: 仓库地图按被引用次数排序，并给总量', async () => {
  const dir = await proj();
  const r = await repoMap(dir);
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.totals.files >= 3);
  assert.ok(r.files.length >= 2);
  const a = r.files.find((f) => f.file === 'a.js');
  assert.ok(a && a.inDegree >= 1, 'a.js 至少被 b.js 引用一次');
  assert.ok(Array.isArray(a.exports) && a.exports.includes('helper'));
});

test('guide: 上下文选择器能按关键词命中符号并带 file:line', async () => {
  const dir = await proj();
  const r = await selectContext(dir, { query: 'helper 怎么算的', k: 5 });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.picked.length > 0, '应命中 helper');
  const hit = r.picked.find((p) => p.name === 'helper');
  assert.ok(hit, '命中项里应有 helper');
  assert.strictEqual(hit.file, 'a.js');
  assert.strictEqual(hit.line, 1);
  assert.match(hit.sig, /function helper/);
});

test('guide: 上下文选择器没命中时明确说明，不返回垃圾', async () => {
  const dir = await proj();
  const r = await selectContext(dir, { query: 'zzz_不存在的东西' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.picked.length, 0);
  assert.match(r.note, /没命中/);
});

test('guide: 粘贴报错栈 → 定位到 文件:行，并反查调用者', async () => {
  const dir = await proj();
  const stack = [
    'TypeError: x is not a function',
    `    at load (${path.join(dir, 'b.js')}:3:10)`,
    `    at main (${path.join(dir, 'b.js')}:6:10)`,
    `    at Object.<anonymous> (${path.join(dir, 'b.js')}:8:1)`,
    '    at Module._compile (node:internal/modules/cjs/loader:1358:14)',
  ].join('\n');
  const r = await locateStack(dir, { stack });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.focus.file, 'b.js');
  assert.strictEqual(r.focus.line, 3);
  assert.strictEqual(r.focus.fn, 'load');
  assert.match(r.focus.code, /helper\(1\)/);
  assert.ok(r.callers.some((c) => c.name === 'main'), '应反查到调用 load 的 main');
});

test('guide: 栈里没有本项目文件时明确说清，而不是给个空结果', async () => {
  const dir = await proj();
  const r = await locateStack(dir, { stack: 'Error\n    at x (/usr/local/lib/other/thing.js:10:3)' });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /不在你打开的项目里/);
});

test('guide: parseFrames 支持 Windows 绝对路径与 file:// 前缀', () => {
  const root = path.join(os.tmpdir(), 'cvs-frame-test');
  const frames = parseFrames(root, [
    '    at run (C:\\\\work\\\\app\\\\src\\\\index.js:12:5)',
    '    at load (file:///C:/work/app/src/main.js:7:1)',
  ].join('\n'));
  assert.strictEqual(frames.length, 2);
  assert.strictEqual(frames[0].line, 12);
  assert.strictEqual(frames[0].fn, 'run');
});
