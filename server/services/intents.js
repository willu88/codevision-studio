'use strict';
/**
 * 变更意图协议：前端给什么、后端认什么、怎么压成 prompt
 * 前端 changebus.js 与这里保持同构（前端有自己的 toPrompt 用于本地预览）
 */
const KINDS = {
  'node:add': { label: '新增元素', weight: 3 },
  'node:remove': { label: '删除元素', weight: 3 },
  'node:move': { label: '移动/调尺寸', weight: 1 },
  'node:style': { label: '改样式', weight: 2 },
  'node:prop': { label: '改属性', weight: 2 },
  'node:reorder': { label: '调整层级', weight: 1 },
  'code:edit': { label: '代码改动', weight: 3 },
  'log:error': { label: '运行报错', weight: 4 },
};

const PROTOCOL = {
  kind: '必填，' + Object.keys(KINDS).join(' | '),
  target: '节点/元素标识（前端节点 id 或组件名）',
  before: '改前快照（可选）', after: '改后快照（可选）',
  patch: '本次变化的键值对（可选）', node: '节点类型（可选）',
  message: '日志类意图的正文', ts: '时间戳',
};

const SNAP_KEYS = ['id', 'type', 'x', 'y', 'w', 'h', 'label', 'text', 'src', 'fill', 'stroke', 'color', 'size', 'href', 'opacity', 'radius', 'z'];

function clean(o) {
  if (!o || typeof o !== 'object') return null;
  const r = {};
  for (const k of SNAP_KEYS) if (o[k] !== undefined && o[k] !== null && typeof o[k] !== 'object') r[k] = o[k];
  return Object.keys(r).length ? r : null;
}

/** 校验：只认已知 kind、必须有 target（log:error 需 message） */
function validate(list) {
  const valid = [], errors = [];
  for (const raw of (Array.isArray(list) ? list : [])) {
    if (!raw || typeof raw !== 'object') { errors.push({ at: valid.length, reason: '非对象' }); continue; }
    const kind = String(raw.kind || '');
    if (!KINDS[kind]) { errors.push({ at: valid.length, kind, reason: '未知 kind' }); continue; }
    if (kind !== 'log:error' && !raw.target) { errors.push({ at: valid.length, kind, reason: '缺 target' }); continue; }
    if (kind === 'log:error' && !raw.message) { errors.push({ at: valid.length, kind, reason: '缺 message' }); continue; }
    valid.push({
      kind, target: String(raw.target || ''), label: KINDS[kind].label, weight: KINDS[kind].weight,
      before: clean(raw.before), after: clean(raw.after),
      patch: (raw.patch && typeof raw.patch === 'object') ? JSON.parse(JSON.stringify(raw.patch).slice(0, 2000)) : null,
      message: raw.message ? String(raw.message).slice(0, 500) : undefined,
      node: raw.node ? String(raw.node) : undefined,
      ts: Number(raw.ts) || Date.now(),
    });
  }
  return { valid, errors };
}

/** 压缩：同 target 同 kind 合并；move 只留最后位置；style/prop 合并 patch */
function summarize(items) {
  const m = new Map();
  for (const it of items) {
    const key = it.kind + '|' + it.target;
    const ex = m.get(key);
    if (!ex) { m.set(key, { ...it, patch: it.patch ? { ...it.patch } : null }); continue; }
    if (it.kind === 'node:move') { ex.after = it.after; ex.ts = it.ts; }
    else if (it.kind === 'node:style' || it.kind === 'node:prop') {
      ex.patch = Object.assign(ex.patch || {}, it.patch || {});
      ex.after = Object.assign(ex.after || {}, it.after || {});
      ex.ts = it.ts;
    } else { m.set(key + '#' + it.ts, it); }
  }
  return [...m.values()].sort((a, b) => (b.weight - a.weight) || (a.ts - b.ts));
}

function desc(it) {
  if (it.kind === 'log:error') return `运行时报错：${it.message}`;
  if (it.kind === 'code:edit') return `代码文件 ${it.target} 发生改动`;
  const t = it.target + (it.after?.label ? `（${it.after.label}）` : it.before?.label ? `（${it.before.label}）` : '');
  if (it.kind === 'node:add') return `新增 ${it.node || it.after?.type || '元素'} ${t}`;
  if (it.kind === 'node:remove') return `删除元素 ${t}`;
  if (it.kind === 'node:move') return `调整 ${t} 位置/尺寸 → ${JSON.stringify(pickGeo(it.after))}`;
  if (it.kind === 'node:style') return `修改 ${t} 的样式 ${Object.keys(it.patch || {}).join('、')}`;
  if (it.kind === 'node:prop') return `修改 ${t} 的属性 ${Object.keys(it.patch || {}).join('、')}`;
  if (it.kind === 'node:reorder') return `调整 ${t} 的层级`;
  return `${it.kind} ${it.target}`;
}
function pickGeo(a) { const o = {}; for (const k of ['x', 'y', 'w', 'h']) if (a && a[k] !== undefined) o[k] = a[k]; return o; }

function toPrompt(items, ctx) {
  const list = summarize(items);
  const L = ['我在可视化编辑器里做了 ' + items.length + ' 次图形化操作，请把这些改动落到项目真实代码里。',
    '这些是结构化变更意图（不是自然语言描述），字段含义明确，请不要二次猜测。', '', '【变更意图清单】'];
  list.forEach((it, i) => {
    L.push(`${i + 1}. [${it.label}] ${desc(it)}`);
    if (it.before) L.push(`   改前: ${JSON.stringify(it.before)}`);
    if (it.after) L.push(`   改后: ${JSON.stringify(it.after)}`);
    if (it.patch) L.push(`   变更: ${JSON.stringify(it.patch)}`);
  });
  if (ctx && ctx.target) L.push('', `【目标文件】${ctx.target}`);
  if (ctx && ctx.selected) L.push('', '【涉及节点快照】\n' + JSON.stringify(ctx.selected).slice(0, 2500));
  if (ctx && ctx.doc) L.push('', '【画布文档结构】\n' + JSON.stringify(ctx.doc).slice(0, 2000));
  if (ctx && ctx.files && ctx.files.length) L.push('', '【当前打开的文件】' + ctx.files.join(', '));
  L.push('', '执行要求：',
    '1) 先 search/read_file 找到每个节点 id 或 label 对应的真实组件与 DOM 位置；',
    '2) 用 edit_file 做最小化修改，保留原有代码风格与缩进；',
    '3) 样式类改动优先改对应的 CSS/SCSS 或组件内联样式，不要新建重复样式；',
    '4) 找不到对应位置的意图要明确说明并跳过，禁止凭空新建文件；',
    '5) 全部改完执行一次 lint 复检，报告 error/warning 变化。');
  return L.join('\n');
}

module.exports = { KINDS, PROTOCOL, validate, summarize, toPrompt, desc };
