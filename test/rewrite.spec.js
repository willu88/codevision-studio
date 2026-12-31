'use strict';
/**
 * rewrite.spec.js — AI 改写的闸门测试（这段代码会改用户的文件，红线比功能更重要）
 *
 * 红线：
 *   1. 没配置模型 → 明确报错，不静默
 *   2. 生成提案阶段绝不写盘（文件字节不变）
 *   3. 没有 confirm:true → 拒绝写入
 *   4. 提案生成后文件被别人改过 → 拒绝写入（防覆盖）
 *   5. 模型给的代码语法错 → 提案阶段就拦下
 *   6. 写成功后可用同一套 undo 逐字节还原
 *
 * 用本地假模型服务器跑真实 HTTP 往返，不依赖外网、不花钱。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');

const { propose, applyProposal, diffLines, cleanModelText } = require('../server/features/rewrite');
const { undoChange } = require('../server/features/plan');

const ORIGINAL = "function greet(name) {\n  return 'hi ' + name;\n}\nmodule.exports = { greet };\n";

async function proj(files) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cvs-rw-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, content);
  }
  return dir;
}

/** 假模型：每次请求都返回 reply（可以带围栏，模拟真实模型习惯） */
function fakeModel(reply) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

async function withModel(reply, fn) {
  const { srv, port } = await fakeModel(reply);
  const bak = { u: process.env.CVS_AI_BASE_URL, m: process.env.CVS_AI_MODEL, c: process.env.CVS_CONFIG_DIR };
  process.env.CVS_AI_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.CVS_AI_MODEL = 'fake-model';
  process.env.CVS_CONFIG_DIR = path.join(os.tmpdir(), 'cvs-no-conf');
  try { return await fn(); } finally {
    srv.close();
    for (const [k, v] of [['CVS_AI_BASE_URL', bak.u], ['CVS_AI_MODEL', bak.m], ['CVS_CONFIG_DIR', bak.c]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

test('rewrite: 没配模型时给出明确错误和配置方法，不写盘', async () => {
  const dir = await proj({ 'a.js': ORIGINAL });
  const bak = process.env.CVS_AI_BASE_URL;
  delete process.env.CVS_AI_BASE_URL;
  const bakCfg = process.env.CVS_CONFIG_DIR;
  process.env.CVS_CONFIG_DIR = path.join(os.tmpdir(), 'cvs-empty-conf-' + Date.now());
  try {
    const r = await propose(dir, { file: 'a.js', goal: '加个感叹号' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'NO_AI');
    assert.ok(r.howto && r.howto.example, '要告诉新手怎么配');
    assert.strictEqual(await fsp.readFile(path.join(dir, 'a.js'), 'utf8'), ORIGINAL);
  } finally {
    if (bak !== undefined) process.env.CVS_AI_BASE_URL = bak;
    if (bakCfg === undefined) delete process.env.CVS_CONFIG_DIR; else process.env.CVS_CONFIG_DIR = bakCfg;
  }
});

test('rewrite: 有模型时生成提案，但绝不写盘', async () => {
  const dir = await proj({ 'a.js': ORIGINAL });
  const reply = '```js\n' + ORIGINAL.replace("'hi '", "'hi! '") + '```';
  await withModel(reply, async () => {
    const r = await propose(dir, { file: 'a.js', goal: '问候语加感叹号' });
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.proposal.requiresConfirm, true);
    assert.ok(r.proposal.diff.some((d) => d.type === 'add'), 'diff 里应看到新增行');
    assert.ok(r.proposal.diff.some((d) => d.type === 'del'), 'diff 里应看到删除行');
    assert.strictEqual(await fsp.readFile(path.join(dir, 'a.js'), 'utf8'), ORIGINAL, '提案阶段文件不能被动');
  });
});

test('rewrite: 没有 confirm:true 一律拒绝写入', async () => {
  const dir = await proj({ 'a.js': ORIGINAL });
  await withModel(ORIGINAL.replace("'hi '", "'hey '"), async () => {
    const r = await propose(dir, { file: 'a.js', goal: '换问候词' });
    assert.strictEqual(r.ok, true, r.error);
    const a = await applyProposal(dir, r.proposal.id, { confirm: false });
    assert.strictEqual(a.ok, false);
    assert.strictEqual(a.code, 'NEED_CONFIRM');
    const a2 = await applyProposal(dir, r.proposal.id, {});
    assert.strictEqual(a2.ok, false);
    assert.strictEqual(await fsp.readFile(path.join(dir, 'a.js'), 'utf8'), ORIGINAL);
  });
});

test('rewrite: 确认后写入；changeId 可被同一套 undo 逐字节还原', async () => {
  const dir = await proj({ 'a.js': ORIGINAL });
  const next = ORIGINAL.replace("'hi '", "'hello '");
  await withModel(next, async () => {
    const r = await propose(dir, { file: 'a.js', goal: '问候语改成 hello' });
    assert.strictEqual(r.ok, true, r.error);
    const a = await applyProposal(dir, r.proposal.id, { confirm: true, beforeSha: r.proposal.beforeSha });
    assert.strictEqual(a.ok, true, a.error);
    assert.ok(a.changeId);
    const written = await fsp.readFile(path.join(dir, 'a.js'), 'utf8');
    assert.match(written, /hello/);

    const journal = JSON.parse(await fsp.readFile(path.join(dir, '.cvs', 'changes.json'), 'utf8'));
    assert.strictEqual(journal[0].rule, 'AI_REWRITE');

    const u = await undoChange(dir, a.changeId);
    assert.strictEqual(u.ok, true, u.error);
    assert.strictEqual(await fsp.readFile(path.join(dir, 'a.js'), 'utf8'), ORIGINAL, '撤销必须逐字节一致');
  });
});

test('rewrite: 提案生成后文件被改过 → 拒绝写入（STALE）', async () => {
  const dir = await proj({ 'a.js': ORIGINAL });
  await withModel(ORIGINAL.replace("'hi '", "'yo '"), async () => {
    const r = await propose(dir, { file: 'a.js', goal: '改问候' });
    assert.strictEqual(r.ok, true, r.error);
    await fsp.writeFile(path.join(dir, 'a.js'), ORIGINAL + '// user edit\n');
    const a = await applyProposal(dir, r.proposal.id, { confirm: true });
    assert.strictEqual(a.ok, false);
    assert.strictEqual(a.code, 'STALE');
    assert.match(await fsp.readFile(path.join(dir, 'a.js'), 'utf8'), /user edit/, '用户的手改必须保住');
  });
});

test('rewrite: 模型给出语法错误的代码 → 提案阶段就拦下，不留提案', async () => {
  const dir = await proj({ 'a.js': ORIGINAL });
  await withModel('function greet(name) { return 1 +\n', async () => {
    const r = await propose(dir, { file: 'a.js', goal: '故意写坏' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'SYNTAX');
    assert.strictEqual(await fsp.readFile(path.join(dir, 'a.js'), 'utf8'), ORIGINAL);
    const pd = path.join(dir, '.cvs', 'proposals');
    const left = fs.existsSync(pd) ? fs.readdirSync(pd) : [];
    assert.strictEqual(left.length, 0, '被拒的提案不应留下可用提案');
  });
});

test('rewrite: 模型没改（内容相同）→ NO_CHANGE', async () => {
  const dir = await proj({ 'a.js': ORIGINAL });
  await withModel(ORIGINAL, async () => {
    const r = await propose(dir, { file: 'a.js', goal: '什么也别改' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'NO_CHANGE');
  });
});

test('diffLines: 只展示变更块，且行号对齐', () => {
  const a = ['l1', 'l2', 'l3', 'l4'].join('\n');
  const b = ['l1', 'l2', 'X3', 'l4'].join('\n');
  const d = diffLines(a, b);
  assert.strictEqual(d.stats.startLine, 3);
  assert.strictEqual(d.stats.removed, 1);
  assert.strictEqual(d.stats.added, 1);
  assert.ok(d.rows.some((r) => r.type === 'del' && r.n === 3 && r.text === 'l3'));
  assert.ok(d.rows.some((r) => r.type === 'add' && r.text === 'X3'));
});

test('cleanModelText: 去掉围栏与前后寒暄', () => {
  assert.strictEqual(cleanModelText('```js\nconst a = 1;\n```'), 'const a = 1;\n');
  assert.strictEqual(cleanModelText('const b = 2;\n'), 'const b = 2;\n');
});
