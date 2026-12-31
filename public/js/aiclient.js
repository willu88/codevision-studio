// ============================================================
//  AIClient — 大模型 API 客户端（浏览器直连 / 经服务端代理）
//  支持：OpenAI 兼容 chat/completions、腾讯混元、流式 SSE、超时与重试
//  配置：localStorage(cvs.ai.settings)，也可由服务端 /api/ai/config 覆盖
// ============================================================
(function (global) {
  'use strict';

  const LS = 'cvs.ai.settings.v1';

  // 预置供应商（"汤元"=腾讯混元，端点可按控制台实际地址修改）
  const PROVIDERS = {
    hunyuan: {
      name: '腾讯混元',
      baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
      path: '/chat/completions',
      model: 'hunyuan-turbo',
      auth: 'bearer',
      doc: 'https://cloud.tencent.com/product/hunyuan',
      note: 'OpenAI 兼容模式；密钥在腾讯云控制台创建',
    },
    openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', path: '/chat/completions', model: 'gpt-4o-mini', auth: 'bearer' },
    deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', path: '/chat/completions', model: 'deepseek-chat', auth: 'bearer' },
    qwen: { name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', path: '/chat/completions', model: 'qwen-turbo', auth: 'bearer' },
    moonshot: { name: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', path: '/chat/completions', model: 'moonshot-v1-8k', auth: 'bearer' },
    ollama: { name: 'Ollama(本地)', baseUrl: 'http://127.0.0.1:11434/v1', path: '/chat/completions', model: 'qwen2.5', auth: 'none' },
    proxy: { name: 'CVS 服务端代理', baseUrl: '', path: '/api/ai/chat', model: '', auth: 'none', note: '密钥放服务端，浏览器不接触密钥（推荐）' },
    custom: { name: '自定义(OpenAI兼容)', baseUrl: '', path: '/chat/completions', model: '', auth: 'bearer' },
  };

  const DEFAULTS = {
    provider: 'hunyuan',
    baseUrl: PROVIDERS.hunyuan.baseUrl,
    path: PROVIDERS.hunyuan.path,
    model: PROVIDERS.hunyuan.model,
    apiKey: '',
    auth: 'bearer',
    temperature: 0.3,
    maxTokens: 2048,
    timeout: 60000,
    stream: true,
    proxyFirst: true,     // 优先走服务端代理（密钥不落浏览器）
    system: '你是 CodeVision Studio 内置的开发助手。回答简洁、可操作，给代码时给可直接替换的片段，指出文件与行号。',
  };

  function load() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(LS) || 'null'); } catch (_) {}
    return Object.assign({}, DEFAULTS, s || {});
  }
  function save(patch) {
    const s = Object.assign(load(), patch || {});
    try { localStorage.setItem(LS, JSON.stringify(s)); } catch (_) {}
    return s;
  }
  function useProvider(id) {
    const p = PROVIDERS[id];
    if (!p) return load();
    return save({ provider: id, baseUrl: p.baseUrl, path: p.path, model: p.model, auth: p.auth });
  }

  class AIClient {
    constructor(opts = {}) {
      this.opts = Object.assign(load(), opts);
      this.onLog = opts.onLog || (() => {});
      this.abort = null;
    }
    get ready() { return !!(this.opts.apiKey || this.opts.provider === 'proxy' || this.opts.provider === 'ollama' || this.opts.proxyFirst); }
    cfg() { return this.opts; }
    setCfg(p) { this.opts = save(p); }

    /** 聊天。onDelta(deltaText, fullText) 流式回调；返回最终文本 */
    async chat(messages, o = {}) {
      const cfg = this.opts;
      const stream = o.stream !== undefined ? o.stream : cfg.stream;
      const body = {
        model: o.model || cfg.model,
        messages: (o.system === null ? [] : [{ role: 'system', content: o.system || cfg.system }]).concat(messages),
        temperature: o.temperature !== undefined ? o.temperature : cfg.temperature,
        max_tokens: o.maxTokens || cfg.maxTokens,
        stream: !!stream,
      };
      // 优先代理（密钥在服务端）
      if (cfg.proxyFirst && cfg.provider !== 'ollama') {
        try { return await this._proxy(body, o); }
        catch (e) { this.onLog('warn', '代理调用失败，回退直连：' + e.message); }
      }
      if (!cfg.baseUrl) throw new Error('未配置 API 地址，请在「AI 设置」中选择供应商或填写地址');
      const url = cfg.baseUrl.replace(/\/+$/, '') + (cfg.path || '/chat/completions');
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.auth === 'bearer' && cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
      if (cfg.auth === 'custom' && cfg.apiKey) headers['X-API-Key'] = cfg.apiKey;
      return stream ? this._stream(url, headers, body, o) : this._once(url, headers, body, o);
    }

    async _proxy(body, o) {
      const r = await fetch('/api/ai/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, _cvsProvider: this.opts.provider }),
      });
      if (!r.ok) throw new Error('代理 ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 300));
      if (o.onDelta) {
        const txt = await r.text();
        o.onDelta(txt, txt);
        return txt;
      }
      return r.text();
    }

    async _once(url, headers, body, o) {
      const ctl = new AbortController(); this.abort = ctl;
      const t = setTimeout(() => ctl.abort(), this.opts.timeout || 60000);
      try {
        const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal });
        if (!r.ok) throw new Error(r.status + ' ' + (await r.text().catch(() => '')).slice(0, 300));
        const j = await r.json();
        const txt = (j.choices && j.choices[0] && (j.choices[0].message?.content ?? j.choices[0].text)) || '';
        o.onDone && o.onDone(txt, j);
        return txt;
      } finally { clearTimeout(t); this.abort = null; }
    }

    async _stream(url, headers, body, o) {
      const ctl = new AbortController(); this.abort = ctl;
      const t = setTimeout(() => ctl.abort(), this.opts.timeout || 60000);
      try {
        const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal });
        if (!r.ok || !r.body) throw new Error(r.status + ' ' + (await r.text().catch(() => '')).slice(0, 300));
        const rd = r.body.getReader(); const dec = new TextDecoder();
        let full = '', buf = '';
        while (true) {
          const { done, value } = await rd.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/); buf = lines.pop() || '';
          for (const ln of lines) {
            const s = ln.trim();
            if (!s.startsWith('data:')) continue;
            const d = s.slice(5).trim();
            if (d === '[DONE]') continue;
            try {
              const j = JSON.parse(d);
              const delta = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.text ?? '';
              if (delta) { full += delta; o.onDelta && o.onDelta(delta, full); }
            } catch (_) { /* 忽略心跳/非 JSON */ }
          }
        }
        o.onDone && o.onDone(full, null);
        return full;
      } finally { clearTimeout(t); this.abort = null; }
    }

    stop() { if (this.abort) this.abort.abort(); }

    // ---------- 预置能力 ----------
    /** 日志诊断：把日志摘要交给模型 */
    async analyzeLogs(digest, extra) {
      const msgs = [{
        role: 'user',
        content: `下面是开发工具的日志摘要（JSON）。请：1) 按严重程度归纳根因；2) 给出定位步骤（文件/行号优先）；3) 给出可直接替换的修复代码。\n\n${JSON.stringify(digest, null, 2)}${extra ? '\n\n补充：' + extra : ''}`,
      }];
      return this.chat(msgs, { temperature: 0.2, system: '你是资深前端/Node 调试专家，擅长从浏览器与服务端日志定位问题。回答用中文，结构化、可执行。' });
    }
    /** 代码审查：文件 + 问题列表 */
    async reviewCode(path, code, issues) {
      const msgs = [{
        role: 'user',
        content: `审查文件 ${path}。\n\n静态检查问题：\n${JSON.stringify(issues || [], null, 2).slice(0, 4000)}\n\n代码：\n\`\`\`\n${String(code || '').slice(0, 12000)}\n\`\`\`\n\n请给出：BUG 风险、修复补丁（diff 或完整片段）、性能与可维护性建议。`,
      }];
      return this.chat(msgs, { temperature: 0.2 });
    }
    /** 自然语言 → 画布操作指令（JSON） */
    async nlToCanvas(text, docSummary) {
      const sys = '你是 UI 布局助手。只输出 JSON 数组，元素为 {"op":"add|update|delete|connect","type":"rect|text|html|image|frame","id?":"","x?":0,"y?":0,"w?":0,"h?":0,"label?":"","code?":"","from?":"","to?":""}，不要任何解释文字。坐标以 px 为单位，画布左上为原点。';
      return this.chat([{ role: 'user', content: `当前画布：${JSON.stringify(docSummary || {}).slice(0, 2000)}\n\n需求：${text}` }], { system: sys, temperature: 0.1, stream: false });
    }
  }

  global.CVS = global.CVS || {};
  global.CVS.AIClient = AIClient;
  global.CVS.AI_PROVIDERS = PROVIDERS;
  global.CVS.aiLoad = load;
  global.CVS.aiSave = save;
  global.CVS.aiUseProvider = useProvider;
})(window);
