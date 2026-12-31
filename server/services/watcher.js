'use strict';

/** 递归文件监听（基于 fs.watch，带防抖） */
const fs = require('fs');
const path = require('path');

class FileWatcher {
  constructor(root, { ignore, onChange, debounce = 120 } = {}) {
    this.root = root;
    this.ignore = ignore || (() => false);
    this.onChange = onChange || (() => {});
    this.debounce = debounce;
    this.watchers = new Map();
    this.timer = new Map();
    this.running = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._watchDir(this.root, 0);
  }

  _watchDir(abs, depth) {
    if (depth > 20 || this.watchers.has(abs) || this.ignore(abs)) return;
    try {
      const w = fs.watch(abs, { persistent: false }, (evt, name) => this._onEvent(abs, name));
      w.on('error', () => {});
      this.watchers.set(abs, w);
      // 监听子目录
      try {
        for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
          if (e.isDirectory() && !this.ignore(e.name)) this._watchDir(path.join(abs, e.name), depth + 1);
        }
      } catch (_) {}
    } catch (_) {}
  }

  _onEvent(dir, name) {
    if (!name) return;
    const abs = path.join(dir, name);
    const rel = path.relative(this.root, abs).replace(/\\/g, '/');
    if (this.ignore(abs) || this.ignore(name)) return;
    clearTimeout(this.timer.get(abs));
    // 新目录出现时补监听
    try { if (fs.statSync(abs).isDirectory()) this._watchDir(abs, 0); } catch (_) {}
    this.timer.set(abs, setTimeout(() => {
      let type = 'change';
      try { type = fs.existsSync(abs) ? (fs.statSync(abs).isFile() ? 'change' : 'dir') : 'unlink'; } catch (_) { type = 'unlink'; }
      this.onChange(rel, type);
    }, this.debounce));
  }

  close() {
    this.running = false;
    for (const t of this.timer.values()) clearTimeout(t);
    this.timer.clear();
    for (const w of this.watchers.values()) { try { w.close(); } catch (_) {} }
    this.watchers.clear();
  }
}

module.exports = { FileWatcher };
