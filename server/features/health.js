'use strict';
/**
 * health.js — 「体检」：把"跑不起来"的 8 个常见原因一次性查完
 *
 * 面向初学者：每条检查都必须给出 level + 一句人话 + 一个可点的动作。
 * 只允许执行两类「安全修复」：npm install、复制 .env.example → .env。
 * 其它一律只给命令让用户复制，绝不代替用户改业务代码。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { send } = require('../http');
const { portBusy, findFreePort } = require('./run');

const jobs = new Map(); // id -> { running, code, startedAt, logs:[] }

function job(id) {
  if (!jobs.has(id)) jobs.set(id, { id, running: false, code: null, startedAt: 0, logs: [] });
  return jobs.get(id);
}

function pushLog(j, stream, buf) {
  const text = String(buf).replace(/\r/g, '');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    j.logs.push({ t: Date.now(), stream, text: line.slice(0, 800) });
  }
  if (j.logs.length > 400) j.logs.splice(0, j.logs.length - 400);
}

async function collect(ctx) {
  const session = ctx.session || {};
  const rm = ctx.runManager;
  const root = session.root || null;
  const checks = [];
  const add = (c) => checks.push(c);

  /* 1. Node 版本 */
  const major = Number(String(process.versions.node).split('.')[0]);
  if (major >= 18) add({ id: 'node', level: 'ok', title: `Node ${process.version}`, detail: '满足最低要求（≥18）' });
  else add({
    id: 'node', level: 'error', title: `Node ${process.version} 太旧`,
    detail: '本项目与多数现代前端工具要求 Node ≥ 18。',
    action: { label: '复制升级命令', kind: 'cmd', cmd: 'winget install OpenJS.NodeJS.LTS' },
  });

  if (!root) {
    add({ id: 'project', level: 'error', title: '还没打开项目', detail: '点左上角「打开文件夹」，选包含 package.json 的那一层。' });
    return { ok: false, root: null, checks, summary: summ(checks) };
  }

  /* 2. package.json */
  let pkg = null;
  try { pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8')); } catch (_) {}
  if (pkg) add({ id: 'package', level: 'ok', title: 'package.json 可解析', detail: `${pkg.name || path.basename(root)} ${pkg.version || ''}`.trim() });
  else add({
    id: 'package', level: 'warn', title: '没有可用的 package.json',
    detail: '不是 Node 项目（纯静态页可忽略）。若是 Node 项目，确认打开的是项目根目录。',
  });

  /* 3. 依赖是否安装 */
  const deps = pkg ? Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length : 0;
  const hasModules = fs.existsSync(path.join(root, 'node_modules'));
  if (!deps) add({ id: 'deps', level: 'ok', title: '无第三方依赖', detail: '不需要 npm install' });
  else if (hasModules) add({ id: 'deps', level: 'ok', title: `依赖已安装（${deps} 个声明）`, detail: 'node_modules 存在' });
  else add({
    id: 'deps', level: 'error', title: `依赖未安装（${deps} 个声明）`,
    detail: '缺 node_modules，运行必然报 Cannot find module。',
    action: { label: '安装依赖', kind: 'api', api: '/api/health/fix', payload: { id: 'install-deps' } },
  });

  /* 4. 包管理器与锁文件一致性 */
  const has = (f) => { try { return fs.existsSync(path.join(root, f)); } catch (_) { return false; } };
  const locks = [['package-lock.json', 'npm'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun']].filter(([f]) => has(f));
  if (locks.length > 1) add({ id: 'lock', level: 'warn', title: `存在多个锁文件（${locks.map((l) => l[1]).join(' / ')}）`, detail: '不同包管理器的锁文件混用会导致依赖版本漂移，建议只保留一个。' });
  else if (locks.length === 1) add({ id: 'lock', level: 'ok', title: `包管理器：${locks[0][1]}`, detail: locks[0][0] });

  /* 5. 有没有能跑的脚本 */
  const scripts = pkg && pkg.scripts ? pkg.scripts : {};
  const runnable = ['dev', 'start', 'serve', 'develop', 'preview'].filter((n) => scripts[n]);
  if (runnable.length) add({ id: 'script', level: 'ok', title: `可运行脚本：${runnable.join(' / ')}`, detail: '点顶部「▶ 运行」即可' });
  else if (pkg) add({
    id: 'script', level: 'warn', title: '没有 dev/start 脚本',
    detail: '这个 Node 项目没有可启动的脚本，只能做静态分析。',
  });

  /* 6. 端口 */
  const info = rm ? await rm.detect() : null;
  const wantPort = info && info.suggested ? info.suggested.port : 3000;
  if (info && info.suggested) {
    const busy = await portBusy(wantPort);
    if (busy) add({
      id: 'port', level: 'warn', title: `端口 ${wantPort} 已被占用`,
      detail: '直接运行会报 EADDRINUSE。可以让工具自动换端口。',
      action: { label: `改用空闲端口`, kind: 'api', api: '/api/health/fix', payload: { id: 'free-port', port: wantPort } },
    });
    else add({ id: 'port', level: 'ok', title: `端口 ${wantPort} 可用`, detail: `脚本：${info.suggested.script}` });
  }

  /* 7. .env */
  if (has('.env.example') && !has('.env')) add({
    id: 'env', level: 'warn', title: '缺 .env 配置文件',
    detail: '项目提供了 .env.example 但没有 .env，部分功能会读不到配置。',
    action: { label: '从示例创建 .env', kind: 'api', api: '/api/health/fix', payload: { id: 'create-env' } },
  });

  /* 8. 磁盘上的入口文件（先给最常见的一种） */
  if (has('index.html') || has('src') || has('public')) {
    add({ id: 'entry', level: 'ok', title: '目录结构正常', detail: ['index.html', 'src', 'public'].filter(has).join(' / ') });
  }

  return { ok: !checks.some((c) => c.level === 'error'), root, checks, summary: summ(checks) };
}

function summ(checks) {
  const s = { ok: 0, warn: 0, error: 0 };
  for (const c of checks) s[c.level] = (s[c.level] || 0) + 1;
  return s;
}

async function runFix(id, payload, ctx) {
  const root = ctx.session && ctx.session.root;
  if (!root) return { ok: false, error: '未打开项目' };

  if (id === 'free-port') {
    const free = await findFreePort(Number(payload.port || 3000) + 1);
    if (!free) return { ok: false, error: '附近端口都被占用' };
    return { ok: true, port: free, message: `可用端口：${free}（运行时可指定）` };
  }

  if (id === 'create-env') {
    const from = path.join(root, '.env.example');
    const to = path.join(root, '.env');
    if (fs.existsSync(to)) return { ok: false, error: '.env 已存在，不覆盖' };
    if (!fs.existsSync(from)) return { ok: false, error: '没有 .env.example' };
    try { await fsp.copyFile(from, to); return { ok: true, message: '已创建 .env（内容为示例值，请按需修改）' }; }
    catch (e) { return { ok: false, error: e.message }; }
  }

  if (id === 'install-deps') {
    const j = job('install-deps');
    if (j.running) return { ok: true, running: true, message: '安装已在进行中' };
    const has = (f) => fs.existsSync(path.join(root, f));
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
    const isWin = process.platform === 'win32';
    const bin = isWin ? (process.env.ComSpec || 'cmd.exe') : 'sh';
    const cmd = pm === 'npm' ? 'npm install' : `${pm} install`;
    const args = isWin ? ['/d', '/s', '/c', cmd] : ['-c', cmd];

    j.running = true; j.code = null; j.startedAt = Date.now(); j.logs = [];
    pushLog(j, 'sys', `$ ${cmd}   (cwd=${root})`);
    let child;
    try {
      child = spawn(bin, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: !isWin });
    } catch (e) { j.running = false; return { ok: false, error: e.message }; }
    child.stdout.on('data', (b) => pushLog(j, 'out', b));
    child.stderr.on('data', (b) => pushLog(j, 'err', b));
    child.on('exit', (code) => { j.running = false; j.code = code == null ? -1 : code; pushLog(j, 'sys', `— 安装结束（code=${j.code}）`); });
    return { ok: true, running: true, message: `已开始 ${cmd}，可在下方看进度` };
  }

  return { ok: false, error: '不支持的修复项' };
}

function registerHealth(router, ctx) {
  router.get('/api/health', async ({ res }) => { send(res, 200, await collect(ctx)); });

  router.post('/api/health/fix', async ({ res, body }) => {
    const b = body || {};
    const r = await runFix(String(b.id || ''), b, ctx);
    send(res, r.ok ? 200 : 400, r);
  });

  router.get('/api/health/fix/status', async ({ res, query }) => {
    const j = job(String(query.id || 'install-deps'));
    send(res, 200, { id: j.id, running: j.running, code: j.code, startedAt: j.startedAt, logs: j.logs.slice(-120) });
  });
}

module.exports = { registerHealth, collect };
