'use strict';
/**
 * keepalive.js — 汤元「保活」(S5-4)
 *
 * 现实问题：codevision 原来只在"用到的那一刻"去探汤元。换了场景（笔记本换网、汤元重启、
 * 5053 掉线、Ollama 被别的程序挤掉）就会在用户点按钮时突然失败，第一次用的人只会觉得"这破工具坏了"。
 *
 * 保活要做的是三件很朴素的事：
 *   1. **心跳**：后台每 N 秒轻探一次（只看 5000 的 /v1/version，不发业务请求、不推理）
 *   2. **记住状态与趋势**：上次什么时候通、连续失败几次、平均延迟
 *   3. **自动兜底**：心跳判定汤元断了、而本机模型在跑 → 把"实际生效线路"降级到 local，
 *      并把降级原因摊开写清楚（不偷偷换，也不装没事）。汤元恢复后自动切回。
 *
 * 一条硬规矩：**心跳只探测，不写盘、不改用户配置**。用户的显式选线（CVS_AI_LINE）不会被改写，
 * 这里只给 modelroute 一个"现在实际该走哪条"的建议值（effective），显式指定优先。
 */
const { httpJson, hubOf, probeTangyuan } = require('../integrations/lines');

const DEFAULT_INTERVAL = 20000;

class Keepalive {
  constructor(opts = {}) {
    this.intervalMs = Number(opts.intervalMs || process.env.CVS_KEEPALIVE_MS || DEFAULT_INTERVAL);
    this.enabled = String(process.env.CVS_KEEPALIVE || '1') !== '0';
    this.timer = null;
    this.state = {
      enabled: this.enabled,
      intervalMs: this.intervalMs,
      checkedAt: null,
      ok: null,             // 上次判定：汤元是否可用
      hubUp: false,
      gatewayUp: false,
      localUp: false,
      cloudConfigured: false,
      latencyMs: 0,
      fails: 0,             // 连续失败次数
      failovers: 0,         // 累计降级次数
      effective: 'tangyuan',// 现在实际建议走哪条线
      reason: '还没开始探测',
      since: null,          // 当前状态从什么时候开始
    };
  }

  start() {
    if (this.timer || !this.enabled) return this.state;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    return this.state;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.state.enabled = false;
    return this.state;
  }

  /** 一次心跳：汤元只探 /v1/version（最轻），本机探 /models；云端只看配置不发请求 */
  async tick() {
    const hub = hubOf();
    const t0 = Date.now();
    let hubUp = false;
    let gatewayUp = false;
    let latency = 0;
    try {
      const v = await httpJson(hub + '/v1/version', { timeoutMs: 1200 });
      hubUp = v.ok;
      latency = v.ms || (Date.now() - t0);
      if (hubUp) {
        const p = await probeTangyuan(1200);
        gatewayUp = !!p.gatewayUp;
      }
    } catch (_) { hubUp = false; }

    let localUp = false;
    try {
      const l = await httpJson((process.env.CVS_AI_LOCAL_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '') + '/models', { timeoutMs: 700 });
      localUp = l.ok;
    } catch (_) { localUp = false; }

    const cloudConfigured = !!(process.env.CVS_CLOUD_BASE_URL && (process.env.CVS_CLOUD_API_KEY || process.env.CVS_CLOUD_NO_KEY === '1'));

    const prev = this.state.ok;
    const now = hubUp;
    let effective = this.state.effective;
    let reason = this.state.reason;

    if (hubUp) {
      effective = 'tangyuan';
      reason = '本地网关心跳正常' + (gatewayUp ? '，角色网关在岗' : '（角色网关未起，三角色不可用）');
      this.state.fails = 0;
    } else {
      this.state.fails += 1;
      if (localUp) {
        effective = 'local';
        reason = `本地网关无响应（连续 ${this.state.fails} 次）→ 已降级到本机模型兜底`;
      } else if (cloudConfigured) {
        effective = 'cloud';
        reason = `本地网关无响应，本机模型也没在跑 → 降级到云端（如已配）`;
      } else {
        effective = 'none';
        reason = `本地网关无响应，本机模型没在跑，云端也没配 —— 此时不会偷偷发请求：先起本地网关或本机模型`;
      }
    }
    if (prev !== now) {
      this.state.since = new Date().toISOString();
      if (prev === true && now === false) this.state.failovers += 1;
    }
    Object.assign(this.state, {
      checkedAt: new Date().toISOString(), ok: now, hubUp, gatewayUp, localUp, cloudConfigured,
      latencyMs: latency, effective, reason,
    });
    return this.state;
  }

  /** 给 modelroute 的建议值（不覆盖用户显式选线） */
  effective() {
    if (!this.enabled || this.state.ok === null) return null;  // 还没心跳过就不插手
    return { line: this.state.effective, reason: this.state.reason };
  }

  setEnabled(on) {
    this.enabled = !!on;
    this.state.enabled = this.enabled;
    if (this.enabled) this.start(); else this.stop();
    return this.state;
  }

  setInterval_(ms) {
    const v = Math.max(5000, Math.min(300000, Number(ms) || DEFAULT_INTERVAL));
    this.intervalMs = v;
    this.state.intervalMs = v;
    if (this.timer) { clearInterval(this.timer); this.timer = null; this.start(); }
    return this.state;
  }
}

const singleton = new Keepalive();

function registerKeepalive(router, ctx) {
  const { send } = require('../http');
  const ka = ctx.keepalive || singleton;
  ctx.keepalive = ka;
  ka.start();

  router.get('/api/integrations/keepalive', async ({ res }) => {
    send(res, 200, { ok: true, state: ka.state });
  });

  router.post('/api/integrations/keepalive/tick', async ({ res }) => {
    send(res, 200, { ok: true, state: await ka.tick() });
  });

  router.post('/api/integrations/keepalive', async ({ res, body }) => {
    const b = body || {};
    let st = ka.state;
    if (typeof b.enabled === 'boolean') st = ka.setEnabled(b.enabled);
    if (b.intervalMs) st = ka.setInterval_(b.intervalMs);
    send(res, 200, { ok: true, state: st });
  });
}

module.exports = { registerKeepalive, Keepalive, keepalive: singleton };
