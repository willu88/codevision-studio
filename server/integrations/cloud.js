'use strict';
/**
 * cloud.js — 外部云端模型「开发接口」预留位（S4-6）
 *
 * 定位：**接口先留好，默认不连**。理由很直白——初学者最怕"悄悄花钱/悄悄上传代码"。
 * 所以这里的规矩是：
 *   1. 没有显式配置（cvs.cloud.json 或 CVS_CLOUD_*）→ 一律 `configured:false`，
 *      `chat()` 直接抛结构化错误，**连一个字节都不往外发**
 *   2. 有配置也要显式调用；每次调用留痕（最近 20 次，只记元信息，不落内容）
 *   3. 只认 OpenAI 兼容协议（/chat/completions），换厂商不用改代码
 */
const fs = require('fs');
const path = require('path');
const { httpJson } = require('./lines');

const MAX_LOG = 20;
const calls = [];   // 内存留痕，进程退出即清

function readFileConf() {
  const env = process.env;
  for (const d of [env.CVS_CONFIG_DIR, path.join(__dirname, '..', '..'), process.cwd()].filter(Boolean)) {
    for (const name of ['cvs.cloud.json']) {
      try { return JSON.parse(fs.readFileSync(path.join(d, name), 'utf8')); } catch (_) {}
    }
  }
  return {};
}

function conf() {
  const env = process.env;
  const file = readFileConf();
  const baseUrl = String(env.CVS_CLOUD_BASE_URL || file.baseUrl || '').replace(/\/+$/, '');
  const apiKey = env.CVS_CLOUD_API_KEY || file.apiKey || '';
  const model = env.CVS_CLOUD_MODEL || file.model || '';
  const chatPath = env.CVS_CLOUD_PATH || file.path || '/chat/completions';
  // 显式证据：要么有地址+模型，要么有地址 + 声明"这个端点不需要密钥"
  const configured = !!(baseUrl && model && (apiKey || env.CVS_CLOUD_NO_KEY === '1' || file.noKey === true));
  return { baseUrl, apiKey, model, chatPath, configured };
}

const TEMPLATE = {
  _说明: '把本文件放在项目根或 CVS_CONFIG_DIR，改完重启即生效；不配置就永远不联网',
  baseUrl: 'https://你的云端网关/v1',
  model: '你的模型名或接入点 ID',
  apiKey: 'sk-xxx（不需要密钥的内网网关可删掉本行，并加 "noKey": true）',
  path: '/chat/completions',
  noKey: false,
};

const ENV_HOWTO = [
  'CVS_CLOUD_BASE_URL=https://你的网关/v1',
  'CVS_CLOUD_MODEL=模型名',
  'CVS_CLOUD_API_KEY=sk-xxx   （内网免密钥网关用 CVS_CLOUD_NO_KEY=1 代替）',
];

function status() {
  const c = conf();
  return {
    ok: true,
    reserved: true,                       // 这个接口是"预留位"，本身不代表已接入
    configured: c.configured,
    baseUrl: c.baseUrl,
    model: c.model,
    chatPath: c.chatPath,
    keyPresent: !!c.apiKey,
    recent: calls.slice(-MAX_LOG),
    template: TEMPLATE,
    envHowto: ENV_HOWTO,
    note: c.configured
      ? '已配置：可点「测一下」验证连通；只有你的显式调用才会发出请求'
      : '未配置：本进程不会向任何云端地址发请求',
  };
}

function note(kind, extra) {
  calls.push(Object.assign({ at: new Date().toISOString(), kind }, extra));
  while (calls.length > MAX_LOG) calls.shift();
}

async function chat(messages, opts = {}) {
  const c = conf();
  if (!c.configured) {
    const e = new Error('云端接口未配置（预留位）：放 cvs.cloud.json 或设 CVS_CLOUD_* 才会启用');
    e.code = 'NOT_CONFIGURED';
    throw e;
  }
  const url = c.baseUrl + c.chatPath;
  const body = {
    model: opts.model || c.model,
    messages,
    temperature: opts.temperature == null ? 0.2 : opts.temperature,
    stream: false,
  };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  const headers = c.apiKey ? { Authorization: 'Bearer ' + c.apiKey } : {};

  const r = await httpJson(url, { method: 'POST', body, headers, timeoutMs: opts.timeoutMs || 60000 });
  note('chat', { url, model: body.model, status: r.status, ok: r.ok, ms: r.ms });
  if (!r.ok) {
    const msg = (r.json && (r.json.error && (r.json.error.message || r.json.error) || r.json.message)) || r.error || ('HTTP ' + r.status);
    const e = new Error('云端返回失败：' + msg);
    e.code = 'UPSTREAM';
    e.status = r.status;
    throw e;
  }
  const text = r.json && r.json.choices && r.json.choices[0] && r.json.choices[0].message
    ? r.json.choices[0].message.content : '';
  return { ok: true, text: String(text || ''), raw: r.json, ms: r.ms, model: body.model };
}

/** 连通性自检：先试 GET /models（最便宜），不通再发 1 token 的最小对话 */
async function test() {
  const c = conf();
  if (!c.configured) {
    return { ok: false, code: 'NOT_CONFIGURED', note: '未配置：这是预留位，不会发请求', template: TEMPLATE, envHowto: ENV_HOWTO };
  }
  const headers = c.apiKey ? { Authorization: 'Bearer ' + c.apiKey } : {};
  const listUrl = c.baseUrl + '/models';
  const lr = await httpJson(listUrl, { timeoutMs: 8000, headers });
  note('test', { url: listUrl, status: lr.status, ok: lr.ok, ms: lr.ms });
  if (lr.ok) return { ok: true, via: '/models', ms: lr.ms, models: (lr.json && lr.json.data || []).length };

  try {
    const r = await chat([{ role: 'user', content: 'ping' }], { maxTokens: 1, timeoutMs: 20000 });
    return { ok: true, via: 'chat', ms: r.ms, model: r.model };
  } catch (e) {
    return { ok: false, code: e.code || 'UPSTREAM', error: e.message, triedModels: listUrl };
  }
}

function registerIntegrations(router) {
  const { send } = require('../http');

  router.get('/api/integrations/cloud', async ({ res }) => send(res, 200, status()));

  router.post('/api/integrations/cloud/test', async ({ res }) => {
    const r = await test();
    send(res, 200, r);
  });

  router.post('/api/integrations/cloud/chat', async ({ res, body }) => {
    const messages = (body && body.messages) || null;
    if (!Array.isArray(messages) || !messages.length) {
      return send(res, 400, { ok: false, code: 'BAD_INPUT', error: 'messages 必须是非空数组（[{role,content}]）' });
    }
    try {
      const r = await chat(messages, { maxTokens: body.maxTokens, temperature: body.temperature });
      send(res, 200, { ok: true, text: r.text, model: r.model, ms: r.ms });
    } catch (e) {
      send(res, 200, { ok: false, code: e.code || 'UPSTREAM', error: e.message });
    }
  });
}

module.exports = { registerIntegrations, status, chat, test, conf, TEMPLATE };
