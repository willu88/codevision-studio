'use strict';
/**
 * paths.js — 一份代码，两种活法（源码运行 / 打包成 exe 运行）
 *
 * 为什么必须有这个文件：
 *   `pkg` 打包后，代码跑在虚拟快照里，__dirname 变成 `C:\snapshot\...\server` 这种只读路径。
 *   于是 public/index.html 这类"要读的真实文件"、以及 .cvs-projects.json 这类"要写的文件"
 *   全都会失败——表现是 exe 双击后白屏、或"最近打开"永远存不住。
 *
 * 规则（一条就够）：**可执行文件在哪，应用根就在哪。**
 *   · 源码运行：appRoot = 工程根（server/ 的上一级）
 *   · exe 运行：appRoot = exe 所在目录（public/ 就在它旁边）
 * 数据目录另算：exe 所在目录可能被装在 Program Files（只读），所以写的东西放
 *   %LOCALAPPDATA%\CodeVision（可用 CVS_DATA_DIR 覆盖）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

/** 是否跑在打包后的可执行文件里 */
function isPacked() {
  return !!process.pkg || process.env.CVS_PACKED === '1';
}

/** 应用根：源码 = 工程根；exe = exe 所在目录 */
function appRoot() {
  if (process.env.CVS_APP_ROOT) return path.resolve(process.env.CVS_APP_ROOT);
  if (isPacked()) return path.dirname(process.execPath);
  return path.resolve(__dirname, '..');
}

/** 前端静态资源目录（CVS_WEB_DIR 优先，方便调试时指向别处） */
function webDir() {
  if (process.env.CVS_WEB_DIR) return path.resolve(process.env.CVS_WEB_DIR);
  const root = appRoot();
  const pub = path.join(root, 'public');
  if (fs.existsSync(pub)) return pub;
  // 兼容旧包：曾经只有 client/ 目录
  const legacy = path.join(root, 'client');
  return fs.existsSync(legacy) ? legacy : pub;
}

/** 可写数据目录（最近打开列表等）。exe 装在只读位置也不会崩 */
function dataDir() {
  if (process.env.CVS_DATA_DIR) return path.resolve(process.env.CVS_DATA_DIR);
  if (!isPacked()) return appRoot();
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'CodeVision');
}

/** 确保目录存在（拿不到权限就返回原路径，调用方自己兜错） */
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

/** 打包后 exe 旁边应有 public/；缺了要给一句人话，而不是白屏 */
function checkPack() {
  const root = appRoot();
  const web = webDir();
  const ok = fs.existsSync(path.join(web, 'index.html'));
  return {
    packed: isPacked(),
    appRoot: root,
    webDir: web,
    dataDir: dataDir(),
    ok,
    hint: ok ? '' : `找不到界面文件：${path.join(web, 'index.html')}。exe 必须和 public/ 目录放在同一层。`,
  };
}

module.exports = { isPacked, appRoot, webDir, dataDir, ensureDir, checkPack };
