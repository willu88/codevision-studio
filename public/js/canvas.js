// ============================================================
//  CanvasEngine — 图形化编辑画布（拖拽 / 缩放 / 删除 / 连线 / 属性）
//  节点类型：rect 组件 | html 元素 | text 文本 | image 图片 | frame 画框(手机屏)
//  依赖：无（纯 Canvas 2D）
// ============================================================
(function (global) {
  'use strict';

  const uid = (p) => (p || 'n') + '_' + Math.random().toString(36).slice(2, 8);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const TAU = Math.PI * 2;

  // ---------- 节点样式预设（供属性面板下拉） ----------
  const NODE_DEFAULTS = {
    rect:  { w: 150, h: 90,  fill: '#1f6feb33', stroke: '#1f6feb', label: '组件' },
    html:  { w: 160, h: 100, fill: '#2da44e22', stroke: '#2da44e', label: '<div>' },
    text:  { w: 140, h: 36,  fill: 'transparent', stroke: 'transparent', label: '文本', color: '#e6edf3', size: 14 },
    image: { w: 120, h: 80,  fill: '#8957e522', stroke: '#8957e5', label: '图片' },
    frame: { w: 390, h: 844, fill: '#0d1117', stroke: '#30363d', label: '画框' },
  };

  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const HCUR = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' };

  // ================= 引擎 =================
  class CanvasEngine {
    constructor(rootEl, opts = {}) {
      this.root = typeof rootEl === 'string' ? document.querySelector(rootEl) : rootEl;
      this.opts = Object.assign({ grid: 20, snap: true, bg: '#0b0f14', onChange: null, onSelect: null }, opts);
      this.root.classList.add('cv-root');
      this.root.innerHTML = `
        <canvas class="cv-canvas"></canvas>
        <div class="cv-hud">
          <span data-hud="zoom">100%</span>
          <span data-hud="sel">未选择</span>
          <span data-hud="count">0 节点</span>
        </div>
        <div class="cv-tips">滚轮缩放 · 空格/中键平移 · Del 删除 · Ctrl+Z 撤销 · Ctrl+C/V 复制</div>`;
      this.canvas = this.root.querySelector('canvas');
      this.ctx = this.canvas.getContext('2d');
      this.hud = {};
      this.root.querySelectorAll('[data-hud]').forEach((e) => (this.hud[e.dataset.hud] = e));

      this.doc = { nodes: [], edges: [], meta: { name: 'page', viewport: { x: 0, y: 0, zoom: 1 } } };
      this.sel = new Set();
      this.view = { x: 0, y: 0, zoom: 1 };
      this.tool = 'select';       // select | hand | rect | text | frame | html | image | connect
      this.clipboard = null;
      this.undoStack = []; this.redoStack = [];
      this.hover = null; this.handle = null; this.connectFrom = null;
      this.dpr = global.devicePixelRatio || 1;
      this._imgCache = new Map();

      this._resize();
      this._bind();
      this._loop = this._loop.bind(this);
      this._loop();
      this._pushHistory(true);
    }

    // ---------- 坐标 ----------
    toWorld(px, py) { const r = this.canvas.getBoundingClientRect(); return { x: (px - r.left - this.view.x) / this.view.zoom, y: (py - r.top - this.view.y) / this.view.zoom }; }
    toScreen(wx, wy) { const r = this.canvas.getBoundingClientRect(); return { x: wx * this.view.zoom + this.view.x + r.left, y: wy * this.view.zoom + this.view.y + r.top }; }
    _resize() {
      const r = this.root.getBoundingClientRect();
      this.canvas.width = Math.max(1, r.width * this.dpr);
      this.canvas.height = Math.max(1, r.height * this.dpr);
      this.canvas.style.width = r.width + 'px'; this.canvas.style.height = r.height + 'px';
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.vw = r.width; this.vh = r.height;
    }

    // ---------- 事件 ----------
    _bind() {
      const c = this.canvas;
      this._onCtx = (e) => e.preventDefault();
      c.addEventListener('contextmenu', this._onCtx);
      const ro = new ResizeObserver(() => this._resize());
      ro.observe(this.root); this._ro = ro;

      c.addEventListener('pointerdown', (e) => this._down(e));
      c.addEventListener('pointermove', (e) => this._move(e));
      global.addEventListener('pointerup', (e) => this._up(e));
      c.addEventListener('dblclick', (e) => this._dbl(e));
      c.addEventListener('wheel', (e) => this._wheel(e), { passive: false });
      global.addEventListener('keydown', (e) => this._key(e));
      // 拖入图片
      c.addEventListener('dragover', (e) => e.preventDefault());
      c.addEventListener('drop', (e) => {
        e.preventDefault();
        const f = e.dataTransfer.files[0];
        if (f && f.type.startsWith('image/')) {
          const rd = new FileReader();
          rd.onload = () => { const p = this.toWorld(e.clientX, e.clientY); this.addNode({ type: 'image', x: p.x, y: p.y, src: rd.result }); };
          rd.readAsDataURL(f);
        }
      });
    }

    // ---------- 命中测试 ----------
    _nodeAt(w) {
      for (let i = this.doc.nodes.length - 1; i >= 0; i--) {
        const n = this.doc.nodes[i];
        if (w.x >= n.x && w.x <= n.x + n.w && w.y >= n.y && w.y <= n.y + n.h) return n;
      }
      return null;
    }
    _handleAt(n, w) {
      if (!n) return null;
      const hs = 6 / this.view.zoom;
      const pts = {
        nw: [n.x, n.y], n: [n.x + n.w / 2, n.y], ne: [n.x + n.w, n.y],
        e: [n.x + n.w, n.y + n.h / 2], se: [n.x + n.w, n.y + n.h], s: [n.x + n.w / 2, n.y + n.h],
        sw: [n.x, n.y + n.h], w: [n.x, n.y + n.h / 2],
      };
      for (const k in pts) if (Math.abs(w.x - pts[k][0]) <= hs && Math.abs(w.y - pts[k][1]) <= hs) return k;
      return null;
    }
    _edgeAt(w) {
      const t = 8 / this.view.zoom;
      for (const ed of this.doc.edges) {
        const a = this._port(ed.from), b = this._port(ed.to);
        if (!a || !b) continue;
        if (this._distSeg(w, a, b) < t) return ed;
      }
      return null;
    }
    _port(id) {
      const n = this.doc.nodes.find((x) => x.id === id); if (!n) return null;
      return { x: n.x + n.w / 2, y: n.y + n.h / 2, node: n };
    }
    _distSeg(p, a, b) {
      const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
      let t = L ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L : 0;
      t = clamp(t, 0, 1);
      return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    }

    // ---------- 指针操作 ----------
    _down(e) {
      if (e.button === 2) return;
      const w = this.toWorld(e.clientX, e.clientY);
      const sp = { x: e.clientX, y: e.clientY };
      this.drag = { mode: null, start: w, sp, orig: new Map(), moved: false };
      const addMode = e.shiftKey || e.metaKey;

      // 放置工具
      if (this.tool !== 'select' && this.tool !== 'hand' && this.tool !== 'connect') {
        const t = this.tool;
        this.setTool('select');
        const d = NODE_DEFAULTS[t] || NODE_DEFAULTS.rect;
        const n = this.addNode({ type: t, x: Math.round(w.x - d.w / 2), y: Math.round(w.y - d.h / 2), w: d.w, h: d.h, label: d.label, fill: d.fill, stroke: d.stroke, color: d.color, size: d.size });
        this.select([n.id]);
        this.drag = { mode: 'move', start: w, sp, orig: new Map([[n.id, { x: n.x, y: n.y }]]), moved: false };
        return;
      }

      if (this.tool === 'hand' || e.button === 1 || e.space) { this.drag.mode = 'pan'; this.drag.v0 = { ...this.view }; return; }

      if (this.tool === 'connect') {
        const n = this._nodeAt(w);
        if (n) { this.connectFrom = n.id; this.drag.mode = 'connect'; }
        return;
      }

      const n = this._nodeAt(w);
      const h = n && this.sel.has(n.id) && this.sel.size === 1 ? this._handleAt(n, w) : null;
      if (h) {
        this.drag.mode = 'resize'; this.handle = h; this.drag.node = n;
        this.drag.orig.set(n.id, { x: n.x, y: n.y, w: n.w, h: n.h });
        return;
      }
      if (n) {
        if (addMode) { this.sel.has(n.id) ? this.sel.delete(n.id) : this.sel.add(n.id); }
        else if (!this.sel.has(n.id)) this.select([n.id]);
        this.drag.mode = 'move';
        for (const id of this.sel) { const nd = this.doc.nodes.find((x) => x.id === id); if (nd) this.drag.orig.set(id, { x: nd.x, y: nd.y }); }
        this._emitSelect();
        return;
      }
      const ed = this._edgeAt(w);
      if (ed) { this.selectEdges([ed.id]); this.drag.mode = 'none'; return; }
      // 框选
      if (!addMode) this.sel.clear();
      this.selEdges.clear();
      this.drag.mode = 'marquee'; this.drag.marquee0 = w;
      this._emitSelect();
    }

    _move(e) {
      const d = this.drag; if (!d) return;
      const w = this.toWorld(e.clientX, e.clientY);
      if (Math.abs(e.clientX - d.sp.x) + Math.abs(e.clientY - d.sp.y) > 2) d.moved = true;
      if (d.mode === 'pan') {
        this.view.x = d.v0.x + (e.clientX - d.sp.x); this.view.y = d.v0.y + (e.clientY - d.sp.y);
      } else if (d.mode === 'move') {
        let dx = w.x - d.start.x, dy = w.y - d.start.y;
        if (this.opts.snap && !e.altKey) { dx = Math.round(dx / this.opts.grid) * this.opts.grid; dy = Math.round(dy / this.opts.grid) * this.opts.grid; }
        for (const [id, o] of d.orig) {
          const n = this.doc.nodes.find((x) => x.id === id); if (!n) continue;
          n.x = o.x + dx; n.y = o.y + dy;
        }
        this.guides = this.sel.size === 1 ? this._align(this.doc.nodes.find((x) => x.id === [...this.sel][0])) : null;
      } else if (d.mode === 'resize') {
        const n = d.node, o = d.orig.get(n.id), h = this.handle;
        let { x, y, ww, hh } = { x: o.x, y: o.y, ww: o.w, hh: o.h };
        let nx = o.x, ny = o.y, nw = o.w, nh = o.h;
        const rx = w.x - d.start.x, ry = w.y - d.start.y;
        if (h.includes('e')) nw = o.w + rx;
        if (h.includes('s')) nh = o.h + ry;
        if (h.includes('w')) { nw = o.w - rx; nx = o.x + rx; }
        if (h.includes('n')) { nh = o.h - ry; ny = o.y + ry; }
        if (this.opts.snap && !e.altKey) { nw = Math.max(this.opts.grid, Math.round(nw / this.opts.grid) * this.opts.grid); nh = Math.max(this.opts.grid, Math.round(nh / this.opts.grid) * this.opts.grid); nx = Math.round(nx / this.opts.grid) * this.opts.grid; ny = Math.round(ny / this.opts.grid) * this.opts.grid; }
        if (nw < 8 || nh < 8) return;
        if (e.shiftKey && n.type !== 'frame') { const r = o.w / o.h; if (h === 'se' || h === 'nw' || h === 'ne' || h === 'sw') nh = Math.round(nw / r); }
        Object.assign(n, { x: nx, y: ny, w: nw, h: nh });
      } else if (d.mode === 'marquee') {
        this.marquee = { a: d.marquee0, b: w };
      } else if (d.mode === 'connect') {
        this.connectTo = w;
      }
      // hover 光标
      if (!d.mode || d.mode === 'none') {
        const n = this._nodeAt(w);
        const hh = n && this.sel.has(n.id) ? this._handleAt(n, w) : null;
        this.canvas.style.cursor = hh ? HCUR[hh] : n ? 'move' : (this.tool === 'hand' ? 'grab' : 'default');
        if (n !== this.hover) { this.hover = n; }
      }
    }

    _up(e) {
      const d = this.drag; this.drag = null;
      if (!d) return;
      if (d.mode === 'move' || d.mode === 'resize') { this.guides = null; this._pushHistory(); }
      else if (d.mode === 'marquee' && this.marquee) {
        const { a, b } = this.marquee; this.marquee = null;
        const x1 = Math.min(a.x, b.x), y1 = Math.min(a.y, b.y), x2 = Math.max(a.x, b.x), y2 = Math.max(a.y, b.y);
        if (x2 - x1 > 3 || y2 - y1 > 3) {
          this.sel = new Set(this.doc.nodes.filter((n) => n.x >= x1 && n.x + n.w <= x2 && n.y >= y1 && n.y + n.h <= y2).map((n) => n.id));
          this._emitSelect();
        }
      } else if (d.mode === 'connect' && this.connectFrom) {
        const w = this.toWorld(e.clientX, e.clientY);
        const t = this._nodeAt(w);
        if (t && t.id !== this.connectFrom) { this.addEdge(this.connectFrom, t.id); }
        this.connectFrom = null; this.connectTo = null;
      }
      this.handle = null;
    }

    _dbl(e) {
      const w = this.toWorld(e.clientX, e.clientY);
      const n = this._nodeAt(w);
      if (n && (n.type === 'text' || n.type === 'html' || n.type === 'rect')) this.editText(n);
      else if (!n) this.setTool('rect');
    }

    _wheel(e) {
      e.preventDefault();
      const w = this.toWorld(e.clientX, e.clientY);
      if (e.ctrlKey || e.metaKey) {
        const f = e.deltaY < 0 ? 1.1 : 1 / 1.1;
        this.view.zoom = clamp(this.view.zoom * f, 0.05, 8);
        const r = this.canvas.getBoundingClientRect();
        this.view.x = e.clientX - r.left - w.x * this.view.zoom;
        this.view.y = e.clientY - r.top - w.y * this.view.zoom;
        this._hud();
      } else {
        this.view.x -= e.deltaX; this.view.y -= e.deltaY;
      }
    }

    _key(e) {
      if (!this.root.isConnected) return;
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;
      const act = (global.CVS && global.CVS.keys) || {};
      if (e.key === ' ' && !e.repeat) this.space = true;
      if (e.key === 'Delete' || e.key === 'Backspace') { if (this.sel.size || this.selEdges.size) { e.preventDefault(); this.deleteSelected(); } }
      else if (e.ctrlKey && e.key === 'z') { e.preventDefault(); this.undo(); }
      else if (e.ctrlKey && (e.key === 'y' || (e.shiftKey && e.key === 'Z'))) { e.preventDefault(); this.redo(); }
      else if (e.ctrlKey && e.key === 'c') { this.copy(); }
      else if (e.ctrlKey && e.key === 'v') { this.paste(); }
      else if (e.ctrlKey && e.key === 'a') { e.preventDefault(); this.select(this.doc.nodes.map((n) => n.id)); }
      else if (e.key === 'Escape') { this.sel.clear(); this.selEdges.clear(); this.connectFrom = null; this.setTool('select'); this._emitSelect(); }
      else if (e.key.startsWith('Arrow')) {
        if (this.sel.size) {
          e.preventDefault();
          const s = e.shiftKey ? 10 : (this.opts.grid || 1);
          const dx = e.key === 'ArrowLeft' ? -s : e.key === 'ArrowRight' ? s : 0;
          const dy = e.key === 'ArrowUp' ? -s : e.key === 'ArrowDown' ? s : 0;
          for (const id of this.sel) { const n = this.doc.nodes.find((x) => x.id === id); if (n) { n.x += dx; n.y += dy; } }
          this._pushHistory();
        }
      }
      if (act[e.key]) { const t = act[e.key]; if (['select', 'hand', 'rect', 'text', 'frame', 'html', 'image', 'connect'].includes(t)) this.setTool(t); }
    }

    // ---------- 模型操作 ----------
    addNode(p) {
      const d = NODE_DEFAULTS[p.type] || {};
      const n = Object.assign({ id: uid(p.type || 'n'), x: 0, y: 0, w: 100, h: 60, label: '', fill: d.fill, stroke: d.stroke, color: d.color, size: d.size, radius: 6, props: {} }, p);
      this.doc.nodes.push(n);
      this._pushHistory();
      return n;
    }
    addEdge(from, to) {
      if (from === to) return null;
      if (this.doc.edges.some((e) => e.from === from && e.to === to)) return null;
      const e = { id: uid('e'), from, to, label: '', kind: 'flow' };
      this.doc.edges.push(e); this._pushHistory(); return e;
    }
    deleteSelected() {
      for (const id of this.sel) {
        this.doc.nodes = this.doc.nodes.filter((n) => n.id !== id);
        this.doc.edges = this.doc.edges.filter((e) => e.from !== id && e.to !== id);
      }
      this.doc.edges = this.doc.edges.filter((e) => !this.selEdges.has(e.id));
      this.sel.clear(); this.selEdges.clear();
      this._pushHistory(); this._emitSelect();
    }
    copy() { this.clipboard = { nodes: [...this.sel].map((id) => JSON.parse(JSON.stringify(this.doc.nodes.find((n) => n.id === id)))).filter(Boolean) }; }
    paste() {
      if (!this.clipboard || !this.clipboard.nodes.length) return;
      const ids = new Map(); const added = [];
      for (const n of this.clipboard.nodes) {
        const nid = uid(n.type); ids.set(n.id, nid);
        this.doc.nodes.push(Object.assign({}, n, { id: nid, x: n.x + 16, y: n.y + 16 }));
        added.push(nid);
      }
      for (const e of this.doc.edges) if (ids.has(e.from) && ids.has(e.to)) this.doc.edges.push({ ...e, id: uid('e'), from: ids.get(e.from), to: ids.get(e.to) });
      this.select(added); this._pushHistory();
    }
    select(ids) { this.sel = new Set(ids || []); this.selEdges = this.selEdges || new Set(); this._emitSelect(); }
    selectEdges(ids) { this.selEdges = new Set(ids || []); this.sel.clear(); this._emitSelect(); }
    updateNode(id, patch) {
      const n = this.doc.nodes.find((x) => x.id === id); if (!n) return;
      Object.assign(n, patch); this._pushHistory(); this._emitSelect();
    }
    _emitSelect() { this._hud(); (this.opts.onSelect || (() => {}))([...this.sel], this.doc.nodes); }

    // ---------- 对齐辅助线 ----------
    _align(n) {
      if (!n) return null;
      const g = [], T = 5 / this.view.zoom;
      const cx = n.x + n.w / 2, cy = n.y + n.h / 2;
      for (const o of this.doc.nodes) {
        if (o === n) continue;
        const ox = o.x + o.w / 2, oy = o.y + o.h / 2;
        if (Math.abs(o.x - n.x) < T) g.push({ t: 'v', a: n.x, b: o.y, c: o.y + o.h });
        if (Math.abs(ox - cx) < T) g.push({ t: 'v', a: cx, b: o.y, c: o.y + o.h });
        if (Math.abs(o.x + o.w - (n.x + n.w)) < T) g.push({ t: 'v', a: n.x + n.w, b: o.y, c: o.y + o.h });
        if (Math.abs(o.y - n.y) < T) g.push({ t: 'h', a: n.y, b: o.x, c: o.x + o.w });
        if (Math.abs(oy - cy) < T) g.push({ t: 'h', a: cy, b: o.x, c: o.x + o.w });
        if (Math.abs(o.y + o.h - (n.y + n.h)) < T) g.push({ t: 'h', a: n.y + n.h, b: o.x, c: o.x + o.w });
      }
      return g.length ? g : null;
    }

    // ---------- 历史 ----------
    _snap() { return JSON.stringify({ nodes: this.doc.nodes, edges: this.doc.edges }); }
    _pushHistory(init) {
      const s = this._snap();
      if (this.undoStack.length && this.undoStack[this.undoStack.length - 1] === s) return;
      this.undoStack.push(s);
      if (this.undoStack.length > 120) this.undoStack.shift();
      if (!init) this.redoStack = [];
      this._hud();
      (this.opts.onChange || (() => {}))(this.doc);
    }
    undo() { if (this.undoStack.length < 2) return; this.redoStack.push(this.undoStack.pop()); this._restore(this.undoStack[this.undoStack.length - 1]); }
    redo() { if (!this.redoStack.length) return; const s = this.redoStack.pop(); this.undoStack.push(s); this._restore(s); }
    _restore(s) { const d = JSON.parse(s); this.doc.nodes = d.nodes; this.doc.edges = d.edges; this.sel.clear(); this._emitSelect(); (this.opts.onChange || (() => {}))(this.doc); }

    // ---------- 视图 ----------
    setTool(t) { this.tool = t; this.canvas.style.cursor = t === 'hand' ? 'grab' : (t === 'connect' ? 'crosshair' : (t === 'select' ? 'default' : 'crosshair')); this.root.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t)); }
    zoomBy(f) { const r = this.canvas.getBoundingClientRect(); const cx = r.width / 2, cy = r.height / 2; const w = this.toWorld(r.left + cx, r.top + cy); this.view.zoom = clamp(this.view.zoom * f, 0.05, 8); this.view.x = cx - w.x * this.view.zoom; this.view.y = cy - w.y * this.view.zoom; this._hud(); }
    zoomTo(z) { const r = this.canvas.getBoundingClientRect(); const w = this.toWorld(r.left + r.width / 2, r.top + r.height / 2); this.view.zoom = clamp(z, 0.05, 8); this.view.x = r.width / 2 - w.x * this.view.zoom; this.view.y = r.height / 2 - w.y * this.view.zoom; this._hud(); }
    fit() {
      if (!this.doc.nodes.length) { this.view = { x: 0, y: 0, zoom: 1 }; this._hud(); return; }
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (const n of this.doc.nodes) { x1 = Math.min(x1, n.x); y1 = Math.min(y1, n.y); x2 = Math.max(x2, n.x + n.w); y2 = Math.max(y2, n.y + n.h); }
      const pad = 40, z = clamp(Math.min((this.vw - pad * 2) / (x2 - x1), (this.vh - pad * 2) / (y2 - y1)), 0.05, 2);
      this.view.zoom = z; this.view.x = (this.vw - (x2 - x1) * z) / 2 - x1 * z; this.view.y = (this.vh - (y2 - y1) * z) / 2 - y1 * z;
      this._hud();
    }
    _hud() {
      if (this.hud.zoom) this.hud.zoom.textContent = Math.round(this.view.zoom * 100) + '%';
      if (this.hud.sel) this.hud.sel.textContent = this.sel.size ? `已选 ${this.sel.size} 个` : '未选择';
      if (this.hud.count) this.hud.count.textContent = `${this.doc.nodes.length} 节点 / ${this.doc.edges.length} 连线`;
    }

    // ---------- 导入导出 ----------
    toJSON() { return JSON.stringify(this.doc, null, 2); }
    loadJSON(txt) {
      const d = typeof txt === 'string' ? JSON.parse(txt) : txt;
      if (!d || !Array.isArray(d.nodes)) throw new Error('无效的画布文档');
      this.doc = { nodes: d.nodes, edges: d.edges || [], meta: d.meta || { name: 'page' } };
      this.sel.clear(); this.selEdges = this.selEdges || new Set();
      this._pushHistory(true); this._emitSelect(); this.fit();
    }
    /** 导出为独立 HTML（画布上的 html/text/image 节点直接还原为页面） */
    toHTML() {
      const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
      const body = this.doc.nodes.map((n) => {
        const st = `position:absolute;left:${Math.round(n.x)}px;top:${Math.round(n.y)}px;width:${Math.round(n.w)}px;height:${Math.round(n.h)}px;`;
        const cv = (window.CVS && window.CVS.cvsMap) || null;
        const mark = (tag, inner) => cv ? cv.injectAttrs(inner || '', Object.assign({ id: n.id }, { type: n.type, label: n.label })) : (inner || '');
        if (n.type === 'html') return mark('div', `<div style="${st}">${n.code || esc(n.label)}</div>`);
        if (n.type === 'text') return mark('div', `<div style="${st}color:${n.color || '#222'};font-size:${n.size || 14}px;display:flex;align-items:center">${esc(n.label)}</div>`);
        if (n.type === 'image') return mark('img', `<img src="${esc(n.src)}" style="${st}object-fit:cover">`);
        if (n.type === 'frame') return `<div ${mark(n)} data-frame style="${st}border:1px solid #ccc;overflow:hidden"></div>`;
        return mark('div', `<div style="${st}background:${n.fill};border:1px solid ${n.stroke};border-radius:${n.radius || 0}px;display:flex;align-items:center;justify-content:center">${esc(n.label)}</div>`);
      }).join('\n');
      return `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${esc(this.doc.meta.name || 'page')}</title>\n<style>body{margin:0;background:#fff}</style>\n</head>\n<body>\n${body}\n</body></html>`;
    }

    // ---------- 渲染 ----------
    _loop() { this._draw(); this._raf = requestAnimationFrame(this._loop); }
    _draw() {
      const ctx = this.ctx, v = this.view;
      ctx.save();
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, this.vw, this.vh);
      ctx.fillStyle = this.opts.bg; ctx.fillRect(0, 0, this.vw, this.vh);
      // 网格
      if (this.opts.snap) {
        const g = this.opts.grid * v.zoom;
        if (g > 6) {
          ctx.strokeStyle = 'rgba(255,255,255,0.05)'; ctx.lineWidth = 1; ctx.beginPath();
          for (let x = (v.x % g + g) % g; x < this.vw; x += g) { ctx.moveTo(x, 0); ctx.lineTo(x, this.vh); }
          for (let y = (v.y % g + g) % g; y < this.vh; y += g) { ctx.moveTo(0, y); ctx.lineTo(this.vw, y); }
          ctx.stroke();
        }
      }
      ctx.translate(v.x, v.y); ctx.scale(v.zoom, v.zoom);
      // 连线
      for (const e of this.doc.edges) {
        const a = this._port(e.from), b = this._port(e.to); if (!a || !b) continue;
        const on = this.selEdges && this.selEdges.has(e.id);
        ctx.strokeStyle = on ? '#f78166' : '#8b949e'; ctx.lineWidth = (on ? 2.4 : 1.6) / Math.max(v.zoom, 0.4);
        ctx.beginPath();
        const mx = (a.x + b.x) / 2;
        ctx.moveTo(a.x, a.y); ctx.bezierCurveTo(mx, a.y, mx, b.y, b.x, b.y); ctx.stroke();
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath(); ctx.arc(b.x, b.y, 3.2 / Math.max(v.zoom, 0.4), 0, TAU); ctx.fill();
        if (e.label) { ctx.font = `${11 / v.zoom}px sans-serif`; ctx.fillStyle = '#c9d1d9'; ctx.fillText(e.label, mx, Math.min(a.y, b.y) - 4 / v.zoom); }
      }
      // 正在连线
      if (this.connectFrom && this.connectTo) {
        const a = this._port(this.connectFrom);
        if (a) { ctx.strokeStyle = '#58a6ff'; ctx.setLineDash([5, 4]); ctx.lineWidth = 1.5 / v.zoom; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(this.connectTo.x, this.connectTo.y); ctx.stroke(); ctx.setLineDash([]); }
      }
      // 节点
      for (const n of this.doc.nodes) {
        const s = this.sel.has(n.id);
        ctx.save();
        if (n.type === 'text') {
          ctx.font = `${n.size || 14}px system-ui,sans-serif`;
          ctx.fillStyle = n.color || '#e6edf3';
          ctx.textBaseline = 'middle';
          ctx.fillText(n.label || '文本', n.x + 2, n.y + n.h / 2);
        } else if (n.type === 'image') {
          const im = n.src && this._img(n.src);
          if (im) ctx.drawImage(im, n.x, n.y, n.w, n.h);
          else { ctx.fillStyle = '#8957e522'; ctx.fillRect(n.x, n.y, n.w, n.h); }
          ctx.strokeStyle = s ? '#58a6ff' : (n.stroke || '#8957e5'); ctx.lineWidth = s ? 2 : 1; ctx.strokeRect(n.x, n.y, n.w, n.h);
        } else if (n.type === 'frame') {
          ctx.fillStyle = n.fill || '#0d1117'; ctx.fillRect(n.x, n.y, n.w, n.h);
          ctx.strokeStyle = s ? '#58a6ff' : (n.stroke || '#30363d'); ctx.lineWidth = s ? 2 : 1; ctx.strokeRect(n.x, n.y, n.w, n.h);
          ctx.font = '11px system-ui'; ctx.fillStyle = '#768390'; ctx.fillText(n.label || '画框', n.x + 6, n.y + 14);
        } else {
          ctx.fillStyle = n.fill || '#1f6feb33';
          this._rr(n.x, n.y, n.w, n.h, n.radius || 6); ctx.fill();
          ctx.strokeStyle = s ? '#58a6ff' : (n.stroke || '#1f6feb'); ctx.lineWidth = s ? 2 : 1; this._rr(n.x, n.y, n.w, n.h, n.radius || 6); ctx.stroke();
          ctx.font = `${Math.min(14, n.h / 3)}px system-ui,sans-serif`;
          ctx.fillStyle = n.color || '#e6edf3'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          this._clip(n.x, n.y, n.w, n.h, () => ctx.fillText(n.label || '', n.x + n.w / 2, n.y + n.h / 2));
          ctx.textAlign = 'left';
        }
        if (s) this._handles(n);
        ctx.restore();
      }
      // 对齐线
      if (this.guides) {
        ctx.strokeStyle = '#f778ba'; ctx.lineWidth = 1 / v.zoom; ctx.beginPath();
        for (const g of this.guides) { if (g.t === 'v') { ctx.moveTo(g.a, Math.min(g.b, g.c)); ctx.lineTo(g.a, Math.max(g.b, g.c)); } else { ctx.moveTo(Math.min(g.b, g.c), g.a); ctx.lineTo(Math.max(g.b, g.c), g.a); } }
        ctx.stroke();
      }
      // 框选
      if (this.marquee) {
        const { a, b } = this.marquee;
        ctx.fillStyle = 'rgba(88,166,255,.12)'; ctx.strokeStyle = '#58a6ff'; ctx.lineWidth = 1 / v.zoom;
        ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y); ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      }
      ctx.restore();
    }
    _handles(n) {
      const ctx = this.ctx, s = 4 / this.view.zoom;
      ctx.fillStyle = '#58a6ff'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1 / this.view.zoom;
      const P = { nw: [n.x, n.y], n: [n.x + n.w / 2, n.y], ne: [n.x + n.w, n.y], e: [n.x + n.w, n.y + n.h / 2], se: [n.x + n.w, n.y + n.h], s: [n.x + n.w / 2, n.y + n.h], sw: [n.x, n.y + n.h], w: [n.x, n.y + n.h / 2] };
      for (const k in P) { ctx.beginPath(); ctx.rect(P[k][0] - s, P[k][1] - s, s * 2, s * 2); ctx.fill(); ctx.stroke(); }
      ctx.strokeStyle = '#58a6ff'; ctx.setLineDash([3 / this.view.zoom, 3 / this.view.zoom]); ctx.strokeRect(n.x - 4 / this.view.zoom, n.y - 4 / this.view.zoom, n.w + 8 / this.view.zoom, n.h + 8 / this.view.zoom); ctx.setLineDash([]);
    }
    _rr(x, y, w, h, r) { const c = this.ctx; r = Math.min(r, w / 2, h / 2); c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
    _clip(x, y, w, h, fn) { const c = this.ctx; c.save(); c.beginPath(); c.rect(x + 2, y + 2, w - 4, h - 4); c.clip(); fn(); c.restore(); }
    _img(src) {
      if (this._imgCache.has(src)) return this._imgCache.get(src);
      const im = new Image(); im.src = src; this._imgCache.set(src, im);
      im.onload = () => (this.opts.onChange || (() => {}))(this.doc);
      return null;
    }
    /** 行内文本编辑（双击节点） */
    editText(n) {
      const r = this.toScreen(n.x, n.y), cr = this.canvas.getBoundingClientRect();
      const ta = document.createElement('textarea');
      ta.value = n.type === 'html' ? (n.code || n.label) : n.label;
      ta.style.cssText = `position:fixed;left:${cr.left + r.x}px;top:${cr.top + r.y}px;width:${n.w * this.view.zoom}px;height:${n.h * this.view.zoom}px;z-index:99999;font-size:${(n.size || 14) * this.view.zoom}px;background:#0d1117;color:#e6edf3;border:1px solid #58a6ff;padding:4px;resize:both`;
      document.body.appendChild(ta); ta.focus(); ta.select();
      const done = (save) => {
        if (save) { if (n.type === 'html') { n.code = ta.value; n.label = ta.value.slice(0, 20); } else n.label = ta.value; this._pushHistory(); }
        ta.remove();
      };
      ta.addEventListener('blur', () => done(true));
      ta.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') done(false); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) done(true); });
    }
    destroy() { cancelAnimationFrame(this._raf); this._ro && this._ro.disconnect(); this.canvas.removeEventListener('contextmenu', this._onCtx); this.root.innerHTML = ''; }
  }

  global.CVS = global.CVS || {};
  global.CVS.CanvasEngine = CanvasEngine;
  global.CVS.NODE_DEFAULTS = NODE_DEFAULTS;
})(window);
