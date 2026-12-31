// ============================================================
//  WM — 窗口/面板管理器（类似文档编辑器 + VS Code 的面板系统）
//  能力：拖拽移动、八向缩放、最大化、关闭、标签合并、布局持久化
//  依赖：无
// ============================================================
(function (global) {
  'use strict';

  const LS_KEY = 'cvs.layout.v2';
  const Z0 = 100;
  let zTop = Z0;

  // ---------- 工具 ----------
  function h(tag, cls, txt) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt !== undefined) e.textContent = txt;
    return e;
  }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  // ---------- 面板注册表：由各模块注册自己的内容渲染器 ----------
  const panels = new Map();
  function registerPanel(def) { panels.set(def.type, def); }

  // ---------- 窗口类 ----------
  let seq = 0;
  class Win {
    constructor(opts) {
      this.id = opts.id || ('win' + (++seq));
      this.type = opts.type;                 // 面板类型（editor / canvas / logs / ai ...）
      this.title = opts.title || opts.type;
      this.icon = opts.icon || '📄';
      this.params = opts.params || {};       // 传给渲染器的参数
      this.x = opts.x; this.y = opts.y;
      this.w = opts.w || 520; this.h = opts.h || 360;
      this.state = 'normal';                 // normal | maximized | minimized
      this.prev = null;
      this.dirty = false;
      this.el = null; this.bodyEl = null; this.titleEl = null;
      this.renderer = null;
    }
  }

  // ---------- 管理器 ----------
  class WM {
    constructor(rootSel) {
      this.root = document.querySelector(rootSel);
      this.wins = new Map();
      this.order = [];
      this.activeId = null;
      this.dropZones = [];
      this._bindGlobal();
      this._buildDropHints();
    }

    // ===== 创建 / 打开 =====
    open(opts) {
      // 单例面板已存在则激活
      if (opts.singleton) {
        for (const w of this.wins.values()) {
          if (w.type === opts.type && JSON.stringify(w.params) === JSON.stringify(opts.params || {})) {
            this.focus(w.id); return w;
          }
        }
      }
      const w = new Win(opts);
      if (w.x == null) w.x = 60 + (this.wins.size % 6) * 28;
      if (w.y == null) w.y = 50 + (this.wins.size % 6) * 24;
      this._buildEl(w);
      this.wins.set(w.id, w);
      this.order.push(w.id);
      const def = panels.get(w.type);
      if (def && def.mount) w.renderer = def.mount(w.bodyEl, w.params, w) || null;
      this.focus(w.id);
      this.emit('open', w);
      return w;
    }

    close(id) {
      const w = this.wins.get(id);
      if (!w) return;
      if (w._onClose && w._onClose(w) === false) return;
      if (w.renderer && w.renderer.destroy) { try { w.renderer.destroy(); } catch (_) {} }
      w.el.remove();
      this.wins.delete(id);
      this.order = this.order.filter((x) => x !== id);
      if (this.activeId === id) {
        this.activeId = null;
        const last = this.order[this.order.length - 1];
        if (last) this.focus(last);
      }
      this.emit('close', w);
    }

    focus(id) {
      const w = this.wins.get(id);
      if (!w) return;
      if (w.el.style.display === 'none') w.el.style.display = '';
      zTop += 1;
      w.el.style.zIndex = zTop;
      if (this.activeId && this.activeId !== id) {
        const old = this.wins.get(this.activeId);
        if (old) old.el.classList.remove('wm-active');
      }
      this.activeId = id;
      w.el.classList.add('wm-active');
      this.emit('focus', w);
    }

    get active() { return this.wins.get(this.activeId) || null; }

    // ===== DOM 构建 =====
    _buildEl(w) {
      const el = h('div', 'wm-win');
      el.dataset.id = w.id;
      el.style.cssText = `left:${w.x}px;top:${w.y}px;width:${w.w}px;height:${w.h}px;z-index:${++zTop}`;
      el.innerHTML = `
        <div class="wm-bar" data-role="bar">
          <span class="wm-icon">${w.icon}</span>
          <span class="wm-title" title="${this._esc(w.title)}">${this._esc(w.title)}</span>
          <span class="wm-dot" title="未保存"></span>
          <span class="wm-acts">
            <button data-act="min" title="最小化">─</button>
            <button data-act="max" title="最大化/还原">▢</button>
            <button data-act="close" title="关闭">✕</button>
          </span>
        </div>
        <div class="wm-body"></div>
        <div class="wm-tabs"></div>
        <i class="wm-rz n"></i><i class="wm-rz s"></i><i class="wm-rz e"></i><i class="wm-rz w"></i>
        <i class="wm-rz ne"></i><i class="wm-rz nw"></i><i class="wm-rz se"></i><i class="wm-rz sw"></i>`;
      this.root.appendChild(el);
      w.el = el;
      w.bodyEl = el.querySelector('.wm-body');
      w.titleEl = el.querySelector('.wm-title');
      this._bindWin(w);
    }

    _esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

    // ===== 单个窗口交互 =====
    _bindWin(w) {
      const bar = w.el.querySelector('[data-role="bar"]');
      // 移动
      bar.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.wm-acts') || e.target.closest('.wm-tabs')) return;
        if (e.button !== 0) return;
        this.focus(w.id);
        if (w.state === 'maximized') return;
        const r = w.el.getBoundingClientRect();
        const off = { x: e.clientX - r.left, y: e.clientY - r.top };
        w.el.classList.add('wm-drag');
        bar.setPointerCapture(e.pointerId);
        let ghost = null;
        const move = (ev) => {
          const nx = ev.clientX - off.x, ny = ev.clientY - off.y;
          w.el.style.left = nx + 'px'; w.el.style.top = Math.max(0, ny) + 'px';
          w.x = parseFloat(w.el.style.left); w.y = parseFloat(w.el.style.top);
          this._showZones(ev.clientX, ev.clientY);
          // 标签合并预览
          ghost = this._hitTabBar(ev.clientX, ev.clientY);
          if (ghost) ghost.classList.add('wm-tabbar-hot');
        };
        const up = (ev) => {
          bar.releasePointerCapture(e.pointerId);
          w.el.classList.remove('wm-drag');
          this._hideZones();
          const target = this._hitZone(ev.clientX, ev.clientY);
          if (ghost) { ghost.classList.remove('wm-tabbar-hot'); this._mergeIntoTab(w, ghost); }
          else if (target) this._dock(w, target);
          bar.removeEventListener('pointermove', move);
          bar.removeEventListener('pointerup', up);
        };
        bar.addEventListener('pointermove', move);
        bar.addEventListener('pointerup', up);
      });
      // 双击标题栏最大化
      bar.addEventListener('dblclick', (e) => {
        if (e.target.closest('.wm-acts')) return;
        this.toggleMax(w.id);
      });
      // 按钮
      w.el.querySelectorAll('.wm-acts button').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const a = b.dataset.act;
          if (a === 'close') this.close(w.id);
          else if (a === 'max') this.toggleMax(w.id);
          else if (a === 'min') this.minimize(w.id);
        });
      });
      // 八向缩放
      w.el.querySelectorAll('.wm-rz').forEach((rz) => {
        rz.addEventListener('pointerdown', (e) => {
          e.preventDefault(); e.stopPropagation();
          this.focus(w.id);
          if (w.state === 'maximized') return;
          const dir = rz.className.split(' ').pop();
          const r = w.el.getBoundingClientRect();
          const s = { x: e.clientX, y: e.clientY, w: r.width, h: r.height, l: r.left, t: r.top };
          rz.setPointerCapture(e.pointerId);
          w.el.classList.add('wm-resize');
          const move = (ev) => {
            const dx = ev.clientX - s.x, dy = ev.clientY - s.y;
            let nw = s.w, nh = s.h, nl = s.l, nt = s.t;
            if (dir.includes('e')) nw = s.w + dx;
            if (dir.includes('s')) nh = s.h + dy;
            if (dir.includes('w')) { nw = s.w - dx; nl = s.l + dx; }
            if (dir.includes('n')) { nh = s.h - dy; nt = s.t + dy; }
            const MINW = 260, MINH = 160;
            if (nw < MINW) { if (dir.includes('w')) nl -= (MINW - nw); nw = MINW; }
            if (nh < MINH) { if (dir.includes('n')) nt -= (MINH - nh); nh = MINH; }
            w.el.style.cssText = `left:${nl}px;top:${nt}px;width:${nw}px;height:${nh}px;z-index:${w.el.style.zIndex}`;
            w.x = nl; w.y = nt; w.w = nw; w.h = nh;
            this.emit('resize', w);
          };
          const up = () => {
            rz.releasePointerCapture(e.pointerId);
            w.el.classList.remove('wm-resize');
            rz.removeEventListener('pointermove', move);
            rz.removeEventListener('pointerup', up);
          };
          rz.addEventListener('pointermove', move);
          rz.addEventListener('pointerup', up);
        });
      });
      // 点击聚焦
      w.el.addEventListener('pointerdown', () => this.focus(w.id), true);
    }

    toggleMax(id) {
      const w = this.wins.get(id); if (!w) return;
      if (w.state === 'maximized') {
        w.state = 'normal';
        w.el.style.cssText = `left:${w.prev.x}px;top:${w.prev.y}px;width:${w.prev.w}px;height:${w.prev.h}px;z-index:${w.el.style.zIndex}`;
        Object.assign(w, w.prev);
        w.el.classList.remove('wm-max');
      } else {
        w.prev = { x: w.x, y: w.y, w: w.w, h: w.h };
        w.state = 'maximized';
        const r = this.root.getBoundingClientRect();
        w.el.style.cssText = `left:0;top:0;width:${r.width}px;height:${r.height}px;z-index:${w.el.style.zIndex}`;
        w.x = 0; w.y = 0; w.w = r.width; w.h = r.height;
        w.el.classList.add('wm-max');
      }
      this.emit('resize', w);
    }

    minimize(id) {
      const w = this.wins.get(id); if (!w) return;
      w.el.style.display = 'none';
      if (this.activeId === id) this.activeId = null;
    }

    setTitle(id, t) { const w = this.wins.get(id); if (w) { w.title = t; w.titleEl.textContent = t; } }
    setDirty(id, d) { const w = this.wins.get(id); if (w) { w.dirty = d; w.el.classList.toggle('wm-dirty', !!d); } }

    // ===== 停靠（左右上下四分屏 + 填充）=====
    _buildDropHints() {
      const names = ['l', 'r', 't', 'b', 'f'];
      this.dropZones = names.map((n) => {
        const d = h('div', 'wm-zone wm-zone-' + n);
        d.dataset.zone = n;
        d.innerHTML = ({ l: '⏴ 左', r: '右 ⏵', t: '⏶ 上', b: '⏷ 下', f: '⤢ 填充' })[n];
        this.root.appendChild(d);
        return d;
      });
    }
    _showZones(x, y) {
      const r = this.root.getBoundingClientRect();
      const rel = { x: x - r.left, y: y - r.top };
      const near = rel.x < r.width * 0.18 ? 'l' : rel.x > r.width * 0.82 ? 'r'
        : rel.y < r.height * 0.16 ? 't' : rel.y > r.height * 0.84 ? 'b' : 'f';
      for (const z of this.dropZones) {
        z.classList.toggle('wm-zone-on', z.dataset.zone === near);
        z.style.display = '';
      }
    }
    _hideZones() { for (const z of this.dropZones) z.style.display = 'none'; }
    _hitZone(x, y) {
      for (const z of this.dropZones) {
        if (z.style.display === 'none') continue;
        if (z.classList.contains('wm-zone-on')) return z.dataset.zone;
      }
      return null;
    }
    _hitTabBar(x, y) {
      for (const w of this.wins.values()) {
        if (w.id === this.activeId) continue;
        const tb = w.el.querySelector('.wm-tabs');
        if (!tb) continue;
        const r = tb.getBoundingClientRect();
        if (x >= r.left - 10 && x <= r.right + 10 && y >= r.top - 12 && y <= r.bottom + 12) return tb;
      }
      return null;
    }
    _dock(w, zone) {
      const r = this.root.getBoundingClientRect();
      const H = { t: 0.45, b: 0.45, l: 0.32, r: 0.32, f: 1 }[zone];
      if (zone === 'l' || zone === 'r') {
        Object.assign(w, { x: zone === 'l' ? 0 : Math.round(r.width * (1 - H.l)), y: 0, w: Math.round(r.width * H[zone]), h: r.height });
      } else {
        Object.assign(w, { x: 0, y: zone === 't' ? 0 : Math.round(r.height * (1 - H.b)), w: r.width, h: Math.round(r.height * H[zone]) });
      }
      w.el.style.cssText = `left:${w.x}px;top:${w.y}px;width:${w.w}px;height:${w.h}px;z-index:${w.el.style.zIndex}`;
      this.emit('resize', w);
    }

    // ===== 标签合并（两个窗口合成一个带标签页的窗口）=====
    _mergeIntoTab(targetWinOrTab, srcWin) {
      let host = null;
      if (targetWinOrTab instanceof Win) host = targetWinOrTab;
      else {
        const id = targetWinOrTab.closest('.wm-win')?.dataset.id;
        host = this.wins.get(id);
      }
      if (!host || host === (srcWin || this.active)) return;
      const src = srcWin || this.wins.get(this.activeId);
      if (!src || src === host) return;
      this._addTab(host, src);
    }
    _addTab(host, src) {
      // 把 src 的 body 挂到 host 的标签容器里
      const tabs = host.el.querySelector('.wm-tabs');
      tabs.style.display = 'flex';
      const id = 'tab-' + src.id;
      let pane = host.bodyEl.querySelector('#' + id);
      if (!pane) {
        pane = h('div', 'wm-pane'); pane.id = id;
        pane.appendChild(src.bodyEl);
        host.bodyEl.appendChild(pane);
      }
      const tab = h('div', 'wm-tab');
      tab.innerHTML = `<span>${this._esc(src.icon + ' ' + src.title)}</span><i title="关闭">✕</i>`;
      tab.onclick = (e) => {
        if (e.target.tagName === 'I') {
          // 还原为独立窗口
          host.bodyEl.removeChild(pane);
          tab.remove();
          src.bodyEl.style.display = '';
          this.root.appendChild(src.el);
          src.el.style.display = '';
          this.wins.set(src.id, src);
          this.order.push(src.id);
          if (!tabs.children.length) tabs.style.display = 'none';
          this.focus(src.id);
          return;
        }
        host.bodyEl.querySelectorAll('.wm-pane').forEach((p) => (p.style.display = p === pane ? '' : 'none'));
        tabs.querySelectorAll('.wm-tab').forEach((t) => t.classList.toggle('wm-tab-on', t === tab));
        this.focus(host.id);
      };
      tabs.appendChild(tab);
      host.bodyEl.querySelectorAll('.wm-pane').forEach((p) => (p.style.display = 'none'));
      pane.style.display = '';
      tabs.querySelectorAll('.wm-tab').forEach((t) => t.classList.toggle('wm-tab-on', t === tab));
      // src 从窗口表移除（其 renderer 保留，生命周期归 host）
      this.wins.delete(src.id);
      this.order = this.order.filter((x) => x !== src.id);
      if (this.activeId === src.id) this.activeId = host.id;
      tab.click();
    }

    // ===== 全局快捷键 =====
    _bindGlobal() {
      document.addEventListener('keydown', (e) => {
        if (e.target.matches('input,textarea,[contenteditable]')) return;
        if (e.ctrlKey && e.key === 'w') { e.preventDefault(); const a = this.active; if (a) this.close(a.id); }
        else if (e.ctrlKey && e.key === 'Tab') {
          e.preventDefault();
          if (!this.order.length) return;
          const i = this.order.indexOf(this.activeId);
          const n = this.order[(i + (e.shiftKey ? -1 : 1) + this.order.length) % this.order.length];
          this.focus(n);
        }
      });
      window.addEventListener('resize', () => {
        for (const w of this.wins.values()) if (w.state === 'maximized') this.toggleMax(w.id);
      });
    }

    // ===== 布局持久化 =====
    save() {
      const data = {
        wins: [...this.wins.values()].map((w) => ({ type: w.type, title: w.title, icon: w.icon, params: w.params, x: w.x, y: w.y, w: w.w, h: w.h, state: w.state })),
      };
      try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (_) {}
      return data;
    }
    restore() {
      let data = null;
      try { data = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (_) {}
      if (!data || !data.wins) return false;
      for (const d of data.wins) {
        if (!panels.has(d.type)) continue;
        const w = this.open({ ...d, singleton: false });
        if (d.state === 'maximized') this.toggleMax(w.id);
      }
      return true;
    }

    // ===== 简易事件 =====
    on(ev, fn) { (this._ev = this._ev || {})[ev] = (this._ev[ev] || []).concat(fn); }
    emit(ev, p) { (this._ev?.[ev] || []).forEach((f) => f(p)); }
  }

  global.CVS = global.CVS || {};
  global.CVS.WM = WM;
  global.CVS.registerPanel = registerPanel;
  global.CVS.Win = Win;
})(window);
