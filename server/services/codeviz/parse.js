'use strict';
/**
 * CodeViz 解析器 — 单遍词法作用域扫描（2026-12-25 重写）
 *
 * 职责划分：
 *   tokenize  词法：剥离注释/字符串/模板/正则，产出带行列的 token 流，合并 =>
 *   scope.js  扫描：花括号作用域、类/函数/方法/箭头范围、调用与分支归属
 *   parse.js  收尾：id、file、calls 去重、调用边、byKey 索引、汇总
 *
 * 只支持 JS/TS 家族（js/mjs/cjs/jsx/ts/tsx）；vue/html 只取 <script> 块。
 */
const { scan, readParams, KW } = require('./scope');

const LANG_OK = /\.(js|mjs|cjs|jsx|ts|tsx)$/i;
const REGEX_PREV = /[(,=:[!&|?{};+\-*%<>~^]$/;

/* ---------- 1. 词法 ---------- */
function tokenize(src) {
  const toks = [];
  let i = 0, n = src.length, line = 1, col = 0;
  let prev = '';                                   // 上一个有意义字符（判正则用）
  const push = (type, val, l, c) => toks.push({ type, val, line: l, col: c });

  while (i < n) {
    const ch = src[i], nx = src[i + 1];

    if (ch === '/' && nx === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (ch === '/' && nx === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }

    if (ch === '\n') { line++; col = 0; i++; prev = ''; continue; }
    if (ch === '\r' || ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') { i++; col++; continue; }

    // 模板串：整体跳过（含 ${} 内部），只保留位置
    if (ch === '`') {
      const startLine = line, startCol = col;
      let j = i + 1, l = line, c = col + 1, depth = 0;
      while (j < n) {
        const d = src[j];
        if (d === '\\') { j += 2; c += 2; continue; }
        if (d === '\n') { l++; c = 0; j++; continue; }
        if (d === '$' && src[j + 1] === '{') { depth++; j += 2; c += 2; continue; }
        if (d === '}' && depth > 0) { depth--; j++; c++; continue; }
        if (d === '`' && depth === 0) break;
        j++; c++;
      }
      push('str', '`', startLine, startCol);
      i = j + 1; line = l; col = c + 1; prev = 'str';
      continue;
    }

    if (ch === '"' || ch === "'") {
      const q = ch, startLine = line, startCol = col;
      let j = i + 1, l = line, c = col + 1;
      while (j < n && src[j] !== q) {
        if (src[j] === '\\') { j += 2; c += 2; continue; }
        if (src[j] === '\n') { l++; c = 0; j++; continue; }
        j++; c++;
      }
      push('str', q, startLine, startCol);
      i = j + 1; line = l; col = c + 1; prev = 'str';
      continue;
    }

    // 正则字面量：仅当上一个有意义字符不可能是操作数结尾时
    if (ch === '/' && (prev === '' || REGEX_PREV.test(prev))) {
      let j = i + 1, ok = true;
      while (j < n && src[j] !== '/') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '\n') { ok = false; break; }
        j++;
      }
      if (ok && src[j] === '/') {
        col += j - i + 1; i = j + 1;
        while (i < n && /[gimsuy]/.test(src[i])) { i++; col++; }
        prev = '/';
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i; while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const w = src.slice(i, j);
      push('word', w, line, col);
      prev = 'w'; col += w.length; i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i; while (j < n && /[0-9a-fA-FxXoObB._]/.test(src[j])) j++;
      // 指数与正负号
      if (src[j] === 'e' || src[j] === 'E') { j++; if (src[j] === '+' || src[j] === '-') j++; while (j < n && /[0-9]/.test(src[j])) j++; }
      const num = src.slice(i, j);
      push('num', num, line, col);
      prev = '0'; col += num.length; i = j;
      continue;
    }

    if (/[{}();,[\]]/.test(ch)) { push('punc', ch, line, col); prev = ch; i++; col++; continue; }

    push('op', ch, line, col);
    prev = ch; i++; col++;
  }
  return mergeArrow(toks);
}

/** = 与 > 合并为箭头 token（`=` 后紧跟 `>`） */
function mergeArrow(toks) {
  const out = [];
  for (let k = 0; k < toks.length; k++) {
    const a = toks[k], b = toks[k + 1];
    if (a.type === 'op' && a.val === '=' && b && b.type === 'op' && b.val === '>') {
      out.push({ type: 'op', val: '=>', line: a.line, col: a.col });
      k++;
    } else out.push(a);
  }
  return out;
}

/* ---------- 2. 主体 ---------- */
function parseJS(src, file) {
  const toks = tokenize(src);
  const nodes = [];
  const seen = new Set();
  let uid = 0;

  const api = {
    addNode(n) {
      n.file = file;
      n.id = `${n.kind}:${n.name}:${n.startLine}:${n.col || 0}#${++uid}`;
      if (seen.has(n.id)) n.id += '.' + (++uid);
      seen.add(n.id);
      nodes.push(n);
      return n;
    },
    /** 幂等收尾：重复调用不会清空 calls */
    finish(n, endLine) {
      if (!n || n._done) return;
      n._done = true;
      n.endLine = Math.max(endLine || n.startLine, n.startLine);
      n.lines = Math.max(1, n.endLine - n.startLine + 1);
      n.complexity = 1 + (n.branch || 0);
      n.calls = [...new Set(n._calls || [])].filter((c) => c && c !== n.name).slice(0, 40);
      delete n._calls;
    },
    countBranch(n) { if (n && !n._done) n.branch = (n.branch || 0) + 1; },
  };

  scan(toks, api);

  // 兜底收尾（防漏）
  const lastLine = toks.length ? toks[toks.length - 1].line : 1;
  for (const n of nodes) api.finish(n, n.endLine || lastLine);
  for (const n of nodes) { delete n._done; delete n._calls; delete n.branch; }

  // 调用边
  const nameIndex = new Map();
  for (const n of nodes) { if (!nameIndex.has(n.name)) nameIndex.set(n.name, []); nameIndex.get(n.name).push(n); }
  const edges = [];
  for (const n of nodes) {
    for (const c of new Set(n.calls || [])) {
      for (const tg of nameIndex.get(c) || []) if (tg.id !== n.id) edges.push({ from: n.id, to: tg.id, call: c, file });
    }
  }

  const byKey = new Map();
  for (const n of nodes) if (n.name) byKey.set(`${n.name}#${n.startLine}`, n);

  return { nodes, edges, byKey };
}

/* ---------- 3. 对外 ---------- */
function extractScript(src) {
  if (!/<script[\s>]/i.test(src)) return src;
  const out = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(src))) out.push(m[1]);
  return out.join('\n');
}

function analyzeSource(src, file) {
  const name = String(file || '');
  if (/\.(vue|html|htm)$/i.test(name)) {
    const js = extractScript(src);
    return js.trim() ? parseJS(js, name) : { nodes: [], edges: [], byKey: new Map() };
  }
  const ext = '.' + (name.split('.').pop() || '').toLowerCase();
  if (!LANG_OK.test(ext) && !LANG_OK.test(name)) return { nodes: [], edges: [], byKey: new Map() };
  return parseJS(src, name);
}

function summarize(res) {
  const ns = res.nodes || [];
  const fns = ns.filter((n) => n.kind !== 'class');
  const cls = ns.filter((n) => n.kind === 'class');
  const lines = fns.reduce((a, n) => a + (n.lines || 0), 0);
  const cx = fns.reduce((a, n) => a + (n.complexity || 0), 0);
  const hot = [...fns].sort((a, b) => (b.complexity || 0) - (a.complexity || 0)).slice(0, 10)
    .map((n) => ({ id: n.id, name: n.name, kind: n.kind, file: n.file, line: n.startLine, lines: n.lines, complexity: n.complexity, calls: (n.calls || []).length }));
  const big = [...fns].sort((a, b) => (b.lines || 0) - (a.lines || 0)).slice(0, 8)
    .map((n) => ({ id: n.id, name: n.name, file: n.file, line: n.startLine, lines: n.lines }));
  return {
    counts: {
      total: ns.length,
      functions: fns.filter((n) => n.kind === 'function').length,
      arrows: fns.filter((n) => n.kind === 'arrow').length,
      methods: fns.filter((n) => n.kind === 'method').length,
      classes: cls.length,
      edges: (res.edges || []).length,
    },
    avgLines: fns.length ? Math.round(lines / fns.length) : 0,
    avgComplexity: fns.length ? Math.round((cx / fns.length) * 10) / 10 : 0,
    maxComplexity: fns.length ? Math.max(...fns.map((n) => n.complexity || 0)) : 0,
    hotSpots: hot,
    bigFns: big,
  };
}

module.exports = { analyzeSource, summarize, tokenize, parseJS, readParams, KW };
