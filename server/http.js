'use strict';

/**
 * 极简 HTTP 路由（零依赖）
 *
 * 约定（重要，2026-12-25 修订）：
 *   Router.handle 在调用 handler 之前「已经」把请求体读完并解析好，因此：
 *     - 单参数 handler: handler(ctx)              —— ctx.body 就是解析后的 body
 *     - 多参数 handler: handler(req, res, body, ctx) —— 直接用第 3 个参数 body
 *   任何 handler 都 **不得** 再调用 readBody(req)：流已消费完，会永远挂起。
 *   为防止历史写法踩坑，readBody 自身也加了「已读完/已结束」的短路保护。
 */

function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && body !== null && !Buffer.isBuffer(body);
  const payload = isObj ? JSON.stringify(body) : (body == null ? '' : body);
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  res.writeHead(code, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(buf);
}

/**
 * 读取并解析 JSON 请求体（幂等安全）
 *  - 已读完（readableEnded / complete）时立即返回 {}，绝不挂起
 *  - 空体返回 {}
 *  - 非法 JSON 抛错（由调用方决定 400）
 */
function readBody(req, limit = 32 * 1024 * 1024) {
  if (!req || req.readableEnded || req.complete) return Promise.resolve({});
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];
    const done = (fn, v) => { if (settled) return; settled = true; fn(v); };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > limit) { done(reject, new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return done(resolve, {});
      try { done(resolve, JSON.parse(raw)); } catch (e) { done(reject, new Error('JSON 解析失败: ' + e.message)); }
    });
    req.on('aborted', () => done(resolve, {}));
    req.on('error', (e) => done(reject, e));
  });
}

class Router {
  constructor() { this.routes = []; }

  add(method, pattern, handler) {
    const keys = [];
    const regex = new RegExp('^' + pattern.replace(/:[A-Za-z0-9_]+/g, (m0) => { keys.push(m0.slice(1)); return '([^/]+)'; }) + '$');
    this.routes.push({ method, regex, keys, handler });
    return this;
  }

  get(p, h) { return this.add('GET', p, h); }
  post(p, h) { return this.add('POST', p, h); }
  put(p, h) { return this.add('PUT', p, h); }
  delete(p, h) { return this.add('DELETE', p, h); }

  async handle(req, res, url) {
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    for (const r of this.routes) {
      if (r.method !== req.method) continue;
      const m = pathname.match(r.regex);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => {
        try { params[k] = decodeURIComponent(m[i + 1]); } catch (_) { params[k] = m[i + 1]; }
      });
      try {
        const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
        let body = {};
        if (hasBody) {
          try { body = await readBody(req); } catch (e) { if (!res.headersSent) send(res, 400, { error: e.message }); return; }
        }
        const ctx = { req, res, url, params, query: Object.fromEntries(url.searchParams), body, send: (c, b) => send(res, c, b) };
        const out = r.handler.length <= 1 ? r.handler(ctx) : r.handler(req, res, body, ctx);
        const val = (out && typeof out.then === 'function') ? await out : out;
        if (val !== undefined && !res.headersSent) send(res, 200, val);
        else if (!res.headersSent && !res.writableEnded) send(res, 200, { ok: true });
      } catch (err) {
        if (!res.headersSent) send(res, 500, { error: err.message, stack: String(err.stack || '').split('\n').slice(0, 6) });
      }
      return;
    }
    if (!res.headersSent) send(res, 404, { error: 'Not Found: ' + pathname });
  }
}

const http = require('http');
const https = require('https');

function postJSON(urlStr, headers, body, timeout) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(urlStr); } catch (e) { return reject(new Error('非法 API 地址: ' + urlStr)); }
    const lib = u.protocol === 'https:' ? https : http;
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = lib.request({
      method: 'POST', hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': data.length }, headers),
      timeout: timeout || 120000,
    }, (r) => {
      let t = ''; r.setEncoding('utf8');
      r.on('data', (c) => { t += c; });
      r.on('end', () => {
        if (r.statusCode >= 400) return reject(new Error('上游 ' + r.statusCode + ' ' + t.slice(0, 500)));
        try { resolve(JSON.parse(t)); } catch (e) { reject(new Error('上游返回非 JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    req.on('error', reject);
    req.write(data); req.end();
  });
}

module.exports = { Router, send, readBody, postJSON };
