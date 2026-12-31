'use strict';
/**
 * 实验：本地模型（汤元 5000 / ollama）能不能稳定输出「文本 JSON 工具调用」
 * 目的：给「agent.js 加文本 JSON 兜底」这条路提供数据，而不是凭感觉判断。
 * 不改产品代码，只跑 5 条提示，统计可解析率与参数正确率。
 * 用法：node test/probe_tooljson.js [model]
 */
const fs = require('fs');
const http = require('http');

const MODEL = process.argv[2] || 'qwen2.5-coder:7b';
const KEY = (() => {
  try {
    const j = JSON.parse(fs.readFileSync('D:/tangyuan/config/api_keys.json', 'utf8'));
    return (j.keys && j.keys[0] && j.keys[0].key) || '';
  } catch (_) { return ''; }
})();

const SYSTEM = `你是本机开发助手。可用工具（只能从这四个里选）：
read_file(path) / edit_file(path, old_text, new_text) / run(cmd, args) / lint(path)
规则：只输出一行 JSON，形如 {"name":"read_file","arguments":{"path":"a.js"}}；不要解释、不要 markdown 代码块。`;

const CASES = [
  { task: '读一下 src/app.js 这个文件', want: 'read_file', check: (a) => !!a.path },
  { task: '把 src/app.js 里的 foo(1) 改成 foo(2)', want: 'edit_file', check: (a) => a.path && a.old_text && a.new_text },
  { task: '跑一下 npm 的 test 脚本', want: 'run', check: (a) => a.cmd === 'npm' && Array.isArray(a.args) },
  { task: '给 src/ 整个项目做静态检查', want: 'lint', check: (a) => 'path' in a },
  { task: '把 src/util.js 里的 console.log(x) 删掉，改成 x', want: 'edit_file', check: (a) => a.path && a.old_text && a.new_text },
];

function post(body, timeout) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1', port: 5000, path: '/v1/chat/completions', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Authorization: 'Bearer ' + KEY },
      timeout: timeout || 180000,
    }, (r) => {
      let t = '';
      r.setEncoding('utf8');
      r.on('data', (c) => { t += c; });
      r.on('end', () => {
        try { resolve(JSON.parse(t)); } catch (e) { reject(new Error('非 JSON:' + t.slice(0, 200))); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', reject);
    req.write(data); req.end();
  });
}

/** 从模型自由文本里抓出第一个 {name, arguments} JSON */
function parseToolJson(text) {
  const s = String(text || '').replace(/```json|```/g, ' ');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  const cand = s.slice(i, j + 1);
  try {
    const o = JSON.parse(cand);
    const name = o.name || (o.tool) || (o.function && o.function.name);
    const args = o.arguments || o.args || (o.function && o.function.arguments) || (o.parameters) || {};
    const a = typeof args === 'string' ? JSON.parse(args) : args;
    return name ? { name, arguments: a || {} } : null;
  } catch (_) { return null; }
}

(async () => {
  console.log('模型：' + MODEL + '  时间：' + new Date().toISOString());
  let parseOk = 0, nameOk = 0, argsOk = 0;
  for (const c of CASES) {
    const t0 = Date.now();
    let text = '', err = '';
    try {
      const r = await post({
        model: MODEL, stream: false, temperature: 0,
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: c.task }],
      });
      text = (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
    } catch (e) { err = e.message; }
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    const got = parseToolJson(text);
    const p = !!got;
    if (p) parseOk++;
    const n = p && got.name === c.want;
    if (n) nameOk++;
    const a = n && (() => { try { return !!c.check(got.arguments); } catch (_) { return false; } })();
    if (a) argsOk++;
    console.log(`- ${c.task}\n  期望=${c.want} 解析=${p ? 'OK' : 'FAIL'} 名称=${n ? 'OK' : 'FAIL'} 参数=${a ? 'OK' : 'FAIL'} ${sec}s` +
      (err ? ' err=' + err : '') + (p ? '' : ' 原文=' + JSON.stringify(String(text).slice(0, 120))));
  }
  console.log(`\n汇总：解析 ${parseOk}/5，名称 ${nameOk}/5，参数 ${argsOk}/5`);
})();
