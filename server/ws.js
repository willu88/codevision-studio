'use strict';

/**
 * 极简 WebSocket 服务端（RFC6455 子集，零依赖）
 * 支持 text/binary frame、分片、ping/pong、close、掩码解码
 */
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_TEXT = 0x1, OP_BINARY = 0x2, OP_CLOSE = 0x8, OP_PING = 0x9, OP_PONG = 0xA;

class WSConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.alive = true;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this._frag = [];
    this._fragOp = 0;

    socket.setNoDelay(true);
    socket.on('data', (c) => this._onData(c));
    socket.on('close', () => { this.closed = true; this.emit('close'); });
    socket.on('error', (e) => this.emit('error', e));
    this._pongTimer = setInterval(() => {
      if (!this.alive) { this.close(1001, 'timeout'); return; }
      this.alive = false;
      this._frame(OP_PING, Buffer.alloc(0));
    }, 30000);
    this._pongTimer.unref?.();
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 2) {
      const b0 = this._buf[0], b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) { if (this._buf.length < 4) return; len = this._buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (this._buf.length < 10) return; len = Number(this._buf.readBigUInt64BE(2)); offset = 10; }
      let mask;
      if (masked) { if (this._buf.length < offset + 4) return; mask = this._buf.slice(offset, offset + 4); offset += 4; }
      if (this._buf.length < offset + len) return;
      let payload = Buffer.from(this._buf.slice(offset, offset + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this._buf = this._buf.slice(offset + len);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === OP_CLOSE) { this.close(1000, ''); return; }
    if (opcode === OP_PING) { this._frame(OP_PONG, payload); return; }
    if (opcode === OP_PONG) { this.alive = true; return; }
    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (!fin) { this._frag.push(payload); this._fragOp = opcode; return; }
      const data = this._frag.length ? Buffer.concat([...this._frag, payload]) : payload;
      this._frag = [];
      this.emit('message', this._fragOp === OP_TEXT || opcode === OP_TEXT ? data.toString('utf8') : data);
    }
  }

  _frame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
    else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    header[0] = 0x80 | opcode;
    try { this.socket.write(Buffer.concat([header, payload])); } catch (_) {}
  }

  send(data) {
    const buf = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
    this._frame(OP_TEXT, buf);
  }
  ping() { this._frame(OP_PING, Buffer.alloc(0)); }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    const b = Buffer.alloc(2 + Buffer.byteLength(reason));
    b.writeUInt16BE(code, 0); b.write(reason, 2, 'utf8');
    this._frame(OP_CLOSE, b);
    clearInterval(this._pongTimer);
    try { this.socket.end(); } catch (_) {}
    this.emit('close');
  }
}

class WSServer extends EventEmitter {
  constructor({ server, path = '/ws' } = {}) {
    super();
    this.path = path;
    this.clients = new Set();
    this._upgrade = (req, socket, head) => this._handleUpgrade(req, socket, head);
    if (server) server.on('upgrade', this._upgrade);
  }

  _handleUpgrade(req, socket, head) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== this.path) { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    socket.removeAllListeners('error');
    socket.on('error', () => socket.destroy());
    const conn = new WSConnection(socket);
    this.clients.add(conn);
    conn.on('close', () => this.clients.delete(conn));
    this.emit('connection', conn);
  }

  close() { for (const c of this.clients) c.close(); this.clients.clear(); }
}

module.exports = { WSServer, WSConnection };
