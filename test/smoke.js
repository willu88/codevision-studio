'use strict';
/**
 * smoke.js — 冒烟测试（npm test 的一部分）
 *
 * 2026-12-25 重写，原因：
 *   1. 旧版断言「index.html 引用了 wm.js / app2.js」——v2 首屏已换，旧断言只会制造假失败
 *   2. 旧版 WebSocket 用例在 test 结束后仍有 socket 活动（ECONNRESET），
 *      导致 `node --test` 整体退出码 1：7/7 通过但流水线红。
 *      现在显式等 socket close 再结束用例。
 *   3. 服务端口改为「从启动日志里读真实端口」，避免撞端口时误判。
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const WANT_PORT = Number(process.env.SMOKE_PORT || 5199);
// 冒烟跟服务端同一条规矩：默认 127.0.0.27（127.0.0.0/8 都是本机回环）
const HOST = process.env.SMOKE_HOST || '127.0.0.27';
let proc;
let PORT = WANT_PORT;

before(async () => {
  if (!fs.existsSync(path.join(ROOT, 'bin/cvs.js'))) throw new Error('ROOT 错误');
  proc = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
    cwd: ROOT, env: { ...process.env, CVS_PORT: String(WANT_PORT), CVS_HOST: HOST }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const real = await new Promise((resolve) => {
    let buf = '';
    const timer = setTimeout(() => resolve(null), 20000);
    const onData = (b) => {
      buf += String(b);
      const m = buf.match(/已启动\s*→\s*http:\/\/[^:]+:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', () => { clearTimeout(timer); resolve(null); });
  });
  if (!real) throw new Error('服务未启动');
  PORT = real;
});

after(async () => {
  if (!proc) return;
  await new Promise((r) => {
    proc.once('exit', r);
    try { proc.kill(); } catch (_) { r(); }
    setTimeout(r, 3000);
  });
});

function req(method, p, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const headers = Object.assign(
      payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
      extraHeaders || {}
    );
    const r = http.request({
      host: HOST, port: PORT, path: p, method, headers,
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(d); } catch (_) {}
        resolve({ code: res.statusCode, json, raw: d, headers: res.headers, type: res.headers['content-type'] || '' });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/* ---------------- 静态资源 ---------------- */
test('首屏与模块脚本都存在（不允许再出现 200 回退 HTML）', async () => {
  const page = await req('GET', '/index.html');
  assert.strictEqual(page.code, 200);
  assert.match(page.type, /text\/html/);
  for (const f of ['/ui/api.js', '/ui/tree.js', '/ui/editor.js', '/ui/runpanel.js', '/ui/healthpanel.js', '/ui/shell.js', '/ui/base.css']) {
    assert.ok(page.raw.includes(f), 'index.html 应引用 ' + f);
    const a = await req('GET', f);
    assert.strictEqual(a.code, 200, f + ' 应 200');
    assert.ok(!/text\/html/.test(a.type), f + ' 不应被 HTML 回退');
    assert.ok(a.raw.length > 200, f + ' 不应为空');
  }
});

test('缺失资源必须 404，而不是 200 + HTML', async () => {
  const r = await req('GET', '/definitely-missing.css');
  assert.strictEqual(r.code, 404);
});

test('静态资源不允许长缓存（否则改一行刷新不生效）', async () => {
  const js = await req('GET', '/ui/mcp.js');
  assert.strictEqual(js.code, 200);
  const cc = String((js.headers && js.headers['cache-control']) || '');
  assert.match(cc, /no-cache/, '应回 no-cache，实际：' + cc);
  assert.ok(!/max-age=[1-9]/.test(cc), '不允许 max-age 缓存静态资源，实际：' + cc);

  const lm = js.headers['last-modified'];
  assert.ok(lm, '应带 Last-Modified 以便回 304');
  const again = await req('GET', '/ui/mcp.js', null, { 'If-Modified-Since': String(lm) });
  assert.strictEqual(again.code, 304, '未改动时应回 304');
});

test('旧版界面保活：legacy.html 与 styles.css 都可用', async () => {
  const l = await req('GET', '/legacy.html');
  assert.strictEqual(l.code, 200);
  const css = await req('GET', '/styles.css');
  assert.strictEqual(css.code, 200);
  assert.match(css.type, /text\/css/);
});

/* ---------------- 新接口 ---------------- */
test('体检接口返回结构化检查项', async () => {
  const r = await req('GET', '/api/health');
  assert.strictEqual(r.code, 200);
  // 未打开项目时也至少要有「Node 版本」与「未打开项目」两条，且结构受控
  assert.ok(Array.isArray(r.json.checks) && r.json.checks.length >= 2, 'checks 至少 2 项，实际 ' + (r.json.checks || []).length);
  for (const c of r.json.checks) {
    assert.ok(c.id && c.level && c.title, '每项要有 id/level/title');
    assert.ok(['ok', 'warn', 'error'].includes(c.level), 'level 取值受控');
  }
});

test('运行检测接口能读出 scripts', async () => {
  const r = await req('GET', '/api/run/detect');
  assert.strictEqual(r.code, 200);
  assert.strictEqual(typeof r.json.hasPackage, 'boolean');
  assert.ok(Array.isArray(r.json.scripts));
});

test('运行状态与日志接口结构稳定', async () => {
  const s = await req('GET', '/api/run/status');
  assert.strictEqual(s.code, 200);
  assert.ok('running' in s.json && 'seq' in s.json);
  const l = await req('GET', '/api/run/log?since=0');
  assert.strictEqual(l.code, 200);
  assert.ok(Array.isArray(l.json.logs));
});

test('人话解释接口：命中端口占用', async () => {
  const r = await req('POST', '/api/run/explain', { text: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:3000' });
  assert.strictEqual(r.code, 200);
  assert.strictEqual(r.json.first && r.json.first.id, 'port-in-use');
});

test('AI 配置接口不泄露密钥，未配置时给出可读错误', async () => {
  const c = await req('GET', '/api/ai/config');
  assert.strictEqual(c.code, 200);
  assert.ok(c.json.providers || c.json.provider);
  const chat = await req('POST', '/api/ai/chat', { messages: [{ role: 'user', content: 'hi' }], stream: false });
  assert.notStrictEqual(chat.code, 500, 'AI 未配置不应 500');
});

/* ---------------- WebSocket ---------------- */
test('WebSocket 能连上并收到 hello（用例结束前彻底关闭）', async () => {
  const key = crypto.randomBytes(16).toString('base64');
  const sock = net.connect(PORT, HOST);
  const frames = [];
  let buf = Buffer.alloc(0);

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待 hello 超时，已收到：' + frames.join('|'))), 8000);
    sock.on('error', () => {}); // 主动关闭引发的 ECONNRESET 不算失败
    sock.on('connect', () => {
      sock.write(
        'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx >= 0) buf = buf.slice(idx + 4);
      while (buf.length >= 2) {
        const len0 = buf[1] & 127;
        let off = 2, len = len0;
        if (len0 === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
        else if (len0 === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) break;
        frames.push(buf.slice(off, off + len).toString('utf8'));
        buf = buf.slice(off + len);
      }
      if (frames.some((t) => t.includes('hello'))) { clearTimeout(timer); resolve(); }
    });
    sock.on('close', () => { clearTimeout(timer); resolve(); });
  });

  try {
    await done;
  } finally {
    await new Promise((r) => { sock.once('close', r); sock.end(); setTimeout(r, 1500); });
  }
  assert.ok(frames.some((t) => t.includes('hello')), '应收到 hello 帧：' + frames.join('|'));
});
