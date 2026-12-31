'use strict';
/**
 * plan.spec.js — 「只修 3 条」的契约测试
 *
 * 必须守住的红线（这四条任何一条破了，这个功能就不该上线）：
 *   1. 一轮最多 3 条，同一文件不重复轰炸
 *   2. 只做确定性补丁；条件不满足就拒绝，不许猜
 *   3. 落盘前 before 必须仍匹配当前内容；不匹配就拒绝（防覆盖用户刚改的代码）
 *   4. 可撤销，且撤销后与改动前逐字节一致
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const { buildPlan, applyStep, undoChange } = require('../server/features/plan');

async function proj(files) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cvs-plan-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, content);
  }
  return dir;
}

// 注意：audit 的 BUG_EQ_ASSIGN 是"按行"判定，if 必须在行首（缩进可以），
// 所以这里用多行函数的真实写法，而不是把整个函数挤在一行。
const BAD = ['function f(x) {', '  if (x = 1) {', '    return 1;', '  }', '  return 0;', '}', ''].join('\n');

test('plan: 空项目不报错，返回空计划', async () => {
  const dir = await proj({ 'readme.md': '# hi' });
  const r = await buildPlan(dir);
  assert.strictEqual(r.ok, true);
  assert.ok(Array.isArray(r.steps));
});

test('plan: 条件里的赋值号能被识别并给出 before/after', async () => {
  const dir = await proj({ 'a.js': BAD });
  const r = await buildPlan(dir);
  const s = r.steps.find((x) => x.rule === 'BUG_EQ_ASSIGN');
  assert.ok(s, '应识别 if (x = 1)');
  assert.strictEqual(s.kind, 'patch');
  assert.match(s.after, /===/);
  assert.ok(s.diff.length > 0, '要有 diff 上下文');
});

test('plan: 端口写死能被识别，且已有 process.env.PORT 时不再提', async () => {
  const dir = await proj({ 's1.js': "require('http').createServer((q,s)=>s.end()).listen(3000);\n" });
  const r1 = await buildPlan(dir);
  assert.ok(r1.steps.some((s) => s.rule === 'PORT_HARDCODED'), '应识别 listen(3000)');

  const dir2 = await proj({ 's2.js': "require('http').createServer((q,s)=>s.end()).listen(process.env.PORT || 3000);\n" });
  const r2 = await buildPlan(dir2);
  assert.ok(!r2.steps.some((s) => s.rule === 'PORT_HARDCODED'), '已用 env 时不应再提');
});

test('plan: package.json 缺 start 且有入口文件 → 建议补 start', async () => {
  const dir = await proj({
    'package.json': JSON.stringify({ name: 'x', version: '1.0.0', scripts: { dev: 'node server.js' } }, null, 2),
    'server.js': "console.log('hi');\n",
  });
  const r = await buildPlan(dir);
  const s = r.steps.find((x) => x.rule === 'MISSING_START_SCRIPT');
  assert.ok(s, '应建议补 start');
  assert.strictEqual(s.fullRewrite, true);
});

test('plan: 一轮最多 3 条，同一文件不重复出', async () => {
  const many = {};
  for (let i = 0; i < 6; i++) many[`f${i}.js`] = `function g${i}(x) {\n  if (x = ${i}) {\n    return 1;\n  }\n  return 0;\n}\n`;
  many['dup.js'] = 'function a(x) {\n  if (x = 1) return 1;\n}\nfunction b(y) {\n  if (y = 2) return 2;\n}\n';
  const dir = await proj(many);
  const r = await buildPlan(dir);
  assert.ok(r.steps.length <= 3, '最多 3 条，实际 ' + r.steps.length);
  const files = r.steps.map((s) => s.file);
  assert.strictEqual(new Set(files).size, files.length, '同一文件不应出现两条');
});

test('apply: 成功落盘、写出 changeId 与备份', async () => {
  const dir = await proj({ 'a.js': BAD });
  const plan = await buildPlan(dir);
  const step = plan.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');
  const r = await applyStep(dir, step.id);
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.changeId);
  const now = await fsp.readFile(path.join(dir, 'a.js'), 'utf8');
  assert.match(now, /===/);
  assert.ok(fs.existsSync(path.join(dir, '.cvs', 'backups')), '应有备份目录');
  const journal = JSON.parse(await fsp.readFile(path.join(dir, '.cvs', 'changes.json'), 'utf8'));
  assert.strictEqual(journal.length, 1);
  assert.strictEqual(journal[0].changeId, r.changeId);
});

test('apply: 界面上的 diff 已过期（文件被别人改过）→ 拒绝，不覆盖', async () => {
  const dir = await proj({ 'a.js': BAD });
  const plan = await buildPlan(dir);
  const step = plan.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');
  await fsp.writeFile(path.join(dir, 'a.js'), BAD.replace('x = 1', 'x = 9'));
  const r = await applyStep(dir, step.id, { expectBefore: step.before });   // 带着旧 diff 来应用
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /过期|失效/);
  const now = await fsp.readFile(path.join(dir, 'a.js'), 'utf8');
  assert.match(now, /x = 9/, '用户的新内容必须原样保留');
});

test('apply: 未知 id 直接拒绝', async () => {
  const dir = await proj({ 'a.js': 'var a = 1;\n' });
  const r = await applyStep(dir, 'deadbeef');
  assert.strictEqual(r.ok, false);
});

test('undo: 撤销后与改动前逐字节一致', async () => {
  const src = BAD + 'const tail = 42;\n';
  const dir = await proj({ 'a.js': src });
  const plan = await buildPlan(dir);
  const step = plan.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');
  const a = await applyStep(dir, step.id);
  assert.strictEqual(a.ok, true, a.error);
  const u = await undoChange(dir, a.changeId);
  assert.strictEqual(u.ok, true, u.error);
  assert.strictEqual(await fsp.readFile(path.join(dir, 'a.js'), 'utf8'), src);
});

test('apply: 同一条建议不会被重复应用两次', async () => {
  const dir = await proj({ 'a.js': BAD });
  const plan = await buildPlan(dir);
  const step = plan.steps.find((s) => s.rule === 'BUG_EQ_ASSIGN');
  const first = await applyStep(dir, step.id);
  assert.strictEqual(first.ok, true, first.error);
  const second = await applyStep(dir, step.id);
  assert.strictEqual(second.ok, false, '修好之后这条建议应失效');
});

test('plan: 自己拼出来的 HTML 不该被改成 textContent（误修会写坏页面）', async () => {
  const built = [
    'function render(cur) {',
    "  let h = '<div class=\"card\">';",
    "  h += '<b>' + cur.total + '</b>';",
    "  h += '</div>';",
    '  box.innerHTML = h;',
    '}',
    '',
  ].join('\n');
  const dir = await proj({ 'view.js': built });
  const r = await buildPlan(dir);
  assert.ok(!r.steps.some((s) => s.rule === 'SEC_XSS_INNERHTML' && s.file === 'view.js'),
    '变量是本地拼的 HTML，不能建议改 textContent');
});

test('plan: 真正把外部变量塞进 innerHTML 时仍然要报', async () => {
  const risky = 'function show(userText) {\n  box.innerHTML = userText;\n}\n';
  const dir = await proj({ 'view2.js': risky });
  const r = await buildPlan(dir);
  const s = r.steps.find((x) => x.rule === 'SEC_XSS_INNERHTML');
  assert.ok(s, '外部变量应当被报出来');
  assert.match(s.after, /textContent/);
});
