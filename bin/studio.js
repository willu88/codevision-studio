'use strict';
/**
 * studio.js — 独立应用入口（打包成 CodeVisionStudio.exe 时就是它）
 *
 * 和 bin/cvs.js 的区别：
 *   cvs.js 是"开发者用法"——spawn 一个子进程跑服务，再从输出里抓 URL。
 *   打包成 exe 后子进程模型很脆（子进程也是 exe、路径不同、杀不干净），
 *   所以 studio.js 直接在本进程里 require 服务，监听 listening 后拿真实端口开浏览器。
 *
 * 用法：
 *   CodeVisionStudio.exe               双击即用（起服务 + 自动开浏览器）
 *   CodeVisionStudio.exe --port=5200   指定端口
 *   CodeVisionStudio.exe --no-open     只起服务，不开浏览器
 *   CodeVisionStudio.exe --mcp         以 MCP stdio 服务方式运行（给 AI 客户端接入）
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const argv = process.argv.slice(2);
const flag = (name) => argv.some((a) => a === name || a.startsWith(name + '='));
const value = (name, def) => {
  const hit = argv.find((a) => a.startsWith(name + '='));
  return hit ? hit.slice(name.length + 1) : def;
};

// ---------- MCP stdio 模式：被 AI 客户端当子进程拉起 ----------
if (flag('--mcp')) {
  try {
    require('../server/mcp/stdio.js');
  } catch (e) {
    process.stderr.write('[CodeVision] MCP stdio 启动失败：' + e.message + '\n');
    process.exit(1);
  }
  return;
}

const HOST = process.env.CVS_HOST || '127.0.0.27';
const PORT = Number(value('--port', process.env.CVS_PORT || 5178));
process.env.CVS_HOST = HOST;
process.env.CVS_PORT = String(PORT);

const paths = require('../server/paths.js');

function banner(lines) {
  const w = 62;
  const line = '='.repeat(w);
  process.stdout.write('\n' + line + '\n');
  for (const l of lines) process.stdout.write('  ' + l + '\n');
  process.stdout.write(line + '\n\n');
}

/** 失败时的人机处理：交互运行时等回车（黑窗里能看清错误）；被外壳拉起时直接退出，绝不挂住进程 */
function parkOrExit() {
  if (flag('--no-pause')) { process.exit(1); }
  process.stdout.write('按回车退出…');
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(1));
}

function openBrowser(url) {
  // 为什么不再用 start 开默认浏览器：
  //   双击桌面图标后只弹出一个"浏览器标签"，用户会判定"图标打不开、还得自己去浏览器"。
  //   这里改用 Edge/Chrome 的 --app 模式：独立窗口 + 自己的任务栏图标，没有地址栏和标签页，
  //   看起来就是一个桌面程序；并给它单独的 profile 目录，不去打扰用户自己的浏览器会话。
  const fs = require('fs');
  const os = require('os');
  const cands = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['ProgramFiles'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['ProgramFiles'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter((p) => p && fs.existsSync(p));
  const profile = path.join(os.homedir(), 'AppData', 'Local', 'CodeVision', 'ui-profile');
  try { fs.mkdirSync(profile, { recursive: true }); } catch (_) {}
  for (const exe of cands) {
    try {
      spawn(exe, [
        '--app=' + url,
        '--user-data-dir=' + profile,
        '--window-size=1360,900',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate',
      ], { windowsHide: false, detached: true, stdio: 'ignore' }).unref();
      return;
    } catch (_) { /* 换下一个 */ }
  }
  // 兜底：实在没有 Edge/Chrome，用默认浏览器开标签页
  try {
    spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  } catch (_) {
    process.stdout.write('自动打开界面失败，请手动访问：' + url + '\n');
  }
}

/** 端口上是否已经跑着一个 CodeVision（避免双击两次起两个实例）
 *
 * 为什么探 /index.html 而不是 /api/health：
 *   /api/health 要跑一遍体检（扫 node 版本、项目状态…），冷启动首次可能超过 0.8s，
 *   而这里原来的超时就是 800ms —— 探活判死 → 于是又起一个 server →
 *   端口被占用自动漂到 5179 → 屏幕上多出第二个黑窗口、第二个浏览器标签，
 *   表现就是"点图标好像打不开/越点越乱"。静态首页 16ms 就能回，用它当探活最稳。
 */
function probe(port, cb) {
  const req = http.get({ host: HOST, port, path: '/index.html', timeout: 2000 }, (res) => {
    let buf = '';
    res.on('data', (c) => { buf += c; });
    res.on('end', () => cb(res.statusCode === 200 && /CodeVision/i.test(buf)));
    res.destroy();
  });
  req.on('timeout', () => { req.destroy(); cb(false); });
  req.on('error', () => cb(false));
}

const pack = paths.checkPack();
if (!pack.ok) {
  banner([
    '启动失败',
    '',
    pack.hint,
    '',
    '正确摆放：',
    '  cvs-server.exe         ← 后台服务（本程序）',
    '  CodeVisionStudio.exe   ← 应用窗口（外壳）',
    '  public\\                ← 整个目录一起复制过来',
    '',
  ]);
  parkOrExit();
  return;
}

// 已经有一个实例在跑：直接把浏览器指过去，本进程退出（不再抢端口）
probe(PORT, (alive) => {
  if (alive) {
    const url = `http://${HOST}:${PORT}/index.html`;
    banner(['已经有一个 CodeVision 在运行，直接打开它：', url]);
    if (!flag('--no-open')) openBrowser(url);
    setTimeout(() => process.exit(0), 300);
    return;
  }
  startServer();
});

function startServer() {
  let ctx;
  try {
    ctx = require('../server/index.js');
  } catch (e) {
    banner(['服务启动失败', '', String(e && e.stack || e).split('\n').slice(0, 12).join('\n')]);
    parkOrExit();
    return;
  }

  const srv = ctx.server;
  const onListening = () => {
    const port = srv.address() && srv.address().port;
    const url = `http://${HOST}:${port}/index.html`;
    banner([
      'CodeVision Studio ' + (require('../package.json').version || '') + ' 已启动',
      '',
      '  地址：' + url,
      '  数据：' + pack.dataDir,
      '  界面：' + pack.webDir,
      '',
      '  关闭这个黑色窗口 = 停止服务',
      '  想换端口：CodeVisionStudio.exe --port=5200',
    ]);
    if (!flag('--no-open')) openBrowser(url);
  };

  if (srv.listening) onListening();
  else srv.once('listening', onListening);

  srv.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') return; // index.js 内部会顺延端口
    process.stderr.write('[CodeVision] 服务错误：' + (err && err.message) + '\n');
  });
}
