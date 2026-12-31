'use strict';

/**
 * dommap.js — 把「浏览器里点到的元素」映射回「HTML 源码的字符位置」，并生成补丁。
 *
 * 为什么需要它：编辑台在 iframe 里渲染源码页面，拾取/排版改的是运行中的 DOM；
 * 要让改动真正落到源码，必须先知道这个元素在源码字符串的哪一段。浏览器不给源码偏移
 * （DOMParser 只给树），所以这里自己扫一遍源码，建立「路径指纹 → 字符区间」对照表，
 * 再用同一套规则去匹配。前端生成路径用同一套规则：tag[n]/tag[n]/...（含 html）。
 *
 * 为什么用内联 style 而不是改 CSS 规则：
 *  改 CSS 规则要先反推"这条样式来自哪条规则"，涉及层叠、优先级、媒体查询，误判代价高；
 *  内联 style 落点确定、可读、可逆，先把"调对"解决，整理归并交给人或后续工具。
 *
 * 2026-12-26 扩展（可视化排版）：原来只能改开标签的 style。
 *  "像 Word 一样编辑"还要能改文字、插入元素、删元素，所以 scanTags 现在额外记录
 *  闭合标签位置（closeStart/closeEnd），并新增 patchFor / applyPatches / applyOps：
 *    style  → 只替换开标签（无损，源码其余一个字节都不动）
 *    html   → 替换该元素内部 HTML（改文字、插入子元素、结构改动都走这条）
 *    text   → 替换该元素内部为纯文本（会把内部标签清掉，只在确认是纯文本节点时用）
 *    remove → 连开带闭整段删掉
 *
 * 边界（务必知情，不要过度承诺）：
 *  - 只处理内联 style 的插入/合并，不动 <style> 与外部 CSS。
 *  - 结构与浏览器解析有出入的页面（未闭合的 <p>/<li> 等）可能匹配不上 → 返回 NO_MATCH，
 *    不猜；tbody/thead/tfoot/colgroup 这类浏览器补齐的隐含层做双向容忍。
 *  - 同一路径命中多处 → 返回 AMBIGUOUS + 候选，让人工选，不赌。
 *  - 多个 op 落在互相嵌套的元素上时，外层（start 更小）最后应用，以内层改动已被
 *    外层的新 HTML 吸收为前提；前端生成 op 时应丢弃被外层 html op 覆盖的后代 op。
 */

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAWTEXT = new Set(['script', 'style', 'textarea', 'title']);
const IMPLIED = new Set(['tbody', 'thead', 'tfoot', 'colgroup']);

const TAG_RE = /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/y;

// 扫出所有开标签：字符区间、父节点引用、同 tag 兄弟序号、对应闭合标签位置
function scanTags(src) {
  const out = [];
  const stack = [];
  const counters = [new Map()];
  const n = src.length;
  let i = 0;

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;

    if (src.startsWith('<!--', lt)) {
      const e = src.indexOf('-->', lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const e = src.indexOf(']]>', lt + 9);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      const e = src.indexOf('>', lt);
      i = e < 0 ? n : e + 1;
      continue;
    }

    TAG_RE.lastIndex = lt;
    const m = TAG_RE.exec(src);
    if (!m) { i = lt + 1; continue; }

    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const end = lt + m[0].length;

    if (!isClose) {
      const parentNode = stack.length ? stack[stack.length - 1] : null;
      const top = counters[counters.length - 1];
      const prev = top.get(tag) || 0;
      top.set(tag, prev + 1);
      const node = { tag, start: lt, end, parentNode, nth: prev + 1, open: m[0] };
      out.push(node);

      const selfClose = /\/>$/.test(m[0]);
      i = end;
      if (VOID.has(tag) || selfClose) continue;

      if (RAWTEXT.has(tag)) {
        // 里头的 < 不是标签：直接跳到闭合标签之后
        const re = new RegExp('</' + tag + '\\s*>', 'i');
        const k = src.slice(end).search(re);
        if (k >= 0) {
          const cm = re.exec(src.slice(end + k));
          i = end + k + (cm ? cm[0].length : 0);
        } else {
          i = n;
        }
        continue;
      }

      stack.push(node);
      counters.push(new Map());
      continue;
    }

    // 闭合标签：弹到同名开标签（找不到就忽略这个闭合），顺手记下闭合位置
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].tag === tag) {
        stack[k].closeStart = lt;
        stack[k].closeEnd = end;
        stack.length = k;
        counters.length = k + 1;
        break;
      }
    }
    i = end;
  }
  return out;
}

function parsePath(p) {
  return String(p || '')
    .split('/')
    .map((s) => {
      const m = /^([\w:-]+)\[(\d+)\]$/.exec(s.trim());
      return m ? { tag: m[1].toLowerCase(), idx: parseInt(m[2], 10) } : null;
    })
    .filter(Boolean);
}

// 按路径指纹找源码节点；隐含层（tbody 等）两边都可跳过
function findByPath(tags, pathStr) {
  const segs = parsePath(pathStr);
  if (!segs.length) return [];
  const last = segs[segs.length - 1];
  const hits = [];

  for (const node of tags) {
    if (node.tag !== last.tag || node.nth !== last.idx) continue;
    let k = segs.length - 2;
    let p = node.parentNode;
    let ok = true;
    while (k >= 0) {
      const want = segs[k];
      if (!p) {
        if (IMPLIED.has(want.tag)) { k--; continue; }   // 源码里没有这个隐含层
        ok = false; break;
      }
      if (p.tag === want.tag) {
        if (p.nth !== want.idx) { ok = false; break; }
        p = p.parentNode; k--; continue;
      }
      // 有一边是隐含层：跳过隐含的那一边再看
      if (IMPLIED.has(p.tag) && !IMPLIED.has(want.tag)) { p = p.parentNode; continue; }
      if (IMPLIED.has(want.tag) && !IMPLIED.has(p.tag)) { k--; continue; }
      ok = false; break;
    }
    if (ok) hits.push(node);
  }
  return hits;
}

function parseDecls(text) {
  const out = [];
  String(text || '').split(';').forEach((seg) => {
    const s = seg.trim();
    if (!s) return;
    const c = s.indexOf(':');
    if (c <= 0) return;
    out.push({ prop: s.slice(0, c).trim(), val: s.slice(c + 1).trim() });
  });
  return out;
}

// 把 styleMap 合进一段开标签文本，返回新的开标签
function buildStyle(openTag, styleMap) {
  const m = /\sstyle\s*=\s*("([^"]*)"|'([^']*)')/i.exec(openTag);
  const cur = m ? (m[2] != null ? m[2] : m[3]) : '';
  const decl = parseDecls(cur);

  Object.keys(styleMap || {}).forEach((k) => {
    const prop = String(k).trim();
    if (!prop) return;
    const val = String(styleMap[k] == null ? '' : styleMap[k]).trim();
    const idx = decl.findIndex((d) => d.prop.toLowerCase() === prop.toLowerCase());
    if (!val) { if (idx >= 0) decl.splice(idx, 1); return; }
    if (idx >= 0) decl[idx].val = val; else decl.push({ prop, val });
  });

  const text = decl.map((d) => d.prop + ':' + d.val).join(';');
  if (!text) {
    return m ? (openTag.slice(0, m.index) + openTag.slice(m.index + m[0].length)) : openTag;
  }
  if (m) {
    return openTag.slice(0, m.index) + ' style="' + text + '"' + openTag.slice(m.index + m[0].length);
  }
  return openTag.replace(/^<\s*([a-zA-Z][\w:-]*)/, (s0, t) => '<' + t + ' style="' + text + '"');
}

// 把 styleMap 合进该元素已有 style；val 为空表示删掉这条
function buildPatch(src, node, styleMap) {
  const openTag = src.slice(node.start, node.end);
  const nextOpen = buildStyle(openTag, styleMap);

  const line = src.slice(0, node.start).split('\n').length;
  return {
    before: openTag,
    after: nextOpen,
    line,
    source: src.slice(0, node.start) + nextOpen + src.slice(node.end),
  };
}

// 元素内部区间：开标签之后 → 闭合标签之前（void / 自闭合元素为空区间）
function contentRange(node) {
  const end = (node.closeStart != null) ? node.closeStart : node.end;
  return { start: node.end, end: Math.max(node.end, end) };
}

const brief = (src, nd) => ({
  line: src.slice(0, nd.start).split('\n').length,
  open: src.slice(nd.start, nd.end).slice(0, 160),
});

// 路径 → 唯一源码节点。找不到 / 命中多处都如实返回，不猜。
function locate(src, pathStr) {
  const s = String(src == null ? '' : src);
  const hits = findByPath(scanTags(s), pathStr);
  if (!hits.length) {
    return {
      ok: false,
      error: 'NO_MATCH',
      message: '源码里找不到这个元素：页面结构可能被浏览器修正过（未闭合标签），或改动来自运行时动态生成的节点',
      candidates: [],
    };
  }
  if (hits.length > 1) {
    return {
      ok: false,
      error: 'AMBIGUOUS',
      message: '同一路径命中 ' + hits.length + ' 处，无法确定改哪一处',
      candidates: hits.slice(0, 6).map((nd) => brief(s, nd)),
    };
  }
  return { ok: true, node: hits[0], line: s.slice(0, hits[0].start).split('\n').length };
}

/**
 * 单个操作 → 一个字符区间补丁（不改源码，只算）。
 * op = { op:'style'|'html'|'text'|'remove', domPath, style?, html?, text? }
 */
function patchFor(src, op) {
  const s = String(src == null ? '' : src);
  const o = op || {};
  const loc = locate(s, o.domPath);
  if (!loc.ok) return loc;
  const node = loc.node;
  const kind = String(o.op || 'style');

  if (kind === 'style') {
    const openTag = s.slice(node.start, node.end);
    const next = buildStyle(openTag, o.style || {});
    if (next === openTag) return { ok: true, patch: null, unchanged: true, line: loc.line };
    return { ok: true, line: loc.line, patch: { start: node.start, end: node.end, text: next, kind, before: openTag, after: next } };
  }

  if (kind === 'html') {
    const r = contentRange(node);
    const html = String(o.html == null ? '' : o.html);
    return {
      ok: true, line: loc.line,
      patch: { start: r.start, end: r.end, text: html, kind, before: s.slice(r.start, r.end), after: html },
    };
  }

  if (kind === 'text') {
    const r = contentRange(node);
    const text = String(o.text == null ? '' : o.text);
    return {
      ok: true, line: loc.line,
      patch: { start: r.start, end: r.end, text, kind, before: s.slice(r.start, r.end), after: text },
    };
  }

  if (kind === 'remove') {
    const end = (node.closeEnd != null) ? node.closeEnd : node.end;
    return {
      ok: true, line: loc.line,
      patch: { start: node.start, end, text: '', kind, before: s.slice(node.start, end), after: '' },
    };
  }

  return { ok: false, error: 'BAD_OP', message: 'op 只支持 style / html / text / remove', candidates: [] };
}

// 多个补丁按 start 倒序应用：后面的替换不会让前面的偏移失效
function applyPatches(src, patches) {
  const list = (patches || []).slice().sort((a, b) => (b.start - a.start) || (b.end - a.end));
  let out = String(src == null ? '' : src);
  for (const p of list) {
    if (!p) continue;
    if (p.start < 0 || p.end < p.start || p.end > out.length) continue;
    out = out.slice(0, p.start) + p.text + out.slice(p.end);
  }
  return out;
}

/**
 * 批量操作：一次算出所有补丁并应用，返回新源码 + 每个 op 的成败。
 * 有任何一个 op 匹配不上，ok=false 且**不返回新源码**——不允许"部分应用"偷偷落盘。
 */
function applyOps(src, ops) {
  const s = String(src == null ? '' : src);
  const patches = [];
  const errors = [];
  const applied = [];
  (ops || []).forEach((op, i) => {
    const r = patchFor(s, op);
    if (!r.ok) {
      errors.push({ index: i, domPath: op && op.domPath, op: op && op.op, error: r.error, message: r.message, candidates: r.candidates || [] });
      return;
    }
    if (!r.patch) return;      // 样式没变化：不算错，也不算改动
    patches.push(r.patch);
    applied.push({ index: i, op: op.op, domPath: op.domPath, line: r.line });
  });
  return {
    ok: errors.length === 0,
    errors,
    applied,
    patches,
    source: errors.length ? null : applyPatches(s, patches),
    changed: patches.length,
  };
}

/**
 * 对外入口：算 style 补丁，不落盘（拾取器在用，行为保持不变）。
 * @returns {{ok:boolean, error?:string, message?:string, line?:number, open?:string, before?:string, source?:string, candidates?:Array}}
 */
function patchStyle(source, pathStr, styleMap) {
  const src = String(source == null ? '' : source);
  const tags = scanTags(src);
  const hits = findByPath(tags, pathStr);

  if (!hits.length) {
    return {
      ok: false,
      error: 'NO_MATCH',
      message: '源码里找不到这个元素：页面结构可能被浏览器修正过（未闭合标签），或改动来自运行时动态生成的节点',
      candidates: [],
    };
  }
  if (hits.length > 1) {
    return {
      ok: false,
      error: 'AMBIGUOUS',
      message: '同一路径命中 ' + hits.length + ' 处，无法确定改哪一处',
      candidates: hits.slice(0, 6).map((nd) => brief(src, nd)),
    };
  }

  const node = hits[0];
  const p = buildPatch(src, node, styleMap);
  return {
    ok: true,
    line: p.line,
    before: p.before,
    after: p.after,
    source: p.source,
    candidates: [],
  };
}

module.exports = {
  patchStyle, scanTags, findByPath, parseDecls,
  locate, contentRange, buildStyle, buildPatch, patchFor, applyPatches, applyOps,
};
