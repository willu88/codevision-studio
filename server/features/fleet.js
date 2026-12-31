/**
 * fleet.js —— 「电脑连手机」真机互联底座（移植自汤元 QW Phone Fleet Control）
 *
 * 来源：D:\tangyuan\docs\PC手机互联.md（技成文件）+ D:\phone-fleet-ctl\pc\ctl.py
 *
 * 一件必须先讲清的事实（这本工具最容易背错锅的地方）：
 *   本模块只是**客户端**。它能不能调到东西，100% 取决于手机那个 App 有没有主动开放通道：
 *     · App 内置 DiagServer 并 start()  → 才有 :8778/:8777 控制口（ping/info/state/log/config/inject）
 *     · App 是 debug 包（debuggable）    → Android 才开 webview_devtools_remote_<pid>，CDP 才能执行 JS
 *   换 release 包，两条通道同时失效。所以 probe() 的输出不是"工具自带能力"，而是"宿主条件体检"。
 *
 * 协议（与手机侧一致）：
 *   GET  /ping            → {ok, app}
 *   GET  /info | /state   → App 名 / 机型 / 端口 / 当前 KV 配置
 *   GET  /log             → 尾部日志
 *   GET|POST /config      → 通用 KV 热更
 *   POST /inject {text}   → 注入测试输入跑业务链
 *   安全版另需 X-Ty-Ts / X-Ty-Sig = HMAC_SHA256(secret, "<ts>.<body>")（hex 小写，容差 60s）
 *
 * 连接两条路：
 *   · adb 转发：adb -s <serial> forward tcp:<本地> tcp:<远端>，再打 http://127.0.0.1:<本地>
 *   · 局域网直连：http://<手机IP>:<远端>（需同网段）
 *
 * 零依赖：只用 node 内置 http/crypto/fs，pkg(node18) 可直接打。
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { run, pickLocalPort, findWebviewSockets } = require('./device');

/** adb forward 本地端口段（与 device.js 的 CDP 9300+ / 诊断口 9401+ 互不干扰） */
const FORWARD_PORT_FROM = 18800;
const FORWARD_PORT_TO = 19000;

/** App 侧诊断口候选：标准 fleet 是 8778，AI 眼镜/TransLite 的变体是 8777 */
const DEFAULT_REMOTE_PORTS = [8778, 8777];

/** 允许的命令面（与手机侧 DiagServer 收窄面一致，绝不透传任意路径） */
const SAFE_CMDS = new Set(['ping', 'info', 'state', 'log', 'config', 'inject']);

const RE_SERIAL = /^[A-Za-z0-9._:-]{1,64}$/;
const RE_PKG = /^[A-Za-z0-9._]{1,120}$/;
const RE_HOST = /^[A-Za-z0-9._:-]{1,64}$/;

/** `${serial}:${remotePort}` -> 本地端口 */
const forwards = new Map();

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function bad(code, extra) {
  return Object.assign({ ok: false, code }, extra || {});
}

/** 共享密钥：环境变量优先，其次汤元生态固定位置，都没有则不带签名 */
function fleetSecret() {
  if (process.env.FLEET_SECRET) return String(process.env.FLEET_SECRET).trim();
  try {
    const p = path.join('D:', 'tangyuan', 'config', 'eco', 'fleet_secret.txt');
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  } catch (_) {}
  return '';
}

/**
 * 打一条 HTTP 到手机控制口。
 * @param {string} baseUrl  http://127.0.0.1:18800 或 http://192.168.8.3:8778
 * @param {string} p        /ping | /state ...
 */
function httpCall(baseUrl, p, opts = {}) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(p, baseUrl);
    } catch (_) {
      return resolve(bad('BAD_URL'));
    }
    if (!/^https?:$/.test(u.protocol)) return resolve(bad('BAD_PROTOCOL'));

    const isWrite = opts.method === 'POST';
    const body = isWrite ? JSON.stringify(opts.body || {}) : '';
    const headers = {};
    if (isWrite) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const secret = opts.secret === undefined ? '' : opts.secret;
    if (secret) {
      const ts = String(Date.now());
      const sig = crypto.createHmac('sha256', secret).update(ts + '.' + body).digest('hex');
      headers['X-Ty-Ts'] = ts;
      headers['X-Ty-Sig'] = sig;
    }

    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method: isWrite ? 'POST' : 'GET',
        headers,
        timeout: opts.timeout || 8000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = JSON.parse(text);
          } catch (_) {}
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            data,
            text: text.slice(0, 200000),
          });
        });
      }
    );

    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    req.on('timeout', () => {
      try {
        req.destroy();
      } catch (_) {}
      finish(bad('TIMEOUT', { hint: '端口没在监听，或 App 没 start() DiagServer' }));
    });
    req.on('error', (e) => finish(bad('CONNECT_FAIL', { error: String((e && e.message) || e) })));
    if (isWrite) req.write(body);
    req.end();
  });
}

/** 建（或复用）adb forward；本地端口按 serial+remote 缓存，验证后复用 */
async function ensureForward(serial, remotePort) {
  if (!RE_SERIAL.test(String(serial || ''))) return bad('BAD_SERIAL');
  const remote = Number(remotePort) || 8778;
  const key = serial + ':' + remote;

  // ① 先看手机侧是否已经有一条到该远端的转发（例如手工建的 tcp:8777 tcp:8777）——有就直接用，不另起
  const list0 = await run(['-s', serial, 'forward', '--list']);
  if (list0.code === 0) {
    const re = new RegExp('^\\S+\\s+tcp:(\\d+)\\s+tcp:' + remote + '\\s*$');
    for (const line of String(list0.out || '').split(/\r?\n/)) {
      const m = re.exec(line.trim());
      if (m) {
        const lp = Number(m[1]);
        forwards.set(key, lp);
        return { ok: true, localPort: lp, remotePort: remote, cached: true, reused: true };
      }
    }
  }

  // ② 缓存命中再校验
  if (forwards.has(key)) {
    const lp = forwards.get(key);
    if (list0.code === 0 && list0.out.includes('tcp:' + lp + ' tcp:' + remote)) {
      return { ok: true, localPort: lp, remotePort: remote, cached: true };
    }
    forwards.delete(key);
  }

  // ③ 新建
  const lp = pickLocalPort(FORWARD_PORT_FROM, FORWARD_PORT_TO);
  if (!lp) return bad('NO_FREE_PORT', { from: FORWARD_PORT_FROM, to: FORWARD_PORT_TO });

  const r = await run(['-s', serial, 'forward', 'tcp:' + lp, 'tcp:' + remote]);
  if (r.code !== 0) {
    return bad('FORWARD_FAIL', { error: (r.err || r.out || '').trim().slice(0, 400), localPort: lp, remotePort: remote });
  }
  forwards.set(serial + ':' + remote, lp);
  return { ok: true, localPort: lp, remotePort: remote, cached: false };
}

/** 撤掉 adb forward（用完即撤，减少端口占用） */
async function removeForward(serial, remotePort) {
  const remote = Number(remotePort) || 8778;
  const key = String(serial || '') + ':' + remote;
  const lp = forwards.get(key);
  if (!lp) return { ok: true, removed: false, reason: 'NO_FORWARD' };
  await run(['-s', serial, 'forward', '--remove', 'tcp:' + lp]);
  forwards.delete(key);
  return { ok: true, removed: true, localPort: lp };
}

/**
 * 把「怎么找到这台手机」解析成一个可打的 baseUrl。
 * 优先级：host 直连 > serial + adb forward。
 */
async function resolveBase(opts = {}) {
  if (opts.host) {
    if (!RE_HOST.test(String(opts.host))) return bad('BAD_HOST');
    const host = /:\d+$/.test(opts.host) ? opts.host : opts.host + ':' + (Number(opts.remotePort) || 8778);
    return { ok: true, baseUrl: 'http://' + host, via: 'host', host };
  }
  if (!opts.serial) return bad('NO_TARGET', { hint: '需要 serial（adb）或 host（局域网）' });
  const f = await ensureForward(opts.serial, opts.remotePort);
  if (!f.ok) return f;
  return {
    ok: true,
    baseUrl: 'http://127.0.0.1:' + f.localPort,
    via: 'adb',
    serial: opts.serial,
    localPort: f.localPort,
    remotePort: f.remotePort,
  };
}

/* ------------------------------------------------------------------ *
 * 宿主条件体检（本模块的关键：分清"工具能力"与"App 开放了通道"）
 * ------------------------------------------------------------------ */

/** 读手机侧 /proc/net/tcp 与 tcp6，看哪些端口处于 LISTEN(0A) */
async function listeningPorts(serial, ports) {
  const found = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const r = await run(['-s', serial, 'shell', 'cat', file], { timeout: 8000 });
    if (r.code !== 0 || !r.out) continue;
    for (const port of ports) {
      if (found.includes(port)) continue;
      const hex = port.toString(16).toUpperCase().padStart(4, '0');
      // 行格式: sl local_address rem_address st ...
      // 真值样例： 0: 00000000000000000000000000000000:2249 00000000000000000000000000000000:0000 0A ...
      // 远端地址本身带冒号且长度可达 37 字符，所以不能用 [0-9A-Fa-f]{8,32} 去卡
      const re = new RegExp(':' + hex + '\\s+[0-9A-Fa-f:]{8,40}\\s+0A');
      if (re.test(r.out)) found.push(port);
    }
  }
  return found;
}

/**
 * 真机调试前提体检。
 * 回答的不是"我们的工具有多强"，而是"这台手机这个包，此刻允许我们做哪些事"。
 */
async function probe(opts = {}) {
  const serial = opts.serial;
  if (!RE_SERIAL.test(String(serial || ''))) return bad('BAD_SERIAL');

  const out = {
    ok: true,
    serial,
    pkg: '',
    device: {},
    app: {},
    channels: { diag: [], cdp: {}, runAs: false },
    usable: [],
    blocked: [],
    verdict: '',
  };

  // 1) 设备在不在
  const devs = await run(['devices', '-l']);
  const line = (devs.out || '')
    .split(/\r?\n/)
    .find((l) => l.startsWith(serial + '\t') || l.startsWith(serial + ' '));
  if (!line) {
    return bad('NO_DEVICE', { devices: (devs.out || '').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('List')) });
  }
  const state = (line.split(/\s+/)[1] || '').trim();
  out.device.state = state;
  const modelM = /model:(\S+)/.exec(line);
  if (modelM) out.device.model = modelM[1];

  if (state !== 'device') {
    out.blocked.push({ what: 'adb 连接', why: 'device 状态是 ' + state + '（unauthorized 需在手机上点允许调试）' });
  }

  // 2) 前台包名
  let pkg = opts.pkg && RE_PKG.test(opts.pkg) ? opts.pkg : '';
  if (!pkg) {
    const fp = await run(['-s', serial, 'shell', 'dumpsys', 'window'], { timeout: 10000 });
    const m = /mCurrentFocus=Window\{[0-9a-f]+\s+u0\s+([A-Za-z0-9._]+)\//.exec(fp.out || '');
    if (m) pkg = m[1];
  }
  out.pkg = pkg;

  // 3) debuggable（决定 CDP 是否可能开）
  if (pkg && RE_PKG.test(pkg)) {
    const dump = await run(['-s', serial, 'shell', 'dumpsys', 'package', pkg], { timeout: 15000 });
    const text = dump.out || '';
    if (dump.code === 0 && text) {
      out.app.installed = true;
      const vm = /versionName=(\S+)/.exec(text);
      if (vm) out.app.versionName = vm[1];
      out.app.debuggable = /pkgFlags=\[[^\]]*\bDEBUGGABLE\b/.test(text) || /\bfLAGS=[^\n]*\bDEBUGGABLE\b/.test(text);
      const sm = /signatures=\[?([0-9a-f]+)/i.exec(text);
      if (sm) out.app.certPrefix = sm[1].slice(0, 12);
    } else {
      out.app.installed = false;
    }

    // 4) run-as（debug 包才可用）
    const ra = await run(['-s', serial, 'shell', 'run-as', pkg, 'id'], { timeout: 8000 });
    out.channels.runAs = ra.code === 0 && /uid=\d+/.test(ra.out || '');
  }

  // 5) DiagServer 控制口（App 主动 start 才有）
  //    注意：不是每个 App 都装标准 fleet 版。实测 AI 眼镜这一版只有 /info /state /log，
  //    没有 /ping 和 /config —— 所以存活判定必须"逐端点探"，不能拿 /ping 当唯一裁判。
  const EPS = ['ping', 'info', 'state', 'log', 'config'];
  const listen = await listeningPorts(serial, DEFAULT_REMOTE_PORTS);
  for (const port of listen) {
    const f = await ensureForward(serial, port);
    if (!f.ok) {
      out.channels.diag.push({ port, listening: true, ok: false, code: f.code, error: f.error || '' });
      continue;
    }
    const base = 'http://127.0.0.1:' + f.localPort;
    const endpoints = {};
    let infoData = null;
    for (const ep of EPS) {
      const t = await httpCall(base, '/' + ep, { secret: fleetSecret(), timeout: 4000 });
      endpoints[ep] = !!t.ok;
      if (ep === 'info' && t.ok && t.data) infoData = t.data;
    }
    const alive = EPS.some((ep) => endpoints[ep]);
    out.channels.diag.push({
      port,
      listening: true,
      ok: alive,
      endpoints,
      app: (infoData && (infoData.app || infoData.label || infoData.pkg)) || null,
      appVer: (infoData && (infoData.app_ver || infoData.versionName)) || null,
      variant: alive && !endpoints.ping ? '精简变体（无 /ping）' : '',
      localPort: f.localPort,
      code: alive ? '' : 'NO_ENDPOINT',
    });

    // 诊断口自己报了 debuggable，就当作第二份证词（与 dumpsys 互证）
    if (infoData && typeof infoData.debuggable === 'boolean') {
      out.app.diagSaysDebuggable = infoData.debuggable;
    }
    if (infoData && infoData.pkg && !out.pkg) out.pkg = infoData.pkg;
    if (infoData && infoData.label) out.app.label = infoData.label;
  }
  if (!listen.length) {
    out.blocked.push({ what: 'App 诊断口 :8778/:8777', why: '手机侧没有端口在监听 —— App 没内置 DiagServer，或内置了但没 start()（生产版默认关）' });
  }

  // 6) WebView 调试 socket（debug 包才由 Android 主动暴露）
  //    注意：findWebviewSockets 返回的是 {ok, sockets:[{socket,pid}], code, error}，不是数组
  const ws = await findWebviewSockets(serial);
  const socks = ws && Array.isArray(ws.sockets) ? ws.sockets : [];
  out.channels.cdp = {
    ready: socks.length > 0,
    sockets: socks.map((s) => s.socket || String(s)),
    pids: socks.map((s) => s.pid).filter(Boolean),
    error: socks.length ? '' : (ws && ws.error) || '',
  };
  if (!out.channels.cdp.ready) {
    out.blocked.push({ what: 'WebView CDP 执行 JS', why: '没有 webview_devtools_remote_* socket —— 该包不是 debuggable，Android 不会开这个口' });
  }

  // 7) 可用手段清单（真实反映宿主条件，不虚报）
  if (out.channels.cdp.ready) out.usable.push('CDP：进页面读 DOM / 执行 JS');
  const diagAlive = out.channels.diag.filter((d) => d.ok);
  if (diagAlive.length) {
    const eps = new Set();
    diagAlive.forEach((d) => Object.entries(d.endpoints || {}).forEach(([k, v]) => { if (v) eps.add(k); }));
    out.usable.push('诊断口 ' + diagAlive.map((d) => d.port).join('/') + '：' + Array.from(eps).join(' / '));
  }
  out.usable.push('adb：截图、logcat、shell、装包（不依赖 App 配合）');
  if (out.channels.runAs) out.usable.push('run-as：可拉 App 私有目录（shared_prefs / 数据库）');

  // 8) 一句话结论
  const diagOk = out.channels.diag.filter((d) => d.ok).map((d) => d.port);
  if (out.channels.cdp.ready && diagOk.length) {
    out.verdict = '全开：CDP 可执行 JS，诊断口 ' + diagOk.join('/') + ' 可读状态与日志';
  } else if (out.channels.cdp.ready) {
    out.verdict = '半开：CDP 可用（页面层能看），但 App 没开诊断口，业务状态只能从页面里抠';
  } else if (diagOk.length) {
    out.verdict = '半开：诊断口 ' + diagOk.join('/') + ' 可用，但不能执行页面 JS（包不是 debuggable）';
  } else if (state === 'device') {
    out.verdict = '仅 adb 层：截图 / logcat / shell 可用；要进页面执行 JS 或读业务状态，需 App 侧开通道';
  } else {
    out.verdict = '连不上：先解决 adb 授权';
  }

  return out;
}

/* ------------------------------------------------------------------ *
 * 命令下发
 * ------------------------------------------------------------------ */

/**
 * 对一台手机下发一条命令。
 * @param {object} opts {serial|host, remotePort, cmd, body, secret}
 */
async function cmd(opts = {}) {
  const name = String(opts.cmd || '').trim();
  if (!SAFE_CMDS.has(name)) return bad('BAD_CMD', { allowed: Array.from(SAFE_CMDS) });

  const base = await resolveBase(opts);
  if (!base.ok) return base;

  const secret = opts.secret === undefined ? fleetSecret() : String(opts.secret || '');
  const write = name === 'inject' || (name === 'config' && opts.body);
  const p = '/' + name;

  let body = null;
  if (name === 'inject') body = { text: String((opts.body && opts.body.text) || opts.text || '') };
  if (name === 'config' && write) {
    const kv = (opts.body && opts.body.kv) || opts.kv;
    if (!kv || typeof kv !== 'object') return bad('BAD_CONFIG', { hint: 'config 需要 {kv:{...}}' });
    body = kv;
  }

  const r = await httpCall(base.baseUrl, p, {
    method: write ? 'POST' : 'GET',
    body,
    secret,
    timeout: opts.timeout || 8000,
  });

  return Object.assign({}, r, {
    cmd: name,
    via: base.via,
    baseUrl: base.baseUrl,
    serial: base.serial || '',
    localPort: base.localPort || 0,
    remotePort: base.remotePort || Number(opts.remotePort) || 0,
  });
}

/** 一次拿全：ping + info + state（监测面板一次刷新用） */
async function snapshot(opts = {}) {
  const out = { ok: false, at: Date.now(), ping: null, info: null, state: null, errors: [] };
  for (const name of ['ping', 'info', 'state']) {
    const r = await cmd(Object.assign({}, opts, { cmd: name, timeout: opts.timeout || 6000 }));
    out[name] = r;
    if (!r.ok) out.errors.push(name + ':' + (r.code || r.status || 'FAIL'));
  }
  // 精简变体没有 /ping（实测 AI 眼镜 8777 只有 info/state/log），
  // 所以健康度不能只看 ping —— 任一条读通就算活着。
  out.ok = !!((out.ping && out.ping.ok) || (out.info && out.info.ok) || (out.state && out.state.ok));
  out.hasPing = !!(out.ping && out.ping.ok);
  return out;
}

/** 查注册表在线设备（:8790 独立注册表 或 :5000/eco/fleet/devices） */
async function registry(url) {
  if (!url) return bad('NO_URL');
  let u;
  try {
    u = new URL(url);
  } catch (_) {
    return bad('BAD_URL');
  }
  if (!/^https?:$/.test(u.protocol)) return bad('BAD_PROTOCOL');
  const r = await httpCall(u.origin, u.pathname + u.search, { timeout: 6000 });
  if (!r.ok) return r;
  const list = (r.data && (r.data.devices || r.data.list)) || (Array.isArray(r.data) ? r.data : []);
  return { ok: true, count: list.length, devices: list, text: r.ok ? undefined : r.text };
}

/** 已建立的转发清单（给 UI 显示） */
function forwardList() {
  const out = [];
  for (const [key, lp] of forwards.entries()) {
    const i = key.lastIndexOf(':');
    out.push({ serial: key.slice(0, i), remotePort: Number(key.slice(i + 1)), localPort: lp });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 生态腿：汤元中枢（5000 / RUFLO）
 *
 * 事实链（用户 2026-12-25 补充并已核实）：
 *   CodeVision 的 MCP 连的是汤元 API 5000，而 5000 后面挂着 RUFLO，
 *   RUFLO 已集成「电脑↔手机」这套互联工具 —— 所以本工具确实具备连手机能力，
 *   只是这条能力是从生态借的，不是我们另起一套。
 *
 * 汤元侧契约（D:\tangyuan\Compute\eco_fleet.py + web_ui_v6.py）：
 *   GET  /eco/fleet/devices          → {ok, online, devices:[{ip,port,model,app,ts}]}
 *   POST /eco/fleet/cmd  {target,cmd,arg} → {ok, results:[{device,ok,resp|error}]}
 *        target = "all" 或 "ip:port"；cmd 需 PRO 授权，否则 403
 *   签名由汤元服务端代做（HMAC 打给手机 :8778），CodeVision 不需要密钥。
 * ------------------------------------------------------------------ */

const DEFAULT_HUB = process.env.CVS_FLEET_HUB || 'http://127.0.0.1:5000';

function hubUrl(u) {
  const s = String(u || DEFAULT_HUB).trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(s) ? s : 'http://' + s;
}

/** 查汤元中枢里的在线设备 */
async function hubDevices(u) {
  const base = hubUrl(u);
  const r = await httpCall(base, '/eco/fleet/devices', { timeout: 6000 });
  if (!r.ok) {
    return bad('HUB_FAIL', {
      hub: base,
      status: r.status || 0,
      error: r.error || (r.text || '').slice(0, 200),
      hint: '本地网关没起，或该版本没有 /eco/fleet 接口',
    });
  }
  const d = r.data || {};
  return {
    ok: true,
    hub: base,
    online: d.online || (d.devices || []).length,
    devices: d.devices || [],
  };
}

/** 经汤元中枢下发命令（服务端代签 HMAC，直打手机 :8778） */
async function hubCmd(u, opts = {}) {
  const base = hubUrl(u);
  const name = String(opts.cmd || '').trim();
  if (!SAFE_CMDS.has(name)) return bad('BAD_CMD', { allowed: Array.from(SAFE_CMDS) });

  const body = {
    target: String(opts.target || 'all'),
    cmd: name,
    arg: opts.arg === undefined ? null : opts.arg,
  };
  const r = await httpCall(base, '/eco/fleet/cmd', { method: 'POST', body, timeout: 25000 });

  if (r.status === 403) {
    return { ok: false, code: 'NEED_PRO', hub: base, status: 403, error: '汤元群控需 PRO 授权（注册→升级 PRO）' };
  }
  if (!r.ok) {
    return bad('HUB_FAIL', { hub: base, status: r.status || 0, error: r.error || (r.text || '').slice(0, 300) });
  }
  const d = r.data || {};
  return {
    ok: !!d.ok,
    hub: base,
    cmd: name,
    target: body.target,
    results: d.results || [],
    error: d.error || '',
  };
}

/** 一步看清这座桥：中枢在不在、有没有设备、能不能下发 */
async function hubStatus(u) {
  const dev = await hubDevices(u);
  if (!dev.ok) return Object.assign({ usable: false }, dev);
  // 用一次无害的 ping 探授权（无设备时不下发，避免空结果误判）
  let canSend = null;
  let sendNote = '';
  if (dev.online > 0) {
    const t = await hubCmd(dev.hub, { target: 'all', cmd: 'ping' });
    canSend = !!t.ok;
    if (t.code === 'NEED_PRO') sendNote = '中枢有设备，但群控需 PRO 授权';
    else if (!t.ok) sendNote = t.error || '下发失败';
  } else {
    sendNote = '中枢在线但没有手机注册（手机 App 需设 registryUrl 指向 /eco/fleet/register 并 start）';
  }
  return {
    ok: true,
    hub: dev.hub,
    online: dev.online,
    devices: dev.devices,
    canSend,
    note: sendNote,
    usable: dev.online > 0 && canSend !== false,
  };
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

function registerFleet(router, ctx) {
  const { send } = require('../http');

  // 宿主条件体检：这台手机这个包，此刻允许做哪些调试动作
  const probeRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object' && Object.keys(c.body).length) ? c.body : (c.query || {});
    const r = await probe({ serial: q.serial, pkg: q.pkg });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 读类命令：ping / info / state / log / config(GET)
  const cmdRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object' && Object.keys(c.body).length) ? c.body : (c.query || {});
    const r = await cmd({
      serial: q.serial,
      host: q.host,
      remotePort: q.port || q.remotePort,
      cmd: q.cmd,
      secret: q.secret,
    });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 写类命令：inject / config(POST)
  const injectRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object') ? c.body : {};
    const r = await cmd({
      serial: q.serial, host: q.host, remotePort: q.port || q.remotePort,
      cmd: 'inject', body: { text: q.text }, secret: q.secret,
    });
    send(c.res, r.ok ? 200 : 503, r);
  };

  const configRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object') ? c.body : {};
    const r = await cmd({
      serial: q.serial, host: q.host, remotePort: q.port || q.remotePort,
      cmd: 'config', body: { kv: q.kv }, secret: q.secret,
    });
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 一次刷新：ping+info+state
  const snapRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object' && Object.keys(c.body).length) ? c.body : (c.query || {});
    const r = await snapshot({
      serial: q.serial, host: q.host, remotePort: q.port || q.remotePort, secret: q.secret,
    });
    send(c.res, 200, r);
  };

  // 注册表在线设备
  const regRoute = async (c) => {
    const r = await registry(c.query.url || 'http://127.0.0.1:8790/devices');
    send(c.res, r.ok ? 200 : 503, r);
  };

  // 断开转发
  const disRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object' && Object.keys(c.body).length) ? c.body : (c.query || {});
    const r = await removeForward(q.serial, q.port || q.remotePort);
    send(c.res, 200, r);
  };

  const fwdRoute = async (c) => {
    send(c.res, 200, { ok: true, forwards: forwardList(), secret: !!fleetSecret(), secretLen: fleetSecret().length });
  };

  // 生态腿：汤元中枢
  const hubRoute = async (c) => {
    const r = await hubStatus((c.query && c.query.url) || '');
    send(c.res, 200, r);
  };

  const hubCmdRoute = async (c) => {
    const q = (c.body && typeof c.body === 'object') ? c.body : {};
    const r = await hubCmd(q.url, { target: q.target, cmd: q.cmd, arg: q.arg });
    send(c.res, r.ok ? 200 : 503, r);
  };

  const R = (method, p, h) => {
    if (typeof router[method.toLowerCase()] === 'function') router[method.toLowerCase()](p, h);
    else router.add(method, p, h);
  };
  R('GET', '/api/fleet/probe', probeRoute);
  R('POST', '/api/fleet/probe', probeRoute);
  R('GET', '/api/fleet/cmd', cmdRoute);
  R('POST', '/api/fleet/inject', injectRoute);
  R('POST', '/api/fleet/config', configRoute);
  R('GET', '/api/fleet/snapshot', snapRoute);
  R('GET', '/api/fleet/registry', regRoute);
  R('POST', '/api/fleet/disconnect', disRoute);
  R('GET', '/api/fleet/forwards', fwdRoute);
  R('GET', '/api/fleet/hub', hubRoute);
  R('POST', '/api/fleet/hub/cmd', hubCmdRoute);
}

module.exports = {
  probe,
  cmd,
  snapshot,
  registry,
  ensureForward,
  removeForward,
  forwardList,
  fleetSecret,
  listeningPorts,
  registerFleet,
  hubDevices,
  hubCmd,
  hubStatus,
  DEFAULT_HUB,
  SAFE_CMDS,
  DEFAULT_REMOTE_PORTS,
  FORWARD_PORT_FROM,
  FORWARD_PORT_TO,
};
