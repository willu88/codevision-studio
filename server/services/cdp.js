'use strict';

/**
 * 极简 CDP 客户端（WebSocket 客户端自实现，零依赖）
 * 用于连接 node --inspect / Chrome --remote-debugging-port
 */
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

class WSClient extends EventEmitter {
  constructor(url) {
    super();
    const u = new URL(url);
    this.host = u.hostname;
    this.port = Number(u.port || 80);
    this.path = u.pathname + u.search;
    this.proto = u.protocol === 'wss:' ? 'wss' : 'ws';
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.connected = false;
  }

  connect(timeout = 8000) {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const sock = net.createConnection(this.port, this.host);
      this.socket = sock;
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; sock.destroy(); reject(new Error('CDP 连接超时')); } }, timeout);
      sock.setNoDelay(true);
      sock.once('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
      sock.once('data', (chunk) => {
        const head = chunk.toString('latin1');
        if (head.includes('101')) {
          done = true; clearTimeout(timer);
          this.connected = true;
          sock.removeAllListeners('data');
          sock.on('data', (c) => this._onData(c));
          sock.on('error', () => this.emit('close'));
          sock.on('close', () => { this.connected = false; this.emit('close'); });
          // 首包剩余数据
          const idx = chunk.indexOf(Buffer.from('\r\n\r\n', 'latin1'));
          if (idx >= 0 && chunk.length > idx + 4) this._onData(chunk.slice(idx + 4));
          this.emit('open');
          resolve();
        }
      });
      sock.write(
        `GET ${this.path} HTTP/1.1\r\n` +
        `Host: ${this.host}:${this.port}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1];
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      let mask;
      if (masked) { if (this.buf.length < off + 4) return; mask = this.buf.slice(off, off + 4); off += 4; }
      if (this.buf.length < off + len) return;
      const pl = Buffer.from(this.buf.slice(off, off + len));
      if (masked) for (let i = 0; i < pl.length; i++) pl[i] ^= mask[i & 3];
      this.buf = this.buf.slice(off + len);
      if ((b0 & 0x0f) === 0x9) this._send(0xA, pl);            // ping->pong
      else if ((b0 & 0x0f) === 0x8) { this.close(); return; }
      else this.emit('message', pl.toString('utf8'));
    }
  }

  _send(op, payload) {
    if (!this.socket || this.socket.destroyed) return;
    const len = payload.length;
    let h;
    if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
    else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
    h[0] = 0x80 | op;
    try { this.socket.write(Buffer.concat([h, payload])); } catch (_) {}
  }

  send(text) { this._send(0x1, Buffer.from(text, 'utf8')); }

  close() { try { this.socket && this.socket.destroy(); } catch (_) {} this.connected = false; this.emit('close'); }
}

/**
 * CDP 连接封装：消息 id 映射 + 事件订阅
 */
class CDPClient extends WSClient {
  constructor(url) {
    super(url);
    this.id = 0;
    this.pending = new Map();
    this.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        this.emit('event', msg.method, msg.params);
      }
    });
  }

  call(method, params = {}, timeout = 10000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP 调用超时: ' + method)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.send(JSON.stringify({ id, method, params }));
    });
  }
}

module.exports = { CDPClient, WSClient };
