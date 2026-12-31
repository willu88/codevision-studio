'use strict';
/**
 * gate.js — 真机测试包闸门（一条制度，落成代码）
 *
 * 制度原文（Owner 定）：
 *   APK 要上真机测试，在「编译」和「推送」之前，工具侧必须主动询问：
 *   “这个包里要加载哪些监控端口、诊断日志、端口 API？”
 *   人点了同意，才允许继续；不同意就只能停下或出纯净包。
 *
 * 为什么不能只在文档里写一句：
 *   这条规矩一旦靠人记，就会在某次赶时间时被跳过，然后真机装上去是黑盒 ——
 *   没有 8777、没有 /log、没有 /monitor，只能靠截图和猜，前面已经吃过这个亏。
 *
 * 设计上的两个自我约束（对抗式审查）：
 *   1. 「类存在」≠「运行时会开端口」。所以每项能力都拆成 declared（声明）与
 *      wired（真的接线了）两组证据，只有两组都命中才算 ok，并把命中行原文列出来，
 *      让人自己复核，不替人下"已经集成好了"的结论。
 *   2. 闸门只读源码、只写真话。不猜、不假装成功；工程不是 Android 就明说。
 *
 * 同意留痕：dataDir()/consents/consent-*.json，一次一文件，可回溯是谁在哪天放过什么包。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { dataDir, ensureDir } = require('../paths');

/** 扫描时跳过的目录：编译产物、缓存、依赖，进去只会拖慢并误判 */
const SKIP_DIR = new Set([
  'build', 'outputs', 'intermediates', '.gradle', '.git', '.idea',
  'node_modules', 'generated', 'tmp', 'assets', 'res',
]);
const EXTS = new Set(['.kt', '.java', '.gradle', '.kts']);
const MAX_FILE = 3 * 1024 * 1024;
const MAX_FILES = 4000;
const TTL = 30 * 60 * 1000;

/**
 * 五项能力清单。
 * declared = "代码里有这个东西"；wired = "这个东西真的被调用/被注册了"。
 */
const CAPS = [
  {
    key: 'diagPort',
    name: '诊断 HTTP 端口 :8777',
    why: '电脑侧不用 adb、不用反复装包，就能读真机运行态（/info /state /monitor）',
    declared: [
      { re: /ServerSocket\s*\(\s*(?:PORT|8777)\b/, need: '有 ServerSocket 绑定 8777' },
      { re: /PORT\s*=\s*8777\b/, need: '端口常量 = 8777' },
    ],
    wired: [{ re: /DiagServer\.start\s*\(/, need: '有人真的 start() 它（否则类在、端口不开）' }],
  },
  {
    key: 'logRing',
    name: '诊断日志环 /log',
    why: 'Android 10+ 普通应用读不到自己的 logcat，业务事件必须进程内自己存一份',
    declared: [{ re: /object\s+DiagLog|class\s+DiagLog/, need: '有进程内日志环' }],
    wired: [{ re: /"\/log"/, need: '/log 路由已注册' }],
  },
  {
    key: 'monitor',
    name: '监测端点 /monitor',
    why: '内存 / 线程 / CPU / 运行时长 / 投屏状态一屏读出，不靠猜',
    declared: [{ re: /"\/monitor"/, need: '/monitor 路由已注册' }],
    wired: [],
  },
  {
    key: 'cdp',
    name: 'WebView 调试口（CDP）',
    why: '能进页面读 DOM、执行 JS，配合画布拖放直接改 UI',
    declared: [{ re: /debuggable\s+true|debuggable\s*=\s*true/, need: 'gradle 里 debuggable true' }],
    wired: [{ re: /setWebContentsDebuggingEnabled|__QW_DIAG_PORT__/, need: '页面侧真的打开 / 注入' }],
  },
  {
    key: 'screen',
    name: '投屏端口 /screen',
    why: '拿真机画面出 JPEG 帧，给截图与真机参照用',
    declared: [{ re: /"\/screen"/, need: '/screen 路由已注册' }],
    wired: [{ re: /ScreenCast|MediaProjection/, need: '有实际采集实现' }],
  },
];

/** 源码根候选：独立 Android 工程、Capacitor 壳、纯 Java 工程、最后才整个工程根 */
function sourceBases(root) {
  return [
    path.join(root, 'android', 'app', 'src'),
    path.join(root, 'app', 'src'),
    path.join(root, 'src'),
    root,
  ];
}

/**
 * 构建脚本单独收一份。
 * 为什么必须单独收：`debuggable true` 写在 app/build.gradle 里，而它在 app/ 下、src/ 外，
 * 源码树扫不到。漏了它就必然误判"这个包没有 CDP 调试口"——检测器自己的假阴性最坑人。
 */
function buildScripts(root) {
  const cands = [
    path.join(root, 'app', 'build.gradle'),
    path.join(root, 'app', 'build.gradle.kts'),
    path.join(root, 'android', 'app', 'build.gradle'),
    path.join(root, 'android', 'app', 'build.gradle.kts'),
    path.join(root, 'build.gradle'),
    path.join(root, 'build.gradle.kts'),
    path.join(root, 'settings.gradle'),
  ];
  return cands.filter((p) => fs.existsSync(p));
}

function collectSources(root) {
  const out = [];
  const seen = new Set();
  const walk = (dir, depth) => {
    if (depth > 8 || out.length >= MAX_FILES) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (out.length >= MAX_FILES) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIR.has(e.name)) continue;
        walk(p, depth + 1);
        continue;
      }
      if (!EXTS.has(path.extname(e.name).toLowerCase())) continue;
      if (seen.has(p)) continue;
      seen.add(p);
      let st = null;
      try { st = fs.statSync(p); } catch (_) { continue; }
      if (st.size > MAX_FILE) continue;
      out.push(p);
    }
  };
  for (const b of sourceBases(root)) {
    if (!fs.existsSync(b)) continue;
    walk(b, 0);
    if (out.length) break;          // 第一层扫到了就不再把整个工程根翻一遍
  }
  for (const f of buildScripts(root)) {
    if (seen.has(f)) continue;
    seen.add(f);
    out.push(f);
  }
  return out;
}

/** 在一批源码里找证据行，每项最多留 3 条原文 */
function grep(files, rules, root) {
  const hits = [];
  if (!rules || !rules.length) return hits;
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    const lines = text.split(/\r?\n/);
    for (const rule of rules) {
      for (let i = 0; i < lines.length; i += 1) {
        // 注释行不算证据：注释里写着 "debuggable=true" 不等于配置里真有这一行。
        // 检测器宁可少给一条证据，也不能拿注释冒充实现。
        if (/^\s*(\/\/|\/\*|\*|#)/.test(lines[i])) continue;
        if (!rule.re.test(lines[i])) continue;
        hits.push({ file: path.relative(root, f), line: i + 1, text: lines[i].trim().slice(0, 160) });
        if (hits.length >= 3) return hits;
        break;                       // 同一个文件同一个规则只算一条
      }
    }
  }
  return hits;
}

/**
 * 找到工程里真正的 Gradle 工程目录：根 / android/ 子壳 / 往下两层。
 *
 * 为什么不能只看根：AI 眼镜项目把 Android 工程放在 `源码工程\aiglasses-native`，
 * 项目根只有文档与 APK 归档。只认根目录时闸门扫到 0 个文件，五项能力全报"没有"，
 * 用户会以为包是空的——闸门就会变成"什么都不告诉你就让你签字"。
 */
function gradleRootOf(root) {
  const gw = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
  const has = (d) => fs.existsSync(path.join(d, gw));
  if (has(root)) return root;
  if (has(path.join(root, 'android'))) return path.join(root, 'android');
  const skip = new Set(['node_modules', '.git', '.gradle', '.idea', 'build', 'dist', 'out', 'node', 'vendor']);
  const walk = (base, depth) => {
    if (depth > 2) return '';
    let ents = [];
    try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch (_) { return ''; }
    ents = ents.filter((e) => e.isDirectory() && !skip.has(e.name) && !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      const p = path.join(base, e.name);
      if (has(p) && (fs.existsSync(path.join(p, 'settings.gradle')) || fs.existsSync(path.join(p, 'settings.gradle.kts')))) return p;
      const deeper = walk(p, depth + 1);
      if (deeper) return deeper;
    }
    return '';
  };
  return walk(root, 1);
}

/** 认定一个 Android 工程：任意一层能找到 gradlew（根 / android/ / 子目录） */
function isAndroidProject(root) {
  return !!gradleRootOf(root);
}

/** 体检式检查：这个工程如果把包编出来，里面会带哪些能力 */
function inspect(root) {
  const android = isAndroidProject(root);
  const gdir = android ? (gradleRootOf(root) || root) : root;
  const files = android ? collectSources(gdir) : [];
  const caps = CAPS.map((c) => {
    const d = grep(files, c.declared, root);
    const w = c.wired && c.wired.length ? grep(files, c.wired, root) : [];
    const ok = d.length > 0 && (!c.wired || !c.wired.length || w.length > 0);
    return {
      key: c.key,
      name: c.name,
      why: c.why,
      ok,
      declared: {
        need: (c.declared || []).map((x) => x.need).join(' / '),
        hits: d,
      },
      wired: {
        need: (c.wired || []).map((x) => x.need).join(' / '),
        hits: w,
      },
    };
  });
  return {
    android,
    scannedFiles: files.length,
    caps,
    missing: caps.filter((c) => !c.ok).map((c) => c.name),
  };
}

/* ==================== 同意留痕 ==================== */

const TOKENS = new Map();

/** 人点了同意：写一份留痕，发一张 30 分钟有效的通行证 */
function issue(opts) {
  const root = String(opts.root || '');
  const info = inspect(root);
  const token = crypto.randomBytes(8).toString('hex');
  const at = new Date();
  const rec = {
    token,
    ts: Date.now(),
    at: at.toISOString(),
    root,
    preset: opts.preset || '',
    serial: opts.serial || '',
    note: opts.note || '',
    android: info.android,
    scannedFiles: info.scannedFiles,
    caps: info.caps,
    missing: info.missing,
  };
  TOKENS.set(token, rec);
  let file = '';
  try {
    const dir = ensureDir(path.join(dataDir(), 'consents'));
    const stamp = at.toISOString().replace(/[:.]/g, '-').replace('Z', '');
    file = path.join(dir, 'consent-' + stamp + '-' + token + '.json');
    fs.writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8');
  } catch (_) { file = ''; }
  return Object.assign({ ok: true, token, consentFile: file, needConsent: true }, info);
}

/** 从磁盘留痕里把通行证捞回来：服务重启不该让刚才那次同意失效 */
function loadFromDisk(token) {
  if (!token || !/^[a-f0-9]{16}$/.test(String(token))) return null;
  const dir = path.join(dataDir(), 'consents');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return null; }
  const hit = names.find((n) => n.indexOf(String(token)) >= 0 && /\.json$/.test(n));
  if (!hit) return null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, hit), 'utf8'));
    const ts = Number(j.ts) || Date.parse(j.at) || 0;
    if (!ts) return null;
    const rec = Object.assign({}, j, { ts });
    TOKENS.set(String(token), rec);
    return rec;
  } catch (_) { return null; }
}

function check(token) {
  const key = token ? String(token) : '';
  let rec = key ? TOKENS.get(key) : null;
  if (!rec) rec = loadFromDisk(key);          // 重启后靠留痕认账
  if (!rec) {
    return { ok: false, code: 'GATE_REQUIRED', error: '没经过真机包闸门：先确认包里要带哪些监控端口 / 诊断日志 / 端口 API' };
  }
  const ts = Number(rec.ts) || Date.parse(rec.at) || 0;
  if (!ts || Date.now() - ts > TTL) {
    TOKENS.delete(key);
    return { ok: false, code: 'GATE_EXPIRED', error: '闸门通行证已过期（30 分钟），重新确认一次' };
  }
  return { ok: true, rec };
}

/**
 * 闸门强度。
 *   默认 strict —— 制度模式：没过闸门就不许编译、不许推送。
 *   CVS_DIAG_GATE=soft / off / 0 —— 临时放行（只在明确知道在干什么时用），回包带 warn。
 */
function modeOf() {
  const v = String(process.env.CVS_DIAG_GATE || 'strict').toLowerCase();
  if (v === 'soft' || v === 'off' || v === '0' || v === 'false') return 'soft';
  return 'strict';
}

/**
 * 编译与推送前的守卫。
 */
function guard(body) {
  const g = check(body && (body.gateToken || body.token));
  if (g.ok) return g;
  if (modeOf() === 'soft') return { ok: true, soft: true, warn: '未经闸门确认（当前 soft 模式，先放行）：' + g.error };
  return g;
}

/** 最近若干条同意记录，给界面回看 */
function consents(limit) {
  const dir = path.join(dataDir(), 'consents');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^consent-.*\.json$/.test(n)); } catch (_) { return []; }
  names.sort().reverse();
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  const out = [];
  for (const name of names.slice(0, n)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      out.push({
        file: name,
        at: j.at,
        preset: j.preset,
        serial: j.serial,
        root: j.root,
        ok: (j.caps || []).filter((c) => c.ok).map((c) => c.name),
        missing: j.missing || [],
      });
    } catch (_) { /* 坏文件跳过，不影响列表 */ }
  }
  return out;
}

function registerGate(router, ctx) {
  const { send } = require('../http');
  const rootOf = (body) => (body && body.root) || (ctx.session && ctx.session.root) || '';

  // 第一步：问。不 accept 就只回清单，什么也不做。
  router.post('/api/compile/gate', async ({ res, body }) => {
    const r = rootOf(body);
    if (!r) return send(res, 400, { ok: false, code: 'NO_ROOT', error: '未打开项目：先选一个工程目录' });
    if (!fs.existsSync(r)) return send(res, 400, { ok: false, code: 'NO_ROOT', error: '目录不存在：' + r });

    if (!(body && body.accept)) {
      const info = inspect(r);
      return send(res, 200, Object.assign({
        ok: true,
        needConsent: true,
        root: r,
        strict: modeOf() === 'strict',
      }, info));
    }
    return send(res, 200, issue({ root: r, preset: body.preset, serial: body.serial, note: body.note }));
  });

  router.get('/api/compile/gate/consents', async ({ res, query }) => {
    send(res, 200, { ok: true, items: consents(query && query.limit) });
  });
}

module.exports = {
  registerGate, inspect, issue, check, guard, modeOf, consents, isAndroidProject, collectSources, CAPS, TTL,
};
