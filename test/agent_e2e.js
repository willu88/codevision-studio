'use strict';
/**
 * 端到端：AgentLoop 双通道实测
 *   通道一：标准 tool_calls（云端模型）
 *   通道二：文本 JSON（本地模型，汤元/ollama）
 * 用法：node test/agent_e2e.js "<任务>" [maxRounds]
 * 前置：服务已在 5197，且服务进程带 CVS_AI_BASE_URL/CVS_AI_MODEL/CVS_AI_API_KEY
 */
const http = require('http');

const TASK = process.argv[2] || '读一下 t.js 这个文件，然后在末尾加一行 console.log("agent ok")，改完再跑一遍 node t.js 确认输出';
const MAXR = Number(process.argv[3] || 4);

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: '127.0.0.27', port: 5197, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
    }, (r) => {
      let buf = '';
      r.setEncoding('utf8');
      r.on('data', (c) => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const ev = (block.match(/^event: (.+)$/m) || [])[1] || 'message';
          const dt = (block.match(/^data: (.+)$/m) || [])[1] || '';
          let j = {}; try { j = JSON.parse(dt); } catch (_) {}
          onEvent(ev, j);
        }
      });
      r.on('end', () => resolve());
    });
    req.on('error', reject);
    req.write(data); req.end();
  });
}

function onEvent(ev, j) {
  const t = new Date().toISOString().slice(11, 19);
  if (ev === 'round') console.log(`[${t}] ── 第 ${j.round}/${j.max} 轮`);
  else if (ev === 'channel') console.log(`[${t}] 通道=${j.via} 工具=${j.name}`);
  else if (ev === 'tool') console.log(`[${t}] → 调工具 ${j.name} ${JSON.stringify(j.args).slice(0, 160)}`);
  else if (ev === 'toolresult') console.log(`[${t}] ← ${j.name} ok=${j.ok} ${j.ms}ms ${String(j.summary || '').slice(0, 160)}`);
  else if (ev === 'text') console.log(`[${t}] 模型文本：${String(j.content || '').replace(/\s+/g, ' ').slice(0, 200)}`);
  else if (ev === 'done') console.log(`[${t}] 收尾：轮数=${j.rounds} 改动记录=${(j.journal || []).length}`);
  else if (ev === 'result') console.log(`[${t}] 结果：via=${j.via} rounds=${j.rounds} finish=${j.finish_reason} text=${String(j.text || '').replace(/\s+/g, ' ').slice(0, 300)}`);
  else if (ev === 'fatal') console.log(`[${t}] 致命错误：${j.error}`);
  else if (ev === 'error') console.log(`[${t}] 错误：${j.message}`);
  else if (ev === 'ping') { /* 心跳忽略 */ }
  else console.log(`[${t}] ${ev}: ${JSON.stringify(j).slice(0, 200)}`);
}

(async () => {
  console.log('任务：' + TASK);
  await post('/api/agent/fix', { task: TASK, maxRounds: MAXR });
  console.log('流结束');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
