#!/usr/bin/env node
// 启动：node bin/cvs.js [端口] [--open]   默认 http://127.0.0.1:5178
// 说明：服务端遇到端口占用会自动顺延，因此最终地址以它打印的为准；
//       这里从子进程输出里抓出真实地址，再决定是否自动打开浏览器。
//
// 另一个入口（S4）：
//   node bin/cvs.js mcp [--root <项目目录>]   以 MCP stdio 服务器方式启动，
//   供 Claude Desktop / Cursor / 任何 MCP 客户端直接拉起（不占端口、不起网页）。
'use strict';
const path = require('path');
const { spawn } = require('child_process');

const argv = process.argv.slice(2);

/* ---------- 子命令：mcp（stdio） ---------- */
if (argv[0] === 'mcp') {
  process.stderr.write('\n  CodeVision MCP (stdio) 启动中…\n' +
    '  用法：在 MCP 客户端里配置 command=node, args=["<此文件>","mcp","--root","<项目目录>"]\n\n');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'mcp', 'stdio.js'), ...argv.slice(1)], {
    env: process.env, stdio: 'inherit',
  });
  child.on('exit', (c) => process.exit(c || 0));
  process.on('SIGINT', () => { try { child.kill('SIGINT'); } catch (_) {} });
  return;
}

/* ---------- 默认：web 服务 ---------- */
const PORT = process.env.CVS_PORT || (argv[0] && /^\d+$/.test(argv[0]) ? argv[0] : 5178);

const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
  env: { ...process.env, CVS_PORT: PORT }, stdio: ['ignore', 'pipe', 'pipe'], detached: false,
});

let opened = false;
let buf = '';

function relay(stream, chunk) {
  stream.write(chunk);
  const text = String(chunk);
  buf = (buf + text).slice(-2000);
  const m = buf.match(/已启动\s*→\s*(http:\/\/[^\s]+)/);
  if (m && !opened && argv.includes('--open')) {
    opened = true;
    const p = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(p, [m[1]], { shell: true, detached: true, stdio: 'ignore' }).unref();
  }
}

child.stdout.on('data', (b) => relay(process.stdout, b));
child.stderr.on('data', (b) => relay(process.stderr, b));

console.log(`\n  CodeVision Studio  正在启动（首选端口 ${PORT}，被占用会自动顺延）`);
console.log(`  打开后点左上角「打开文件夹」即可，无需手打路径`);
console.log(`  别的 AI 想接进来：MCP 地址 http://127.0.0.1:${PORT}/api/mcp（界面右下「接入其他 AI」有可复制配置）`);
console.log(`  Ctrl+C 退出\n`);

child.on('exit', (c) => process.exit(c || 0));
process.on('SIGINT', () => { try { child.kill('SIGINT'); } catch (_) {} });
