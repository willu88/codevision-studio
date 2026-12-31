'use strict';
/**
 * run.js — 「一键把它跑起来」
 *
 * 这是初学者第一个真实需求：不是看懂代码，是让页面出现。
 * 设计约束（都是踩过的坑）：
 *   1. Windows 上 Node ≥18 不允许 shell:false 直接 spawn .cmd ⇒ 统一走 cmd.exe /d /s /c
 *   2. 脚本名必须先与 package.json 的 scripts 精确比对，再拼命令 ⇒ 杜绝命令注入
 *   3. 端口先探测再占用；被占用就自动向后找，绝不让用户自己去改代码里的端口
 *   4. 子进程必须有「整棵进程树」的停止能力，否则 node 子进程会残留并继续占端口
 *   5. 日志要有序列号（seq），前端按 seq 增量拉取，不用重复传整段
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { send } = require('../http');
const { humanize } = require('./humanize');

const MAX_LOGS = 2000;
const PORT_SPAN = 20;

/** 常见框架的默认端口（只用于「建议值」，不强制） */
const PORT_GUESS = [
  { re: /vite|vue-cli|nuxt|svelte-kit|astro/i, port: 5173 },
  { re: /next/i, port: 3000 },
  { re: /react-scripts/i, port: 3000 },
  { re: /ng serve|angular/i, port: 4200 },
  { re: /http-server|\bserve\b|live-server/i, port: 8080 },
];

/** 端口是否已被监听（连得上就算占用） */
function portBusy(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { s.destroy(); } catch (_) {} resolve(v); } };
    s.setTimeout(600);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
  });
}

/** 从 start 起找第一个空闲端口 */
async function findFreePort(start, span = PORT_SPAN) {
  let p = Math.max(1, Math.min(65500, Number(start) || 3000));
  const end = Math.min(65500, p + span);
  for (; p <= end; p++) {
    if (!(await portBusy(p))) return p;
  }
  return null;
}

class RunManager extends EventEmitter {
  constructor({ session }) {
    super();
    this.session = session;
    this.child = null;
    this.script = null;
    this.port = null;
    this.wantPort = null;
    this.url = null;
    this.startedAt = 0;
    this.exitCode = null;
    this.logs = [];
    this.seq = 0;
    this._stopping = false;
  }

  /** 读 package.json，给出可运行脚本 + 建议端口 + 警告 */
  async detect() {
    const root = this.session && this.session.root;
    const out = {
      root: root || null, hasPackage: false, name: '', version: '',
      scripts: [], suggested: null, pkgManager: 'npm', warnings: [],
      running: !!this.child, port: this.port, url: this.url,
    };
    if (!root) { out.warnings.push('尚未打开项目'); return out; }
    let pkg = null;
    try { pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8')); } catch (_) { /* 无 package.json */ }
    if (!pkg || typeof pkg !== 'object') {
      out.warnings.push('没有可解析的 package.json —— 纯静态页可以直接用「预览」打开 index.html');
      return out;
    }
    out.hasPackage = true;
    out.name = String(pkg.name || path.basename(root));
    out.version = String(pkg.version || '');

    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    out.scripts = Object.keys(scripts).map((name) => ({
      name, cmd: String(scripts[name] || ''),
      likely: /^(dev|start|serve|develop|preview)$/i.test(name),
    }));

    const has = (f) => { try { return fs.existsSync(path.join(root, f)); } catch (_) { return false; } };
    out.pkgManager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') ? 'bun' : 'npm';

    const prefer = ['dev', 'start', 'serve', 'develop', 'preview'];
    const pick = prefer.map((n) => out.scripts.find((s) => s.name === n)).find(Boolean)
      || out.scripts.find((s) => s.likely)
      || out.scripts[0] || null;

    if (!pick) {
      out.warnings.push('package.json 里没有任何 scripts');
    } else {
      const cmd = pick.cmd;
      let port = 0;
      const m = cmd.match(/(?:--port[=\s]+|-p\s+|PORT=)(\d{2,5})/i);
      if (m) port = Number(m[1]);
      if (!port) {
        const guess = PORT_GUESS.find((g) => g.re.test(cmd));
        port = guess ? guess.port : 3000;
      }
      out.suggested = { script: pick.name, port, cmd };
    }

    if (!has('node_modules') && (pkg.dependencies || pkg.devDependencies)) {
      out.warnings.push('依赖尚未安装（缺 node_modules）');
    }
    return out;
  }

  _push(stream, buf) {
    const text = String(buf).replace(/\r/g, '');
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) continue;
      this.seq++;
      const rec = { seq: this.seq, t: Date.now(), stream, text: line.slice(0, 2000) };
      this.logs.push(rec);
      if (this.logs.length > MAX_LOGS) this.logs.shift();
      if (!this.url) {
        const u = line.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/i);
        if (u) { this.port = Number(u[1]); this.url = u[0].replace('0.0.0.0', '127.0.0.1'); }
      }
      this.emit('event', 'run:log', rec);
    }
  }

  async start({ script, port } = {}) {
    if (this.child) return { ok: false, error: '已有运行中的进程，请先停止' };
    const root = this.session && this.session.root;
    if (!root) return { ok: false, error: '未打开项目' };

    const info = await this.detect();
    if (!info.hasPackage) return { ok: false, error: '当前目录没有 package.json，无法运行 npm 脚本' };
    if (!info.scripts.length) return { ok: false, error: 'package.json 里没有 scripts' };

    const name = String(script || (info.suggested && info.suggested.script) || '').trim();
    const hit = info.scripts.find((s) => s.name === name);   // ← 精确比对，杜绝注入
    if (!hit) return { ok: false, error: `找不到脚本 "${name}"`, scripts: info.scripts.map((s) => s.name) };

    const want = Number(port) || Number(info.suggested && info.suggested.port) || 3000;
    const freePort = await findFreePort(want);
    if (!freePort) return { ok: false, error: `端口 ${want}–${want + PORT_SPAN} 全部被占用，请手动指定其他端口` };

    const env = Object.assign({}, process.env, {
      PORT: String(freePort),
      BROWSER: 'none',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      CI: '',
    });
    delete env.CI;

    const isWin = process.platform === 'win32';
    const bin = isWin ? (process.env.ComSpec || 'cmd.exe') : 'sh';
    const args = isWin ? ['/d', '/s', '/c', `npm run ${name}`] : ['-c', `npm run ${name}`];

    let child;
    try {
      child = spawn(bin, args, {
        cwd: root, env, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWin,     // posix 下用进程组，才能整组 kill
      });
    } catch (e) {
      return { ok: false, error: '启动失败：' + e.message };
    }

    this.child = child;
    this.script = name;
    this.wantPort = want;
    this.port = freePort;
    this.url = `http://127.0.0.1:${freePort}`;
    this.startedAt = Date.now();
    this.exitCode = null;
    this.logs = [];
    this.seq = 0;
    this._stopping = false;

    this._push('sys', `$ npm run ${name}   (PORT=${freePort}, cwd=${root})`);
    if (freePort !== want) this._push('sys', `[提示] 端口 ${want} 被占用，已自动改用 ${freePort}`);

    child.stdout.on('data', (b) => this._push('out', b));
    child.stderr.on('data', (b) => this._push('err', b));

    child.on('error', (e) => {
      this._push('err', 'spawn error: ' + e.message);
      this.emit('event', 'run:exit', { code: -1, error: e.message, human: humanize(e.message).first });
    });

    child.on('exit', (code, signal) => {
      const wasStopping = this._stopping;
      // 用户主动点「停止」导致的退出码（Windows 下 taskkill 恒为 1）不算失败，
      // 否则界面会显示「已退出 1」，初学者会以为是自己把项目跑崩了。
      this.exitCode = wasStopping ? 0 : (code == null ? -1 : code);
      this.child = null;
      this._stopping = false;
      if (!wasStopping && this.exitCode !== 0) {
        const tail = this.logs.slice(-40).map((l) => l.text).join('\n');
        const h = humanize(tail);
        if (h.first) this._push('sys', `[人话] ${h.first.title}：${h.first.why} → ${h.first.do}`);
      }
      this._push('sys', wasStopping
        ? '— 已按请求停止'
        : `— 进程已退出（code=${this.exitCode}${signal ? '，signal=' + signal : ''}）`);
      this.emit('event', 'run:exit', { code: this.exitCode, signal: signal || null, port: this.port, stopped: wasStopping });
    });

    this.emit('event', 'run:start', { script: name, port: freePort, url: this.url, pid: child.pid });
    return { ok: true, script: name, port: freePort, url: this.url, pid: child.pid, adjusted: freePort !== want, wantPort: want };
  }

  async stop() {
    const child = this.child;
    if (!child) return { ok: true, message: '没有运行中的进程' };
    this._stopping = true;
    this._push('sys', '— 正在停止…');

    return new Promise((resolve) => {
      let settled = false;
      const finish = (extra) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(Object.assign({ ok: true }, extra || {}));
      };
      const timer = setTimeout(() => finish({ warn: '停止超时（进程可能仍在，请手动结束）' }), 8000);
      child.once('exit', () => finish());

      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { try { child.kill('SIGTERM'); } catch (_) {} }
        }
      } catch (_) {
        try { child.kill(); } catch (_) {}
      }
    });
  }

  status() {
    return {
      running: !!this.child,
      script: this.script,
      port: this.port,
      wantPort: this.wantPort,
      url: this.url,
      pid: this.child ? this.child.pid : null,
      startedAt: this.startedAt,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      exitCode: this.exitCode,
      seq: this.seq,
      tail: this.logs.slice(-200),
    };
  }

  logsSince(since = 0, limit = 500) {
    const from = Number(since) || 0;
    return this.logs.filter((l) => l.seq > from).slice(-limit);
  }

  dispose() {
    if (this.child) {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else { try { process.kill(-this.child.pid, 'SIGKILL'); } catch (_) { this.child.kill('SIGKILL'); } }
      } catch (_) {}
      this.child = null;
    }
  }
}

function registerRun(router, ctx) {
  const rm = ctx.runManager;

  router.get('/api/run/detect', async ({ res }) => { send(res, 200, await rm.detect()); });

  router.post('/api/run/start', async ({ res, body }) => {
    const r = await rm.start(body || {});
    send(res, r.ok ? 200 : 400, r);
  });

  router.post('/api/run/stop', async ({ res }) => { send(res, 200, await rm.stop()); });

  router.get('/api/run/status', async ({ res }) => { send(res, 200, rm.status()); });

  router.get('/api/run/log', async ({ res, query }) => {
    send(res, 200, { logs: rm.logsSince(query.since || 0), seq: rm.seq });
  });

  // 「换个端口重启」：停止 → 在空闲端口重启同一个脚本
  router.post('/api/run/restart-free-port', async ({ res }) => {
    const script = rm.script;
    const status = rm.status();
    const base = status.wantPort || status.port || 3000;
    await rm.stop();
    const free = await findFreePort(base + 1);
    const r = await rm.start({ script, port: free || 0 });
    send(res, r.ok ? 200 : 400, r);
  });

  // 首次进入时前端要知道「能不能跑」，顺便把检测结果缓存给 health 复用
  router.get('/api/run/can', async ({ res }) => {
    const info = await rm.detect();
    send(res, 200, { canRun: !!(info.hasPackage && info.suggested), info });
  });

  // 「这段话什么意思」：把任意文本（日志/报错）翻译成人话，纯函数、零成本
  router.post('/api/run/explain', async ({ res, body }) => {
    const text = String((body && body.text) || '');
    send(res, 200, humanize(text, { limit: Number((body && body.limit) || 4) }));
  });
}

module.exports = { RunManager, registerRun, findFreePort, portBusy };
