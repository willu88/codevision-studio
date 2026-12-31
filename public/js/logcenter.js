// ============================================================
//  LogCenter — 日志监控中枢
//  采集：console / window.onerror / unhandledrejection / WebSocket 推送 / 手动
//  能力：级别与关键字过滤、来源标签、环形缓冲(默认2000条)、统计、导出、桥接 AI
//  依赖：无
// ============================================================
(function (global) {
  'use strict';

  const LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'];
  const RANK = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
  const MAX = 2000;

  function fmtTime(ts) {
    const d = new Date(ts);
    const p = (n, l) => String(n).padStart(l || 2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }
  function safeStr(v) {
    if (v == null) return String(v);
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v, replacer, 2); } catch (_) { return String(v); }
  }
  function replacer(k, v) {
    if (typeof v === 'function') return '[Function]';
    if (typeof v === 'bigint') return v.toString() + 'n';
    if (typeof v === 'object' && v !== null && (v.constructor && !/^(Object|Array|Date|RegExp|Error)$/.test(v.constructor.name))) return `[${v.constructor.name}]`;
    if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
    return v;
  }

  class LogCenter {
    constructor(opts = {}) {
      this.opts = Object.assign({ max: MAX, hookConsole: true, hookError: true }, opts);
      this.logs = [];
      this.seq = 0;
      this.filters = { levels: new Set(['debug', 'info', 'warn', 'error', 'fatal']), source: null, query: '', since: 0 };
      this.listeners = new Set();
      this.stats = { total: 0, byLevel: {}, bySource: {}, dropped: 0 };
      for (const l of LEVELS) this.stats.byLevel[l] = 0;
      if (this.opts.hookConsole) this.hookConsole();
      if (this.opts.hookError) this.hookError();
    }

    // ---------- 写入 ----------
    push(level, msg, meta = {}) {
      const lv = LEVELS.includes(level) ? level : 'info';
      const rec = {
        id: ++this.seq,
        ts: meta.ts || Date.now(),
        level: lv,
        source: meta.source || 'app',
        msg: typeof msg === 'string' ? msg : safeStr(msg),
        args: meta.args || null,
        stack: meta.stack || null,
        tags: meta.tags || [],
        rid: meta.rid || null,      // 请求/会话关联 ID
      };
      this.logs.push(rec);
      this.stats.total++; this.stats.byLevel[lv]++;
      this.stats.bySource[rec.source] = (this.stats.bySource[rec.source] || 0) + 1;
      if (this.logs.length > this.opts.max) { this.logs.splice(0, this.logs.length - this.opts.max); this.stats.dropped++; }
      this.listeners.forEach((fn) => { try { fn(rec); } catch (_) {} });
      return rec;
    }
    debug(m, meta) { return this.push('debug', m, meta); }
    info(m, meta) { return this.push('info', m, meta); }
    warn(m, meta) { return this.push('warn', m, meta); }
    error(m, meta) { return this.push('error', m, meta); }
    fatal(m, meta) { return this.push('fatal', m, meta); }

    // ---------- 查询 ----------
    query_(f = {}) {
      const fl = f.levels || this.filters.levels;
      const q = (f.query !== undefined ? f.query : this.filters.query || '').trim().toLowerCase();
      const src = f.source !== undefined ? f.source : this.filters.source;
      const since = f.since !== undefined ? f.since : (this.filters.since || 0);
      return this.logs.filter((r) =>
        fl.has(r.level) &&
        (!src || r.source === src) &&
        r.ts >= since &&
        (!q || r.msg.toLowerCase().includes(q) || (r.stack || '').toLowerCase().includes(q) || (r.tags || []).join(' ').toLowerCase().includes(q))
      );
    }
    sources() { const s = new Set(); for (const r of this.logs) s.add(r.source); return [...s]; }
    clear() { this.logs = []; this.stats.dropped = 0; this.listeners.forEach((fn) => { try { fn(null); } catch (_) {} }); }
    subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

    // ---------- 导出 ----------
    toText(rows) { return (rows || this.logs).map((r) => `[${fmtTime(r.ts)}] ${r.level.toUpperCase().padEnd(5)} [${r.source}] ${r.msg}${r.stack ? '\n' + r.stack : ''}`).join('\n'); }
    toJSON(rows) { return JSON.stringify(rows || this.logs, null, 2); }
    toCSV(rows) {
      const esc = (s) => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
      const head = ['id', 'time', 'level', 'source', 'msg', 'stack', 'rid'];
      return [head.join(',')].concat((rows || this.logs).map((r) => [r.id, new Date(r.ts).toISOString(), r.level, r.source, esc(r.msg), esc(r.stack), r.rid].join(','))).join('\n');
    }
    /** 生成给 AI 的上下文摘要：只取 error/warn，去重、截断，控制体积 */
    digest(opts = {}) {
      const { limit = 40, maxMsg = 400, window = 0 } = opts;
      const since = window ? Date.now() - window : 0;
      const bad = this.logs.filter((r) => (r.level === 'error' || r.level === 'fatal' || r.level === 'warn') && r.ts >= since);
      const seen = new Set(), out = [];
      for (let i = bad.length - 1; i >= 0 && out.length < limit; i--) {
        const r = bad[i];
        const key = r.level + '|' + r.source + '|' + r.msg.slice(0, 120);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ t: fmtTime(r.ts), level: r.level, source: r.source, msg: r.msg.slice(0, maxMsg), stack: (r.stack || '').split('\n').slice(0, 8).join('\n').slice(0, 1200) });
      }
      return {
        counts: { ...this.stats.byLevel, window: bad.length },
        sources: this.sources(),
        samples: out.reverse(),
      };
    }

    // ---------- 钩子 ----------
    hookConsole() {
      const orig = {};
      for (const lv of ['debug', 'info', 'warn', 'error', 'log']) {
        orig[lv] = console[lv] ? console[lv].bind(console) : () => {};
        console[lv] = (...args) => {
          const level = lv === 'log' || lv === 'debug' ? 'debug' : lv;
          this.push(level, args.map((a) => (typeof a === 'string' ? a : safeStr(a))).join(' '), { source: 'console', args });
          orig[lv](...args);
        };
      }
      this._consoleOrig = orig;
    }
    unhookConsole() {
      if (!this._consoleOrig) return;
      for (const k in this._consoleOrig) console[k] = this._consoleOrig[k];
      this._consoleOrig = null;
    }
    hookError() {
      this._onErr = (e) => {
        if (e && e.error) this.error(e.error.message || 'Error', { source: 'window.onerror', stack: e.error.stack });
        else this.error(`${e?.message || 'script error'} @${e?.filename || '?'}:${e?.lineno || 0}`, { source: 'window.onerror' });
      };
      this._onRej = (e) => {
        const r = e && e.reason;
        this.error(r && r.message ? r.message : safeStr(r), { source: 'unhandledrejection', stack: r && r.stack });
      };
      global.addEventListener('error', this._onErr);
      global.addEventListener('unhandledrejection', this._onRej);
    }
  }

  global.CVS = global.CVS || {};
  global.CVS.LogCenter = LogCenter;
  global.CVS.fmtTime = fmtTime;
})(window);
