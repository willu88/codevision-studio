#!/usr/bin/env node
'use strict';
/**
 * verify.js — 交付前自检（npm run verify）
 *
 * 它检查的是「这份代码曾经真实翻车过的四类问题」，不是泛泛的 lint：
 *   1. 语法：所有 .js 必须能被 node 解析（防止 registerViz 那种「启动即崩」）
 *   2. 静态资源：HTML 里引用的 css/js 必须真实存在（防止 styles.css 缺失却 200 回退）
 *   3. 前后端契约：路由文件里禁止再出现 readBody(req)（流已消费 → 永久挂起）
 *   4. 前端调用：public 里的 /api/ 路径必须在 server 中出现过（防止 404 静默）
 *
 * 用法：node test/verify.js [--quiet]
 * 退出码：0 全部通过；1 有失败项（便于 CI / 冒烟）
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const quiet = process.argv.includes('--quiet');
const fails = [];
const passes = [];
const SKIP = new Set(['node_modules', '.git', '.cvs', 'dist', 'build', 'demo-out']);

function walk(dir, out = []) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    if (SKIP.has(e.name) || e.name.startsWith('.backup-')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** 单文件语法检查（异步，避免 N 次串行阻塞） */
function checkSyntax(file) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (b) => { err += b; });
    c.on('error', () => resolve({ file, ok: false, err: 'spawn 失败' }));
    c.on('exit', (code) => resolve({ file, ok: code === 0, err }));
  });
}

async function pool(items, limit, fn) {
  const results = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  /* ---------- 1. 语法 ---------- */
  const jsFiles = walk(ROOT).filter((f) => /\.(js|mjs|cjs)$/.test(f));
  const res = await pool(jsFiles, 8, checkSyntax);
  const badSyntax = res.filter((r) => !r.ok);
  for (const r of badSyntax) {
    fails.push(`语法错误 ${path.relative(ROOT, r.file)}\n    ${(r.err || '').split('\n').slice(0, 3).join('\n    ')}`);
  }
  passes.push(`语法检查 ${jsFiles.length} 个文件`);

  /* ---------- 2. 静态资源引用 ---------- */
  const htmls = walk(path.join(ROOT, 'public')).filter((f) => /\.html$/.test(f));
  let refCount = 0;
  for (const h of htmls) {
    const text = fs.readFileSync(h, 'utf8');
    for (const m of text.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/g)) {
      const ref = m[1];
      // /api/ 是接口不是静态文件，别拿来在 public/ 里找文件（img.src = '/api/device/shot?t=' 就是这种）
      // about:blank / blob: 是浏览器内置的，不是 public/ 里的文件，同样不算「资源缺失」
      if (/^(https?:|data:|#|mailto:|javascript:|about:|blob:|\/api\/)/.test(ref)) continue;
      refCount++;
      const abs = path.join(path.join(ROOT, 'public'), ref.split('?')[0].replace(/^\//, ''));
      if (!fs.existsSync(abs)) fails.push(`HTML 引用了不存在的资源 ${path.relative(ROOT, h)} → ${ref}`);
    }
  }
  passes.push(`静态资源引用 ${refCount} 处（${htmls.length} 个页面）`);

  /* ---------- 3. readBody 反模式 ---------- */
  const bad = [];
  for (const f of walk(path.join(ROOT, 'server')).filter((x) => /\.js$/.test(x))) {
    if (path.relative(ROOT, f) === path.join('server', 'http.js')) continue; // Router 本身必须读流
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(?:\*|\/\/)/.test(line)) return;            // 注释里提到不算
      if (/readBody\s*\(\s*req\s*\)/.test(line)) bad.push(`${path.relative(ROOT, f)}:${i + 1}`);
    });
  }
  if (bad.length) fails.push(`路由内重复读取请求体（会让接口永久挂起）：${bad.join(', ')}`);
  else passes.push('无 readBody(req) 反模式');

  /* ---------- 4. 前端 /api 路径与后端注册逐条比对 ---------- */
  const serverFiles = walk(path.join(ROOT, 'server'));
  const serverText = serverFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const registered = new Set();
  for (const m of serverText.matchAll(/router\.(?:get|post|put|delete)\(\s*['"](\/api\/[^'"]+)['"]/g)) {
    registered.add(m[1].replace(/\/+$/, '') || '/');
  }
  const uiFiles = walk(path.join(ROOT, 'public')).filter((f) => /\.js$/.test(f));
  const used = new Set();
  for (const f of uiFiles) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/['"`](\/api\/[A-Za-z0-9_/-]+)/g)) {
      used.add(m[1].replace(/\/+$/, '') || '/');
    }
  }
  const missing = [...used].filter((u) => {
    if (registered.has(u)) return false;
    // 允许前端拼参数（如 /api/file/ + name）：退一步按前缀判断
    return ![...registered].some((r) => u.startsWith(r + '/') || r.startsWith(u + '/'));
  });
  if (missing.length) fails.push(`前端调用了后端没有注册的接口：${missing.join(', ')}`);
  else passes.push(`前端接口 ${used.size} 条 / 后端注册 ${registered.size} 条，逐条对得上`);

  /* ---------- 输出 ---------- */
  if (!quiet) {
    console.log('CodeVision 自检');
    for (const p of passes) console.log('  ok   ' + p);
    for (const f of fails) console.log('  FAIL ' + f);
  }
  if (fails.length) {
    console.log(`\n${fails.length} 项失败，${passes.length} 项通过`);
    process.exit(1);
  }
  console.log(`\n全部通过（${passes.length} 项）`);
  process.exit(0);
}

main().catch((e) => { console.error('自检自身出错：', e); process.exit(1); });
