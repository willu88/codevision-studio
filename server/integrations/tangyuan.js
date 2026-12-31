'use strict';
/**
 * tangyuan.js — 接进汤元生态（S4-7：按汤元源码核对后的真实契约）
 *
 * 上一版按"5053 上大概有注册接口 / 是个 MCP 端点"去猜，猜错了。核对源码后事实是：
 *
 *   5053（D:\tangyuan\ruflo_gateway\gateway_5053.py）
 *     只有 GET /health 与 GET /status。它不是 MCP 端点、不是 OpenAI 兼容端点、也没有注册接口。
 *     它是"Ruflo 三角色常驻 worker"：自己长轮询汤元 5000 的信箱 ruflo:planner / ruflo:reviewer / ruflo:executor，
 *     领到题用本地 Ollama 推理，再把结果 POST 回 5000 的 /api/agent/inbox。
 *
 *   5000（D:\tangyuan\web_ui_v6.py · 汤元 V8 后端）才是真正的入口，三个面都在这：
 *     ① POST /v1/chat/completions   OpenAI 兼容（Bearer key；model=ruflo 触发三角色链，__auto__ 普通对话）
 *     ② POST /api/chain/ruflo       标准编排链 策划→复核→执行，直接返回 {plan,review,execution,result}
 *     ③ POST/GET /api/agent/inbox   信箱：投给 ruflo:executor 等通道，长轮询回收
 *
 * 所以这里的接入方式是"三面各用其长"，而不是硬把一个端口当万能口：
 *   chat()   —— 给"整文件改写"用（OpenAI 兼容，最省事，code 片段最稳）
 *   chain()  —— 给"让汤元自己走一遍策划/复核/执行"用（产物是结构化三段）
 *   ask()    —— 点对点喊某个角色（走信箱，需要 5053 在岗；只在真的要单角色时用）
 *   status() —— 两个端口分开报，谁没起就说谁没起
 */
const { httpJson, hubOf, gatewayOf, keyOf, probeTangyuan, roles, modelOf } = require('./lines');
const pkg = require('../../package.json');

const ROLE_CHANNELS = { planner: 'ruflo:planner', reviewer: 'ruflo:reviewer', executor: 'ruflo:executor' };

function authHeaders() {
  const key = keyOf('tangyuan');
  const h = { 'Content-Type': 'application/json' };
  if (key) h.Authorization = 'Bearer ' + key;
  return h;
}

/**
 * OpenAI 兼容调用（汤元 5000）。
 * @returns {{ok:boolean, text:string, model:string, route:string, ms:number, code?:string, error?:string}}
 */
async function chat(messages, opts = {}) {
  const hub = hubOf();
  if (!hub) return { ok: false, code: 'NOT_CONFIGURED', error: '未配置汤元入口（CVS_TY_BASE，默认 http://127.0.0.1:5000）', ms: 0, text: '', route: '' };
  const path = process.env.CVS_TY_CHAT_PATH || '/v1/chat/completions';
  const body = {
    model: opts.model || modelOf('tangyuan'),
    messages,
    temperature: opts.temperature == null ? 0.2 : opts.temperature,
    max_tokens: opts.maxTokens || 4096,
    stream: false,
  };
  const r = await httpJson(hub + path, {
    method: 'POST', body, headers: authHeaders(), timeoutMs: opts.timeoutMs || 180000,
  });
  if (!r.ok || !r.json) {
    const msg = (r.json && (r.json.error && (r.json.error.message || r.json.error) || r.json.error)) || r.error || `HTTP ${r.status}`;
    return { ok: false, code: r.status === 401 ? 'NEED_KEY' : 'UPSTREAM', error: String(msg), ms: r.ms, text: '', route: '', status: r.status };
  }
  const j = r.json;
  const choice = (j.choices && j.choices[0]) || {};
  const text = (choice.message && choice.message.content) || choice.text || '';
  return { ok: true, text, model: j.model || body.model, route: j.route || 'tangyuan', ms: r.ms };
}

/**
 * 编排链（策划→复核→执行）。三段串行由汤元自己调度，这里只等结果。
 * @returns {{ok, plan, review, execution, result, sources, summary, docFile, ms}}
 */
async function chain(question, opts = {}) {
  const hub = hubOf();
  if (!hub) return { ok: false, code: 'NOT_CONFIGURED', error: '未配置汤元入口（CVS_TY_BASE）', ms: 0 };
  const q = String(question || '').trim();
  if (!q) return { ok: false, code: 'NO_QUESTION', error: '缺 question', ms: 0 };
  // 汤元内部串行三段推理，实测轻问题也要 60–90s；客户端超时给足，别提前掐断
  const timeout = Math.max(30000, Number(opts.timeoutMs) || 240000);
  const r = await httpJson(hub + '/api/chain/ruflo', {
    method: 'POST',
    body: { question: q, timeout: Math.round(timeout / 1000) },
    headers: { 'Content-Type': 'application/json' },
    timeoutMs: timeout,
  });
  if (!r.ok || !r.json) {
    return { ok: false, code: 'UPSTREAM', error: (r.json && r.json.error) || r.error || `HTTP ${r.status}`, ms: r.ms };
  }
  const j = r.json;
  if (j.ok === false) return { ok: false, code: 'CHAIN_FAIL', error: j.error || '编排链返回失败', ms: r.ms };
  return {
    ok: true, ms: r.ms,
    plan: j.plan || '', review: j.review || '', execution: j.execution || '',
    result: j.result || '', summary: j.summary || '',
    sources: j.sources || {}, docFile: j.doc_file || '', totalChars: j.total_chars || 0,
  };
}

/**
 * 点对点喊一个角色（走 5000 信箱；5053 必须在线才有人接题）。
 * 流程与 5053 自己的实现一致：投递到 ruflo:<role> → 长轮询回交通道取 reply_to 匹配的那条。
 */
async function ask(role, text, opts = {}) {
  const hub = hubOf();
  const gw = gatewayOf();
  if (!hub) return { ok: false, code: 'NOT_CONFIGURED', error: '未配置汤元入口（CVS_TY_BASE）', ms: 0 };
  if (!ROLE_CHANNELS[role]) return { ok: false, code: 'BAD_ROLE', error: '角色只能是 planner / reviewer / executor', ms: 0 };
  const q = String(text || '').trim();
  if (!q) return { ok: false, code: 'NO_TEXT', error: '缺 text', ms: 0 };

  const id = 'cvs' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const replyChannel = 'cvs:reply:' + id;
  const pub = await httpJson(hub + '/api/agent/inbox', {
    method: 'POST',
    body: {
      to: ROLE_CHANNELS[role], from: 'codevision', text: q,
      context: String(opts.context || ''), id, reply_channel: replyChannel, reply_to: '',
    },
    headers: { 'Content-Type': 'application/json' },
    timeoutMs: 8000,
  });
  if (!pub.ok || !pub.json || !pub.json.ok) {
    return { ok: false, code: 'INBOX_FAIL', error: (pub.json && pub.json.error) || pub.error || `HTTP ${pub.status}`, ms: pub.ms };
  }

  const t0 = Date.now();
  let since = Number(pub.json.seq) || 0;
  const deadline = t0 + Math.max(5000, Number(opts.timeoutMs) || 180000);
  while (Date.now() < deadline) {
    const waitSec = Math.max(1, Math.min(20, Math.ceil((deadline - Date.now()) / 1000)));
    const r = await httpJson(hub + '/api/agent/inbox/' + encodeURIComponent(replyChannel) + '?since=' + since + '&timeout=' + waitSec, {
      timeoutMs: (waitSec + 8) * 1000,
    });
    if (r.ok && r.json) {
      const msgs = r.json.messages || [];
      for (const m of msgs) {
        if (m.reply_to === id && String(m.text || '').trim()) {
          return {
            ok: true, role, text: m.text, from: m.from || '', id, seq: m.seq,
            ms: Date.now() - t0, model: '', waited: 'reply',
          };
        }
      }
      if (typeof r.json.last_seq === 'number') since = Math.max(since, r.json.last_seq);
    } else if (!r.status) {
      return { ok: false, code: 'UNREACHABLE', error: '连不上汤元信箱：' + (r.error || ''), ms: Date.now() - t0 };
    }
  }
  const online = await roles(900);
  return {
    ok: false, code: 'TIMEOUT', ms: Date.now() - t0, id,
    error: '等不到角色回交（' + Math.round((Date.now() - t0) / 1000) + 's）',
    roles: online,
    hint: online
      ? '角色网关在线但没回交：看 /status 里该角色是否 status=error / empty'
      : '角色网关没起：先起角色网关；或改用 chain() 让网关本地兜底',
  };
}

/** 三个接入面的自检与说明（给界面与文档用；不含任何密钥） */
async function status(opts = {}) {
  const timeoutMs = opts.timeoutMs || 900;
  const p = await probeTangyuan(timeoutMs);
  const roleMap = p.gatewayUp ? await roles(timeoutMs + 400) : null;
  return {
    ok: p.reachable,
    line: 'tangyuan',
    hub: p.hub,
    gateway: p.gateway,
    hubUp: p.hubUp,
    gatewayUp: p.gatewayUp,
    hasKey: p.hasKey,
    version: p.version,
    chainStatus: p.chain,
    roles: roleMap,
    model: modelOf('tangyuan'),
    probe: p,
    faces: [
      { id: 'chat', name: '① OpenAI 兼容入口', url: p.hub + '/v1/chat/completions', needKey: true, use: '整文件改写（最省事）', model: modelOf('tangyuan') },
      { id: 'chain', name: '② 编排链 策划→复核→执行', url: p.hub + '/api/chain/ruflo', needKey: false, use: '要三段结构产物时', model: '网关自己调度' },
      { id: 'ask', name: '③ 信箱点对点喊角色', url: p.hub + '/api/agent/inbox', needKey: false, use: '只喊一个角色（需角色网关在岗）', model: '角色网关' },
    ],
    howto: [
      '推理入口：CVS_TY_BASE=<网关根地址>（本机按已知端口自动发现）',
      '角色网关只管三角色在不在岗：CVS_TY_GATEWAY=<角色网关根地址>',
      '推理模型：CVS_TY_MODEL=__auto__（普通对话，快）或 ruflo（触发三角色链，慢但结构化）',
      'API Key：CVS_TY_API_KEY 或 CVS_TY_KEY_FILE（自动读取，不回显）',
      '显式选线：CVS_AI_LINE=tangyuan；一次只走一条，不通就报 none，不会偷偷改道',
    ],
  };
}

function registerIntegrations(router, ctx) {
  const { send } = require('../http');
  const lines = require('./lines');

  router.get('/api/integrations/lines', async ({ res }) => {
    send(res, 200, await lines.status(600));
  });

  router.get('/api/integrations/tangyuan', async ({ res }) => {
    send(res, 200, await status({ timeoutMs: 900 }));
  });

  router.get('/api/integrations/tangyuan/status', async ({ res }) => {
    send(res, 200, await status({ timeoutMs: 900 }));
  });

  router.post('/api/integrations/tangyuan/chat', async ({ res, body }) => {
    const msgs = (body && body.messages) || [{ role: 'user', content: (body && body.text) || 'ping' }];
    const r = await chat(msgs, { model: body && body.model, maxTokens: 128, timeoutMs: 120000 });
    send(res, r.ok ? 200 : 502, r);
  });

  router.post('/api/integrations/tangyuan/chain', async ({ res, body }) => {
    const r = await chain((body && body.question) || '', { timeoutMs: (body && body.timeoutMs) || 240000 });
    send(res, r.ok ? 200 : 502, r);
  });

  router.post('/api/integrations/tangyuan/ask', async ({ res, body }) => {
    const b = body || {};
    const r = await ask(b.role || 'executor', b.text || '', { context: b.context, timeoutMs: b.timeoutMs });
    send(res, r.ok ? 200 : 504, r);
  });

  // 兼容旧前端字段（上一版 mcp.js 用过 announce/snippet）：现在只回"真实接入面"，不再假装注册
  router.post('/api/integrations/tangyuan/announce', async ({ res }) => {
    const s = await status({ timeoutMs: 900 });
    send(res, 200, Object.assign({ ok: s.ok, mode: 'faces' }, s, { tools: 0, version_pkg: pkg.version }));
  });
}

module.exports = { registerIntegrations, chat, chain, ask, status, roles, ROLE_CHANNELS };
