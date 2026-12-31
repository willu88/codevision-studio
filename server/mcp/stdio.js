#!/usr/bin/env node
'use strict';
/**
 * stdio.js — 把 CodeVision 以 MCP stdio 服务器方式跑起来（给 Claude Desktop / Cursor / 任意 MCP 客户端）
 *
 * 关键点：
 *   1. stdio 通道只允许 JSON-RPC 帧，所以**先把 console 全部改到 stderr**，否则日志会污染协议
 *   2. 按行读（newline-delimited JSON），逐帧回包，不缓冲
 *   3. 项目根来自 --root 参数 / CVS_ROOT 环境变量 / 当前目录，三者都不存在就等客户端调 cvs_open
 *
 * 用法：
 *   node server/mcp/stdio.js --root D:\work\my-app
 *   cvs mcp --root D:\work\my-app
 */
console.log = (...a) => console.error(...a);
console.info = (...a) => console.error(...a);
console.warn = (...a) => console.error(...a);

const path = require('path');
const fs = require('fs');
const readline = require('readline');
const { createMcpServer, handleLine } = require('./server');
const { Session } = require('../services/session');
const { RunManager } = require('../features/run');

function argRoot() {
  const i = process.argv.indexOf('--root');
  if (i > -1 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith('--root='));
  if (eq) return eq.slice(7);
  if (process.env.CVS_ROOT) return process.env.CVS_ROOT;
  return process.cwd();
}

const session = new Session();
const root = path.resolve(argRoot());
if (fs.existsSync(root) && fs.statSync(root).isDirectory()) session.root = root;

const runManager = new RunManager({ session });
runManager.on('event', () => {});

const ctx = { session, runManager, broadcast: () => {} };
const server = createMcpServer(ctx);

console.error(`[cvs-mcp] stdio 就绪  root=${session.root || '(未打开)'}  protocol=${server.protocol}  tools=${server.listTools().length}`);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const { reply } = await handleLine(server, line);
  if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
});

rl.on('close', () => {
  try { runManager.dispose(); } catch (_) {}
  process.exit(0);
});

process.on('SIGINT', () => { try { runManager.dispose(); } catch (_) {} process.exit(0); });
process.on('SIGTERM', () => { try { runManager.dispose(); } catch (_) {} process.exit(0); });
