'use strict';
/**
 * AI 代理路由：密钥只放服务端，浏览器不接触
 *  - POST /api/ai/chat      聊天（支持 stream:true → SSE 透传）
 *  - POST /api/ai/analyze   日志诊断（配合 LogCenter.digest）
 *  - GET  /api/ai/config    前端能力声明（不含密钥）
 * 配置来源：环境变量 或 cvs.ai.json（项目根目录 / CVS_CONFIG_DIR）
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { send, readBody } = require('../http');

const { PROVIDERS, loadConf } = require('./aiconf');

function postJSON(urlStr, headers, body, onDelta, res) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (_) { return reject(new Error('非法 API 地址: ' + urlStr)); }
    const lib = u.protocol === 'https:' ? https : http;
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = lib.request({
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': data.length }, headers),
      timeout: Number(process.env.CVS_AI_TIMEOUT || 120000),
    }, (r) => {
      if (r.statusCode && r.statusCode >= 400) {
        let e = '';
        r.on('data', (c) => { e += c; });
        r.on('end', () => reject(new Error('上游 ' + r.statusCode + ' ' + e.slice(0, 500))));
        return;
      }
      if (body.stream && onDelta) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.writeHead(200);
        let buf = '';
        r.setEncoding('utf8');
        r.on('data', (c) => {
          buf += c;
          const lines = buf.split(/\r?\n/); buf = lines.pop() || '';
          for (const ln of lines) {
            const s = ln.trim();
            if (!s.startsWith('data:')) continue;
            const d = s.slice(5).trim();
            if (d === '[DONE]') continue;
            try {
              const j = JSON.parse(d);
              const delta = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.text ?? '';
              if (delta) { onDelta(delta); res.write(`event: delta\ndata: ${JSON.stringify(delta)}\n\n`); }
            } catch (_) {}
          }
        });
        r.on('end', () => { res.write('event: done\ndata: [DONE]\n\n'); res.end(); resolve({ streamed: true }); });
      } else {
        let t = '';
        r.setEncoding('utf8');
        r.on('data', (c) => { t += c; });
        r.on('end', () => resolve(t));
      }
    });
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    req.on('error', reject);
    req.write(data); req.end();
  });
}

function registerAI(router, ctx) {
  router.add('POST', '/api/log/push', (req, res, body) => { try { ctx.broadcast && ctx.broadcast('logcenter:push', body || {}); return { ok: true }; } catch (e) { return { ok: false }; } });
  const logW = (t, p) => ctx.broadcast && ctx.broadcast(t, p);

  router.get('/api/ai/config', async ({ res }) => {
    const c = loadConf();
    send(res, 200, {
      provider: c.provider || 'hunyuan', baseUrl: c.baseUrl, model: c.model,
      hasKey: !!c.apiKey,
      providers: Object.keys(PROVIDERS),
      note: '密钥通过服务端环境变量 CVS_AI_API_KEY 或 cvs.ai.json 配置',
    });
  });

  router.post('/api/ai/chat', async ({ req, res, body }) => {
    const b = body || {};
    const c = loadConf();
    const base = (b.baseUrl || c.baseUrl || '').replace(/\/+$/, '');
    if (!base) return send(res, 400, { error: '未配置 AI 地址（环境变量 CVS_AI_BASE_URL 或 cvs.ai.json）' });
    const url = base + (c.path || '/chat/completions');
    const headers = {};
    if (c.apiKey) headers.Authorization = 'Bearer ' + c.apiKey;
    const payload = {
      model: b.model || c.model,
      messages: b.messages || [],
      temperature: b.temperature ?? 0.3,
      max_tokens: b.max_tokens ?? b.maxTokens ?? 2048,
      stream: !!b.stream,
    };
    if (!payload.messages.length) return send(res, 400, { error: 'messages 为空' });
    const t0 = Date.now();
    logW('logcenter:push', { level: 'info', source: 'ai', msg: `AI 请求 → ${url} model=${body.model} stream=${body.stream}` });
    try {
      const out = await postJSON(url, headers, payload, body.stream ? (d) => logW('ai:delta', { delta: d }) : null, res);
      if (!res.headersSent) send(res, 200, typeof out === 'string' ? (() => { try { return JSON.parse(out); } catch (_) { return { text: out }; } })() : out);
      logW('ai:done', { ms: Date.now() - t0 });
    } catch (e) {
      logW('logcenter:push', { level: 'error', source: 'ai', msg: 'AI 请求失败: ' + e.message });
      if (!res.headersSent) send(res, 502, { error: e.message });
      else res.end();
    }
  });

  router.post('/api/ai/analyze', async ({ req, res, body }) => {
    const b = body || {};
    const digest = b.digest || {};
    const messages = [
      { role: 'system', content: '你是资深前端/Node 调试专家。根据日志摘要归纳根因、给出定位步骤（文件/行号优先）与可替换的修复代码。中文、结构化。' },
      { role: 'user', content: `日志摘要：\n${JSON.stringify(digest, null, 2)}\n\n补充：${b.extra || ''}` },
    ];
    req._aiProxy = true;   // 旧代码从解构参数里取 req → ReferenceError 500，改为 ctx.req
    send(res, 200, { ok: true, messages });
  });
}

module.exports = { registerAI, PROVIDERS };
