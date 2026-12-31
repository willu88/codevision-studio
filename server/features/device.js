/* device.js — 真机（Android）调试底座：列设备 / 读设备事实 / 拉真机画面
 *
 * 为什么要有这一层：
 *   预览页（preview.js）只能预览"电脑上的文件"。真机上的 HUD 类应用（WebView 装在 APK 里，
 *   页面是 file:///android_asset/...）电脑上根本没有那份文件，视口预览帮不上忙。
 *   这类应用只有一条路：adb 截图看画面 + 读真机真实视口，再（下一步）用 CDP 读 DOM。
 *
 * 边界（这一层刻意只做只读）：
 *   · 只跑 adb devices / shell getprop / shell dumpsys / shell cat / exec-out screencap
 *   · 不 install、不 uninstall、不 shell rm、不 push、不 reboot、不 monkey
 *   · 截图走 exec-out 直出 PNG（不落 /sdcard，不留痕）
 *
 * 为什么截图不用 shell 重定向：Windows 下 `adb exec-out screencap -p > x.png` 会被
 * shell 的编码层改写字节（0x0D 0x0A 被替换），PNG 直接坏。用 spawn 收 stdout 的 Buffer 才稳。
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { send } = require('../http');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const cdp = require('./cdp');

const ADB_TIMEOUT = 12000;

/** 找 adb：显式候选 → ANDROID_HOME / ANDROID_SDK_ROOT → PATH */
function findAdb() {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const cands = [];
  for (const env of ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_SDK']) {
    if (process.env[env]) cands.push(path.join(process.env[env], 'platform-tools', exe));
  }
  cands.push(path.join('C:', 'Android', 'sdk', 'platform-tools', exe));
  if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', exe));
  cands.push(path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', exe));
  for (const c of cands) {
    try { if (fs.statSync(c).isFile()) return c; } catch (_) {}
  }
  return exe; // 兜底交给 PATH
}

const ADB = findAdb();

/** 跑 adb，收文本（带超时；超时杀掉） */
function run(args, opts = {}) {
  return new Promise((resolve) => {
    let done = false;
    const p = spawn(ADB, args, { windowsHide: true });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { p.kill(); } catch (_) {}
      resolve({ code: -1, out: Buffer.concat(out).toString('utf8'), err: 'TIMEOUT', timedOut: true });
    }, opts.timeout || ADB_TIMEOUT);

    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -2, out: '', err: String((e && e.message) || e) });
    });
    p.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** 跑 adb，收二进制（截图专用，绝不经过字符串） */
function runBinary(args, opts = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    const p = spawn(ADB, args, { windowsHide: true });
    const chunks = [];
    const errs = [];
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { p.kill(); } catch (_) {}
      reject(new Error('ADB_TIMEOUT'));
    }, opts.timeout || 20000);

    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => errs.push(d));
    p.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (code === 0 && buf.length > 8) return resolve(buf);
      reject(new Error(Buffer.concat(errs).toString('utf8').trim() || ('exit ' + code)));
    });
  });
}

/** adb devices -l 解析 */
async function listDevices() {
  const r = await run(['devices', '-l']);
  if (r.code === -2) return { ok: false, adb: ADB, code: 'NO_ADB', error: r.err, devices: [] };
  const devices = [];
  for (const line of String(r.out || '').split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(device|offline|unauthorized|no permissions)\b(.*)$/);
    if (!m) continue;
    const rest = m[3] || '';
    const pick = (k) => {
      const mm = rest.match(new RegExp(k + ':(\\S+)'));
      return mm ? mm[1] : '';
    };
    devices.push({
      serial: m[1],
      state: m[2],
      product: pick('product'),
      model: pick('model'),
      device: pick('device'),
      transport: pick('transport_id'),
    });
  }
  return { ok: true, adb: ADB, devices };
}

/** 挑一个在线设备：优先传入 serial，否则第一个 state=device */
async function pickDevice(serial) {
  const list = await listDevices();
  if (!list.ok) return { ok: false, code: 'NO_ADB', error: list.error, devices: [] };
  const online = list.devices.filter((d) => d.state === 'device');
  if (!online.length) {
    return {
      ok: false,
      code: list.devices.length ? 'DEVICE_NOT_READY' : 'NO_DEVICE',
      error: list.devices.length
        ? '设备已连但未授权/离线，请在手机上点「允许 USB 调试」'
        : '没检测到手机，检查数据线与「USB 调试」开关',
      devices: list.devices,
    };
  }
  if (serial) {
    const hit = online.find((d) => d.serial === serial);
    if (!hit) return { ok: false, code: 'NO_SUCH_DEVICE', error: '没有这个序列号的在线设备', devices: list.devices };
    return { ok: true, device: hit, devices: list.devices };
  }
  return { ok: true, device: online[0], devices: list.devices };
}

/** 一次 shell 拿多个 prop，少开几次 adb（每次 adb 有 ~100ms 固定开销） */
async function props(serial) {
  const keys = [
    'ro.product.model', 'ro.product.brand', 'ro.product.manufacturer',
    'ro.build.version.release', 'ro.build.version.sdk', 'ro.build.display.id',
    'ro.product.cpu.abi', 'ro.serialno',
  ];
  const cmd = 'for k in ' + keys.join(' ') + '; do echo "$k=$(getprop $k)"; done';
  const r = await run(['-s', serial, 'shell', cmd]);
  const map = {};
  for (const line of String(r.out || '').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return map;
}

/**
 * 从 dumpsys window 里抠出"这个 App 真正能用的区域"。
 * overrideConfig 里的 sw/w/h dp 是系统算好的、已扣掉挖孔避让与系统栏的值，比自己拿像素除密度准。
 */
function parseWindowFacts(text) {
  const t = String(text || '');
  const facts = { dpW: 0, dpH: 0, shortestDp: 0, dpi: 0, landscape: false, rotation: null, appBounds: null, curFocus: '', focusedApp: '' };

  const m = t.match(/overrideConfig=\{[^}]*?\bsw(\d+)dp\s+w(\d+)dp\s+h(\d+)dp\s+(\d+)dpi([^}]*)\}/);
  if (m) {
    facts.shortestDp = Number(m[1]);
    facts.dpW = Number(m[2]);
    facts.dpH = Number(m[3]);
    facts.dpi = Number(m[4]);
    facts.landscape = /\bland\b/.test(m[5] || '');
  } else {
    const m2 = t.match(/\bsw(\d+)dp\b[\s\S]*?\bw(\d+)dp\b[\s\S]*?\bh(\d+)dp\b[\s\S]*?\b(\d+)dpi\b/);
    if (m2) {
      facts.shortestDp = Number(m2[1]);
      facts.dpW = Number(m2[2]);
      facts.dpH = Number(m2[3]);
      facts.dpi = Number(m2[4]);
    }
  }

  const mb = t.match(/mAppBounds=Rect\((-?\d+),\s*(-?\d+)\s*-\s*(-?\d+),\s*(-?\d+)\)/);
  if (mb) {
    const l = Number(mb[1]), tp = Number(mb[2]), rt = Number(mb[3]), bt = Number(mb[4]);
    facts.appBounds = { left: l, top: tp, right: rt, bottom: bt, w: rt - l, h: bt - tp };
  }

  const rot = t.match(/mRotation=(ROTATION_\d+)/);
  if (rot) {
    facts.rotation = { ROTATION_0: 0, ROTATION_90: 90, ROTATION_180: 180, ROTATION_270: 270 }[rot[1]];
    if (facts.rotation === 90 || facts.rotation === 270) facts.landscape = true;
  }

  const f = t.match(/mCurrentFocus=Window\{\S+\s+\S+\s+([^\s}]+)\}/);
  if (f) facts.curFocus = f[1];
  const fa = t.match(/mFocusedApp=ActivityRecord\{\S+\s+\S+\s+([^\s}]+)\s/);
  if (fa) facts.focusedApp = fa[1];

  return facts;
}

/** 屏幕像素与密度（wm size / wm density） */
function parseWm(text) {
  const t = String(text || '');
  const phys = t.match(/Physical size:\s*(\d+)x(\d+)/i);
  const over = t.match(/Override size:\s*(\d+)x(\d+)/i);
  const pd = t.match(/Physical density:\s*(\d+)/i);
  const od = t.match(/Override density:\s*(\d+)/i);
  return {
    physical: phys ? { w: Number(phys[1]), h: Number(phys[2]), text: phys[1] + 'x' + phys[2] } : null,
    override: over ? { w: Number(over[1]), h: Number(over[2]), text: over[1] + 'x' + over[2] } : null,
    physicalDensity: pd ? Number(pd[1]) : null,
    overrideDensity: od ? Number(od[1]) : null,
  };
}

/** 设备全景事实。全部只读。 */
async function deviceInfo(serial) {
  const picked = await pickDevice(serial);
  if (!picked.ok) return picked;
  const s = picked.device.serial;

  const [p, wmSize, wmDensity, win, sockets] = await Promise.all([
    props(s),
    run(['-s', s, 'shell', 'wm', 'size']),
    run(['-s', s, 'shell', 'wm', 'density']),
    run(['-s', s, 'shell', 'dumpsys window | grep -E "overrideConfig=|mAppBounds=|mRotation=|mCurrentFocus=|mFocusedApp="']),
    run(['-s', s, 'shell', 'cat /proc/net/unix | grep webview_devtools']),
  ]);

  const size = parseWm(String(wmSize.out || ''));
  const dens = parseWm(String(wmDensity.out || ''));
  const facts = parseWindowFacts(String(win.out || ''));

  const density =
    size.overrideDensity || dens.overrideDensity ||
    size.physicalDensity || dens.physicalDensity || facts.dpi || 0;
  const scale = density ? density / 160 : 0;

  // 逻辑视口：优先 overrideConfig 的 w/h dp（已扣避让与系统栏）
  let cssW = facts.dpW || 0;
  let cssH = facts.dpH || 0;
  if (!cssW && size.physical && scale) {
    cssW = Math.round(size.physical.w / scale);
    cssH = Math.round(size.physical.h / scale);
  }

  const sockList = String(sockets.out || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.includes('webview_devtools'))
    .map((l) => {
      const m = l.match(/(webview_devtools_remote_(\d+))\s*$/);
      return m ? { socket: m[1].replace(/^@/, ''), pid: Number(m[2]) } : { socket: l.replace(/^@/, ''), pid: 0 };
    });

  return {
    ok: true,
    adb: ADB,
    serial: s,
    model: p['ro.product.model'] || picked.device.model || '',
    brand: p['ro.product.brand'] || '',
    manufacturer: p['ro.product.manufacturer'] || '',
    android: p['ro.build.version.release'] || '',
    sdk: Number(p['ro.build.version.sdk'] || 0),
    romId: p['ro.build.display.id'] || '',
    abi: p['ro.product.cpu.abi'] || '',
    size,
    density,
    scale: Number(scale.toFixed(3)),
    orientation: facts.landscape ? 'landscape' : 'portrait',
    rotation: facts.rotation,
    appBounds: facts.appBounds,
    /** WebView 里 document 的 CSS 视口（dp），横屏就是横的 */
    viewport: { w: cssW, h: cssH, unit: 'dp' },
    front: { focus: facts.curFocus || '', app: facts.focusedApp || '' },
    webview: { debugSockets: sockList, cdpReady: sockList.length > 0 },
    devices: picked.devices,
  };
}

/** 真机截图 → PNG Buffer（exec-out 直出，不落手机存储） */
async function screenshot(serial) {
  const picked = await pickDevice(serial);
  if (!picked.ok) return picked;
  const s = picked.device.serial;
  try {
    const buf = await runBinary(['-s', s, 'exec-out', 'screencap', '-p'], { timeout: 20000 });
    // 双保险：核对 PNG 魔数，防止拿到半截图或错误文本
    const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (!isPng) return { ok: false, code: 'BAD_PNG', error: '截图不是合法 PNG（可能被编码改写）' };
    return { ok: true, serial: s, buffer: buf, bytes: buf.length, mime: 'image/png' };
  } catch (e) {
    return { ok: false, code: 'SHOT_FAIL', error: String((e && e.message) || e) };
  }
}

/* ---------------- logcat（只读快照） ----------------
 * 为什么用 -d：dump 模式取完历史就退出，不会像不带 -d 那样一直挂着流把 adb 占死。
 * 为什么要 --pid：HUD 的日志混在系统几千行噪音里，按 pid 过滤比 grep 包名可靠
 *   （包名只出现在部分行，pid 覆盖全部）。
 * 所有拼接进 shell 的参数必须先过白名单校验——这些字符串会进 `adb shell`，不校验就是命令注入。
 */

const RE_SERIAL = /^[A-Za-z0-9._:-]{1,64}$/;
const RE_PKG = /^[A-Za-z0-9._]{1,120}$/;

function safeSerial(v) {
  const s = String(v || '');
  return RE_SERIAL.test(s) ? s : '';
}
function safePkg(v) {
  const s = String(v || '');
  return RE_PKG.test(s) ? s : '';
}

/** 解析 threadtime 格式：12-25 19:15:54.123  1234  5678 I Tag : msg */
function parseLogLine(line) {
  const m = line.match(/^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*?)\s*:\s([\s\S]*)$/);
  if (!m) return null;
  return { t: m[1], pid: Number(m[2]), tid: Number(m[3]), level: m[4], tag: m[5].trim(), msg: m[6] };
}

const LEVEL_RANK = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5, A: 5 };

async function logcat(opts = {}) {
  const picked = await pickDevice(opts.serial || '');
  if (!picked.ok) return picked;
  const s = picked.device.serial;

  const lines = Math.min(5000, Math.max(1, Number(opts.lines) || 300));
  const pkg = safePkg(opts.pkg);
  const wantLevel = String(opts.level || '').toUpperCase().slice(0, 1);
  const minRank = LEVEL_RANK[wantLevel] != null ? LEVEL_RANK[wantLevel] : -1;
  const q = String(opts.q || '').replace(/[\r\n]/g, '').slice(0, 120).toLowerCase();

  // 先拿 pid（给了包名才拿）
  let pid = 0;
  if (pkg) {
    const pr = await run(['-s', s, 'shell', 'pidof', pkg]);
    pid = Number(String(pr.out || '').trim().split(/\s+/)[0]) || 0;
  }

  const args = ['-s', s, 'shell', 'logcat', '-d', '-t', String(lines), '-v', 'threadtime'];
  if (pid) args.push('--pid=' + pid);

  const r = await run(args, { timeout: 15000 });
  const raw = String(r.out || '');
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const p = parseLogLine(line);
    if (!p) continue;
    if (minRank >= 0 && (LEVEL_RANK[p.level] == null || LEVEL_RANK[p.level] < minRank)) continue;
    if (q && !((p.tag + ' ' + p.msg).toLowerCase().includes(q))) continue;
    rows.push(p);
  }

  // 一眼能看的关键行：崩溃/异常/ANR/致命，最多 20 条
  const KEY = /(fatal|exception|anr\b|crash|died|force ?stop|native crash|signal \d|ble|bluetooth|gatt|disconnect|timeout|refused|denied)/i;
  const highlights = rows.filter((x) => LEVEL_RANK[x.level] >= 4 || KEY.test(x.tag + x.msg)).slice(-20);

  return {
    ok: true,
    serial: s,
    pkg: pkg || '',
    pid,
    requested: lines,
    count: rows.length,
    levels: rows.reduce((a, x) => { a[x.level] = (a[x.level] || 0) + 1; return a; }, {}),
    highlights,
    lines: rows,
    raw: opts.raw ? raw.slice(-200000) : undefined,
    error: r.code === -2 ? 'adb 不可用' : (r.code !== 0 && !rows.length ? (r.err || 'logcat 返回空') : ''),
  };
}

/* ==================== 真机深调试（一）：WebView 的 CDP ====================
 *
 * 真机截图只能看到"画面长什么样"，看不到"为什么长这样"。要看 WebView 里的
 * DOM、JS 变量、console 报错，只能走 Chrome DevTools Protocol —— 也就是
 * adb forward 到 webview_devtools_remote_<pid>，再在其上跑 WebSocket。
 *
 * 为什么不用 chrome-remote-interface / ws：本工程零依赖且 pkg 打 node18，
 * node18 没有全局 WebSocket，只能自己实现（见 server/features/cdp.js）。
 *
 * 端口策略：不要写死 9222（常被别的调试占用）。每次从 9300 起找一个本机空闲端口。
 */

const CDP_PORT_BASE = 9300;
const CDP_PORT_MAX = 9400;
const DIAG_REMOTE_PORT = 8777;   // aiglasses 等端侧 app 自带的诊断口（仅 debuggable 开）
const RE_CDP_SOCKET = /^webview_devtools_remote_\d{1,8}$/;

/** 找一个本机空闲监听端口（[from, to] 闭区间；找不到返回 0） */
function pickLocalPort(from, to) {
  const lo = Number(from) || CDP_PORT_BASE;
  const hi = Number(to) || CDP_PORT_MAX;
  return new Promise((resolve) => {
    let port = lo;
    const step = () => {
      if (port > hi) return resolve(0);
      const s = net.createServer();
      s.once('error', () => { port++; setImmediate(step); });
      s.once('listening', () => s.close(() => resolve(port)));
      s.listen(port, '127.0.0.1');
    };
    step();
  });
}

/** 取一个本机端口上的 JSON（只用于 127.0.0.1 上的 adb forward 端口） */
function localJson(port, path, timeout = 8000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path, timeout }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve({ ok: true, status: res.statusCode, data: JSON.parse(d) }); }
        catch (_) { resolve({ ok: false, status: res.statusCode, code: 'NOT_JSON', error: String(d).slice(0, 300) }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, code: 'CONNECT_FAIL', error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 'TIMEOUT', error: '本机端口无响应' }); });
  });
}

/** 从 /proc/net/unix 找所有 webview 调试 socket（含 pid） */
async function findWebviewSockets(serial) {
  const r = await run(['-s', serial, 'shell', 'cat /proc/net/unix']);
  if (r.code === -2) return { ok: false, code: 'NO_ADB', error: r.err };
  if (r.code !== 0) return { ok: false, code: 'NO_PROC', error: r.err || '读不到 /proc/net/unix' };
  const sockets = [];
  const seen = new Set();
  for (const line of String(r.out || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const m = t.match(/@?(webview_devtools_remote_(\d+))$/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    sockets.push({ socket: m[1], pid: Number(m[2]) });
  }
  return {
    ok: sockets.length > 0,
    sockets,
    code: sockets.length ? '' : 'NO_CDP_SOCKET',
    error: sockets.length ? '' : '没有 webview_devtools_remote_*：这个 app 没开 WebView 调试（要 debuggable 包且未关闭调试）',
  };
}

/** 给某个 serial 建立到 webview 调试口的 forward，返回可用页面清单 */
async function cdpBind(opts = {}) {
  const picked = await pickDevice(opts.serial);
  if (!picked.ok) return picked;
  const serial = picked.device.serial;

  let socket = String(opts.socket || '').trim();
  if (socket) {
    if (!RE_CDP_SOCKET.test(socket)) return { ok: false, code: 'BAD_SOCKET', error: 'socket 名不合法（形如 webview_devtools_remote_12345）' };
  } else {
    const found = await findWebviewSockets(serial);
    if (!found.ok) return { ok: false, code: found.code || 'NO_CDP_SOCKET', error: found.error, serial };
    // 优先选前台应用对应的那个 socket，避免连到后台 WebView
    let frontPid = 0;
    try {
      const info = await deviceInfo(serial);
      const front = info && info.ok ? String(info.front || '') : '';
      if (front && front !== '-' && safePkg(front.split('/')[0])) {
        const pr = await run(['-s', serial, 'shell', 'pidof ' + front.split('/')[0]]);
        frontPid = Number(String(pr.out || '').trim().split(/\s+/)[0]) || 0;
      }
    } catch (_) { /* 前台探测失败不致命，退回第一个 socket */ }
    const hit = found.sockets.find((s) => s.pid === frontPid) || found.sockets[0];
    socket = hit.socket;
  }

  // 已有同 serial+socket 的可用转发就复用，省一次 forward 抖动
  if (cdpBind._cache && cdpBind._cache.serial === serial && cdpBind._cache.socket === socket) {
    const probe = await localJson(cdpBind._cache.port, '/json/list', 4000);
    if (probe.ok) {
      return { ok: true, serial, socket, port: cdpBind._cache.port, pages: normalizePages(probe.data), reused: true };
    }
  }

  const port = Number(opts.port) || await pickLocalPort();
  if (!port) return { ok: false, code: 'NO_FREE_PORT', error: '本机 9300-9400 没有空闲端口' };

  await run(['-s', serial, 'forward', '--remove', 'tcp:' + port]);
  const fw = await run(['-s', serial, 'forward', 'tcp:' + port, 'localabstract:' + socket]);
  if (fw.code !== 0) return { ok: false, code: 'FORWARD_FAIL', error: (fw.err || fw.out || 'adb forward 失败').trim(), serial, socket };

  const listed = await localJson(port, '/json/list');
  if (!listed.ok) {
    return { ok: false, code: listed.code || 'CDP_LIST_FAIL', error: listed.error, serial, socket, port };
  }

  cdpBind._cache = { serial, socket, port, at: Date.now() };
  return { ok: true, serial, socket, port, pages: normalizePages(listed.data) };
}

/** CDP 只返回数组；这里统一成精简结构，去掉用不上的字段 */
function normalizePages(data) {
  const arr = Array.isArray(data) ? data : [data];
  return arr.filter(Boolean).map((p) => ({
    id: p.id,
    type: p.type,
    title: p.title,
    url: p.url,
    wsUrl: p.webSocketDebuggerUrl,
  }));
}

/** 在真机 WebView 里执行一段 JS，返回结构化结果 */
async function cdpEval(opts = {}) {
  const expr = String(opts.expr || opts.js || '');
  if (!expr.trim()) return { ok: false, code: 'EMPTY_EXPR', error: '缺表达式 expr' };
  if (expr.length > cdp.MAX_EXPR) return { ok: false, code: 'EXPR_TOO_LONG', error: '表达式超长（上限 ' + cdp.MAX_EXPR + ' 字符）' };

  const bind = await cdpBind({ serial: opts.serial, socket: opts.socket, port: opts.port });
  if (!bind.ok) return bind;

  const pages = bind.pages.filter((p) => p.type === 'page');
  if (!pages.length) return { ok: false, code: 'NO_PAGE', error: '这个 WebView 上没有 page 目标（可能只有 iframe/worker）', serial: bind.serial, port: bind.port };
  const target = (opts.targetId && pages.find((p) => p.id === opts.targetId)) || pages[0];
  if (!target.wsUrl) return { ok: false, code: 'NO_WS_URL', error: '目标没有 webSocketDebuggerUrl' };

  const r = await cdp.evaluate(target.wsUrl, expr, { timeout: opts.timeout });
  return {
    ok: r.ok,
    serial: bind.serial,
    socket: bind.socket,
    port: bind.port,
    targetId: target.id,
    title: target.title,
    url: target.url,
    code: r.code || '',
    error: r.error || '',
    type: r.type || '',
    value: r.value,
    truncated: !!r.truncated,
  };
}

/* ==================== 真机深调试（二）：应用内诊断口 ====================
 *
 * 有些端侧 app（如 aiglasses）自带 HTTP 诊断服务（手机侧 8777，仅 debuggable 开），
 * 里面是它自己的 StateStore 真值 —— 比在电脑侧从截图/日志反推准得多。
 * 这里只做 GET 透传，不改状态。
 */

async function diagCall(opts = {}) {
  const path = String(opts.path || '/info');
  // 白名单：只允许单段路径 + 简单查询串；显式拒绝 . / .. / 反斜杠 / 百分号编码的穿越
  if (
    !/^\/[A-Za-z0-9_\-/]*(\?[A-Za-z0-9_\-=&%.]*)?$/.test(path) ||
    path.includes('..') ||
    path.includes('\\') ||
    /%2e|%2f|%5c/i.test(path)
  ) {
    return { ok: false, code: 'BAD_PATH', error: '诊断路径不合法（只允许 /xxx 与简单查询串）' };
  }
  const picked = await pickDevice(opts.serial);
  if (!picked.ok) return picked;
  const serial = picked.device.serial;

  const port = Number(opts.port) || await pickLocalPort(CDP_PORT_MAX + 1, CDP_PORT_MAX + 60);
  if (!port) return { ok: false, code: 'NO_FREE_PORT', error: '本机没有空闲端口做转发' };

  await run(['-s', serial, 'forward', '--remove', 'tcp:' + port]);
  const fw = await run(['-s', serial, 'forward', 'tcp:' + port, 'tcp:' + DIAG_REMOTE_PORT]);
  if (fw.code !== 0) {
    return { ok: false, code: 'FORWARD_FAIL', error: (fw.err || fw.out || 'adb forward 失败').trim(), serial };
  }

  const r = await localJson(port, path, 8000);
  // 探测完就撤掉转发，不在电脑上留一个可能被别人读到 app 状态的端口
  try { await run(['-s', serial, 'forward', '--remove', 'tcp:' + port]); } catch (_) {}

  if (!r.ok) {
    return {
      ok: false,
      serial,
      code: r.code === 'CONNECT_FAIL' ? 'DIAG_CLOSED' : (r.code || 'DIAG_FAIL'),
      error: r.code === 'CONNECT_FAIL'
        ? '手机侧 ' + DIAG_REMOTE_PORT + ' 没开：这个 app 不是诊断版（release 不开端口），或该 app 没有内建诊断服务'
        : r.error,
    };
  }
  // app 自己的路由不匹配时会回 404 + 一段 JSON，不能把 4xx/5xx 当成功
  if (r.status && r.status >= 400) {
    return {
      ok: false,
      serial,
      path,
      status: r.status,
      code: 'DIAG_HTTP_' + r.status,
      error: '诊断口返回 HTTP ' + r.status + '（路径不存在？）',
      data: r.data,
    };
  }
  return { ok: true, serial, path, status: r.status, data: r.data };
}

/** 一段字节的指纹：字节数 + sha256 + md5，三个都给，方便人工拿去做独立复核 */
function fingerprint(buf) {
  return {
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    md5: crypto.createHash('md5').update(buf).digest('hex'),
  };
}

/** 把 file 参数解析成绝对路径，并限制在当前项目根内（防止变成任意文件读取） */
function resolveInsideRoot(file, root) {
  if (!file) return { err: 'NO_FILE' };
  const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(root || process.cwd(), file);
  if (root) {
    const rel = path.relative(path.resolve(root), abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { err: 'OUT_OF_ROOT', abs };
  }
  return { abs };
}

/** 猜「跑 HUD 的那个包名」：带 WebView 调试 socket 的进程 > 当前前台 App */
async function guessPkg(serial) {
  // ① WebView 调试 socket 里带着 pid，/proc/<pid>/cmdline 就是包名。这才是有 WebView 的那个 App。
  const sock = await run(['-s', serial, 'shell', 'cat /proc/net/unix | grep webview_devtools_remote']);
  const pids = [...new Set([...String(sock.out || '').matchAll(/webview_devtools_remote_(\d+)/g)].map((m) => m[1]))];
  for (const pid of pids) {
    const c = await run(['-s', serial, 'shell', 'cat /proc/' + pid + '/cmdline']);
    const name = String(c.out || '').split('\u0000')[0].trim();
    if (/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(name)) return name;
  }
  // ② 退到前台 App
  const w = await run(['-s', serial, 'shell', 'dumpsys window | grep mFocusedApp']);
  const m = String(w.out || '').match(/([A-Za-z0-9_.]+)\/[A-Za-z0-9_.$]+/);
  return m ? m[1] : '';
}

/**
 * 「清源」：真机上跑的到底是不是当前打开的这份源码。
 *
 * 为什么只认字节，不认运行时 DOM：
 *   真机 WebView 有 AndroidBridge，本地 iframe 没有，部分模块启动不了，
 *   节点数 / [id] 集合必然不同 —— 那是渲染环境差异，不是版本差异。
 *   早先用 id 集合 Jaccard 重合率（74%）判「不同源」就是这条错路（真机 69 id / 源码 60 id）。
 *   能定论的只有一件事：把真机 base.apk 里那份 assets 文件取出来算 hash，和本地文件比。
 *
 * 三层证据（逐层都能被第三方复核）：
 *   ① 字节数 + sha256：包内页面 vs 本地文件        ← 结论只由这层给
 *   ② versionName / versionCode / firstInstall / lastUpdate + 本地 mtime  ← 时间线自证
 *   ③ 真机 base.apk 的路径与体积                   ← 说明取的是哪个包
 *
 * 注意：APK 内 zip 时间戳是 DOS 占位值（1981/01/01），不可作时间依据，所以一律用 dumpsys 的安装时间。
 */
async function provenance(opts = {}) {
  const picked = await pickDevice(opts.serial || '');
  if (!picked.ok) return picked;
  const s = picked.device.serial;

  // 包名：显式传 → 否则按「谁开着 WebView」推，再退到前台 App
  let pkg = safePkg(opts.pkg || '');
  if (!pkg) pkg = await guessPkg(s);
  if (!pkg) return { ok: false, code: 'NO_PKG', error: '取不到目标包名：让应用在前台，或显式传 pkg' };

  // 真机包位置 + 安装版号 + 安装时间
  const pp = await run(['-s', s, 'shell', 'pm', 'path', pkg]);
  const base = String(pp.out || '').split(/\r?\n/)
    .map((l) => l.replace(/^package:/, '').trim()).filter(Boolean)[0] || '';
  if (!base) return { ok: false, code: 'NO_APK', error: 'pm path 取不到 base.apk，包名对吗：' + pkg };

  const ds = await run(['-s', s, 'shell', 'dumpsys', 'package', pkg]);
  const d = String(ds.out || '');
  const grab = (re) => { const m = d.match(re); return m ? m[1].trim() : ''; };
  const device = {
    serial: s,
    pkg,
    versionName: grab(/versionName=(\S+)/),
    versionCode: Number(grab(/versionCode=(\d+)/) || 0),
    firstInstall: grab(/firstInstallTime=([\d\-: ]+)/),
    lastUpdate: grab(/lastUpdateTime=([\d\-: ]+)/),
    apkPath: base,
    apkBytes: 0,
  };
  const ls = await run(['-s', s, 'shell', 'ls', '-l', base]);
  const lsCols = String(ls.out || '').trim().split(/\s+/);
  if (lsCols.length > 4 && /^\d+$/.test(lsCols[4])) device.apkBytes = Number(lsCols[4]);

  // 从真机包里把目标 assets 文件直出成 Buffer（二进制安全：绝不经过字符串）
  const asset = String(opts.asset || 'assets/hud/index.html').replace(/^[/\\]+/, '');
  let rbuf;
  try {
    rbuf = await runBinary(['-s', s, 'exec-out', 'unzip', '-p', base, asset], { timeout: 30000 });
  } catch (e) {
    const msg = String((e && e.message) || e).trim();
    // unzip 遇到不存在的条目时退出码可能是 0 只是没输出，这里要分清"没这个文件"和"没 unzip"
    const missing = /^exit\s+0$/i.test(msg) || /No such file/i.test(msg) || /cannot find/i.test(msg);
    return {
      ok: false,
      code: missing ? 'ASSET_NOT_FOUND' : 'NO_UNZIP',
      error: missing
        ? ('这个包的 assets 里没有 ' + asset)
        : ('取不出包内 ' + asset + '（手机缺 unzip？）：' + msg),
      device,
      asset,
    };
  }
  const remote = fingerprint(rbuf);
  device.asset = { name: asset, ...remote };

  // 本地文件（限制在项目根内）
  const r = resolveInsideRoot(opts.file, opts.root);
  if (r.err) {
    return { ok: false, code: r.err, error: r.err === 'OUT_OF_ROOT' ? '文件不在当前项目根内：' + r.abs : '要传本地文件（项目内相对路径或绝对路径）', device, asset };
  }
  let lbuf;
  let lst;
  try {
    lbuf = fs.readFileSync(r.abs);
    lst = fs.statSync(r.abs);
  } catch (e) {
    return { ok: false, code: 'LOCAL_MISSING', error: '读不到本地文件：' + r.abs, device, asset };
  }
  const local = { file: r.abs, ...fingerprint(lbuf), mtime: lst.mtime.toISOString(), mtimeMs: lst.mtimeMs };

  const same = remote.sha256 === local.sha256;
  const bytesSame = remote.bytes === local.bytes;
  let reason;
  if (same) {
    reason = '同源：真机包内 ' + asset + ' 与本地文件 sha256 完全一致（' + remote.bytes + ' B）';
  } else if (!bytesSame) {
    reason = '不同源：包内 ' + remote.bytes + ' B ≠ 本地 ' + local.bytes + ' B（差 ' +
      (remote.bytes - local.bytes > 0 ? '+' : '') + (remote.bytes - local.bytes) +
      ' B）—— 真机跑的不是这份源码';
  } else {
    reason = '不同源：字节数同为 ' + remote.bytes + ' B，但 sha256 不符，内容被改过';
  }

  return {
    ok: true,
    verdict: same ? 'same' : 'diff',
    reason,
    asset,
    device,
    local,
    hint: same ? '' : [
      device.versionName ? ('真机 ' + device.versionName + '（' + device.lastUpdate + ' 更新）') : '',
      '本地文件 ' + local.mtime.slice(0, 19).replace('T', ' ') + ' 改动',
    ].filter(Boolean).join('；'),
  };
}

/** PNG 尺寸（IHDR 前 24 字节，大端） */
function pngSize(buf) {
  if (!buf || buf.length < 24) return { width: 0, height: 0 };
  if (buf.readUInt32BE(0) !== 0x89504e47) return { width: 0, height: 0 };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

/**
 * 截图存盘：一次调用就把「真机画面」或「电脑整屏」落成 PNG 文件，路径直接可分享。
 * 为什么要有这个：沟通成本最高的不是改代码，是「我说的那个位置」到底在哪。
 * 存到 shots/ 下、文件名带时间戳，不覆盖历史，事后还能回看当时是什么样。
 */
async function saveShot(opts = {}) {
  const target = String(opts.target || 'device').toLowerCase();
  const dir = opts.dir || path.resolve(__dirname, '..', '..', '..', 'shots');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const name = (opts.name ? String(opts.name).replace(/[\\/:*?"<>|]/g, '_') + '-' : '') + stamp() + '.png';
  const out = path.join(dir, name);

  if (target === 'device') {
    const r = await screenshot(opts.serial || '');
    if (!r.ok) return { ok: false, code: r.code, error: r.error };
    fs.writeFileSync(out, r.buffer);
    const sz = pngSize(r.buffer);
    return { ok: true, target, path: out, bytes: r.bytes, width: sz.width, height: sz.height, serial: r.serial };
  }

  if (target === 'screen') {
    // 电脑整屏：交给 PowerShell 的 Drawing 栈，零依赖。多显示器只截主屏，够用
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
      '$b=[Windows.Forms.Screen]::PrimaryScreen.Bounds',
      '$bmp=New-Object Drawing.Bitmap $b.Width,$b.Height',
      '$g=[Drawing.Graphics]::FromImage($bmp)',
      '$g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size)',
      "$bmp.Save('" + out.replace(/'/g, "''") + "',[Drawing.Imaging.ImageFormat]::Png)",
      '$g.Dispose(); $bmp.Dispose()',
    ].join('; ');
    const r = await new Promise((resolve) => {
      const p = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
      let err = '';
      let done = false;
      // 必须自带超时：powershell 加载 System.Windows.Forms 偶尔会卡住，
      // 没有超时就是请求永不返回 —— 前端表现是"点了截图，一直停在截图中，不退出"。
      const kill = setTimeout(() => {
        if (done) return;
        done = true;
        try { p.kill(); } catch (_) {}
        resolve({ code: -1, err: 'SCREEN_TIMEOUT' });
      }, opts.timeout || 15000);
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => { if (done) return; done = true; clearTimeout(kill); resolve({ code: -1, err: String(e && e.message || e) }); });
      p.on('close', (code) => { if (done) return; done = true; clearTimeout(kill); resolve({ code, err }); });
    });
    if (r.err === 'SCREEN_TIMEOUT') return { ok: false, code: 'SCREEN_TIMEOUT', error: 'PowerShell 截屏 15 秒没返回，已中止（再点一次通常就好）' };
    if (r.code !== 0) return { ok: false, code: 'SCREEN_FAIL', error: r.err || ('powershell exit ' + r.code) };
    let buf;
    try { buf = fs.readFileSync(out); } catch (e) { return { ok: false, code: 'NO_FILE', error: String(e && e.message || e) }; }
    const sz = pngSize(buf);
    return { ok: true, target, path: out, bytes: buf.length, width: sz.width, height: sz.height };
  }

  return { ok: false, code: 'BAD_TARGET', error: 'target 只支持 device / screen' };
}

function registerDevice(router, ctx) {
  // 列设备
  const listRoute = async (c) => {
    const r = await listDevices();
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 设备事实（型号/分辨率/密度/逻辑视口/方向/前台包/WebView 调试可用性）
  const infoRoute = async (c) => {
    const r = await deviceInfo(c.query.serial || '');
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 真机画面：直接回 PNG 字节
  const shotRoute = async (c) => {
    const r = await screenshot(c.query.serial || '');
    if (!r.ok) return send(c.res, 503, { ok: false, code: r.code, error: r.error });
    send(c.res, 200, r.buffer, {
      'Content-Type': 'image/png',
      'Content-Length': r.bytes,
      'Cache-Control': 'no-store, max-age=0',
      'X-Device-Serial': r.serial,
    });
  };

  // 日志快照（可以只读地看："BLE 为什么断开"）
  const logcatRoute = async (c) => {
    const r = await logcat({
      serial: c.query.serial,
      pkg: c.query.pkg,
      lines: c.query.lines,
      level: c.query.level,
      q: c.query.q,
      raw: c.query.raw === '1' || c.query.raw === 'true',
    });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // WebView CDP 绑定（拿页面清单）
  const cdpBindRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object') ? c.body : (c.query || {});
    const r = await cdpBind({ serial: q.serial, socket: q.socket, port: q.port });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // WebView 页面清单（不重新绑定时也可查）
  const cdpPagesRoute = async (c) => {
    const r = await cdpBind({ serial: c.query.serial, socket: c.query.socket, port: c.query.port });
    send(c.res, r.ok ? 200 : 503, r.ok ? { ok: true, serial: r.serial, socket: r.socket, port: r.port, pages: r.pages } : r);
  };

  // 在真机 WebView 里执行 JS（等价远程 DevTools 控制台）
  const cdpEvalRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object') ? c.body : (c.query || {});
    const r = await cdpEval({
      serial: q.serial, socket: q.socket, port: q.port,
      expr: q.expr || q.js, targetId: q.targetId, timeout: q.timeout,
    });
    send(c.res, r.ok ? 200 : (r.code === 'JS_EXCEPTION' ? 400 : 503), r);
  };

  // 应用内诊断口透传（GET 只读）
  const diagRoute = async (c) => {
    const r = await diagCall({ serial: c.query.serial, path: c.query.path || '/info', port: c.query.port });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 清源：真机包内那份 assets 页面 vs 本地文件，按字节比，给版号与时间
  const provenanceRoute = async (c) => {
    const root = (ctx && ctx.session && ctx.session.root) || '';
    const r = await provenance({
      serial: c.query.serial,
      pkg: c.query.pkg,
      asset: c.query.asset,
      file: c.query.file,
      root,
    });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 截图存盘（真机画面 / 电脑整屏）：沟通时直接甩文件路径，不靠嘴描述位置
  const shotSaveRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object') ? c.body : (c.query || {});
    const r = await saveShot({ target: q.target, dir: q.dir, name: q.name, serial: q.serial });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // Router 两种写法都兼容：有 get() 就用 get()，否则退回 add()
  if (typeof router.get === 'function') {
    router.get('/api/device/list', listRoute);
    router.get('/api/device/info', infoRoute);
    router.get('/api/device/shot', shotRoute);
    router.get('/api/device/logcat', logcatRoute);
    router.get('/api/device/cdp/pages', cdpPagesRoute);
    router.post('/api/device/cdp/bind', cdpBindRoute);
    router.post('/api/device/cdp/eval', cdpEvalRoute);
    router.get('/api/device/diag', diagRoute);
    router.get('/api/device/provenance', provenanceRoute);
    router.post('/api/shot/save', shotSaveRoute);
    router.get('/api/shot/save', shotSaveRoute);
  } else {
    router.add('GET', '/api/device/list', listRoute);
    router.add('GET', '/api/device/info', infoRoute);
    router.add('GET', '/api/device/shot', shotRoute);
    router.add('GET', '/api/device/logcat', logcatRoute);
    router.add('GET', '/api/device/cdp/pages', cdpPagesRoute);
    router.add('POST', '/api/device/cdp/bind', cdpBindRoute);
    router.add('POST', '/api/device/cdp/eval', cdpEvalRoute);
    router.add('GET', '/api/device/diag', diagRoute);
    router.add('GET', '/api/device/provenance', provenanceRoute);
    router.add('POST', '/api/shot/save', shotSaveRoute);
    router.add('GET', '/api/shot/save', shotSaveRoute);
  }
}

module.exports = {
  registerDevice,
  listDevices,
  deviceInfo,
  screenshot,
  logcat,
  cdpBind,
  cdpEval,
  diagCall,
  provenance,
  guessPkg,
  fingerprint,
  saveShot,
  pngSize,
  findWebviewSockets,
  pickLocalPort,
  parseLogLine,
  parseWindowFacts,
  parseWm,
  findAdb,
  run,
  runBinary,
  ADB,
};
