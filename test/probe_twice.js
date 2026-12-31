'use strict';
/**
 * 复现："同一会话第二次请求 ECONNRESET"
 * 目的：分清是「汤元 5000 断了对端」还是「Node 侧超时/复用连接问题」。
 * 做法：完全按 AgentLoop 的形状发两趟 —— 第 1 趟带 tools 的短对话，
 *       第 2 趟把第 1 趟的回复 + 一条工具结果塞进 messages（上下文变长、也变中文）。
 * 每趟打印：开始时间、耗时、状态、是否异常、异常码。
 * 用法：node test/probe_twice.js [model]
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
function conf() {
  const p = path.join(root, 'cvs.ai.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return {}; }
}
const c = conf();
const MODEL = process.argv[2] || c.model || 'qwen2.5-coder:7b';
const BASE = (c.baseUrl || 'http://127.0.0.1:5000').replace(/\/+$/, '');
const URLP = BASE + (c.path || '/v1/chat/completions');

function post(messages, timeout, withTools) {
  return new Promise((resolve) => {
    const body0 = {
      model: MODEL, messages, temperature: 0.1, max_tokens: 1024, stream: false,
    };
    if (withTools) {
      // 和 AgentLoop 一模一样：带 16 个工具的 schema（汤元不透传，但请求体会因此大很多）
      body0.tools = require(path.join(root, 'server', 'services', 'agenttools')).SCHEMAS;
      body0.tool_choice = 'auto';
    }
    const body = Buffer.from(JSON.stringify(body0), 'utf8');
    const u = new URL(URLP);
    const t0 = Date.now();
    const req = http.request({
      method: 'POST', hostname: u.hostname, port: u.port || 80, path: u.pathname,
      headers: Object.assign({
        'Content-Type': 'application/json', 'Content-Length': body.length,
        'Connection': 'keep-alive',
        ...(c.apiKey ? { Authorization: 'Bearer ' + c.apiKey } : {}),
      }),
      timeout: timeout || 180000,
    }, (r) => {
      let t = ''; r.setEncoding('utf8');
      r.on('data', (x) => { t += x; });
      r.on('end', () => resolve({
        ok: r.statusCode < 400, status: r.statusCode, ms: Date.now() - t0,
        text: (() => { try { return JSON.parse(t).choices[0].message.content; } catch (_) { return t.slice(0, 200); } })(),
      }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, ms: Date.now() - t0, err: e.code || e.message }));
    req.write(body); req.end();
  });
}

(async () => {
  const sys = '你是一个会调用工具的编码助手。只输出一行 JSON 来调用工具，不要写解释。可用工具：read_file/list_dir/search/lint/run/edit_file。';
  const m1 = [
    { role: 'system', content: sys },
    { role: 'user', content: '任务：读一下 t.js\n请先调工具取证。' },
  ];
  const WITHTOOLS = process.env.TOOLS === '1';
  console.log('模型', MODEL, '地址', URLP, '带 tools =', WITHTOOLS);
  const r1 = await post(m1, null, WITHTOOLS);
  console.log('[第1趟]', JSON.stringify({ ok: r1.ok, status: r1.status, ms: r1.ms, err: r1.err, text: String(r1.text || '').slice(0, 120) }));

  const m2 = m1.concat([
    { role: 'assistant', content: String(r1.text || '{"name":"read_file","arguments":{"path":"src/t.js"}}') },
    { role: 'user', content: '工具结果：read_file ok=false 5ms 文件不存在：src/t.js\n请换一个路径重试，或先列目录。' },
  ]);
  const r2 = await post(m2, null, WITHTOOLS);
  console.log('[第2趟]', JSON.stringify({ ok: r2.ok, status: r2.status, ms: r2.ms, err: r2.err, text: String(r2.text || '').slice(0, 120) }));
  const out = { model: MODEL, withTools: WITHTOOLS, r1, r2, note: 'err 是 Node 侧看到的异常码（ECONNRESET 表示对端关闭连接）' };
  fs.writeFileSync(path.join(__dirname, 'probe_twice_last.json'), JSON.stringify(out, null, 2));
})();
