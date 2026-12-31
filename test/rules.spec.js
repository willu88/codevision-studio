'use strict';
/** 规则回归测试：每条规则的正反样例必须全部符合预期 */
const test = require('node:test');
const assert = require('node:assert');
const { RULES } = require('../server/services/audit/rules');
const CASES = require('./rules.cases');

const byId = Object.fromEntries(RULES.map((r) => [r.id, r]));

for (const [id, cases] of Object.entries(CASES)) {
  test(`规则 ${id}`, () => {
    const rule = byId[id];
    assert.ok(rule, `规则 ${id} 不存在`);
    for (const code of cases.fail || []) {
      const hits = rule.check({ rel: 't.js', text: code, lines: code.split('\n'), ext: '.js' }) || [];
      assert.ok(hits.length > 0, `应报未报(FN): ${code.slice(0, 80)}`);
    }
    for (const code of cases.pass || []) {
      const hits = rule.check({ rel: 't.js', text: code, lines: code.split('\n'), ext: '.js' }) || [];
      assert.deepStrictEqual(hits, [], `不应报却报(FP): ${code.slice(0, 80)} → ${hits.map((h) => h.msg).join(';')}`);
    }
  });
}

test('所有规则都有正反样例', () => {
  const missing = RULES.filter((r) => !CASES[r.id]).map((r) => r.id);
  assert.deepStrictEqual(missing, [], `缺样例: ${missing.join(',')}`);
});

test('规则 id 唯一且分组合法', () => {
  const ids = RULES.map((r) => r.id);
  assert.strictEqual(new Set(ids).size, ids.length);
  for (const r of RULES) assert.ok(['leak', 'bug', 'sec', 'arch'].includes(r.group), r.id);
});

test('抑制注释生效', () => {
  const { analyzeFile } = require('../server/services/audit/scanner');
  // 抑制注释须写在违规代码「前一行」（scanner 抑制本行+下一行）
  const withSup = analyzeFile('t.js', "// cvs-ignore:LEAK_EMPTY_CATCH\ntry{a()}catch(e){}\n");
  assert.ok(!withSup.some((i) => i.rule === 'LEAK_EMPTY_CATCH'), '行内抑制未生效');
  const noSup = analyzeFile('t.js', 'try{a()}catch(e){}\n');
  assert.ok(noSup.some((i) => i.rule === 'LEAK_EMPTY_CATCH'), '未抑制时应报');
  const fileSup = analyzeFile('t.js', '// cvs-ignore-file:LEAK_EMPTY_CATCH\ntry{a()}catch(e){}\n');
  assert.ok(!fileSup.some((i) => i.rule === 'LEAK_EMPTY_CATCH'), '文件级抑制未生效');
});
