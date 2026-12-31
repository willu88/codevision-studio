'use strict';
/* ============================================================
 *  ChangesView — 「变更流」面板
 *  实时显示画布/属性面板产生的结构化改动意图，可一键（或自动）提交给
 *  本地 Agent 落到真实代码。避免用文字复述改动带来的歧义。
 *  依赖：changebus.js（CVS.ChangeBus）、agentpanel.js（CVS.AGENT.run）
 * ============================================================ */
const CVS = window.CVS = window.CVS || {};
const Bus = () => CVS.ChangeBus;
const esc = (s) => window.CVS.esc ? window.CVS.esc(String(s == null ? '' : s)) : String(s == null ? '' : s);

const ChangesView = {
  unsub: [], el: {},

  mount(body) {
    this.unsub.forEach((f) => f && f());
    this.unsub.length = 0;
    body.innerHTML = `<div class="aichat changesview">
      <div class="ai-bar">
        <label title="开启后，图形操作停顿片刻会自动提交给模型"><input class="cv-auto" type="checkbox"> 自动提交</label>
        <label><input type="checkbox" class="cv-dry"> 预演(不改文件)</label>
        <span class="cv-count">0 条待提交</span>
        <button class="cv-send">提交改动</button><button class="cv-clear">清空</button>
      </div>
      <div class="cv-list"></div>
      <div class="cv-log ai-m ai-assistant cv-hint">在画布上拖动、改属性、增删元素，这里会实时记录结构化改动；提交后由本地模型直接改项目代码。</div>
    </div>`;
    this.el = {
      list: $('.cv-list', body), count: $('.cv-count', body), log: $('.cv-log', body),
      auto: $('.cv-auto', body), dry: $('.cv-dry', body),
    };
    const b = Bus();
    if (b) {
      b.configure({ autoSend: false });
      this.unsub.push(b.subscribe((ev, d) => {
        if (ev === 'change') this._render();
        else if (ev === 'clear') this._render();
        else if (ev === 'flush') this._log(`已提交 ${d.items.length} 条意图`);
      }));
      b.bind(
        (prompt, meta) => CVS.AGENT && CVS.AGENT.run ? CVS.AGENT.run(prompt, meta) : Promise.reject(new Error('Agent 未就绪')),
        () => this._ctx()
      );
    }
    this.el.auto.onchange = () => b && b.configure({ autoSend: this.el.auto.checked });
    $('.cv-send', body).onclick = () => this._send();
    $('.cv-clear', body).onclick = () => { b && b.clear(); this._render(); };
    this._render();
    return { destroy: () => { this.unsub.forEach((f) => f()); this.unsub.length = 0; } };
  },

  _ctx() {
    const App = window.App || {};
    const cv = App.canvas;
    let doc = null, selected = null;
    try { if (cv && cv.doc) { doc = { nodes: (cv.doc.nodes || []).map((n) => this._pick(n)), edges: cv.doc.edges || [] }; } } catch (_) {}
    try {
      const sel = cv && cv.sel;
      if (sel && sel.size && cv.doc) selected = cv.doc.nodes.filter((n) => sel.has(n.id)).map((n) => this._pick(n, true));
    } catch (_) {}
    return { doc, selected, files: Object.keys(App.files || {}) };
  },
  _pick(n, full) {
    const o = { id: n.id, type: n.type };
    for (const k of ['x', 'y', 'w', 'h', 'label', 'text', 'src', 'fill', 'stroke', 'color', 'size', 'href']) if (n[k] !== undefined) o[k] = n[k];
    if (full) Object.assign(o, n);
    return o;
  },

  _render() {
    const b = Bus(); if (!this.el.list) return;
    const items = b ? b.peek() : [];
    this.el.count.textContent = items.length + ' 条待提交';
    if (!items.length) { this.el.list.innerHTML = '<div class="cv-hint">暂无改动</div>'; return; }
    const g = {};
    items.forEach((it) => { (g[it.kind] = g[it.kind] || []).push(it); });
    this.el.list.innerHTML = Object.entries(g).map(([k, arr]) =>
      `<div class="cv-grp"><div class="cv-grp-h">${esc(arr[0].label || k)} · ${arr.length}</div>${
        arr.slice(-8).reverse().map((it) => `<div class="cv-item" title="${esc(new Date(it.ts).toLocaleTimeString())}">
          <span class="cv-k">${esc(it.target || '')}</span>${it.patch ? `<code>${esc(JSON.stringify(it.patch).slice(0, 120))}</code>` : ''}</div>`).join('')}</div>`).join('');
  },

  _log(m) { if (this.el.log) this.el.log.textContent = m; },

  async _send() {
    const b = Bus(); if (!b) return;
    const items = b.peek(); if (!items.length) { this._log('没有待提交的改动'); return; }
    const dry = this.el.dry && this.el.dry.checked;
    try {
      const r = await b.flush({ auto: false });
      this._log(r ? '已提交，模型正在改代码…' : '已提交');
    } catch (e) {
      this._log('提交失败：' + e.message);
      try {
        const r = await fetch('/api/changes/apply', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ changes: items, doc: this._ctx().doc, selected: this._ctx().selected, files: this._ctx().files, dryRun: dry }),
        });
        if (!r.ok || !r.body) throw new Error(await r.text().catch(() => r.status));
        const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '', evt = '';
        while (true) {
          const { done, value } = await rd.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/); buf = lines.pop() || '';
          for (const ln of lines) {
            if (ln.startsWith('event:')) evt = ln.slice(6).trim();
            else if (ln.startsWith('data:')) {
              let d; try { d = JSON.parse(ln.slice(5).trim()); } catch (_) { continue; }
              if (evt === 'intent') this._log(`已接收 ${d.count} 条意图，开始改代码…`);
              else if (evt === 'toolresult') this._log(`工具 ${d.name}：${d.summary || ''}`);
              else if (evt === 'result') { this._log(`完成（${d.rounds} 轮）`); b.clear(); this._render(); }
              else if (evt === 'fatal') this._log('失败：' + d.error);
            }
          }
        }
      } catch (e2) { this._log('直连后端也失败：' + e2.message); }
    }
    this._render();
  },
};
CVS.ChangesView = ChangesView;
const _reg = () => window.registerPanel && window.registerPanel({ type: 'changes', title: '变更流', mount: (body) => ChangesView.mount(body) });
if (window.registerPanel) _reg(); else document.addEventListener('DOMContentLoaded', _reg);
