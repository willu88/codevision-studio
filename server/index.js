'use strict';

/**
 * CodeVision Studio — 后端入口
 * 零第三方依赖：只用 Node 内置模块 + 自带的极简 HTTP/WebSocket 实现
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Router } = require('./http');
const { WSServer } = require('./ws');
const { registerApi } = require('./routes/api');
const { registerDebug } = require('./routes/debug');
const { registerBuild } = require('./routes/build');
const { registerTest } = require('./routes/test');
const { registerFs } = require('./routes/fs');
const { Session } = require('./services/session');
const { BuildService } = require('./services/build');
const log = require('./services/logger');
const { registerAI } = require('./routes/ai');
const { registerAgent } = require('./routes/agent');
const { registerMapAudit } = require('./routes/mapaudit');
const { registerChanges } = require('./routes/changes');
const { registerViz } = require('./routes/viz');
// —— v2 新增的三个「动作」能力：打开文件夹 / 运行 / 体检 ——
const { registerDialog } = require('./features/dialog');
const { RunManager, registerRun } = require('./features/run');
const { registerHealth } = require('./features/health');
const { registerPlan } = require('./features/plan');
// —— S3 看懂代码 + S2-6 AI 改写（必须人工确认才写盘）——
const { registerGuide } = require('./features/guide');
const { registerRewrite } = require('./features/rewrite');
// —— S4 互操作：同一套能力以 MCP 暴露给外部智能体（HTTP + stdio）——
const { registerMcp } = require('./routes/mcp');
// —— S4-5/6/7 线路：汤元入口 5000 + 角色网关 5053 + 外部云端预留位 ——
const tangyuan = require('./integrations/tangyuan');
const cloudApi = require('./integrations/cloud');
// —— S5：编译工具（APP/APK/EXE）+ 汤元保活 ——
const { registerCompile } = require('./features/compile');
const { registerGate } = require('./features/gate');
const { registerSign } = require('./features/sign');
const { registerDevice } = require('./features/device');
const { registerFleet } = require('./features/fleet');
// —— 执行台：Owner 授权的真实本地命令（默认全拒 + 逐命令授权 + 审计），2026-12-28 ——
const { registerExec } = require('./features/exec');
const { registerAihub } = require('./features/aihub');
const { registerPreview, hostFile } = require('./routes/preview');
const { registerKeepalive, keepalive } = require('./integrations/keepalive');
// —— 2.6.22：版本号 + 远程热更新（public/ 层在线替换，逻辑升级走 Setup）——
const { registerUpdate } = require('./features/update');

const ROOT = require('./paths').appRoot();
const CLIENT_DIR = require('./paths').webDir();
const PORT = Number(process.env.CVS_PORT || 5178);
/**
 * 默认监听 127.0.0.27 而不是 127.0.0.1：
 * 127.0.0.0/8 整段都是本机回环，换一个地址就避开了最常被别的工具占用的 127.0.0.1，
 * 又仍然只有本机能访问（不对外暴露）。想换回来：CVS_HOST=127.0.0.1
 */
const HOST = process.env.CVS_HOST || '127.0.0.27';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// ---------- 组合根：所有装配都集中在这里 ----------
const router = new Router();
const session = new Session();
const buildService = new BuildService();
const runManager = new RunManager({ session });

const ctx = { session, buildService, runManager, broadcast: (t, p) => broadcast(t, p) };
registerApi(router, ctx);
registerAI(router, ctx);
registerAgent(router, ctx);
registerMapAudit(router, ctx);
registerChanges(router, ctx);
registerViz(router, ctx);
registerFs(router, ctx);
registerDebug(router, ctx);
registerBuild(router, ctx);
registerTest(router, ctx);
registerDialog(router, ctx);
registerRun(router, ctx);
registerHealth(router, ctx);
registerPlan(router, ctx);
registerGuide(router, ctx);
registerRewrite(router, ctx);
registerMcp(router, ctx);
tangyuan.registerIntegrations(router, ctx);
cloudApi.registerIntegrations(router);
registerCompile(router, ctx);
registerGate(router, ctx);
registerSign(router, ctx);
registerDevice(router, ctx);
registerFleet(router, ctx);
registerExec(router, ctx);
registerAihub(router, ctx);
registerPreview(router, ctx);
registerKeepalive(router, ctx);
registerUpdate(router, ctx);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));

  // API 走路由
  if (url.pathname.startsWith('/api/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    // 项目静态文件的预览宿主：Router 只支持 :param（[^/]+），接不住任意深度的路径，
    // 所以 /api/preview/<深层路径> 在路由前直接交给它；/api/preview/info 仍走路由。
    if (req.method === 'GET' && url.pathname.startsWith('/api/preview/') && url.pathname !== '/api/preview/info') {
      return hostFile((session && session.root) || '', req, res, url);
    }
    return router.handle(req, res, url);
  }

  // 其余走静态资源（客户端）
  return serveStatic(req, res, url.pathname);
});

/**
 * 静态资源（2026-12-25 修复）
 *  旧版任何找不到的文件都回退 index.html 且以 200 text/html 返回，
 *  于是 /styles.css、/js/xxx.js 这类缺失资源会被浏览器当 HTML 收下然后静默失效，
 *  表现为「界面全无样式、脚本整段不生效」却看不到任何 404。
 *  现在：只有「导航请求」（无扩展名或 .html）才回退 SPA，其它一律 404 并给出原因。
 */
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (_) { res.writeHead(400); return res.end('Bad Request'); }
  if (rel === '/' || rel === '') rel = '/index.html';

  const safeRel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
  const filePath = path.resolve(CLIENT_DIR, safeRel);
  if (filePath !== CLIENT_DIR && !filePath.startsWith(CLIENT_DIR + path.sep)) {
    res.writeHead(403); return res.end('Forbidden');
  }

  const ext = path.extname(filePath).toLowerCase();
  const isNavigation = !ext || ext === '.html';

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      if (!isNavigation) {
        log.error(`静态资源缺失: ${pathname}`);
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('Not Found: ' + pathname);
      }
      const fallback = path.join(CLIENT_DIR, 'index.html');
      return fs.readFile(fallback, (e2, buf) => {
        if (e2) { res.writeHead(404); return res.end('Not Found'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buf);
      });
    }
    // 本地开发工具不能给长缓存：`max-age=3600` 会让"改一行、刷新即见效"失效
    // （浏览器拿旧 JS 跑新 HTML，表现为按钮点了没反应、面板一直"读取中"，且看不到任何报错）。
    // 但也不能给「错的 304」：原来按 mtime 的「秒」比较，同一秒内两次改动会被判成"没变"，
    // 表现正是"刚加的编辑工具条，刷新还是看不见"。改用 ETag（毫秒 mtime + 字节数）为准；
    // HTML 直接 no-store —— 主框架页永远拿最新的，一个页面几十 KB，重传不心疼。
    const etag = '"' + Math.round(st.mtimeMs) + '-' + st.size + '"';
    const isHtml = ext === '.html';
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': isHtml ? 'no-store' : 'no-cache',
      'Last-Modified': new Date(st.mtimeMs).toUTCString(),
      'ETag': etag,
    };
    const inm = req.headers['if-none-match'];
    if (!isHtml && inm && inm.replace(/^W\//, '') === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

// ---------- WebSocket ----------
const wss = new WSServer({ server, path: '/ws' });
const clients = new Set();

wss.on('connection', (socket) => {
  clients.add(socket);
  socket.send(JSON.stringify({ type: 'hello', payload: { version: require('../package.json').version, pid: process.pid } }));
  socket.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    session.handleSocketMessage(socket, msg);
  });
  socket.on('close', () => {
    clients.delete(socket);
    session.detachSocket(socket);
  });
});

/** 向所有前端推送事件 */
function broadcast(type, payload) {
  const data = JSON.stringify({ type, payload });
  for (const c of clients) c.send(data);
}

session.on('event', (type, payload) => broadcast(type, payload));
buildService.on('event', (type, payload) => broadcast(type, payload));
runManager.on('event', (type, payload) => broadcast(type, payload));

/**
 * 监听（2026-12-25 改进）
 *  旧版遇到 EADDRINUSE 直接 process.exit(1)，初学者看到的就是「一闪而过的窗口」。
 *  现在：自动向后找空闲端口，最多试 10 个，并把最终地址打印出来。
 */
let listenPort = PORT;
let portRetry = 0;

function listen() {
  server.listen(listenPort, HOST);
}
server.on('listening', () => {
  log.info(`CodeVision Studio 已启动 → http://${HOST}:${listenPort}`);
  log.info(`项目根目录服务: ${session.root || '(未打开项目)'}`);
  if (portRetry > 0) log.warn(`端口 ${PORT} 被占用，已自动改用 ${listenPort}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && portRetry < 10) {
    portRetry += 1;
    listenPort = PORT + portRetry;
    log.warn(`端口 ${listenPort - 1} 被占用，尝试 ${listenPort} …`);
    return listen();
  }
  log.error(err.message);
});
listen();

// ---------- 优雅退出 ----------
function shutdown() {
  log.info('正在关闭…');
  runManager.dispose();
  session.dispose();
  buildService.dispose();
  for (const c of clients) c.close();
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { server, session, buildService, runManager, broadcast };
