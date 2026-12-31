'use strict';

/**
 * 调试服务：真实断点 / 单步 / 变量 / 调用栈
 *  - Node 目标：child_process spawn `node --inspect-brk`
 *  - 浏览器目标：spawn Chrome/Edge --remote-debugging-port（可选）
 * 通过 CDP 与运行时通信，把真实事件转发给前端
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');
const { CDPClient } = require('./cdp');
const log = require('./logger');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

function findChrome() {
  if (process.env.CVS_CHROME && fs.existsSync(process.env.CVS_CHROME)) return process.env.CVS_CHROME;
  for (const p of CHROME_CANDIDATES) { try { if (fs.existsSync(p)) return p; } catch (_) {} }
  return null;
}

class DebugTarget {
  constructor(kind, { cwd, entry, args, env, url, root }) {
    this.kind = kind;                // 'node' | 'browser'
    this.cwd = cwd;
    this.entry = entry;
    this.args = args || [];
    this.env = env || {};
    this.url = url;
    this.root = root;
    this.proc = null;
    this.cdp = null;                 // 主会话 client
    this.rpc = null;                 // Runtime/域 client（浏览器页面用）
    this.inspectorUrl = null;
    this.scripts = new Map();        // scriptId -> url
    this.scriptsByUrl = new Map();   // url -> scriptId
    this.breakpoints = new Map();    // key -> breakpointId
    this.paused = false;
    this.callFrames = [];
    this.stopped = false;
  }
}

class DebuggerService extends EventEmitter {
  constructor() { super(); this.target = null; this._seq = 0; }

  // ---------- 生命周期 ----------
  async start(opts) {
    if (this.target) await this.stop();
    const kind = opts.kind === 'browser' ? 'browser' : 'node';
    const t = new DebugTarget(kind, opts);
    this.target = t;
    if (kind === 'node') await this._startNode(t);
    else await this._startBrowser(t);
    return { ok: true, kind, inspector: t.inspectorUrl, pid: t.proc ? t.proc.pid : null };
  }

  async _startNode(t) {
    const port = 9229 + (++this._seq);
    const entry = t.entry ? t.resolveEntry ? t.resolveEntry(t.entry) : t.entry : null;
    const args = ['--inspect-brk=127.0.0.1:' + port, entry, ...t.args].filter(Boolean);
    t.proc = spawn(process.execPath, args, {
      cwd: t.cwd, env: { ...process.env, ...t.env, CVS_DEBUG: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.proc.stdout.on('data', (b) => this.emit('event', 'debug:output', { stream: 'stdout', text: b.toString() }));
    t.proc.stderr.on('data', (b) => {
      const s = b.toString();
      const m = s.match(/ws:\/\/127\.0\.0\.1:(\d+)\/([^\s]+)/);
      if (m && !t.inspectorUrl) { t.inspectorUrl = s.trim(); this._attachCdp(t, Number(m[1]), '/' + m[2]); }
      this.emit('event', 'debug:output', { stream: 'stderr', text: s });
    });
    t.proc.on('exit', (code) => {
      this.emit('event', 'debug:stopped', { code, reason: '进程退出' });
      this._cleanup(t);
      if (this.target === t) this.target = null;
    });
    t.proc.on('error', (e) => this.emit('event', 'debug:output', { stream: 'stderr', text: '启动失败: ' + e.message }));
    log.info(`调试目标已启动 node --inspect-brk :${port} pid=${t.proc.pid}`);
  }

  async _startBrowser(t) {
    const chrome = findChrome();
    if (!chrome) throw new Error('未找到 Chrome/Edge。请设置环境变量 CVS_CHROME 指向浏览器可执行文件');
    const port = 9400 + (++this._seq);
    const userDir = path.join(t.cwd || process.cwd(), '.cvs/chrome-profile');
    t.proc = spawn(chrome, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--remote-debugging-port=${port}`, `--user-data-dir=${userDir}`,
      t.url || 'about:blank',
    ], { cwd: t.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: false });
    t.proc.stderr.on('data', (b) => this.emit('event', 'debug:output', { stream: 'stderr', text: b.toString() }));
    t.proc.on('exit', () => { this._cleanup(t); if (this.target === t) this.target = null; });
    // 拉取 target list
    const list = await this._fetchJSON(`http://127.0.0.1:${port}/json/list`, 20);
    const page = (list || []).find((x) => x.type === 'page') || list?.[0];
    if (!page) throw new Error('无法获取浏览器页面 target');
    const u = new URL(page.webSocketDebuggerUrl);
    t.inspectorUrl = page.webSocketDebuggerUrl;
    await this._attachCdp(t, Number(u.port), u.pathname, true);
    log.info(`浏览器调试目标已连接 :${port}`);
  }

  _fetchJSON(url, retries) {
    return new Promise((resolve) => {
      const http = require('http');
      let n = 0;
      const tick = () => {
        http.get(url, (res) => {
          let s = ''; res.on('data', (c) => s += c); res.on('end', () => { try { resolve(JSON.parse(s)); } catch (_) { retry(); } });
        }).on('error', retry);
        function retry() { if (++n > retries) resolve(null); else setTimeout(tick, 250); }
      };
      tick();
    });
  }

  async _attachCdp(t, port, pathname, isBrowser = false) {
    const client = new CDPClient(`ws://127.0.0.1:${port}${pathname}`);
    await client.connect();
    t.cdp = client;
    if (isBrowser) { client.on('close', () => {}); }
    client.on('event', (method, params) => this._onCdpEvent(t, method, params));

    await client.call('Debugger.enable');
    await client.call('Runtime.enable');
    try { await client.call('Console.enable'); } catch (_) {}
    try {
      await client.call('Debugger.setPauseOnExceptions', { state: 'none' });
      await client.call('Debugger.setAsyncCallStackDepth', { maxDepth: 8 });
    } catch (_) {}

    // 收集已加载脚本
    const { scriptId, url } = await client.call('Debugger.getScriptSource', { scriptId: '1' }).then(() => ({})).catch(() => ({}));
    try {
      const scripts = await client.call('Debugger.getScriptSource', { scriptId: '1' }).catch(() => null);
      if (scripts && t.scripts) { /* noop */ }
    } catch (_) {}

    // 恢复被 --inspect-brk 停住的首行
    await client.call('Runtime.runIfWaitingForDebugger').catch(() => {});
    this.emit('event', 'debug:ready', { kind: t.kind, pid: t.proc?.pid });
    log.info(`CDP 已连接 ${t.kind} @${port}${pathname}`);
  }

  _onCdpEvent(t, method, p) {
    switch (method) {
      case 'Debugger.scriptParsed':
        t.scripts.set(p.scriptId, p.url);
        if (p.url) t.scriptsByUrl.set(p.url, p.scriptId);
        this.emit('event', 'debug:script', { scriptId: p.scriptId, url: p.url, length: p.scriptSource?.length || 0 });
        break;
      case 'Debugger.paused':
        t.paused = true;
        t.callFrames = p.callFrames || [];
        this.emit('event', 'debug:paused', {
          reason: p.reason,
          callFrames: t.callFrames.map((f) => this._mapFrame(t, f)),
          breakpointIds: p.hitBreakpoints || [],
          data: p.data || null,
        });
        break;
      case 'Debugger.resumed':
        t.paused = false; t.callFrames = [];
        this.emit('event', 'debug:resumed', {});
        break;
      case 'Debugger.breakpointResolved':
        this.emit('event', 'debug:bpResolved', p);
        break;
      case 'Runtime.consoleAPICalled':
        this.emit('event', 'debug:console', {
          type: p.type, args: (p.args || []).map((a) => this._previewValue(a)),
          timestamp: p.timestamp, stack: (p.stackTrace?.callFrames || []).slice(0, 4),
        });
        break;
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails || {};
        this.emit('event', 'debug:exception', {
          text: d.exception?.description || d.text,
          url: d.url, line: d.lineNumber, column: d.columnNumber,
        });
        break;
      }
      case 'Debugger.scriptFailedToParse':
        this.emit('event', 'debug:parseError', { url: p.url, line: p.startLine, message: p.errorMessage });
        break;
      default: break;
    }
  }

  _mapFrame(t, f) {
    const url = t.scripts.get(f.location.scriptId) || '';
    return {
      callFrameId: f.callFrameId,
      functionName: f.functionName || '(anonymous)',
      url,
      line: f.location.lineNumber + 1,
      column: f.location.columnNumber,
    };
  }

  _previewValue(ro) {
    if (!ro) return { type: 'undefined', value: 'undefined' };
    if (ro.type === 'object') {
      if (ro.subtype === 'error') return { type: 'error', value: ro.description || ro.className };
      return {
        type: 'object', className: ro.className,
        preview: ro.preview ? {
          type: ro.preview.type, properties: (ro.preview.properties || []).map((p) => ({ name: p.name, type: p.type, value: p.value })),
        } : null,
        value: ro.description || ro.className,
      };
    }
    return { type: ro.type, value: ro.value !== undefined ? String(ro.value) : ro.description };
  }

  // ---------- 断点 ----------
  async setBreakpoint(fileUrl, line, column = 0, condition = '') {
    const t = this._must();
    // 行号 1-based → CDP 0-based
    const loc = { scriptId: t.scriptsByUrl.get(fileUrl), lineNumber: Math.max(0, line - 1), columnNumber: column };
    if (!loc.scriptId) {
      // 脚本尚未加载：用 URL 正则注册，之后自动命中
      const key = `${fileUrl}:${line}:${column}:${condition}`;
      const r = await t.cdp.call('Debugger.setBreakpointByUrl', {
        urlRegex: this._escapeRegExp(fileUrl), lineNumber: loc.lineNumber, columnNumber: column, condition: condition || undefined,
      });
      t.breakpoints.set(key, r.breakpointId);
      return { breakpointId: r.breakpointId, locations: r.locations, pending: true };
    }
    const r = await t.cdp.call('Debugger.setBreakpoint', { location: loc, condition: condition || undefined });
    t.breakpoints.set(`${fileUrl}:${line}:${column}`, r.breakpointId);
    return { breakpointId: r.breakpointId, locations: r.actualLocation ? [r.actualLocation] : [] };
  }

  async removeBreakpoint(fileUrl, line, column = 0) {
    const t = this._must();
    const key = `${fileUrl}:${line}:${column}`;
    const id = t.breakpoints.get(key) || [...t.breakpoints.entries()].find(([k]) => k.startsWith(`${fileUrl}:${line}:`))?.[1];
    if (!id) return { ok: false };
    await t.cdp.call('Debugger.removeBreakpoint', { breakpointId: id });
    t.breakpoints.delete(key);
    return { ok: true };
  }

  _escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  // ---------- 执行控制 ----------
  async resume() { const t = this._must(); t.paused = false; return t.cdp.call('Debugger.resume'); }
  async pause() { const t = this._must(); return t.cdp.call('Debugger.pause'); }
  async stepOver() { const t = this._must(); return t.cdp.call('Debugger.stepOver'); }
  async stepInto() { const t = this._must(); return t.cdp.call('Debugger.stepInto'); }
  async stepOut() { const t = this._must(); return t.cdp.call('Debugger.stepOut'); }

  async evaluate(expr, frameIndex = 0) {
    const t = this._must();
    const ctx = t.paused && t.callFrames[frameIndex]
      ? { callFrameId: t.callFrames[frameIndex].callFrameId }
      : { contextId: undefined };
    const r = await t.cdp.call('Runtime.evaluate', {
      expression: expr, objectGroup: 'cvs-watch', includeCommandLineAPI: true,
      returnByValue: false, generatePreview: true, timeout: 2000,
    }, 4000).catch((e) => ({ exceptionDetails: { text: e.message } }));
    if (r.exceptionDetails) return { ok: false, error: r.exceptionDetails.text || r.exceptionDetails.exception?.description };
    return { ok: true, ...this._previewValue(r.result) };
  }

  /** 获取栈帧的局部变量 + 闭包 + 全局 */
  async getScopes(frameIndex = 0) {
    const t = this._must();
    if (!t.paused || !t.callFrames[frameIndex]) return { scopes: [] };
    const { result } = await t.cdp.call('Debugger.getProperties', { objectId: t.callFrames[frameIndex].callFrameId }).catch(() => ({ result: null }));
    const scopes = [];
    for (const sc of t.callFrames[frameIndex].scopeChain || []) {
      const vars = [];
      try {
        const p = await t.cdp.call('Runtime.getProperties', { objectId: sc.object.objectId, ownProperties: true });
        for (const pr of p.result || []) {
          if (pr.name.startsWith('<') || (pr.get && pr.set && !pr.value)) continue;
          vars.push({ name: pr.name, ...this._previewValue(pr.value || { type: 'accessor' }) });
        }
      } catch (_) {}
      scopes.push({ type: sc.type, name: sc.name || sc.type, vars });
    }
    if (result) scopes.push({ type: 'return', name: '返回值', vars: [] });
    return { scopes };
  }

  async listScripts() {
    const t = this._must();
    return { scripts: [...t.scripts.entries()].map(([scriptId, url]) => ({ scriptId, url })) };
  }

  async stop() {
    const t = this.target;
    if (!t) return { ok: true };
    try { if (t.cdp) { await t.cdp.call('Debugger.disable').catch(() => {}); t.cdp.close(); } } catch (_) {}
    if (t.proc && !t.proc.killed) {
      try { t.proc.kill('SIGTERM'); } catch (_) {}
      // 浏览器为独立进程组，额外强杀
      if (t.kind === 'browser') { try { if (process.platform === 'win32') require('child_process').execSync(`taskkill /pid ${t.proc.pid} /f /t`); } catch (_) {} }
    }
    this._cleanup(t);
    this.target = null;
    return { ok: true };
  }

  _cleanup(t) {
    try { t.cdp && t.cdp.close(); } catch (_) {}
    t.scripts.clear(); t.scriptsByUrl.clear(); t.breakpoints.clear();
    t.paused = false; t.callFrames = [];
  }

  _must() {
    if (!this.target || !this.target.cdp || !this.target.cdp.connected) throw new Error('调试会话未就绪，请先启动调试');
    return this.target;
  }

  dispose() { return this.stop(); }
}

module.exports = { DebuggerService, findChrome };
