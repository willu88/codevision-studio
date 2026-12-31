'use strict';
/**
 * scope.js — CodeViz 唯一扫描器（单遍词法作用域扫描，2026-12-25 重写）
 *
 * 设计要点（对应旧版五个根因）：
 *  1. 只有一个扫描器，parse.js 不再保留第二套扫描，也不会重复调用
 *  2. 容器用「函数体花括号深度」精确判定开合：bodyDepth === brace 才闭合，
 *     不会像旧版那样被子块 {} 提前截断
 *  3. 类体判定用 brace === cls.depth（旧版写成 +1，永远不成立）
 *  4. 箭头函数在 op 分支处理，不会被 "非 word 一律 continue" 吃掉
 *  5. export / export default 的 class、function 照常建节点，exported 标记正确
 *  6. 调用与分支归属「最近的函数类容器」（类不算容器），parse.js 只做 id 与收尾
 *
 * 依赖方向：parse.js → scope.js（单向，无循环引用）
 */

const MODS = new Set(['static', 'async', 'get', 'set', 'public', 'private', 'protected', 'readonly', 'abstract', 'override', 'declare']);

/** 关键字：出现在这些位置的词不当作「被调用函数名 / 新定义名」 */
const KW = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'default', 'break', 'continue', 'return',
  'do', 'try', 'catch', 'finally', 'throw', 'new', 'delete', 'typeof', 'instanceof', 'in', 'of',
  'void', 'yield', 'await', 'async', 'function', 'class', 'extends', 'super', 'this',
  'let', 'const', 'var', 'import', 'export', 'from', 'as', 'static', 'get', 'set',
  'null', 'undefined', 'true', 'false',
]);

const BRANCH_W = new Set(['if', 'for', 'while', 'case', 'catch']);
const CALL_OK = /^[A-Za-z_$][\w$]*$/;

const isPunc = (t, v) => !!t && t.type === 'punc' && t.val === v;
const isOp = (t, v) => !!t && t.type === 'op' && t.val === v;
const isWord = (t) => !!t && t.type === 'word';

/**
 * 从 "(" 位置配平读取参数名
 * 跳过解构参数、默认值、TS 类型标注
 */
function readParams(toks, startIdx) {
  const out = [];
  let depth = 0, inner = 0, expectName = true;
  for (let k = startIdx; k < toks.length; k++) {
    const t = toks[k];
    if (isPunc(t, '(')) { depth++; continue; }
    if (isPunc(t, ')')) { depth--; if (depth <= 0) break; continue; }
    if (depth !== 1) continue;
    if (isPunc(t, '{') || isPunc(t, '[')) { inner++; continue; }
    if (isPunc(t, '}') || isPunc(t, ']')) { inner--; continue; }
    if (inner > 0) continue;
    if (isPunc(t, ',')) { expectName = true; continue; }
    if (t.type === 'word' && expectName && !KW.has(t.val)) { out.push(t.val); expectName = false; continue; }
    if (isPunc(t, '=') || isOp(t, ':')) { expectName = false; continue; }
  }
  return out;
}

/**
 * @param {Array} toks tokenize 输出（已 mergeArrow）
 * @param {{addNode:Function, finish:Function, countBranch:Function}} api
 */
function scan(toks, api) {
  let brace = 0;            // 花括号深度
  let pdepth = 0;           // 圆括号深度
  const stack = [];         // 容器栈：{ node, bodyDepth }
  const pending = [];       // 等待函数体的定义：{ node, pdepth }
  let pendingClass = null;  // 等待类体的类节点
  let cls = null;           // 当前类：{ node, depth }
  let lastLine = 1;

  /** 最近的「函数类」容器（类自身不作为调用/分支归属） */
  const openFn = () => {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k].node.kind !== 'class') return stack[k].node;
    return null;
  };
  const frameOf = (node) => stack.find((f) => f.node === node);

  const def = (tok, kind, name, params, extra = {}) => {
    const node = api.addNode({
      kind, name, startLine: tok.line, endLine: tok.line, lines: 1, col: tok.col,
      params: params || [], calls: [], children: [], complexity: 1, branch: 0,
      exported: !!extra.exported, async: !!extra.async,
    });
    node._calls = [];
    pending.push({ node, pdepth });
    stack.push({ node, bodyDepth: null });
    return node;
  };

  const closeDepth = (depth, line) => {
    while (stack.length && stack[stack.length - 1].bodyDepth === depth) {
      const top = stack.pop();
      api.finish(top.node, Math.max(line, top.node.startLine));
    }
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const prev = toks[i - 1], nx = toks[i + 1];
    lastLine = t.line;

    /* ---------- 结构符号 ---------- */
    if (t.type === 'punc') {
      if (t.val === '(') { pdepth++; continue; }
      if (t.val === ')') { pdepth = Math.max(0, pdepth - 1); continue; }
      if (t.val === '{') {
        brace++;
        for (let k = pending.length - 1; k >= 0; k--) {
          if (pending[k].pdepth === pdepth) {
            const p = pending.splice(k, 1)[0];
            const fr = frameOf(p.node);
            if (fr) fr.bodyDepth = brace;
            break;
          }
        }
        // 记录类体起始的圆括号深度：类可能包在 IIFE/表达式里，不能假设 pdepth===0
        if (pendingClass) { cls = { node: pendingClass, depth: brace, pdepth0: pdepth }; pendingClass = null; }
        continue;
      }
      if (t.val === '}') {
        closeDepth(brace, t.line);
        if (cls && cls.depth === brace) {
          api.finish(cls.node, t.line);
          const k = stack.findIndex((f) => f.node === cls.node);
          if (k >= 0) stack.splice(k, 1);
          cls = null;
        }
        brace = Math.max(0, brace - 1);
        continue;
      }
      continue;
    }

    /* ---------- 箭头函数（必须在「非 word 一律跳过」之前） ---------- */
    if (t.type === 'op' && t.val === '=>') {
      let j = i - 1, params = [];
      if (isPunc(toks[j], ')')) {
        let d = 0, k = j;
        while (k >= 0) {
          if (isPunc(toks[k], ')')) d++;
          else if (isPunc(toks[k], '(')) { d--; if (d === 0) break; }
          k--;
        }
        params = readParams(toks, k);
        j = k - 1;
      } else if (isWord(toks[j]) && !KW.has(toks[j].val)) {
        params = [toks[j].val];
        j--;
      }
      while (j >= 0 && isWord(toks[j]) && (MODS.has(toks[j].val) || toks[j].val === 'async')) j--;

      let name = '';
      if (isOp(toks[j], '=') || isPunc(toks[j], ':')) {
        const tgt = toks[j - 1];
        if (isWord(tgt) && !KW.has(tgt.val)) name = tgt.val;
      }
      const node = def(t, 'arrow', name || '匿名箭头', params, { exported: false });
      if (!isPunc(nx, '{')) {
        pending.pop();
        stack.pop();
        api.finish(node, t.line);
      }
      continue;
    }

    if (t.type === 'op' && (t.val === '&' || t.val === '|')) {
      // && / || 各只算一个分支点
      if (nx && nx.type === 'op' && nx.val === t.val) {
        const c = openFn();
        if (c) api.countBranch(c);
      }
      continue;
    }
    if (t.type === 'op' && t.val === '?') {
      if (!isOp(nx, '.') && !isOp(nx, '.')) { const c = openFn(); if (c) api.countBranch(c); }
      continue;
    }
    if (t.type !== 'word') continue;

    /* ---------- 词 ---------- */
    const w = t.val;
    const prevW = isWord(prev) ? prev.val : '';

    // 类：export / export default 也照常建节点
    if (w === 'class' && !isOp(prev, '.')) {
      const nameTok = isWord(nx) && !KW.has(nx.val) ? nx.val : null;
      const exported = prevW === 'export' || (prevW === 'default' && isWord(toks[i - 2]) && toks[i - 2].val === 'export');
      const node = api.addNode({
        kind: 'class', name: nameTok || '匿名类', startLine: t.line, endLine: t.line, lines: 1, col: t.col,
        params: [], calls: [], children: [], complexity: 1, branch: 0, exported,
      });
      node._calls = [];
      pendingClass = node;
      stack.push({ node, bodyDepth: null });
      continue;
    }

    // 函数声明 / 函数表达式
    if (w === 'function' && !isOp(prev, '.')) {
      let k = i + 1, name = '';
      if (isWord(toks[k]) && !KW.has(toks[k].val)) { name = toks[k].val; k++; }
      // 跳过 TS 泛型 <T>
      if (isOp(toks[k], '<')) { let d = 0; while (k < toks.length) { if (isOp(toks[k], '<')) d++; else if (isOp(toks[k], '>')) { d--; if (!d) { k++; break; } } k++; } }
      const params = isPunc(toks[k], '(') ? readParams(toks, k) : [];
      if (name && isWord(toks[i - 1]) && toks[i - 1].val === 'function') { /* 不会发生 */ }
      def(t, 'function', name || '匿名', params, { exported: prevW === 'export', async: prevW === 'async' });
      continue;
    }

    // 类方法：位于类体直接层级、括号深度 0、形如 name(
    if (cls && brace === cls.depth && pdepth === cls.pdepth0 && CALL_OK.test(w) && !KW.has(w) && isPunc(nx, '(')) {
      const boundary = !prev
        || (prev.type === 'punc' && /^[{};]$/.test(prev.val))
        || (prev.type === 'op' && prev.val === '*')
        || (isWord(prev) && MODS.has(prev.val));
      if (boundary) {
        const node = def(t, 'method', w, readParams(toks, i + 1));
        cls.node.children.push(node.id);
        continue;
      }
    }

    // 分支点归属最近函数容器
    if (BRANCH_W.has(w)) {
      const c = openFn();
      if (c) api.countBranch(c);
    }

    // 调用：word( 且前面不是 . / ?.
    if (isPunc(nx, '(') && CALL_OK.test(w) && !KW.has(w) && !isOp(prev, '.') && !isOp(prev, '?.')) {
      const c = openFn();
      if (c && c._calls && c._calls.length < 60) c._calls.push(w);
    }
  }

  // 收尾：未闭合的容器按最后一行结束
  closeDepth(-1, lastLine);
  while (stack.length) { const top = stack.pop(); api.finish(top.node, Math.max(lastLine, top.node.startLine)); }
  if (cls) api.finish(cls.node, Math.max(lastLine, cls.node.startLine));
}

module.exports = { scan, readParams, KW, BRANCH_W, CALL_OK, MODS, isPunc, isOp, isWord };
