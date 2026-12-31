'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { analyzeSource, summarize } = require('../server/services/codeviz/parse');

function names(r, k) { return r.nodes.filter(n=>!k||n.kind===k).map(n=>`${n.name}@${n.startLine}:${n.lines}:c${n.complexity}`); }

const fs = require('fs');
const SRC = fs.readFileSync(require('path').join(__dirname, 'fixture.js'), 'utf8');
test('同名函数各自成节点且行号正确', () => {
  const r = analyzeSource(SRC, 'a.js');
  const f = r.nodes.filter(n=>n.name==='foo'&&n.kind==='function');
  assert.strictEqual(f.length, 2, '应有两个 foo, 实际 '+f.length);
  assert.deepStrictEqual(new Set(f.map(n=>n.startLine)).size, 2);
  assert.ok(f.every(n=>n.lines>0 && n.lines<10));
});
test('箭头函数长度不吞后续代码', () => {
  const r = analyzeSource(SRC, 'a.js');
  const a = r.nodes.find(n=>n.name==='arrow'&&n.kind==='arrow');
  assert.strictEqual(a.lines, 1, '单行 arrow 应为1行, 实际'+a.lines);
});
test('类方法归到方法而非类', () => {
  const r = analyzeSource(SRC, 'a.js');
  const cls = r.nodes.find(n=>n.kind==='class');
  assert.strictEqual(cls.name,'A');
  const m = r.nodes.filter(n=>n.kind==='method'&&n.name!=='foo').map(n=>n.name);
  assert.ok(m.includes('m1')&&m.includes('sm')&&m.includes('constructor')&&m.includes('g'), m.join(','));
  assert.ok(cls.children.length>=4);
});
test('调用归属与连边', () => {
  const r = analyzeSource(SRC, 'a.js');
  const top = r.nodes.find(n=>n.name==='top'&&n.kind==='function');
  assert.ok(top.calls.includes('foo')&&top.calls.includes('arrow')&&top.calls.includes('inner'));
  assert.ok(!top.calls.includes('h'),'this.h() 不应算普通调用');
  const m1 = r.nodes.find(n=>n.name==='m1');
  assert.ok(m1.calls.includes('foo'));
  assert.ok(r.edges.some(e=>e.call==='foo'));
});
test('复杂度/分支统计', () => {
  const r = analyzeSource(SRC, 'a.js');
  const lo = r.nodes.find(n=>n.name==='long');
  assert.ok(lo.complexity>=3, 'long 复杂度应>=3, 实际'+lo.complexity);
});
test('export 标识与 summarize', () => {
  const r = analyzeSource(SRC, 'a.js');
  assert.ok(r.nodes.find(n=>n.name==='ex').exported);
  const s = summarize(r);
  assert.strictEqual(s.counts.classes,1);
  assert.ok(s.counts.methods>=4);
  assert.ok(s.hotSpots.length>0);
});
test('vue html 只取 script; 非js返回空', () => {
  assert.ok(analyzeSource('<template><div/></template><script>function v(){return 1}</script>','c.vue').nodes.some(n=>n.name==='v'));
  assert.strictEqual(analyzeSource('h1{color:red}','a.css').nodes.length,0);
});
test('字符串里的伪代码不误判', () => {
  const r = analyzeSource('const s="function fake(){return 1}"; function real(){}', 'a.js');
  assert.strictEqual(r.nodes.filter(n=>n.name==='fake').length,0);
  assert.strictEqual(r.nodes.filter(n=>n.name==='real').length,1);
});
test('模板串/正则不破坏扫描', () => {
  const r = analyzeSource('const t=`a${1}b`; const re=/function\\(/.test("x"); function ok(){return re}', 'a.js');
  assert.strictEqual(r.nodes.filter(n=>n.name==='ok').length,1);
});
