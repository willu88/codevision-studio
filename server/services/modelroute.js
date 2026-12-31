'use strict';
/**
 * modelroute.js — 模型「线路」选择（S4-3 / S4-5）
 *
 * 目的不是"多模型并发"，恰恰相反：**一次只走一条线、只驻留一个模型**。
 * 规矩来自踩过的坑：本地 CPU 上并发多模型 = 卡死；小模型扛大改 = 输出截断。
 *
 * 三条线（由 integrations/lines.js 统一描述与探测）：
 *   local    本机模型（Ollama / LM Studio），免密钥、不联网
 *   tangyuan 本地汤元入口（默认 5000：OpenAI 兼容 / 编排链 / 信箱），5053 只是角色网关
 *   cloud    外部云端（预留位，未配置永不发请求）
 *
 * 选择顺序（全部显式、可解释）：
 *   1. `CVS_AI_LINE=tangyuan|local|cloud` 或调用方显式传 line → 就用它（不通就报 none，不偷偷改道）
 *   2. auto：显式本机 provider → local；小任务且 `CVS_AI_LOCAL_FIRST=1` → local；
 *            汤元配过且其他都没配 → tangyuan；其余 → cloud
 * 每次返回 reason + line，便于在工具输出与界面上说清"为什么走这条路"。
 */
const fs = require('fs');
const path = require('path');
const { PROVIDERS, loadConf } = require('../routes/aiconf');
const lines = require('../integrations/lines');
const { keepalive } = require('../integrations/keepalive');

const LOCAL = new Set(['ollama', 'lmstudio']);
const SMALL_BYTES = 120 * 1024;

function readFileConf() {
  const env = process.env;
  for (const d of [env.CVS_CONFIG_DIR, path.join(__dirname, '..', '..'), process.cwd()].filter(Boolean)) {
    try { return JSON.parse(fs.readFileSync(path.join(d, 'cvs.ai.json'), 'utf8')); } catch (_) {}
  }
  return {};
}

/** 是否真的配过（loadConf 对每个 provider 都有默认 baseUrl，不能用它判断） */
function configured() {
  const env = process.env;
  const file = readFileConf();
  const provider = env.CVS_AI_PROVIDER || file.provider || 'hunyuan';
  const hasKey = !!(env.CVS_AI_API_KEY || env.HUNYUAN_API_KEY || env.DOUBAO_API_KEY || env.DASHSCOPE_API_KEY || file.apiKey);
  const hasBase = !!(env.CVS_AI_BASE_URL || file.baseUrl);
  return { provider, hasKey, hasBase, local: LOCAL.has(provider), ready: hasBase || hasKey || LOCAL.has(provider) };
}

function describe() {
  const c = configured();
  return {
    ready: c.ready, provider: c.provider, localProvider: c.local,
    localAvailable: c.local && c.ready,
    activeLine: lines.activeLine(),
    linesConfigured: {
      local: lines.configured('local'),
      tangyuan: lines.configured('tangyuan'),
      cloud: lines.configured('cloud'),
    },
    note: c.ready ? '' : '未配置模型：cvs.ai.json / CVS_AI_* / 本机 Ollama / 汤元入口 5000',
  };
}

function none(reason, extra) {
  return Object.assign({ mode: 'none', line: 'none', url: '', model: '', apiKey: '', path: '/chat/completions', reason }, extra || {});
}

/**
 * @param {{bytes?:number, kind?:'small'|'rewrite'|'summary', line?:'local'|'tangyuan'|'cloud'|'auto'}} need
 * @returns {{mode:'local'|'cloud'|'none', line:string, url:string, model:string, apiKey:string, path:string, reason:string}}
 */
function pick(need = {}) {
  const conf = loadConf();
  const chatPath = conf.path || '/chat/completions';
  const bytes = Number(need.bytes) || 0;
  const kind = need.kind || 'rewrite';
  const want = String(need.line || lines.activeLine() || 'auto').toLowerCase();

  /* ---------- 1. 显式选线：选哪条就哪条，不通就老实说 ---------- */
  if (want === 'tangyuan') {
    const r = lines.resolve('tangyuan');
    if (!r.base) return none('汤元入口未配置（CVS_TY_BASE，默认 http://127.0.0.1:5000）', { line: 'tangyuan' });
    const ka = keepalive.effective();
    const down = ka && ka.line !== 'tangyuan' && ka.line !== null;
    return {
      mode: 'tangyuan', line: 'tangyuan', url: r.url, model: need.model || r.model,
      apiKey: r.apiKey, path: r.path, hasKey: r.hasKey,
      reason: '走汤元入口 5000 的 OpenAI 兼容口（本机，不直连云厂商；5053 只管三角色在不在岗）'
        + (down ? `｜保活提示：${ka.reason}，要兜底请显式传 line=local` : ''),
    };
  }
  if (want === 'cloud') {
    const r = lines.resolve('cloud');
    if (!r.configured) return none('云端线路未配置（CVS_CLOUD_* / cvs.cloud.json），这是预留位', { line: 'cloud' });
    return { mode: 'cloud', line: 'cloud', url: r.url, model: need.model || r.model, apiKey: r.apiKey, path: r.path, reason: '显式走外部云端接口' };
  }
  if (want === 'local') {
    const r = lines.resolve('local');
    return {
      mode: 'local', line: 'local', url: r.url + (r.base ? '' : ''),
      model: need.model || r.model, apiKey: '', path: chatPath,
      reason: '显式走本机模型：不联网、不花钱',
    };
  }

  /* ---------- 2. auto：按"证据"决定，不猜 ---------- */
  const c = configured();
  const baseUrl = (conf.baseUrl || '').replace(/\/+$/, '');
  const apiPath = chatPath;

  // 保活代理：汤元心跳断了且本机模型在跑 → auto 直接落到本机，别让用户第一次点就失败
  const ka = keepalive.effective();
  if (ka && ka.line === 'local' && process.env.CVS_AI_LINE !== 'tangyuan') {
    return {
      mode: 'local', line: 'local',
      url: (process.env.CVS_AI_LOCAL_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '') + apiPath,
      model: process.env.CVS_AI_LOCAL_MODEL || 'qwen2.5', apiKey: '', path: apiPath,
      reason: '保活自动兜底：' + ka.reason,
    };
  }

  if (!c.ready) {
    if (lines.configured('tangyuan')) {
      const r = lines.resolve('tangyuan');
      return { mode: 'tangyuan', line: 'tangyuan', url: r.url, model: r.model, apiKey: r.apiKey, path: r.path, hasKey: r.hasKey, reason: '只有汤元入口配好了：走 5000 的 OpenAI 兼容口' };
    }
    return none('未配置任何模型');
  }

  const local = c.local || process.env.CVS_AI_LOCAL === '1';
  if (local) {
    return {
      mode: 'local', line: 'local', url: baseUrl + apiPath, model: conf.model || PROVIDERS.ollama.model,
      apiKey: conf.apiKey || '', path: apiPath,
      reason: `本机模型（${c.provider}）：不联网、不花钱，适合小步改`,
    };
  }
  if (kind !== 'rewrite' && bytes <= SMALL_BYTES && process.env.CVS_AI_LOCAL_FIRST === '1') {
    return {
      mode: 'local', line: 'local', url: (process.env.CVS_AI_LOCAL_URL || 'http://127.0.0.1:11434/v1') + apiPath,
      model: process.env.CVS_AI_LOCAL_MODEL || 'qwen2.5', apiKey: '', path: apiPath,
      reason: '小任务且开了 CVS_AI_LOCAL_FIRST：先用本机模型，失败再走云端',
    };
  }
  return {
    mode: 'cloud', line: 'cloud', url: baseUrl + apiPath, model: conf.model || '', apiKey: conf.apiKey || '', path: apiPath,
    reason: `云端模型（${c.provider}）：能力更强，适合整文件改写`,
  };
}

module.exports = { pick, describe, configured, LOCAL };
