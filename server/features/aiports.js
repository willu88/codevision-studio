'use strict';
/**
 * aiports.js — 「标准模型接入端口」
 *
 * 为什么要把汤元那一层抽象掉（Owner 定的方向）：
 *   汤元只是**这台机器**上的一个 OpenAI 兼容网关。换一台电脑，本机可能是 Ollama / LM Studio /
 *   vLLM / llama.cpp，也可能是云端（豆包方舟 / 通义 / DeepSeek / 混元）。工具不该写死某一个品牌，
 *   应当只认一件事：**OpenAI 兼容的 /v1**（对话 POST、清单 GET）。这样换机不用改代码，
 *   并且能"自动寻的"——扫一遍本机常见端口，哪个活着、有几个模型，就用哪个。
 *
 * 两条协议（都收敛到同一个形状）：
 *   · openai  : GET {base}/v1/models         → {data:[{id}]}     ；POST {base}/v1/chat/completions
 *   · ollama  : GET {base}/api/tags          → {models:[{name}]} ；POST {base}/v1/chat/completions（Ollama 自带兼容层）
 *
 * 一条铁律：只报实测。探测不到就说探测不到，绝不因为"配置里有"就宣称可用。
 */
const lines = require('../integrations/lines');
const { loadConf } = require('../routes/aiconf');

/** 本机候选端口（换机自动寻的的搜索范围）。选这几个是因为它们是本机跑大模型最常见的默认监听口。 */
const LOCAL_CANDIDATES = [
  { id: 'tangyuan', name: '本地网关', base: 'http://127.0.0.1:5000', models: '/v1/models', chat: '/v1/chat/completions', note: '汤元 V8（后面挂千问/元宝/DS 等本机权重）' },
  { id: 'ollama', name: 'Ollama', base: 'http://127.0.0.1:11434', models: '/api/tags', chat: '/v1/chat/completions', note: 'Ollama：原生清单接口 + 自带 OpenAI 兼容层' },
  { id: 'lmstudio', name: 'LM Studio', base: 'http://127.0.0.1:1234', models: '/v1/models', chat: '/v1/chat/completions', note: 'LM Studio 本地服务' },
  { id: 'vllm', name: 'vLLM', base: 'http://127.0.0.1:8000', models: '/v1/models', chat: '/v1/chat/completions', note: 'vLLM OpenAI Server' },
  { id: 'llamacpp', name: 'llama.cpp', base: 'http://127.0.0.1:8080', models: '/v1/models', chat: '/v1/chat/completions', note: 'llama-server' },
  { id: 'xinference', name: 'Xinference', base: 'http://127.0.0.1:9997', models: '/v1/models', chat: '/v1/chat/completions', note: 'Xinference' },
  { id: 'oneapi', name: 'OneAPI/NewAPI', base: 'http://127.0.0.1:3000', models: '/v1/models', chat: '/v1/chat/completions', note: '本机中转站（多上游聚合）' },
];

/** 云端：只有"已经配了 key"才去探，否则不算可用——不替用户往外发请求 */
const CLOUD_CANDIDATES = [
  { id: 'doubao', name: '豆包·火山方舟', base: 'https://ark.cn-beijing.volces.com/api/v3', models: '/models', chat: '/chat/completions' },
  { id: 'qwen', name: '通义千问（兼容模式）', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: '/models', chat: '/chat/completions' },
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', models: '/models', chat: '/chat/completions' },
  { id: 'hunyuan', name: '腾讯混元', base: 'https://api.hunyuan.cloud.tencent.com/v1', models: '/models', chat: '/chat/completions' },
  { id: 'moonshot', name: 'Moonshot', base: 'https://api.moonshot.cn/v1', models: '/models', chat: '/chat/completions' },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', models: '/models', chat: '/chat/completions' },
];

const baseOf = (u) => String(u || '').replace(/\/+$/, '');

/** 把两种清单接口的返回统一成 ['model-id', …] */
function pickModels(json) {
  if (!json) return [];
  const raw = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
  return raw.map((m) => (typeof m === 'string' ? m : (m.id || m.name || m.model || ''))).filter(Boolean);
}

/** 探一个端口的清单：不试对话（对话要几秒到几十秒，扫描阶段不能这么干） */
async function probePort(p, opt = {}) {
  const base = baseOf(p.base);
  const modelsPath = p.models || '/v1/models';
  // 汤元 5000 的 /v1/models 要 Bearer——key 不在配置里，而在它自己的 api_keys.json。
  // 这里按 id 兜底取一次，否则自动寻的会把它判成"没起"（实测：不带 key 就是 401）。
  let key = p.apiKey || '';
  if (!key && p.id === 'tangyuan') { try { key = lines.keyOf('tangyuan') || ''; } catch (_) { key = ''; } }
  const t0 = Date.now();
  const r = await lines.httpJson(base + modelsPath, {
    headers: key ? { Authorization: 'Bearer ' + key } : {},
    timeoutMs: opt.timeoutMs || 1500,
  });
  const ms = Date.now() - t0;
  const models = r.ok ? pickModels(r.json) : [];
  return {
    id: p.id, name: p.name || p.id, base,
    protocol: modelsPath.startsWith('/api/') ? 'ollama' : 'openai',
    chatPath: p.chat || '/v1/chat/completions',
    hasList: !!r.ok, reachable: !!(r.ok && models.length > 0),
    ms, status: r.status || 0,
    count: models.length, models, note: p.note || '',
    error: r.ok ? '' : (r.error || ('状态 ' + (r.status || 0))),
  };
}

/** 扫描：本机候选 + （只在你真的配了对应云端 key 时）云端，全部并行（串行 7×1.5s 面板等不起） */
async function detect(opt = {}) {
  const conf = loadConf();
  const key = conf.apiKey || '';
  const provider = conf.provider || '';
  const t0 = Date.now();
  const local = await Promise.all(LOCAL_CANDIDATES.map((p) => probePort(p, opt).catch((e) => ({
    id: p.id, name: p.name, base: baseOf(p.base), hasList: false, reachable: false, count: 0, models: [], error: e.message,
  }))));
  // 云端不拿"本机网关的 key"去试探别人的服务器：只有当配置的 provider 就是某家云端、且配了 key 时，才连那一家。
  // 其余云端一律标 needKey（零请求）。
  const cloudIds = CLOUD_CANDIDATES.filter((c) => c.id === provider && key).map((c) => c.id);
  const clouds = await Promise.all(CLOUD_CANDIDATES.map((c) => {
    if (!cloudIds.includes(c.id)) {
      return { id: c.id, name: c.name, base: baseOf(c.base), hasList: false, reachable: false, count: 0, models: [], needKey: true,
        error: '没配 key：云端只在你填了 key（并把线路切到它）之后才连，避免拿本机 key 去打别家服务器' };
    }
    return probePort(Object.assign({}, c, { apiKey: key }), opt).catch((e) => ({ id: c.id, name: c.name, base: baseOf(c.base), hasList: false, count: 0, models: [], error: e.message }));
  }));
  const list = local.concat(clouds);
  const order = (id) => { const i = LOCAL_CANDIDATES.findIndex((x) => x.id === id); return i < 0 ? 99 + CLOUD_CANDIDATES.findIndex((x) => x.id === id) : i; };
  const up = list.filter((x) => x.hasList && x.count > 0).sort((a, b) => order(a.id) - order(b.id));
  return {
    ok: true, ms: Date.now() - t0, scanned: list.filter((x) => !x.needKey).length,
    up: up.map((x) => x.id), ports: list, best: up[0] || null,
    note: up.length ? `扫到 ${up.length} 个可用接入点` : '一个都没扫到：本机没跑模型服务，或换了端口（可用下方"自定义"手填 /v1 根地址）',
  };
}

/** 模型大小（7b / 3b / 1.5b）——用来在同类里"选大的"，不猜别的 */
function sizeOf(id) {
  const m = String(id || '').match(/(\d+(?:\.\d+)?)\s*b(?![a-z])/i);
  return m ? parseFloat(m[1]) : 0;
}

/**
 * 选模型（三档，顺序有意义）：
 *   1) favorites 里第一个"这个端点真的有"的 —— 收藏就是干这个用的（以前存了却从不读，等于摆设）
 *   2) 沿用已存的默认（用户上次选的）
 *   3) 同类里挑参数最大的（coder 优先，否则全量里挑）：实测 7B 能干活、0.5B 只能收尾
 */
function pickModel(models, prefer, favorites) {
  if (!models || !models.length) return '';
  const fav = (Array.isArray(favorites) ? favorites : []).filter((m) => models.includes(m));
  if (fav.length) return fav[0];
  if (prefer && models.includes(prefer)) return prefer;
  const coding = models.filter((m) => /coder|code/i.test(m));
  const pool = coding.length ? coding : models;
  return pool.slice().sort((a, b) => sizeOf(b) - sizeOf(a))[0];
}

/**
 * 解析"这台机器上现在该用哪个接入点"：
 *   1) 配置里的端点活着 → 用它（尊重人工选择）
 *   2) 配置缺失/端点已死 → 自动扫，选第一个活着的（换机自动寻的）
 * source: 'config' | 'auto' | 'none'
 */
async function resolve(opt = {}) {
  const conf = loadConf();
  const base = baseOf(conf.baseUrl);
  if (base) {
    const known = LOCAL_CANDIDATES.find((p) => baseOf(p.base) === base) || CLOUD_CANDIDATES.find((p) => baseOf(p.base) === base);
    const spec = known
      ? Object.assign({}, known, { apiKey: conf.apiKey })
      : { id: 'custom', name: '自定义', base, models: '/v1/models', chat: '/v1/chat/completions', apiKey: conf.apiKey };
    const pr = await probePort(spec, opt);
    if (pr.hasList && pr.count > 0) {
      return Object.assign({}, conf, {
        baseUrl: base, path: pr.chatPath, source: 'config', portId: spec.id,
        model: pickModel(pr.models, conf.model, conf.favorites) , models: pr.models, probeMs: pr.ms,
      });
    }
  }
  const d = await detect(opt);
  if (!d.best) return Object.assign({}, conf, { source: 'none', models: [] });
  return {
    baseUrl: d.best.base, path: d.best.chatPath, provider: d.best.id,
    apiKey: conf.apiKey || '', model: pickModel(d.best.models, conf.model, conf.favorites),
    models: d.best.models, source: 'auto', portId: d.best.id, probeMs: d.best.ms,
  };
}

module.exports = { LOCAL_CANDIDATES, CLOUD_CANDIDATES, probePort, detect, resolve, pickModel, pickModels };
