'use strict';
/* ============================================================
 *  ChangeBus — 可视化操作 → 结构化「变更意图」总线
 *  核心想法：不让模型从一句话里猜意图。画布拖拽、属性修改、节点增删
 *  本身就是结构化数据，直接打包成 intent 发给本地 Agent 去改真实代码。
 *  一条 intent = { kind, target, before, after, node, ts }，可聚合成批次。
 * ============================================================ */
const CVS = window.CVS = window.CVS || {};

const KINDS = {
  'node:add':      { label: '新增元素', weight: 3,  tpl: (i) => `在页面中新增一个 ${i.after?.type || '元素'}${i.after?.label ? `（${i.after.label}）` : ''}` },
  'node:remove':   { label: '删除元素', weight: 3,  tpl: (i) => `删除元素 ${i.target}${i.before?.label ? `（${i.before.label}）` : ''}` },
  'node:move':     { label: '移动/调尺寸', weight: 1, tpl: (i) => `调整元素 ${i.target} 的位置或尺寸：${JSON.stringify(i.after)}` },
  'node:style':    { label: '改样式', weight: 2, tpl: (i) => `修改元素 ${i.target} 的样式 ${Object.keys(i.patch || {}).join('、')}` },
  'node:prop':     { label: '改属性', weight: 2, tpl: (i) => `修改元素 ${i.target} 的属性 ${Object.keys(i.patch || {}).join('、')}` },
  'node:reorder':  { label: '调整层级', weight: 1, tpl: (i) => `调整元素 ${i.target} 的层级` },
  'code:edit':     { label: '代码改动', weight: 3, tpl: (i) => `代码文件 ${i.target} 发生改动` },
  'log:error':     { label: '运行报错', weight: 4, tpl: (i) => `运行时报错：${(i.message || '').slice(0, 200)}` },
};

const ChangeBus = {
  queue: [],
  listeners: new Set(),
  opts: { autoSend: false, debounce: 1200, maxBatch: 40, captureCode: true },
  _timer: null,

  configure(o) { Object.assign(this.opts, o || {}); },
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  _emit(ev, d) { for (const f of this.listeners) { try { f(ev, d); } catch (_) {} } },

  /** 记录一条意图。src：'canvas' | 'prop' | 'code' | 'log' */
  push(kind, patch) {
    const meta = KINDS[kind] || { label: kind, weight: 1, tpl: () => kind };
    const item = Object.assign({ kind, ts: Date.now(), id: 'c' + Math.random().toString(36).slice(2, 8) }, patch || {});
    item.summary = meta.tpl(item);
    item.weight = meta.weight;
    item.label = meta.label;
    this.queue.push(item);
    if (this.queue.length > this.opts.maxBatch) this.queue.shift();
    this._emit('change', item);
    this._schedule();
    return item;
  },

  _schedule() {
    if (!this.opts.autoSend) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush({ auto: true }), this.opts.debounce);
  },

  /** 取当前批次（并清空） */
  take() { const q = this.queue.slice(); this.queue.length = 0; return q; },
  peek() { return this.queue.slice(); },
  clear() { this.queue.length = 0; this._emit('clear', {}); },

  /** 把批次压缩成给模型的「变更清单」：同元素同类型合并，避免刷屏 */
  summarize(items) {
    const byKey = new Map();
    for (const it of items) {
      const key = it.kind + '|' + (it.target || '');
      const ex = byKey.get(key);
      if (ex && it.kind === 'node:move') { ex.after = it.after; ex.ts = it.ts; }
      else if (ex && (it.kind === 'node:style' || it.kind === 'node:prop')) { ex.patch = Object.assign(ex.patch || {}, it.patch); ex.after = Object.assign(ex.after || {}, it.after); ex.ts = it.ts; }
      else byKey.set(key, Object.assign({}, it));
    }
    return [...byKey.values()].sort((a, b) => b.weight - a.weight);
  },

  /** 渲染成给模型的指令正文（不丢信息：带 before/after 与节点快照） */
  toPrompt(items, ctx) {
    const list = this.summarize(items);
    const L = [`我在可视化编辑器里做了 ${items.length} 次操作，请把它落到项目真实代码里。`,
      '', '【操作清单】'];
    list.forEach((it, i) => {
      L.push(`${i + 1}. [${it.label}] ${it.summary}`);
      if (it.before && Object.keys(it.before).length) L.push(`   改前: ${JSON.stringify(it.before).slice(0, 400)}`);
      if (it.after && Object.keys(it.after).length) L.push(`   改后: ${JSON.stringify(it.after).slice(0, 400)}`);
      if (it.patch && Object.keys(it.patch).length) L.push(`   变更: ${JSON.stringify(it.patch).slice(0, 400)}`);
    });
    if (ctx && ctx.selected) L.push('', '【涉及节点快照(JSON)】\n' + JSON.stringify(ctx.selected).slice(0, 2500));
    if (ctx && ctx.doc) L.push('', '【画布文档结构】\n' + JSON.stringify(ctx.doc).slice(0, 2000));
    if (ctx && ctx.files) L.push('', '【当前打开的文件】' + ctx.files.join(', '));
    L.push('', '要求：先 read_file/search 定位到对应组件的真实源码，再用 edit_file 做最小化修改；不要重写整个文件；改完用 lint 复检。若某条操作在代码里找不到对应位置，说明原因并跳过。');
    return L.join('\n');
  },

  /** 交给 Agent 执行。run 由 agentpanel 注入，避免循环依赖 */
  async flush(opts) {
    const items = this.take();
    if (!items.length) return null;
    if (!this._run) { this.queue = items; throw new Error('Agent 未就绪（请先打开「自动修复」面板）'); }
    const ctx = this._ctx ? this._ctx() : {};
    const prompt = this.toPrompt(items, ctx);
    this._emit('flush', { items, prompt });
    return this._run(prompt, { changes: items, auto: !!(opts && opts.auto) });
  },
  bind(run, ctx) { this._run = run; this._ctx = ctx; },
};

CVS.ChangeBus = ChangeBus;
CVS.CHANGE_KINDS = KINDS;

/* ---------- 画布适配器：把引擎回调翻译成 intent ---------- */
const CanvasBridge = {
  bound: false,
  attach(canvas) {
    if (this.bound || !canvas) return;
    this.bound = true;
    const bus = ChangeBus;
    let beforeMap = new Map();
    // 包裹关键方法，抓取「改前/改后」
    const origAdd = canvas.addNode.bind(canvas);
    canvas.addNode = (p) => { const n = origAdd(p); bus.push('node:add', { target: n.id, after: this._snap(n), node: n.type }); return n; };
    const origUpd = canvas.updateNode.bind(canvas);
    canvas.updateNode = (id, patch) => {
      const old = canvas.doc.nodes.find((x) => x.id === id);
      const was = old ? this._snap(old) : null;
      const r = origUpd(id, patch);
      const now = canvas.doc.nodes.find((x) => x.id === id);
      if (was && now) {
        const geo = ['x', 'y', 'w', 'h'].filter((k) => was[k] !== this._snap(now)[k]);
        const rest = Object.keys(patch || {}).filter((k) => !['x', 'y', 'w', 'h'].includes(k));
        if (geo.length) bus.push('node:move', { target: id, before: was, after: this._snap(now), patch: { [geo.join(',')]: 1 } });
        if (rest.length) bus.push(rest.some((k) => ['fill', 'stroke', 'color', 'font', 'opacity', 'radius'].includes(k)) ? 'node:style' : 'node:prop',
          { target: id, before: was, after: this._snap(now), patch: patch });
      }
      return r;
    };
    const origDel = canvas.removeNode ? canvas.removeNode.bind(canvas) : null;
    if (origDel) canvas.removeNode = (id) => { const n = canvas.doc.nodes.find((x) => x.id === id); const r = origDel(id); bus.push('node:remove', { target: id, before: n ? this._snap(n) : null }); return r; };
    // 拖拽/缩放结束：补一条 move（updateNode 已记录，这里做防抖合并）
    canvas.opts.onChange = (() => { }) ;
    beforeMap = null;
  },
  _snap(n) { if (!n) return null; const o = {}; for (const k of ['id', 'type', 'x', 'y', 'w', 'h', 'label', 'text', 'src', 'fill', 'stroke', 'color', 'size', 'href']) if (n[k] !== undefined) o[k] = n[k]; return o; },
};
CVS.CanvasBridge = CanvasBridge;
