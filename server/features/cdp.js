/* cdp.js — 真机 WebView 的 Chrome DevTools Protocol 客户端（零依赖）
 *
 * 为什么自己写 WebSocket：
 *   本工程 dependencies 是空的（这是产品特性，pkg 打包不能带一堆包），而 pkg 打的是
 *   node18-win-x64 —— node18 没有全局 WebSocket（Node 21+ 才有）。所以既不能用全局，
 *   也不想引 ws 依赖，只能自己走 RFC6455 的握手与帧解析。
 *
 * 只实现 CDP 需要的最小子集：
 *   · 客户端握手（Sec-WebSocket-Key / 校验 101）
 *   · 文本帧收发 + 分片重组 + ping/pong + close
 *   · 客户端发出的帧必须 mask（协议强制，不 mask 会被服务端直接断）
 *
 * 不做的：
 *   · 不实现压缩扩展（permessage-deflate）——CDP 默认不开
 *   · 不做二进制帧的业务用途（收到就忽略，CDP 主要用文本帧）
 *
 * 安全边界：
 *   · 只连 127.0.0.1 上由本工具自己 adb forward 出来的端口，不连任意外部地址
 *   · 表达式长度与返回体积都有上限，避免一个 eval 把内存打爆
 */

'use strict';

const net = require('net');
const crypto = require('crypto');

const MAX_EXPR = 20000;
const MAX_RESULT = 400000;

/** 极简 WebSocket 客户端。返回 { send(obj), close(), onMessage(cb), onClose(cb) } */
function wsConnect(wsUrl, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(wsUrl); } catch (e) { return reject(new Error('wsUrl 不合法: ' + wsUrl)); }
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      return reject(new Error('只允许连本机转发端口，拒绝: ' + u.hostname));
    }
    const port = Number(u.port) || 80;
    const pathWithQuery = u.pathname + (u.search || '');
    const key = crypto.randomBytes(16).toString('base64');

    const sock = net.connect(port, u.hostname);
    sock.setNoDelay(true);

    const handlers = { message: () => {}, close: () => {}, error: () => {} };
    let handshaked = false;
    let buf = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragBuf = [];

    const timer = setTimeout(() => {
      if (!handshaked) { try { sock.destroy(); } catch (_) {} reject(new Error('WS_TIMEOUT')); }
    }, opts.timeout || 10000);

    sock.on('error', (e) => {
      clearTimeout(timer);
      if (!handshaked) reject(e);
      else handlers.error(e);
    });

    sock.on('close', () => {
      clearTimeout(timer);
      handlers.close();
    });

    sock.on('connect', () => {
      sock.write(
        'GET ' + pathWithQuery + ' HTTP/1.1\r\n' +
        'Host: ' + u.hostname + ':' + port + '\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + key + '\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        '\r\n'
      );
    });

    /* ---------- 发帧 ---------- */
    function frame(opcode, payload) {
      const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
      const len = data.length;
      let head;
      if (len < 126) {
        head = Buffer.alloc(6);
        head[1] = 0x80 | len;              // MASK + len
      } else if (len < 65536) {
        head = Buffer.alloc(8);
        head[1] = 0x80 | 126;
        head.writeUInt16BE(len, 2);
      } else {
        head = Buffer.alloc(14);
        head[1] = 0x80 | 127;
        head.writeUInt32BE(0, 2);
        head.writeUInt32BE(len, 6);
      }
      head[0] = 0x80 | opcode;             // FIN + opcode
      const mask = crypto.randomBytes(4);
      mask.copy(head, head.length - 4);
      const masked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
      return Buffer.concat([head, masked]);
    }

    function send(obj) {
      if (!handshaked) throw new Error('WS 还没握手完');
      sock.write(frame(0x1, JSON.stringify(obj)));
    }

    /* ---------- 收帧 ---------- */
    function drain() {
      for (;;) {
        if (buf.length < 2) return;
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;

        if (len === 126) {
          if (buf.length < off + 2) return;
          len = buf.readUInt16BE(off); off += 2;
        } else if (len === 127) {
          if (buf.length < off + 8) return;
          const hi = buf.readUInt32BE(off);
          const lo = buf.readUInt32BE(off + 4);
          len = hi * 4294967296 + lo;
          off += 8;
        }
        let maskKey = null;
        if (masked) {
          if (buf.length < off + 4) return;
          maskKey = buf.subarray(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) return;

        let payload = buf.subarray(off, off + len);
        if (masked) {
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
        }
        buf = buf.subarray(off + len);

        if (opcode === 0x8) {                       // close
          try { sock.end(frame(0x8, payload.subarray(0, 2))); } catch (_) {}
          return;
        }
        if (opcode === 0x9) { sock.write(frame(0xA, payload)); continue; }  // ping → pong
        if (opcode === 0xA) continue;                                       // pong

        if (opcode === 0x0) {                       // continuation
          fragBuf.push(payload);
          if (fin) {
            const all = Buffer.concat(fragBuf);
            fragBuf = [];
            if (fragOpcode === 0x1) handlers.message(all.toString('utf8'));
            fragOpcode = 0;
          }
          continue;
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (!fin) { fragOpcode = opcode; fragBuf = [payload]; continue; }
          if (opcode === 0x1) handlers.message(payload.toString('utf8'));
        }
      }
    }

    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);

      if (!handshaked) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        const head = buf.subarray(0, i).toString('latin1');
        buf = buf.subarray(i + 4);
        clearTimeout(timer);
        if (!/^HTTP\/1\.1\s+101/i.test(head)) {
          try { sock.destroy(); } catch (_) {}
          return reject(new Error('WS 握手失败: ' + head.split('\r\n')[0]));
        }
        const accept = (head.match(/sec-websocket-accept:\s*(\S+)/i) || [])[1] || '';
        const expect = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        if (accept && accept !== expect) {
          try { sock.destroy(); } catch (_) {}
          return reject(new Error('WS 握手校验失败（Accept 不匹配）'));
        }
        handshaked = true;
        resolve({
          send,
          close: () => { try { sock.write(frame(0x8, Buffer.alloc(0))); } catch (_) {} try { sock.end(); } catch (_) {} },
          onMessage: (cb) => { handlers.message = cb; },
          onClose: (cb) => { handlers.close = cb; },
          onError: (cb) => { handlers.error = cb; },
          raw: sock,
        });
      }
      drain();
    });
  });
}

/** 在一个 ws 连接上跑一条 CDP 命令，等它的 result */
function cdpCall(ws, method, params, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const id = cdpCall._id = (cdpCall._id || 0) + 1;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('CDP_TIMEOUT ' + method));
    }, timeout);

    ws.onMessage((text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (_) { return; }
      if (msg.id !== id) return;             // 事件或别的响应，忽略
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (msg.error) return reject(new Error((msg.error.message || 'CDP_ERROR') + ' (' + msg.error.code + ')'));
      resolve(msg.result);
    });

    ws.onClose(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error('WS_CLOSED'));
    });

    ws.send({ id, method, params: params || {} });
  });
}

/** 连一个页面地址，执行一条表达式，返回可序列化的结果 */
async function evaluate(wsUrl, expression, opts = {}) {
  const expr = String(expression || '');
  if (!expr.trim()) throw new Error('EMPTY_EXPR');
  if (expr.length > MAX_EXPR) throw new Error('EXPR_TOO_LONG（上限 ' + MAX_EXPR + ' 字符）');

  const ws = await wsConnect(wsUrl, { timeout: opts.timeout || 10000 });
  try {
    const r = await cdpCall(ws, 'Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: opts.awaitPromise !== false,
      userGesture: false,
      includeCommandLineAPI: false,
    }, opts.timeout || 12000);

    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text || '脚本抛错';
      return { ok: false, code: 'JS_EXCEPTION', error: String(desc).slice(0, 2000) };
    }

    let value = r && r.result ? r.result.value : undefined;
    let truncated = false;
    if (value !== undefined) {
      const json = JSON.stringify(value);
      if (json && json.length > MAX_RESULT) {
        value = json.slice(0, MAX_RESULT) + '…（已截断）';
        truncated = true;
      }
    }
    return {
      ok: true,
      type: r && r.result ? r.result.type : '',
      value,
      truncated,
    };
  } finally {
    try { ws.close(); } catch (_) {}
  }
}

module.exports = { wsConnect, cdpCall, evaluate, MAX_EXPR, MAX_RESULT };
