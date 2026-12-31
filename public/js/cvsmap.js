'use strict';
/* ============================================================
 *  CVSMap — 画布节点 ↔ 源码位置 映射（data-cvs-id 注入与定位）
 *  目标：图形改动带上稳定 id，工具侧直接定位到源码，不让模型猜
 *  1) 导出 HTML 时每个节点带 data-cvs-id / data-cvs-type / data-cvs-label
 *  2) 扫描项目源码里的 data-cvs-id，生成映射表（供模型/改动链路直接查）
 *  3) 没有 id 的源码可用 // @cvs-id n1 注解手动绑定
 * ============================================================ */
const CVS = (typeof window !== 'undefined' ? (window.CVS = window.CVS || {}) : {});

const ATTR_ID = 'data-cvs-id';
const SCAN_EXT = /\.(html|htm|js|jsx|ts|tsx|vue|css)$/i;
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cvs', 'coverage']);

/** 稳定短哈希：同一 label+type 生成同样的 id 片段，便于源码里手写对上 */
function shortHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36).slice(0, 6);
}
/** 由类型+文案推导稳定 id（节点没有显式 id 时用于源码绑定） */
function stableId(type, label) {
  const t = String(type || 'node').replace(/[^A-Za-z0-9_-]/g, '') || 'node';
  const l = String(label || '').trim();
  return l ? `${t}_${shortHash(l)}` : '';
}
/** 转义属性用的引号内容 */
function escAttr(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

/**
 * 给一段 HTML 注入 data-cvs-* 属性（只给根级元素加，不破坏内部结构）
 * @param {string} html 原 HTML 片段
 * @param {{id:string,type?:string,label?:string}} node
 */
function injectAttrs(html, node) {
  const s = String(html || '').trim();
  if (!s || !node || !node.id) return html;
  const attrs = `${ATTR_ID}="${escAttr(node.id)}"${node.type ? ` data-cvs-type="${escAttr(node.type)}"` : ''}${node.label ? ` data-cvs-label="${escAttr(node.label)}"` : ''}`;
  const m = s.match(/^<([A-Za-z][A-Za-z0-9-]*)\b([^>]*)>/);
  if (m && !new RegExp(`${ATTR_ID}\\s*=`).test(m[0])) {
    const selfClose = /\/>$/.test(m[0]);
    const head = `<${m[1]}${m[2]} ${attrs}${selfClose ? ' /' : ''}>`;
    return s.replace(m[0], head);
  }
  // 不是单根元素：包一层，保证 id 一定在 DOM 里
  return `<div ${attrs}>${s}</div>`;
}

/**
 * 从源码文本中抽取映射：data-cvs-id="n1" 或 @cvs-id n1 注解
 * @returns {Array<{id,file,line,column,tag,label,type,source}>}
 */
function parseMapFromFile(rel, text) {
  const out = [];
  if (!SCAN_EXT.test(rel)) return out;
  const lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    const line = i + 1;
    let m;
    const reId = new RegExp(`${ATTR_ID}\\s*=\\s*["']([^"']+)["']`, 'g');
    while ((m = reId.exec(l))) {
      const tag = (l.slice(0, m.index).match(/<([A-Za-z][A-Za-z0-9-]*)/) || [, ''])[1];
      out.push({ id: m[1], file: rel, line, column: m.index + 1, tag, type: attrOf(l, 'data-cvs-type'), label: attrOf(l, 'data-cvs-label'), source: 'attr' });
    }
    const reAnno = /@cvs-id\s+([A-Za-z0-9_-]+)/g;
    while ((m = reAnno.exec(l))) {
      out.push({ id: m[1], file: rel, line, column: m.index + 1, tag: '', type: attrOf(l, 'data-cvs-type'), label: attrOf(l, 'data-cvs-label'), source: 'anno' });
    }
  });
  return out;
}
function attrOf(line, name) {
  const m = line.match(new RegExp(name + '\\s*=\\s*["\']([^"\']*)["\']'));
  return m ? m[1] : '';
}

/**
 * 合并画布文档与源码映射：给出每个节点的定位状态
 * @param {{nodes:Array}} doc 画布文档
 * @param {Array} map parseMapFromFile 的结果合集
 */
function reconcile(doc, map) {
  const byId = new Map();
  for (const r of map) if (!byId.has(r.id)) byId.set(r.id, []);
  for (const r of map) byId.get(r.id).push(r);
  const rows = (doc && doc.nodes ? doc.nodes : []).map((n) => {
    const hits = byId.get(n.id) || [];
    const sid = stableId(n.type, n.label);
    return {
      id: n.id, type: n.type || '', label: n.label || '', stableId: sid,
      linked: hits.length > 0,
      locations: hits.map((h) => ({ file: h.file, line: h.line, column: h.column, tag: h.tag, source: h.source })),
      suggest: hits.length ? '' : `在 ${n.type || '节点'} 对应元素上加 ${ATTR_ID}="${n.id}"（或写注释 // @cvs-id ${n.id}）`,
    };
  });
  const orphan = [...byId.entries()].filter(([id]) => !(doc && doc.nodes || []).some((n) => n.id === id))
    .map(([id, hits]) => ({ id, locations: hits.map((h) => ({ file: h.file, line: h.line })) }));
  const linked = rows.filter((r) => r.linked).length;
  return { rows, orphan, total: rows.length, linked, rate: rows.length ? Math.round((linked / rows.length) * 100) : 0 };
}

CVS.cvsMap = { ATTR_ID, shortHash, stableId, injectAttrs, parseMapFromFile, reconcile, SCAN_EXT, IGNORE_DIRS, escAttr };
if (typeof module !== 'undefined' && module.exports) module.exports = CVS.cvsMap;
