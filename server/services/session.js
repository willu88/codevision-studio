'use strict';

/**
 * 会话：管理当前打开的项目根、文件监听、socket 订阅
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const { FileWatcher } = require('./watcher');
const log = require('./logger');

const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', '.DS_Store', '.cvs', 'coverage', '__pycache__', '.idea', '.vscode']);

class Session extends EventEmitter {
  constructor() {
    super();
    this.root = null;
    this.files = new Map();     // 相对路径 -> {name,type,size,mtime,ext}
    this.sockets = new Set();
    this.watcher = null;
    this.dirty = new Set();
  }

  setRoot(root) {
    if (root) root = path.resolve(root);
    if (this.root === root) return this.root;
    this.root = root;
    if (this.watcher) { this.watcher.close(); this.watcher = null; }
    this.files.clear();
    if (root) {
      this.watcher = new FileWatcher(root, {
        ignore: (p) => IGNORE.has(path.basename(p)),
        onChange: (rel, type) => this._onFileChange(rel, type),
      });
      this.watcher.start();
      this.scan();
    }
    this.emit('event', 'project:open', { root, fileCount: this.files.size });
    return this.root;
  }

  async scan() {
    if (!this.root) return [];
    const list = [];
    await this._walk(this.root, '', list, 0);
    this.files.clear();
    for (const f of list) this.files.set(f.path, f);
    return list;
  }

  async _walk(abs, rel, out, depth) {
    if (depth > 24) return;
    let entries;
    try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (IGNORE.has(e.name)) continue;
      const childRel = rel ? rel + '/' + e.name : e.name;
      const childAbs = path.join(abs, e.name);
      if (e.isDirectory()) {
        out.push({ path: childRel, name: e.name, type: 'dir', ext: '' });
        await this._walk(childAbs, childRel, out, depth + 1);
      } else if (e.isFile()) {
        let size = 0, mtime = 0;
        try { const st = await fsp.stat(childAbs); size = st.size; mtime = st.mtimeMs; } catch (_) {}
        out.push({ path: childRel, name: e.name, type: 'file', ext: path.extname(e.name).toLowerCase(), size, mtime });
      }
    }
  }

  _onFileChange(rel, type) {
    this.emit('event', 'fs:change', { path: rel, type });
    // 增量刷新该文件的元信息
    if (this.root) {
      const abs = path.join(this.root, rel);
      fsp.stat(abs).then((st) => {
        if (st.isFile()) this.files.set(rel, { path: rel, name: path.basename(rel), type: 'file', ext: path.extname(rel).toLowerCase(), size: st.size, mtime: st.mtimeMs });
        else this.files.delete(rel);
      }).catch(() => this.files.delete(rel));
    }
  }

  /**
   * 相对路径 → 项目内绝对路径
   * 修复：旧版用 abs.startsWith(root) 做前缀判断，`D:\proj` 与 `D:\proj-evil` 会误判通过，
   *       且 Windows 大小写不敏感；改为「等于 root 或 root+分隔符 前缀」并统一大小写比较
   */
  resolve(rel) {
    if (!this.root) throw new Error('未打开项目');
    const root = path.resolve(this.root);
    const abs = path.resolve(root, rel || '.');
    const a = process.platform === 'win32' ? abs.toLowerCase() : abs;
    const r = process.platform === 'win32' ? root.toLowerCase() : root;
    if (a !== r && !a.startsWith(r + path.sep)) throw new Error('路径越界: ' + rel);
    return abs;
  }

  handleSocketMessage(socket, msg) {
    this.sockets.add(socket);
    if (msg.type === 'subscribe') socket._subs = new Set(msg.payload?.channels || []);
    if (msg.type === 'ping') socket.send(JSON.stringify({ type: 'pong', t: Date.now() }));
  }

  attachSocket(socket) { this.sockets.add(socket); }
  detachSocket(socket) { this.sockets.delete(socket); }

  dispose() {
    if (this.watcher) this.watcher.close();
    this.watcher = null;
    this.files.clear();
  }
}

async function listTree(abs) {
  const out = [];
  let entries;
  try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || IGNORE.has(e.name)) continue;
    if (e.isDirectory()) out.push({ name: e.name, type: 'dir', children: await listTree(path.join(abs, e.name)) });
    else out.push({ name: e.name, type: 'file', ext: path.extname(e.name).toLowerCase(), size: (await fsp.stat(path.join(abs, e.name))).size });
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}

module.exports = { Session, listTree, safeResolve: (s, r) => new Session().resolve(r) };
