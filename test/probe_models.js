'use strict';
/**
 * 多模型能力体检：对汤元 5000 上的一批本地模型各发一次"带工具"的极小请求，
 * 判定它走哪条通道（tool_calls / json / none）。这是"适配本地多模型"的证据表。
 * 用法：node test/probe_models.js [line] [model1 model2 ...]
 */
const http = require('http');

const LINE = process.argv[2] || 'tangyuan';
const MODELS = process.argv.slice(3).length ? process.argv.slice(3)
  : ['qwen2.5-coder:7b', 'qwen2.5-coder:3b', 'deepseek-r1:7b', 'phi3-mini-tools:latest', 'qwen2.5:0.5b', 'yi:6b', 'gemma2:2b'];

function post(path, body, timeoutMs = 150000) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({ hostname: '127.0.0.27', port: 5197, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }, timeout: timeoutMs }, (r) => {
      let t = ''; r.setEncoding('utf8');
      r.on('data', (c) => { t += c; });
      r.on('end', () => { try { resolve(JSON.parse(t)); } catch (_) { resolve({ ok: false, error: 'HTTP ' + r.statusCode + ' ' + t.slice(0, 200) }); } });
    });
    req.on('timeout', () => { req.destroy(new Error('TIMEOUT')); });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.write(data); req.end();
  });
}

(async () => {
  const rows = [];
  for (const m of MODELS) {
    const t0 = Date.now();
    const r = await post('/api/ai/probe', { line: LINE, model: m });
    const row = { model: m, ok: !!r.ok, via: r.via || '', ms: r.ms || (Date.now() - t0),
      tools: (r.toolCalls || []).join('+') || '', verdict: r.verdict || r.error || '' };
    rows.push(row);
    console.log(`${String(row.via || 'ERR').padEnd(10)} ${String(row.ms + 'ms').padStart(7)}  ${m.padEnd(24)} ${row.verdict || row.tools}`);
  }
  const count = (v) => rows.filter((r) => r.via === v).length;
  console.log(`\n小结：tool_calls=${count('tool_calls')}  json=${count('json')}  none=${count('none')}  失败=${rows.filter((r) => !r.ok).length}  共${rows.length}`);
  require('fs').writeFileSync(require('path').join(__dirname, 'probe_models_last.json'), JSON.stringify({ at: new Date().toISOString(), line: LINE, rows }, null, 2));
})();
