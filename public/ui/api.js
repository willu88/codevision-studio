/* api.js — 唯一的网络层与事件总线（旧版有 3 份 postJSON 各自为政，这里收成一份） */
(function () {
  'use strict';

  const TIMEOUT = 60000;

  async function req(method, url, body, opt) {
    const o = opt || {};
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeout || TIMEOUT);
    const init = { method, signal: ctl.signal, headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res, text;
    try {
      res = await fetch(url, init);
      text = await res.text();
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') throw new Error(`请求超时（${o.timeout || TIMEOUT}ms）：${url}`);
      throw new Error(`请求失败：${url} — ${e.message}`);
    }
    clearTimeout(timer);
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (_) { data = { raw: text }; } }
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /* ---------------- 事件总线（WebSocket /ws） ---------------- */
  const handlers = new Map(); // type -> Set<fn>
  let ws = null, retry = 0, alive = false;

  function on(type, fn) {
    if (!handlers.has(type)) handlers.set(type, new Set());
    handlers.get(type).add(fn);
    return () => handlers.get(type).delete(fn);
  }
  function emit(type, payload) {
    const set = handlers.get(type);
    if (set) for (const fn of [...set]) { try { fn(payload); } catch (e) { console.error(e); } }
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    try { ws = new WebSocket(`${proto}://${location.host}/ws`); } catch (e) { return schedule(); }
    ws.onopen = () => { alive = true; retry = 0; emit('ws:open', {}); };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (_) { return; }
      if (m && m.type) emit(m.type, m.payload);
      emit('*', m);
    };
    ws.onclose = () => { alive = false; emit('ws:close', {}); schedule(); };
    ws.onerror = () => { try { ws.close(); } catch (_) {} };
  }
  function schedule() {
    retry = Math.min(retry + 1, 6);
    setTimeout(connect, 400 * retry);
  }

  /* ---------------- 工具 ---------------- */
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  function st(msg, kind) {
    const el = document.getElementById('stMsg');
    if (!el) return;
    el.textContent = msg;
    el.style.color = kind === 'err' ? 'var(--err)' : kind === 'ok' ? 'var(--ok)' : '';
  }

  function basename(p) { return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p; }
  function ext(p) { const m = String(p || '').match(/\.([a-z0-9]+)$/i); return m ? m[1].toLowerCase() : ''; }

  window.CV = window.CV || {};
  window.CV.api = {
    get: (u, o) => req('GET', u, undefined, o),
    post: (u, b, o) => req('POST', u, b === undefined ? {} : b, o),
    put: (u, b, o) => req('PUT', u, b === undefined ? {} : b, o),
    del: (u, o) => req('DELETE', u, undefined, o),
    req,
  };
  window.CV.on = on;
  window.CV.emit = emit;
  window.CV.util = { esc, st, basename, ext };
  window.CV.wsAlive = () => alive;

  connect();
})();
