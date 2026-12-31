'use strict';
/**
 * 执行台（Owner 授权的真实本地命令执行）—— 2026-12-28 新增
 *
 * 为什么要有它：CodeVision 的「模型自动改代码」依赖标准 function calling，
 * 本地模型（汤元/ollama）不返回 tool_calls，那条链断着。执行台补的是另一条路：
 *   人（或外部智能体经 MCP）明确选一条命令、明确按一次授权 → 服务端真实 spawn 执行。
 *
 * 设计原则（对抗式审查后定的，别随手放宽）：
 *   1. 默认全拒：命令必须①在目录里 ②在项目内被显式授权过，两条都满足才执行。
 *   2. 绝不经 shell：一律 spawn(cmd, args[])，参数是数组；不拼命令行字符串。
 *      —— 因此参数里的 ; | & > 不会产生二次解析；但 pwsh/powershell/cmd 这类
 *      "解释器"本身就能执行任意脚本，所以它们在目录里标 high 风险，界面上必须人点授权。
 *   3. 工作目录只能是项目根（或项目根内部子目录），路径越界直接拒。
 *   4. 每次执行都进审计：<root>/.cvs/exec.log（jsonl），拒绝也记。
 *   5. 超时（默认 60s，上限 300s）到点连子进程树一起收；输出截断到 256KB，不塞爆内存。
 *
 * 相关路由：
 *   GET  /api/exec/policy    目录 + 已授权清单（前端渲染勾选项）
 *   POST /api/exec/allow     {cmd, on}            授权 / 收回（写 .cvs/exec.allow.json）
 *   POST /api/exec/run       {cmd, args[], timeout}  执行（未授权 → 403，附原因）
 *   GET  /api/exec/log       最近审计（默认 50 条）
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { send } = require('../http');

const MAX_OUT = 256 * 1024;
const DEF_TIMEOUT = 60000;
const MAX_TIMEOUT = 300000;

/** 命令目录：命令行、标签、风险、说明。只允许在这里面的命令 */
const CATALOG = [
  { cmd: 'node', label: 'Node.js', risk: 'normal', note: '跑 .js 脚本，例：node test/probe.js' },
  { cmd: 'npm', label: 'npm', risk: 'normal', note: '脚本/安装，例：npm test、npm run build' },
  { cmd: 'npx', label: 'npx', risk: 'normal', note: '临时跑包内 CLI' },
  { cmd: 'pnpm', label: 'pnpm', risk: 'normal', note: 'pnpm 项目' },
  { cmd: 'yarn', label: 'yarn', risk: 'normal', note: 'yarn 项目' },
  { cmd: 'git', label: 'Git', risk: 'normal', note: '只读优先：status/log/diff；push 等写操作自己确认' },
  { cmd: 'python', label: 'Python', risk: 'normal', note: '例：python -c "print(1)" 或 python run.py' },
  { cmd: 'py', label: 'Python(启动器)', risk: 'normal', note: 'Windows 的 py 启动器' },
  { cmd: 'gradle', label: 'Gradle', risk: 'normal', note: '例：gradle assembleDebug' },
  { cmd: 'javac', label: 'javac', risk: 'normal', note: '编译单个 java' },
  { cmd: 'java', label: 'java', risk: 'normal', note: '跑 jar / 类' },
  { cmd: 'adb', label: 'ADB', risk: 'normal', note: '真机：devices / install / shell' },
  { cmd: 'tsc', label: 'TypeScript', risk: 'normal', note: '类型检查' },
  { cmd: 'eslint', label: 'ESLint', risk: 'normal', note: '代码检查' },
  { cmd: 'pwsh', label: 'PowerShell 7', risk: 'high', note: '⚠ 解释器：等于任意脚本，只在确需时授权' },
  { cmd: 'powershell', label: 'Windows PowerShell', risk: 'high', note: '⚠ 解释器：等于任意脚本' },
  { cmd: 'cmd', label: 'cmd', risk: 'high', note: '⚠ 解释器：等于任意命令' },
];
const CMDS = new Set(CATALOG.map((c) => c.cmd));

function allowFile(root) { return path.join(root, '.cvs', 'exec.allow.json'); }
function logFile(root) { return path.join(root, '.cvs', 'exec.log'); }

/** 项目内相对路径安全化：只允许项目根以内 */
function safeCwd(root, sub) {
  const abs = path.resolve(root, String(sub || '').replace(/^[\\/]+/, ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

async function loadGrants(root) {
  try {
    const j = JSON.parse(await fsp.readFile(allowFile(root), 'utf8'));
    return Array.isArray(j.granted) ? j.granted.filter((g) => g && CMDS.has(g.cmd)) : [];
  } catch (_) { return []; }
}

async function saveGrants(root, granted) {
  const f = allowFile(root);
  await fsp.mkdir(path.dirname(f), { recursive: true });
  await fsp.writeFile(f, JSON.stringify({ granted, updatedAt: Date.now() }, null, 2), 'utf8');
}

async function audit(root, rec) {
  try {
    const f = logFile(root);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await fsp.appendFile(f, JSON.stringify(Object.assign({ t: Date.now() }, rec)) + '\n', 'utf8');
  } catch (_) {}
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch (_) {
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
  }
}

/** 真正执行（不带 shell）。返回 {ok, exitCode, stdout, stderr, ms, truncated, timedOut} */
function runOnce({ cmd, args, cwd, timeout }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = '', err = '', truncated = false, timedOut = false, settled = false;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: Object.assign({}, process.env, { FORCE_COLOR: '0', NO_COLOR: '1' }),
      });
    } catch (e) {
      return resolve({ ok: false, exitCode: -1, stdout: '', stderr: 'spawn 失败：' + e.message, ms: 0, truncated, timedOut });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeout);
    const cap = (cur, chunk, limit) => {
      if (cur.length >= limit) { truncated = true; return cur; }
      const next = cur + chunk;
      if (next.length > limit) { truncated = true; return next.slice(0, limit); }
      return next;
    };
    child.stdout.on('data', (b) => { out = cap(out, String(b), MAX_OUT); });
    child.stderr.on('data', (b) => { err = cap(err, String(b), 32 * 1024); });
    child.on('error', (e) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      resolve({ ok: false, exitCode: -1, stdout: out, stderr: (err + '\nspawn error: ' + e.message).trim(), ms: Date.now() - t0, truncated, timedOut });
    });
    child.on('close', (code) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, exitCode: code, stdout: out, stderr: err, ms: Date.now() - t0, truncated, timedOut });
    });
  });
}

function registerExec(router, ctx) {
  const root = () => ctx.session && ctx.session.root;

  router.get('/api/exec/policy', async (_c, res) => {
    const r = root();
    send(res, 200, {
      root: r || null,
      catalog: CATALOG,
      granted: r ? (await loadGrants(r)).map((g) => ({ cmd: g.cmd, grantedAt: g.grantedAt })) : [],
      note: '默认全拒：命令必须先在目录里、并在当前项目内被显式授权过，才允许执行。每次执行（含被拒）都写 .cvs/exec.log',
    });
  });

  router.post('/api/exec/allow', async ({ res, body }) => {
    const r = root();
    if (!r) return send(res, 400, { error: '未打开项目' });
    const cmd = String((body && body.cmd) || '').trim();
    if (!CMDS.has(cmd)) return send(res, 400, { error: '命令不在目录里：' + cmd, catalog: CATALOG.map((c) => c.cmd) });
    const on = body && body.on !== false;
    const list = await loadGrants(r);
    const idx = list.findIndex((g) => g.cmd === cmd);
    if (on && idx < 0) list.push({ cmd, grantedAt: Date.now(), by: 'owner' });
    if (!on && idx >= 0) list.splice(idx, 1);
    await saveGrants(r, list);
    await audit(r, { kind: on ? 'grant' : 'revoke', cmd });
    send(res, 200, { ok: true, cmd, granted: on, granted_list: list.map((g) => g.cmd) });
  });

  router.post('/api/exec/run', async ({ res, body }) => {
    const r = root();
    if (!r) return send(res, 400, { error: '未打开项目' });
    const b = body || {};
    const cmd = String(b.cmd || '').trim();
    if (!CMDS.has(cmd)) {
      await audit(r, { kind: 'denied', cmd, why: 'not_in_catalog' });
      return send(res, 403, { error: '命令不在目录里：' + cmd, catalog: CATALOG.map((c) => c.cmd) });
    }
    const grants = await loadGrants(r);
    if (!grants.some((g) => g.cmd === cmd)) {
      await audit(r, { kind: 'denied', cmd, why: 'not_granted' });
      return send(res, 403, { error: '这个项目的执行台还没授权 ' + cmd + '：先在面板里点一次授权', needGrant: cmd });
    }
    const cwd = safeCwd(r, b.cwd || '');
    if (!cwd) {
      await audit(r, { kind: 'denied', cmd, why: 'cwd_outside', cwd: b.cwd });
      return send(res, 403, { error: '工作目录越界，只允许项目目录内：' + (b.cwd || '') });
    }
    const args = Array.isArray(b.args) ? b.args.map((x) => String(x)) : [];
    if (args.length > 40) return send(res, 400, { error: '参数太多（>40）' });
    const timeout = Math.min(Math.max(Number(b.timeout) || DEF_TIMEOUT, 1000), MAX_TIMEOUT);
    const t0 = Date.now();
    const out = await runOnce({ cmd, args, cwd, timeout });
    const ms = Date.now() - t0;
    await audit(r, {
      kind: 'run', cmd, args, cwd: path.relative(r, cwd).replace(/\\/g, '/') || '.',
      exit: out.exitCode, ms, timedOut: out.timedOut, truncated: out.truncated,
      outBytes: out.stdout.length, errBytes: out.stderr.length,
      first: out.stdout.slice(0, 200),
    });
    send(res, 200, {
      ok: out.ok, cmd, args, exitCode: out.exitCode, ms,
      stdout: out.stdout, stderr: out.stderr,
      truncated: out.truncated, timedOut: out.timedOut,
      note: out.timedOut ? '超时被强制结束（连同子进程树）' : '',
    });
  });

  router.get('/api/exec/log', async ({ res, query }) => {
    const r = root();
    if (!r) return send(res, 400, { error: '未打开项目' });
    const lim = Math.min(Math.max(Number((query && query.limit) || 50), 1), 500);
    let txt = '';
    try { txt = await fsp.readFile(logFile(r), 'utf8'); } catch (_) {}
    const lines = txt.split('\n').filter(Boolean).slice(-lim);
    const items = [];
    for (const l of lines) { try { items.push(JSON.parse(l)); } catch (_) {} }
    send(res, 200, { root: r, count: items.length, items, file: '.cvs/exec.log' });
  });
}

module.exports = { registerExec, CATALOG, CMDS, runOnce, loadGrants };
