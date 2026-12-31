'use strict';
/**
 * lines.js — 「线路」统一层（S4-5 / S4-7 按汤元真实接口对齐）
 *
 * 为什么要有这一层：同一个项目里可能同时存在三种算力来源，但它们**不能同时用**——
 * 本地 CPU 并发跑多个模型会卡死，这是踩过的坑。所以这里只做两件事：
 *   1. 把三条线的地址/模型/是否可用**探测清楚**（探不通就说探不通，不猜）
 *   2. 由调用方显式选一条（`CVS_AI_LINE`），选不到就退回 auto 的默认判据
 *
 * 三条线（S4-7 按汤元生态源码核对后修正）：
 *   local    本机模型（Ollama 11434 / LM Studio 1234），免密钥、不联网
 *   tangyuan 汤元：**两个端口各司其职**
 *              · 5053 = Ruflo 常驻角色网关（只有 /health、/status，**没有** chat、没有注册接口）
 *              · 5000 = 汤元 V8 后端（OpenAI 兼容 /v1/chat/completions、编排链 /api/chain/ruflo、信箱 /api/agent/inbox）
 *            所以"能用汤元推理"看的是 5000；"汤元三个角色在不在岗"看的是 5053。
 *   cloud    外部云端（预留，未配置就永远不发起请求）
 */
const fs = require('fs');
const http = require('http');
const https = require('https');

const DEFAULTS = {
  local: { base: 'http://127.0.0.1:11434/v1', model: 'qwen2.5' },
  tangyuan: {
    hub: 'http://127.0.0.1:5000',
    gateway: 'http://127.0.0.1:5053',
    model: '__auto__',
    chatPath: '/v1/chat/completions',
    keyFile: '',   // 密钥只从环境变量 CVS_TY_KEY_FILE 读，源码里不放任何私密路径
  },
  cloud: { base: '', model: '' },
};

const env = process.env;

function trim(s) { return String(s || '').replace(/\/+$/, ''); }

/** 汤元入口（V8 后端 5000）：OpenAI 兼容 / 编排链 / 信箱都在这里 */
function hubOf() {
  return trim(env.CVS_TY_BASE || env.CVS_TY_HUB || DEFAULTS.tangyuan.hub);
}

/** 汤元 Ruflo 角色网关（5053）：只有 /health 与 /status，用来判断三个角色在不在岗 */
function gatewayOf() {
  return trim(env.CVS_TY_GATEWAY || DEFAULTS.tangyuan.gateway);
}

function baseOf(id) {
  if (id === 'local') return trim(env.CVS_AI_LOCAL_URL || DEFAULTS.local.base);
  if (id === 'tangyuan') return hubOf();
  if (id === 'cloud') return trim(env.CVS_CLOUD_BASE_URL || '');
  return '';
}

function modelOf(id) {
  if (id === 'local') return env.CVS_AI_LOCAL_MODEL || DEFAULTS.local.model;
  if (id === 'tangyuan') return env.CVS_TY_MODEL || DEFAULTS.tangyuan.model;
  if (id === 'cloud') return env.CVS_CLOUD_MODEL || '';
  return '';
}

/**
 * 汤元 API Key：优先环境变量；否则读汤元自己的 config/api_keys.json（与 Ruflo CLI 同一份来源）。
 * 只读、不打印、不回传到前端（返回里只给 hasKey 布尔）。
 */
let keyCache = { at: 0, key: '', file: '' };
function keyOf(id) {
  if (id !== 'tangyuan') return '';
  if (env.CVS_TY_API_KEY) return env.CVS_TY_API_KEY;
  if (env.CVS_TY_NO_KEY === '1') return '';
  const file = env.CVS_TY_KEY_FILE || DEFAULTS.tangyuan.keyFile;
  // 缓存按"文件路径"隔离：换了 key 文件就必须重读，不能拿上一份的 key 冒充
  if (keyCache.key && keyCache.file === file && Date.now() - keyCache.at < 60000) return keyCache.key;
  let key = '';
  try {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(store) ? store : (store.keys || []);
    const first = list[0];
    key = typeof first === 'string' ? first : (first && first.key) || '';
  } catch (_) { key = ''; }
  keyCache = { at: Date.now(), key, file };
  return key;
}

/** 极简 HTTP JSON 请求：自带超时，失败一律结构化返回，绝不抛给上层 */
function httpJson(url, opts = {}) {
  const { method = 'GET', body = null, headers = {}, timeoutMs = 1500 } = opts;
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, status: 0, ms: 0, error: 'BAD_URL: ' + e.message }); }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = lib.request(u, {
      method,
      headers: Object.assign(
        payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
        headers
      ),
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        if (text) { try { json = JSON.parse(text); } catch (_) {} }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, ms: Date.now() - t0, json, text: text.slice(0, 2000) });
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('TIMEOUT')); });
    req.on('error', (e) => resolve({ ok: false, status: 0, ms: Date.now() - t0, error: e.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

/** 汤元三角色在岗情况（5053 /status）。探不到就如实返回 null，不编。 */
async function roles(timeoutMs = 900) {
  const g = gatewayOf();
  if (!g) return null;
  const r = await httpJson(g + '/status', { timeoutMs });
  if (!r.ok || !r.json || !r.json.roles) return null;
  const out = {};
  for (const [name, st] of Object.entries(r.json.roles)) {
    out[name] = {
      status: st.status || '',
      model: st.model || '',
      handled: st.handled || 0,
      lastError: st.last_error || '',
      lastPoll: st.last_poll || '',
    };
  }
  return out;
}

/** 探一条线：只回报"哪个探测点通了"，不推断能力 */
async function probe(id, timeoutMs = 1200) {
  if (id === 'tangyuan') return probeTangyuan(timeoutMs);
  const base = baseOf(id);
  if (!base) return { id, base: '', configured: false, reachable: false, tried: [], note: '未配置地址' };
  const r = await httpJson(base + '/models', { timeoutMs });
  const tried = [{ path: '/models', status: r.status, ok: r.ok, ms: r.ms, error: r.error || '' }];
  return {
    id, base, configured: true, reachable: r.ok, hit: r.ok ? '/models' : undefined,
    status: r.status, ms: r.ms, tried,
    note: r.ok ? '' : (r.error || `探测点不通（状态 ${r.status || 0}）`),
  };
}

/**
 * 汤元专用探测：5000（入口）+ 5053（角色网关）分别探，不混为一谈。
 * reachable 的判据 = 5000 通（只有 5000 能真正出推理结果）。
 */
async function probeTangyuan(timeoutMs = 1200) {
  const hub = hubOf();
  const gateway = gatewayOf();
  const tried = [];

  const ver = hub ? await httpJson(hub + '/v1/version', { timeoutMs }) : { ok: false, status: 0, error: '未配置' };
  tried.push({ path: 'hub /v1/version', status: ver.status, ok: ver.ok, ms: ver.ms, error: ver.error || '' });

  const chain = hub ? await httpJson(hub + '/api/chain/ruflo/status', { timeoutMs }) : { ok: false, status: 0 };
  tried.push({ path: 'hub /api/chain/ruflo/status', status: chain.status, ok: chain.ok, ms: chain.ms, error: chain.error || '' });

  const gw = gateway ? await httpJson(gateway + '/health', { timeoutMs }) : { ok: false, status: 0, error: '未配置' };
  tried.push({ path: 'gateway /health', status: gw.status, ok: gw.ok, ms: gw.ms, error: gw.error || '' });

  const hubUp = !!(ver.ok || chain.ok);
  const gatewayUp = !!gw.ok;
  const hasKey = !!keyOf('tangyuan');

  let note = '';
  if (!hubUp && !gatewayUp) note = `本地网关不通：先把本地模型网关起来（OpenAI 兼容 /v1 根路径）`;
  else if (!hubUp) note = '角色网关在，但推理入口不通：先起本地网关';
  else if (!gatewayUp) note = '推理入口在，角色网关没起：单模型对话正常；要用三角色（策划/复核/执行）再起角色网关';

  return {
    id: 'tangyuan',
    base: hub,
    hub, gateway,
    configured: !!(hub || gateway),
    reachable: hubUp,
    hubUp,
    gatewayUp,
    hasKey,
    chain: chain.ok && chain.json ? {
      gatewayUp: !!chain.json.gateway_up,
      channels: chain.json.channels || [],
      reviewMaxRounds: chain.json.review_max_rounds,
      defaultModel: chain.json.default_model,
    } : null,
    version: ver.ok && ver.json ? ver.json.api_version || '' : '',
    tried,
    note,
  };
}

/** 是否算"配过"：只认显式证据，不认默认值 */
function configured(id) {
  if (id === 'local') return !!baseOf('local');
  if (id === 'tangyuan') return !!(env.CVS_TY_BASE || env.CVS_TY_HUB || env.CVS_TY_ENABLE === '1');
  if (id === 'cloud') return !!(env.CVS_CLOUD_BASE_URL && (env.CVS_CLOUD_API_KEY || env.CVS_CLOUD_NO_KEY === '1'));
  return false;
}

function activeLine() {
  const l = (env.CVS_AI_LINE || 'auto').toLowerCase();
  return ['local', 'tangyuan', 'cloud', 'auto'].includes(l) ? l : 'auto';
}

/**
 * 给 modelroute 用的解析：拿到某条线的 OpenAI 兼容入口。
 * 汤元 → 5000 的 /v1/chat/completions（OpenAI 兼容，Bearer 用汤元的 key）。
 * 注意：5053 只是个角色网关，**不能**当 chat 入口，这里不会返回 5053。
 */
function resolve(id) {
  if (id === 'tangyuan') {
    const hub = hubOf();
    const chatPath = env.CVS_TY_CHAT_PATH || DEFAULTS.tangyuan.chatPath;
    return {
      id, base: hub, hub, gateway: gatewayOf(), path: chatPath,
      url: hub ? hub + chatPath : '',
      model: modelOf(id),
      apiKey: keyOf('tangyuan'),
      hasKey: !!keyOf('tangyuan'),
      configured: configured(id),
    };
  }
  const base = baseOf(id);
  return {
    id, base, path: '/chat/completions',
    url: base ? base + '/chat/completions' : '',
    model: modelOf(id),
    apiKey: id === 'cloud' ? (env.CVS_CLOUD_API_KEY || '') : '',
    configured: configured(id),
  };
}

async function status(timeoutMs = 700) {
  const out = [];
  for (const id of ['local', 'tangyuan', 'cloud']) {
    // 汤元要连探三处（5000 版本 / 5000 编排状态 / 5053 健康），给它更宽的窗口；
    // 其余线路一个探测点就够，保持短超时，界面才能"立刻见结果"。
    const p = await probe(id, id === 'tangyuan' ? Math.max(timeoutMs, 2500) : timeoutMs);
    const label = id === 'local' ? '本机模型'
      : id === 'tangyuan' ? '本地网关（多模型入口）'
        : '外部云端（预留）';
    out.push(Object.assign({}, p, {
      label,
      model: modelOf(id),
      configured: configured(id),
    }));
  }
  return { active: activeLine(), lines: out };
}

module.exports = {
  httpJson, probe, probeTangyuan, configured, activeLine, resolve, status,
  roles, baseOf, hubOf, gatewayOf, modelOf, keyOf, DEFAULTS,
};
