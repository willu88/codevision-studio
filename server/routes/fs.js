'use strict';
const fsp = require('fs').promises;
const fs = require('fs');
const path = require('path');
const { send } = require('../http');
const { listTree } = require('../services/session');

/**
 * 文件系统路由（2026-12-25 修复）
 *  1. 所有 handler 一律使用 Router 预读好的第 3 个参数 body，禁止再 readBody(req)
 *     ——旧代码 `JSON.parse(await readBody(req))` 在流已消费后会永久挂起，
 *       导致 /api/projects/open、PUT /api/file、mkdir、rename、search 全部无响应
 *  2. 前端（public/js/app.js）用的是 PUT /api/file/mkdir 与 PUT /api/file/rename，
 *     后端只注册了 POST → 404。这里同时注册两种方法，参数兼容 {path,name} 与 {from,to}
 *  3. rename / mkdir / delete 增加「未打开项目」保护，避免 session.resolve 抛错被当 500
 */
function registerFs(router, ctx) {
  const { session } = ctx;
  // 「最近打开」列表要能写。打包成 exe 后程序目录可能在 Program Files（只读），
  // 所以走 paths.dataDir()：源码运行=工程根，exe 运行=%LOCALAPPDATA%\CodeVision
  const PROJECTS_FILE = path.join(require('../paths').ensureDir(require('../paths').dataDir()), '.cvs-projects.json');

  const readProjects = async () => { try { return JSON.parse(await fsp.readFile(PROJECTS_FILE, 'utf8')); } catch (_) { return []; } };
  const rsv = (p) => { try { return session.resolve(p); } catch (_) { return null; } };
  const noRoot = (res) => send(res, 400, { error: '未打开项目' });

  /* ---------- 项目 ---------- */
  // 「最近打开」要能点得动：目录已被删/移动的条目直接过滤掉，别让初学者点一个死按钮
  const aliveProjects = async () => {
    const list = await readProjects();
    const out = [];
    for (const p of list) {
      try { if (fs.existsSync(p) && fs.statSync(p).isDirectory()) out.push(p); } catch (_) {}
    }
    if (out.length !== list.length) { try { await fsp.writeFile(PROJECTS_FILE, JSON.stringify(out, null, 2)); } catch (_) {} }
    return out;
  };

  router.get('/api/projects', async ({ res }) => {
    send(res, 200, { projects: await aliveProjects(), root: session.root || null });
  });

  router.post('/api/projects/open', async ({ res, body }) => {
    const root = session.setRoot(body && body.root);
    if (!root) return send(res, 400, { error: '目录不存在：' + ((body && body.root) || '') });
    const list = [root, ...(await aliveProjects()).filter((p) => p !== root)].slice(0, 20);
    try { await fsp.writeFile(PROJECTS_FILE, JSON.stringify(list, null, 2)); } catch (_) {}
    send(res, 200, { root, name: path.basename(root), projects: list });
  });

  /**
   * 弹出 Windows 原生「选择文件夹」对话框，只回路径、不改当前项目。
   *
   * 为什么必须服务端做：浏览器的 <input type="file" webkitdirectory> 拿不到
   * 真实绝对路径（只给 File 对象与 webkitRelativePath），没法告诉服务端
   * "打开 D:\某某项目"。所以要在用户桌面上弹原生对话框再回传路径。
   * 前端拿到 path 后自己再调 /api/projects/open，两步职责分开。
   */
  router.post('/api/projects/pick', async ({ res, body }) => {
    const start = (body && body.start) || session.root || '';
    const r = await require('../features/folderpick').pickFolder(start);
    if (r.ok) return send(res, 200, { ok: true, path: r.path });
    send(res, 200, { ok: false, cancelled: !!r.cancelled, code: r.code || '', error: r.error || '' });
  });

  /* ---------- 树 ---------- */
  router.get('/api/tree', async ({ res, query }) => {
    if (!session.root) return noRoot(res);
    // path 参数：定位到子目录（前端目录树懒加载时传）
    let base = session.root;
    if (query && query.path) {
      const abs = rsv(query.path);
      if (!abs) return send(res, 400, { error: '路径越界' });
      base = abs;
    }
    send(res, 200, { root: session.root, base, tree: await listTree(base) });
  });

  /* ---------- 读文件 ---------- */
  router.get('/api/file', async ({ res, query }) => {
    if (!session.root) return noRoot(res);
    try {
      const abs = rsv(query.path || '');
      const st = await fsp.stat(abs);
      if (st.isDirectory()) return send(res, 200, { path: query.path, directory: true, children: await listTree(abs) });
      const text = (await fsp.readFile(abs)).toString('utf8');
      send(res, 200, {
        path: query.path, content: text, size: st.size, mtime: st.mtimeMs,
        binary: /[\u0000-\u0008\u000e-\u001f]/.test(text.slice(0, 8000)),
        language: require('../services/language').fromPath(query.path),
      });
    } catch (e) { send(res, 404, { error: e.message }); }
  });

  /* ---------- 写文件 ---------- */
  router.put('/api/file', async ({ res, body }) => {
    if (!session.root) return noRoot(res);
    const b = body || {};
    if (!b.path) return send(res, 400, { error: '缺少 path' });
    try {
      const abs = rsv(b.path);
      if (!abs) return send(res, 400, { error: '路径越界' });
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      if (b.expectMtime && fs.existsSync(abs)) {
        const st0 = await fsp.stat(abs);
        if (Math.abs(st0.mtimeMs - b.expectMtime) > 1500) return send(res, 409, { error: '文件已被外部修改，请刷新后再保存', mtime: st0.mtimeMs });
      }
      await fsp.writeFile(abs, b.content ?? '', 'utf8');
      const st = await fsp.stat(abs);
      send(res, 200, { ok: true, path: b.path, mtime: st.mtimeMs });
    } catch (e) { send(res, 500, { error: e.message }); }
  });

  /* ---------- 重命名（POST 与 PUT 双注册） ---------- */
  const renameHandler = async ({ res, body }) => {
    if (!session.root) return noRoot(res);
    const b = body || {};
    try {
      let from = b.from, to = b.to;
      if (!from && b.path) { // 兼容前端 {path, name}
        from = b.path;
        if (b.name) to = path.posix.join(path.posix.dirname(String(b.path).replace(/\\/g, '/')), b.name);
      }
      if (!from || !to) return send(res, 400, { error: '缺少 from/to' });
      const a = rsv(from), c = rsv(to);
      if (!a || !c) return send(res, 400, { error: '路径越界' });
      await fsp.rename(a, c);
      send(res, 200, { ok: true, from, to });
    } catch (e) { send(res, 500, { error: e.message }); }
  };
  router.post('/api/file/rename', renameHandler);
  router.put('/api/file/rename', renameHandler);

  /* ---------- 删除 ---------- */
  router.delete('/api/file', async ({ res, query }) => {
    if (!session.root) return noRoot(res);
    try {
      const abs = rsv(query.path || '');
      if (!abs) return send(res, 400, { error: '路径越界' });
      const st = await fsp.stat(abs);
      if (st.isDirectory()) await fsp.rm(abs, { recursive: true, force: true });
      else await fsp.unlink(abs);
      send(res, 200, { ok: true });
    } catch (e) { send(res, 500, { error: e.message }); }
  });

  /* ---------- 新建目录（POST 与 PUT 双注册） ---------- */
  const mkdirHandler = async ({ res, body }) => {
    if (!session.root) return noRoot(res);
    const b = body || {};
    if (!b.path) return send(res, 400, { error: '缺少 path' });
    try {
      const abs = rsv(b.path);
      if (!abs) return send(res, 400, { error: '路径越界' });
      await fsp.mkdir(abs, { recursive: true });
      send(res, 200, { ok: true, path: b.path });
    } catch (e) { send(res, 500, { error: e.message }); }
  };
  router.post('/api/file/mkdir', mkdirHandler);
  router.put('/api/file/mkdir', mkdirHandler);

  /* ---------- 全文搜索 ----------
   * 真实工程里最先撞到的不是"搜不到"，是"搜出一堆垃圾"：
   * Android 工程搜 onCreate，前 20 条全是 .gradle\executionHistory.bin 的二进制噪音。
   * 所以三件事必须做：跳过构建/缓存目录、跳过二进制内容、限制单文件大小。
   */
  const SEARCH_SKIP_DIRS = new Set([
    'node_modules', '.git', 'dist', 'build', '.cvs', '.gradle', '.idea', '.vscode',
    'coverage', '.nyc_output', '__pycache__', '.venv', 'venv', 'target', 'out',
    '.next', '.nuxt', '.cache', 'vendor', 'Pods', '.pytest_cache', '.mypy_cache',
  ]);
  const SEARCH_SKIP_EXT = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip', '.gz', '.7z', '.rar',
    '.jar', '.apk', '.aab', '.aar', '.class', '.dex', '.so', '.dll', '.exe', '.dylib', '.o', '.a',
    '.bin', '.dat', '.db', '.sqlite', '.pdb', '.ttf', '.otf', '.woff', '.woff2', '.mp3', '.mp4',
    '.wav', '.mov', '.avi', '.mkv', '.psd', '.ai', '.sketch', '.keystore', '.jks',
  ]);
  const SEARCH_MAX_BYTES = 2 * 1024 * 1024;

  router.post('/api/file/search', async ({ res, body }) => {
    if (!session.root) return noRoot(res);
    const b = body || {};
    const kw = String(b.query || '').trim();
    if (!kw) return send(res, 200, { results: [], total: 0, scanned: 0, skipped: 0 });
    const re = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const out = []; const max = b.limit || 200; const root = session.root;
    let scanned = 0, skipped = 0;
    const walk = async (dir, rel, depth) => {
      if (depth > 20 || out.length >= max) return;
      let ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        if (out.length >= max) return;
        if (e.isDirectory()) {
          if (SEARCH_SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
          await walk(path.join(dir, e.name), rel ? rel + '/' + e.name : e.name, depth + 1);
          continue;
        }
        const ext = path.extname(e.name).toLowerCase();
        if (SEARCH_SKIP_EXT.has(ext)) { skipped += 1; continue; }
        const abs = path.join(dir, e.name);
        const r = rel ? rel + '/' + e.name : e.name;
        let buf; try { buf = await fsp.readFile(abs); } catch (_) { continue; }
        if (buf.length > SEARCH_MAX_BYTES) { skipped += 1; continue; }
        // 含 NUL 字节 = 二进制，别当文本搜（.bin/.log 里出现关键词只会误导人）
        if (buf.includes(0)) { skipped += 1; continue; }
        const t = buf.toString('utf8');
        scanned += 1;
        if (re.test(e.name)) { out.push({ file: r, line: 0, text: e.name, nameMatch: true }); continue; }
        t.split(/\r?\n/).forEach((l, i) => { if (out.length < max && re.test(l)) out.push({ file: r, line: i + 1, text: l.trim().slice(0, 200) }); });
      }
    };
    await walk(root, '', 0);
    send(res, 200, { results: out, total: out.length, scanned, skipped });
  });
}

module.exports = { registerFs };
