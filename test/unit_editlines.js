'use strict';
// 单测：edit_file 的"按行插入/替换"通道（本地小模型爱用的 lineStart/lineEnd/insertText）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AgentTools } = require('../server/services/agenttools');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-lineedit-'));
  fs.writeFileSync(path.join(dir, 'x.js'), 'console.log("a")\n', 'utf8');
  const t = new AgentTools(dir);
  const call = (id, args) => t.call({ id, function: { name: 'edit_file', arguments: JSON.stringify(args) } });

  const r1 = await call('1', { path: 'x.js', lineStart: 2, insertText: "console.log('agent ok')" });
  console.log('追加到末尾 →', r1.content.slice(0, 200));
  console.log('文件现在：\n' + fs.readFileSync(path.join(dir, 'x.js'), 'utf8'));

  const r2 = await call('2', { file_path: 'x.js', lineStart: 1, lineEnd: 1, insertText: 'console.log("head")' });
  console.log('替换第1行 →', r2.content.slice(0, 160));
  console.log('文件现在：\n' + fs.readFileSync(path.join(dir, 'x.js'), 'utf8'));

  const r3 = await call('3', { path: 'x.js', insertions: [{ line_number: 2, text: 'console.log("mid")' }] });
  console.log('insertions 写法 →', r3.content.slice(0, 160));
  console.log('文件现在：\n' + fs.readFileSync(path.join(dir, 'x.js'), 'utf8'));

  const r4 = await call('4', { path: 'x.js', old_string: 'console.log("head")', new_string: 'console.log("HEAD")' });
  console.log('别名 old_string/new_string →', r4.content.slice(0, 160));
  console.log('文件现在：\n' + fs.readFileSync(path.join(dir, 'x.js'), 'utf8'));

  const r5 = await call('5', { path: 'x.js', foo: 1 });
  console.log('缺参数 →', r5.content.slice(0, 200));
  console.log('DIR=' + dir);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
