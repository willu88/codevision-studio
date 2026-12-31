/* cdp-probe.js — 命令行探针：连真机 WebView 的 CDP，执行一条表达式
 *
 * 用法：
 *   node tools/cdp-probe.js "document.title"
 *   node tools/cdp-probe.js --port 9333 "JSON.stringify(location)"
 *   node tools/cdp-probe.js --list                    只列页面，不执行
 *
 * 为什么单独成一个文件：在 PowerShell 里用 `node -e "...内联引号..."` 会被多层转义吃掉，
 * 表达式里带双引号就废。写成文件最稳，也方便留作日常排查工具。
 *
 * 只做只读探测用；要改页面状态请明确知道自己写的是什么。
 */

'use strict';

const http = require('http');
const path = require('path');
const { evaluate } = require(path.join(__dirname, '..', 'server', 'features', 'cdp'));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, { timeout: 8000 }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('不是 JSON：' + d.slice(0, 200))); }
      });
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('TIMEOUT')); });
  });
}

(async () => {
  const argv = process.argv.slice(2);
  let port = 9333;
  let listOnly = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') { port = Number(argv[++i]); continue; }
    if (argv[i] === '--list') { listOnly = true; continue; }
    rest.push(argv[i]);
  }
  const expr = rest.join(' ');

  const pages = await getJson('http://127.0.0.1:' + port + '/json/list');
  const list = Array.isArray(pages) ? pages : [pages];
  if (!list.length) {
    console.error('这个端口上没有可调试页面（WebView 没开调试？或用错 socket？）');
    process.exit(2);
  }

  if (listOnly) {
    for (const p of list) {
      console.log('[' + p.type + '] ' + p.title);
      console.log('    url: ' + p.url);
      console.log('    ws : ' + p.webSocketDebuggerUrl);
    }
    return;
  }

  if (!expr.trim()) {
    console.error('缺表达式。例：node tools/cdp-probe.js "document.title"');
    process.exit(2);
  }

  const target = list.find((p) => p.type === 'page') || list[0];
  const r = await evaluate(target.webSocketDebuggerUrl, expr);
  if (!r.ok) {
    console.error('执行失败：' + r.code + ' ' + r.error);
    process.exit(3);
  }
  // 字符串原样打印，对象转成缩进 JSON，方便看
  if (typeof r.value === 'string') {
    try { console.log(JSON.stringify(JSON.parse(r.value), null, 2)); }
    catch (_) { console.log(r.value); }
  } else {
    console.log(JSON.stringify(r.value, null, 2));
  }
  if (r.truncated) console.error('（结果已截断）');
})().catch((e) => {
  console.error('ERR ' + e.message);
  process.exit(1);
});
