'use strict';
/**
 * preview.js — 项目内静态文件的"预览宿主"（给手机视图 / 电脑视图用）
 *
 * 为什么需要它：
 *   要把页面放进 390×844 的手机框里看，iframe 必须能加载**这个项目自己的** index.html。
 *   但 server/index.js 的 serveStatic 只服务工具自己的 public/，项目文件根本访问不到。
 *   旧版是靠 `/api/build/files?path=` 这个接口撑起来的，v2 里没有对应物。
 *
 * 设计（第一性原理）：
 *   GET /api/preview/<相对项目根的路径>   → 原样返回该文件
 *   用"目录级"而不是"单文件"服务，是因为 index.html 里的 <link href="style.css">、
 *   <img src="logo.png"> 都是相对路径，浏览器会自行请求 /api/preview/style.css，
 *   只有目录级宿主才能让整页真正渲染出来。
 *
 * 安全（只读、锁死在项目根内）：
 *   · 只允许 GET
 *   · 路径解码后规范化，拒绝 `..` 段；resolve 后必须仍在 root 之下
 *   · 符号链接用 realpath 复核，防止链接到 root 外
 *   · 扩展名白名单（只放静态资源，不放源码/密钥）
 *   · 单文件上限 8MB，no-store，nosniff
 */
const fs = require('fs');
const path = require('path');
const { send } = require('../http');

const MAX_BYTES = 8 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/** 允许预览的扩展名（白名单，不是黑名单） */
const ALLOW_EXT = new Set(Object.keys(MIME));

/** 常见入口位置，按优先级 */
const ENTRY_CANDIDATES = [
  'index.html',
  'public/index.html',
  'www/index.html',
  'dist/index.html',
  'build/index.html',
  'src/index.html',
  'web/index.html',
  // Capacitor 套壳工程：web 资源最终会被塞进这里
  'android/app/src/main/assets/public/index.html',
];

function within(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  if (t === r) return true;
  return t.startsWith(r + path.sep);
}

/** 把请求路径变成 root 内的绝对路径；不合法返回 null */
function resolveSafe(root, relRaw) {
  if (!root) return null;
  let rel = String(relRaw || '');
  try { rel = decodeURIComponent(rel); } catch (_) { return null; }
  rel = rel.replace(/^\/+/, '').split('?')[0].split('#')[0];
  if (!rel) rel = 'index.html';
  // 规范化后仍可能出现 ..，逐段拦掉
  const parts = rel.split(/[\\/]+/);
  if (parts.some((p) => p === '..')) return null;
  const abs = path.resolve(root, rel);
  if (!within(root, abs)) return null;
  return abs;
}

/** realpath 复核（防符号链接逃逸）；文件不存在返回 null */
function realSafe(root, abs) {
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(abs);
    if (!within(realRoot, real)) return null;
    return real;
  } catch (_) {
    return null;
  }
}

/** 探测项目里的 HTML 入口 */
function findEntry(root) {
  if (!root) return '';
  for (const c of ENTRY_CANDIDATES) {
    const abs = path.join(root, c);
    try {
      if (fs.statSync(abs).isFile()) return c.replace(/\\/g, '/');
    } catch (_) {}
  }
  return '';
}

function registerPreview(router, ctx) {
  const root = () => (ctx.session && ctx.session.root) || '';

  /** 前端先问一句：这个项目该预览哪个文件、有没有正在跑的服务 */
  router.get('/api/preview/info', async ({ res }) => {
    const r = root();
    if (!r) return send(res, 200, { ok: false, code: 'NO_PROJECT', error: '还没打开项目' });

    // 正在运行的服务优先：它能跑路由、能热更新，比静态文件真实
    let running = null;
    try {
      const rm = ctx.runManager;
      if (rm && typeof rm.status === 'function') {
        const st = rm.status();
        if (st && st.running && st.url) running = { url: st.url, port: st.port, script: st.script };
      }
    } catch (_) {}

    const entry = findEntry(r);
    send(res, 200, {
      ok: true,
      root: r,
      running,
      // 有运行服务就指服务；否则指项目里的 index.html
      src: running ? running.url : (entry ? '/api/preview/' + entry.split('/').map(encodeURIComponent).join('/') : ''),
      entry,
      hint: running ? '已连上正在运行的服务' : (entry ? '预览项目里的 ' + entry : '没找到 index.html，可以手动填地址'),
    });
  });
}

/**
 * 目录级静态宿主（由 server/index.js 在路由前按前缀直接调用）
 * 之所以不走 Router：Router 的 :param 正则只吃 [^/]+，接不住任意深度路径。
 */
function hostFile(root, req, res, url) {
  if (!root) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('还没打开项目');
  }

  const rel = String(url.pathname || '').replace(/^\/api\/preview\/?/, '');
  let abs = resolveSafe(root, rel);
  if (!abs) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('路径不合法');
  }

  let st = null;
  try { st = fs.statSync(abs); } catch (_) { st = null; }

  // 目录 → 找 index.html
  if (st && st.isDirectory()) {
    const idx = path.join(abs, 'index.html');
    try {
      if (fs.statSync(idx).isFile()) { abs = idx; st = fs.statSync(idx); } else { st = null; }
    } catch (_) { st = null; }
  }
  if (!st || !st.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('预览：文件不存在 ' + rel);
  }

  const ext = path.extname(abs).toLowerCase();
  if (!ALLOW_EXT.has(ext)) {
    res.writeHead(415, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('预览：不提供该类型文件（只放静态资源）');
  }
  if (st.size > MAX_BYTES) {
    res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('预览：文件超过 8MB');
  }

  const real = realSafe(root, abs);
  if (!real) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('路径越界');
  }

  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(real).pipe(res);
}

module.exports = { registerPreview, hostFile, findEntry, resolveSafe, within };
