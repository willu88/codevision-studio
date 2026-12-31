'use strict';
/**
 * graph.js — 真实依赖分析（零依赖，纯正则 + 文件表）
 *
 * 支持的语言/引用形式：
 *   · JS/TS：import / export from / require() / 动态 import()
 *   · HTML：<script src> / <link href> / <img src>
 *   · CSS：@import / url()
 *   · Java/Kotlin：import a.b.C  → 按包路径匹配项目内 *.java / *.kt
 *   · Python：import a.b / from a.b import c
 *   · C/C++：#include "x.h" / <x.h>
 *
 * 为什么必须支持 Java/Kotlin：
 *   真实 Android 工程（Gradle + Kotlin）里一个 require 都没有，
 *   只按 JS 规则解析会得出"105 个文件、0 条依赖"——用户会以为工具坏了。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const EXTS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.json', '.css', '.html', '.java', '.kt'];
const IGNORE = new Set(['node_modules', '.git', '.cvs', 'dist', 'build', 'coverage', '.vscode', '.idea', '.gradle', '.nyc_output', '__pycache__', 'vendor', 'Pods']);

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cvs', 'coverage', '.nyc_output', '.gradle', 'vendor', '__pycache__', '.idea', '.vscode']);

const CODE_EXTS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.html', '.htm', '.css', '.java', '.kt', '.kts', '.py', '.c', '.h', '.cpp', '.hpp', '.cs'];
const JVM_EXTS = ['.java', '.kt', '.kts'];
const PY_EXTS = ['.py'];
const C_EXTS = ['.c', '.h', '.cpp', '.hpp', '.cc', '.hh'];

async function scanFiles(root) {
  const files = [];
  const walk = async (dir, rel, depth) => {
    if (depth > 20) return;
    let ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (IGNORE.has(e.name)) continue;
      const abs = path.join(dir, e.name); const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) await walk(abs, r, depth + 1);
      else {
        let size = 0; try { size = (await fsp.stat(abs)).size; } catch (_) {}
        if (size < 2 * 1024 * 1024) files.push({ rel: r, abs, ext: path.extname(e.name).toLowerCase(), size });
      }
    }
  };
  await walk(root, '', 0);
  return files;
}

function _resolveImport(fromRel, spec, filesSet) {
  if (/^(https?:)?\/\//.test(spec) || spec.startsWith('data:')) return { target: spec, external: true };
  let base;
  if (spec.startsWith('/')) base = path.normalize(spec.slice(1));
  else if (spec.startsWith('.')) base = path.normalize(path.join(path.posix.dirname(fromRel), spec));
  else return { target: spec, external: true, pkg: !spec.startsWith('.') && !spec.startsWith('/') }; // npm 包
  const cands = [base, ...EXTS.map((x) => base + x), ...EXTS.map((x) => path.join(base, 'index' + x))];
  for (const c of cands) if (filesSet.has(c.split(path.sep).join('/'))) return { target: c.split(path.sep).join('/'), external: false };
  return { target: base.split(path.sep).join('/'), external: false, missing: true };
}

/* Java/Kotlin 的 import com.foo.Bar → 在项目文件表里找以 com/foo/Bar.java|kt 结尾的文件。
   找不到就算外部（标准库 / 第三方库），不报"坏代码"，因为 JVM 工程本来就用大量外部包。 */
function _resolveJvm(spec, filesSet, fileList) {
  if (spec.endsWith('.*')) return { target: spec, external: true };
  const slash = spec.replace(/\./g, '/');
  const cands = [];
  for (const ext of JVM_EXTS) cands.push(slash + ext);
  // 内部类 Outer.Inner → 落到 Outer.kt
  const parts = slash.split('/');
  if (parts.length > 1) for (const ext of JVM_EXTS) cands.push(parts.slice(0, -1).join('/') + ext);
  for (const c of cands) {
    if (filesSet.has(c)) return { target: c, external: false };
    const hit = fileList.find((f) => f.rel.endsWith('/' + c) || f.rel === c);
    if (hit) return { target: hit.rel, external: false };
  }
  return { target: spec, external: true, pkg: true };
}

function _resolvePy(fromRel, spec, filesSet) {
  const slash = spec.replace(/\./g, '/');
  const dir = path.posix.dirname(fromRel);
  const cands = [];
  for (const base of [slash, path.posix.join(dir, slash)]) {
    cands.push(base + '.py', path.posix.join(base, '__init__.py'));
  }
  for (const c of cands) { const n = path.normalize(c); if (filesSet.has(n)) return { target: n, external: false }; }
  return { target: spec, external: true, pkg: true };
}

const RE_IMPORT = /(?:^|\s)(?:import|export)\s*(?:[\s\S]*?\sfrom\s*)?['"]([^'"]+)['"]|(?:^|[^.\w])require\(\s*['"]([^'"]+)['"]\)|import\(\s*['"]([^'"]+)['"]\)/gm;
const RE_JVM_IMPORT = /^\s*import\s+(?:static\s+)?([\w.]+)\s*;?\s*$/gm;
const RE_PY_IMPORT = /^\s*import\s+([\w.]+)|^\s*from\s+(\.{0,2}[\w.]*)\s+import/gm;
const RE_C_INCLUDE = /^\s*#\s*include\s*["<]([^">]+)[">]/gm;

/** 从一段文本里抽出"它引用了谁"，返回 [{spec, lang}] */
function extractRefs(ext, text) {
  const out = [];
  if (ext === '.html' || ext === '.htm') {
    for (const m of text.matchAll(/<script[^>]+src\s*=\s*["']([^"']+)["']/gi)) out.push({ spec: m[1], lang: 'web' });
    for (const m of text.matchAll(/<link[^>]+href\s*=\s*["']([^"']+)["']/gi)) out.push({ spec: m[1], lang: 'web' });
    for (const m of text.matchAll(/<img[^>]+src\s*=\s*["']([^"']+)["']/gi)) out.push({ spec: m[1], lang: 'web' });
    return out;
  }
  if (ext === '.css') {
    for (const m of text.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]/gi)) out.push({ spec: m[1], lang: 'web' });
    for (const m of text.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) out.push({ spec: m[1], lang: 'web' });
    return out;
  }
  if (JVM_EXTS.includes(ext)) {
    for (const m of text.matchAll(RE_JVM_IMPORT)) out.push({ spec: m[1], lang: 'jvm' });
    return out;
  }
  if (PY_EXTS.includes(ext)) {
    for (const m of text.matchAll(RE_PY_IMPORT)) {
      const s = (m[1] || m[2] || '').trim();
      if (s && s !== '.') out.push({ spec: s.replace(/^\.+/, ''), lang: 'py' });
    }
    return out;
  }
  if (C_EXTS.includes(ext)) {
    for (const m of text.matchAll(RE_C_INCLUDE)) out.push({ spec: m[1], lang: 'c' });
    return out;
  }
  for (const m of text.matchAll(RE_IMPORT)) {
    const s = m[1] || m[2] || m[3];
    if (s) out.push({ spec: s, lang: 'js' });
  }
  return out;
}

async function analyze(root) {
  const files = await scanFiles(root);
  const filesSet = new Set(files.map((f) => f.rel));
  const nodes = files.map((f) => ({ id: f.rel, label: path.basename(f.rel), ext: f.ext, size: f.size, kind: kindOf(f.rel, f.ext) }));
  const edges = [];
  const problems = [];
  const seen = new Set();
  for (const f of files) {
    if (!CODE_EXTS.includes(f.ext)) continue;
    let text = ''; try { text = await fsp.readFile(f.abs, 'utf8'); } catch (_) { continue; }
    for (const ref of extractRefs(f.ext, text)) {
      const spec = ref.spec;
      if (!spec) continue;
      let r;
      if (ref.lang === 'jvm') r = _resolveJvm(spec, filesSet, files);
      else if (ref.lang === 'py') r = _resolvePy(f.rel, spec, filesSet);
      else if (ref.lang === 'c') {
        const cands = [path.posix.join(path.posix.dirname(f.rel), spec), spec];
        const hit = cands.find((c) => filesSet.has(path.normalize(c)));
        r = hit ? { target: path.normalize(hit), external: false } : { target: spec, external: true, pkg: true };
      } else r = _resolveImport(f.rel, spec, filesSet);
      const key = f.rel + '->' + r.target;
      if (seen.has(key)) continue; seen.add(key);
      edges.push({
        from: f.rel, to: r.target, external: !!r.external, missing: !!r.missing,
        lang: ref.lang, dynamic: /(^|\/)import\(/.test(spec),
      });
      if (r.missing && !r.external) problems.push({ file: f.rel, message: `引用的模块不存在：${spec}`, severity: 'error' });
    }
  }
  // 循环依赖检测（仅项目内）
  const adj = new Map();
  for (const e of edges) { if (!e.external) { if (!adj.has(e.from)) adj.set(e.from, []); adj.get(e.from).push(e.to); } }
  const cycles = []; const color = new Map(); const stackP = [];
  const dfs = (n) => {
    color.set(n, 1); stackP.push(n);
    for (const m of adj.get(n) || []) {
      if (color.get(m) === 1) cycles.push([...stackP.slice(stackP.indexOf(m)), m]);
      else if (!color.has(m)) dfs(m);
    }
    stackP.pop(); color.set(n, 2);
  };
  for (const n of adj.keys()) if (!color.has(n)) dfs(n);
  for (const c of cycles) problems.push({ file: c[0], message: `循环依赖：${c.join(' → ')}`, severity: 'warning' });
  const langs = {};
  for (const e of edges) langs[e.lang] = (langs[e.lang] || 0) + 1;
  return { nodes, edges, cycles, problems, langs, root: path.basename(root) };
}

function kindOf(rel, ext) {
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.java', '.kt', '.kts', '.py', '.c', '.h', '.cpp', '.hpp', '.cs'].includes(ext)) return 'code';
  if (ext === '.vue') return 'vue';
  if (ext === '.css' || ext === '.scss' || ext === '.less') return 'style';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.json') return 'json';
  if (/\.(png|jpe?g|gif|svg|webp|ico)$/.test(ext)) return 'image';
  if (/\.test\.|spec\.|^\/?test/i.test(rel)) return 'test';
  return 'other';
}

module.exports = { analyze, scanFiles, extractRefs, IGNORE_DIRS };
