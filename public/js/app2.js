'use strict';
/* ============================================================
 *  CodeVision Studio —— 新版主程序（图形化编辑 + 窗口工具 + 日志AI联动）
 *  依赖：wm.js / canvas.js / logcenter.js / aiclient.js
 * ============================================================ */
const CVS = window.CVS || {};
const { WM, registerPanel, CanvasEngine, LogCenter, AIClient, NODE_DEFAULTS } = CVS;
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];

const App = {
  canvas: null, log: null, ai: null, ws: null, vfs: null, page: 'canvas',
  files: {},               // 路径 → {content, dirty}
  devices: { desktop: null, tablet: '820x1180', iphone: '390x844', android: '412x915' },
};
window.App = App;

const api = async (u, o) => { try { const r = await fetch(u, o); return await r.json(); } catch (e) { return { error: e.message }; } };
const post = (u, b) => api(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const toast = (msg, ms) => {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('on'), ms || 1800);
};
App.toast = toast;
App.openFile = async (p) => {
  const d = await api('/api/file?path=' + encodeURIComponent(p));
  const content = d.content ?? d.data?.content ?? '';
  App.files[p] = { content, dirty: false };
  const w = WM.open({ type: 'code', title: p.split('/').pop(), params: { path: p, content }, singleton: false, width: 720, height: 480 });
  return w;
};
App.saveFile = async (p, content) => {
  await put('/api/file', { path: p, content });
  if (App.files[p]) { App.files[p].content = content; App.files[p].dirty = false; }
  App.log?.info('已保存 ' + p, { source: 'editor' });
};

/* ======================= 画布页 ======================= */
const CanvasPage = {
  init() {
    const host = $('#cvHost');
    App.canvas = new CanvasEngine(host, {
      onSelect: (ids, nodes) => PropPanel.refresh(ids, nodes),
      onChange: (doc) => { $('#cvCount').textContent = `${doc.nodes.length} 节点 / ${doc.edges.length} 连线`; },
    });
    App.canvas.loadJSON(localStorage.getItem('cvs.canvas.draft') || '{"nodes":[],"edges":[],"meta":{"name":"page"}}');
    setInterval(() => { try { localStorage.setItem('cvs.canvas.draft', App.canvas.toJSON()); } catch (_) {} }, 5000);
    window.addEventListener('beforeunload', () => { try { localStorage.setItem('cvs.canvas.draft', App.canvas.toJSON()); } catch (_) {} });
  },
  add(type) { App.canvas.setTool(type); toast('在画布空白处单击放置「' + (NODE_DEFAULTS[type]?.label || type) + '」'); },
};

/* ======================= 属性面板 ======================= */
const PropPanel = {
  refresh(ids, nodes) {
    const box = $('#propBox'); if (!box) return;
    const n = ids.length === 1 && nodes.find((x) => x.id === ids[0]);
    if (!n) { box.innerHTML = `<div class="cv-hint">未选中。按住 Shift 可框选，Del 删除，Ctrl+C/V 复制粘贴。<br><br>快捷键：V 选择 · H 抓手 · R 矩形 · T 文本 · I 图片 · F 画框 · C 连线</div>`; return; }
    box.innerHTML = `
      <label>类型<select data-k="type">${['rect', 'html', 'text', 'image', 'frame'].map((t) => `<option ${n.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      <label>文本/标签<input data-k="label" value="${esc(n.label)}"></label>
      ${n.type === 'html' ? `<label>HTML 代码<textarea data-k="code" rows="5">${esc(n.code || '')}</textarea></label>` : ''}
      <label>ID<input data-k="id" value="${esc(n.id)}"></label>
      <div class="cv-row"><label>X<input type="number" data-k="x" value="${Math.round(n.x)}"></label><label>Y<input type="number" data-k="y" value="${Math.round(n.y)}"></label></div>
      <div class="cv-row"><label>宽<input type="number" data-k="w" value="${Math.round(n.w)}"></label><label>高<input type="number" data-k="h" value="${Math.round(n.h)}"></label></div>
      <div class="cv-row"><label>填充<input type="color" data-k="fill" value="${/^#[0-9a-fA-F]{6}$/.test(n.fill) ? n.fill : '#1f6feb'}"></label><label>边框<input type="color" data-k="stroke" value="${/^#[0-9a-fA-F]{6}$/.test(n.stroke) ? n.stroke : '#1f6feb'}"></label></div>
      <div class="cv-row"><label>圆角<input type="number" data-k="radius" value="${n.radius || 0}"></label><label>字号<input type="number" data-k="size" value="${n.size || 14}"></label></div>
      <label>图片地址<input data-k="src" value="${esc(n.src || '')}" placeholder="image 节点生效"></label>
      <div class="cv-btns">
        <button data-act="front">置顶</button><button data-act="back">置底</button>
        <button data-act="dup">复制</button><button data-act="del" class="danger">删除</button>
      </div>`;
    $$('input,textarea,select', box).forEach((el) => {
      el.oninput = () => {
        const k = el.dataset.k; let v = el.value;
        if (['x', 'y', 'w', 'h', 'radius', 'size'].includes(k)) v = Number(v) || 0;
        if (k === 'type') { const d = NODE_DEFAULTS[v] || {}; App.canvas.updateNode(n.id, { type: v, w: d.w || n.w, h: d.h || n.h, fill: d.fill, stroke: d.stroke, color: d.color, size: d.size }); }
        else App.canvas.updateNode(n.id, { [k]: v });
        if (k === 'id') PropPanel.refresh([v], App.canvas.doc.nodes);
      };
    });
    $$('[data-act]', box).forEach((b) => {
      b.onclick = () => {
        const a = b.dataset.act, arr = App.canvas.doc.nodes;
        if (a === 'del') App.canvas.deleteSelected();
        else if (a === 'dup') { App.canvas.copy(); App.canvas.paste(); }
        else if (a === 'front') { arr.push(arr.splice(arr.indexOf(n), 1)[0]); App.canvas._pushHistory(); }
        else if (a === 'back') { arr.unshift(arr.splice(arr.indexOf(n), 1)[0]); App.canvas._pushHistory(); }
        PropPanel.refresh(App.canvas.sel = new Set(a === 'dup' ? [...App.canvas.sel].slice(-1) : ids), App.canvas.doc.nodes);
      };
    });
  },
};

/* ======================= 代码编辑器窗口 ======================= */
const CodeWin = {
  setData(w, path, content) {
    w.bodyEl.innerHTML = `<div class="codewin"><textarea spellcheck="false"></textarea></div>`;
    const ta = $('textarea', w.bodyEl);
    ta.value = content;
    ta.oninput = () => { App.files[path].dirty = true; WM.setDirty(w.id, true); App.files[path].content = ta.value; };
    ta.onkeydown = (e) => {
      if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(ta.selectionEnd); ta.selectionStart = ta.selectionEnd = s + 2; App.files[path].content = ta.value; }
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); App.saveFile(path, ta.value).then(() => WM.setDirty(w.id, false)); }
    };
    w._onClose = () => { if (App.files[path]?.dirty && !confirm('有未保存修改，关闭？')) return false; WM.wins.delete(w.id); return true; };
  },
};
registerPanel({ type: 'code', title: '代码', mount: (body, params, w) => CodeWin.setData(w, params.path, params.content ?? '') });

/* ======================= 日志窗口 ======================= */
const LOG_LEVEL_STYLE = { debug: '#768390', info: '#1f6feb', warn: '#d29922', error: '#f85149', fatal: '#da3633' };
const LogView = {
  mount(body) {
    body.innerHTML = `<div class="logview">
      <div class="log-bar">
        <select class="lv-src"><option value="">全部来源</option></select>
        <input class="lv-q" placeholder="过滤关键字 / 堆栈…">
        <button class="lv-clr">清空</button><button class="lv-exp">导出</button>
        <label class="lv-hk"><input type="checkbox" checked>挂钩 console</label>
      </div>
      <div class="log-levels">${['debug', 'info', 'warn', 'error', 'fatal'].map((l) => `<label data-l="${l}" style="--c:${LOG_LEVEL_STYLE[l]}"><input type="checkbox" checked>${l}</label>`).join('')}<span class="log-stat"></span></div>
      <div class="log-list"></div></div>`;
    const list = $('.log-list', body), q = $('.lv-q', body), srcSel = $('.lv-src', body);
    const render = () => {
      const rows = App.log.query_({ levels: new Set($$('.log-levels input:checked', body).map((i) => i.closest('label').dataset.l)), query: q.value, source: srcSel.value }).slice(-800);
      list.innerHTML = rows.map((r) => `<div class="log-row lv-${r.level}" data-id="${r.id}" title="${esc(r.stack || '')}">
        <span class="log-t">${CVS.fmtTime(r.ts)}</span><span class="log-lv">${r.level}</span><span class="log-src">${esc(r.source)}</span><span class="log-msg">${esc(r.msg)}</span></div>`).join('');
      $('.log-stat', body).textContent = `共 ${App.log.stats.total} 条 / 显示 ${rows.length}`;
    };
    let timer = 0;
    const sub = App.log.subscribe(() => { clearTimeout(timer); timer = setTimeout(render, 120); });
    $$('.log-levels input', body).forEach((i) => (i.onchange = render));
    q.oninput = render; srcSel.onchange = render;
    $('.lv-clr', body).onclick = () => App.log.clear();
    $('.lv-exp', body).onclick = () => {
      const rows = App.log.query_({ levels: new Set(['debug', 'info', 'warn', 'error', 'fatal']), source: srcSel.value, query: q.value });
      const blob = new Blob([App.log.toText(rows)], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'cvs-log.txt'; a.click();
    };
    $('.lv-hk input', body).onchange = (e) => { e.target.checked ? App.log.hookConsole() : App.log.unhookConsole(); };
    const refreshSrc = () => { const cur = srcSel.value; srcSel.innerHTML = `<option value="">全部来源</option>` + App.log.sources().map((s) => `<option ${s === cur ? 'selected' : ''}>${esc(s)}</option>`).join(''); };
    render(); refreshSrc();
    body._cleanup = () => { sub(); clearTimeout(timer); };
  },
};
registerPanel({ type: 'log', title: '日志监控', mount: (body) => LogView.mount(body) });

/* ======================= AI 助手窗口 ======================= */
const AIChat = {
  mount(body) {
    body.innerHTML = `<div class="aichat">
      <div class="ai-bar">
        <select class="ai-prov">${Object.entries(CVS.AI_PROVIDERS).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join('')}</select>
        <input class="ai-model" placeholder="model">
        <button class="ai-set">设置</button><button class="ai-stop">停止</button>
      </div>
      <div class="ai-quick">
        <button data-q="log">🔎 诊断日志</button><button data-q="code">📄 审查当前文件</button><button data-q="canvas">🎨 自然语言生成界面</button>
      </div>
      <div class="ai-msgs"></div>
      <div class="ai-input"><textarea rows="2" placeholder="问点什么…（Shift+Enter 换行，Enter 发送）"></textarea><button class="ai-send">发送</button></div>
      <details class="ai-cfg"><summary>连接配置（存本机 localStorage）</summary>
        <label>API 地址<input class="ai-url"></label>
        <label>API Key<input class="ai-key" type="password" placeholder="sk-…（直连才需要，代理模式留空）"></label>
        <label><input type="checkbox" class="ai-proxy" checked> 优先走服务端代理（推荐，密钥在服务端）</label>
        <label><input type="checkbox" class="ai-stream" checked> 流式输出</label>
        <div class="cv-hint">代理需在服务端配置环境变量 CVS_AI_API_KEY / CVS_AI_BASE_URL，或项目根 cvs.ai.json</div>
      </details></div>`;
    const cfg = App.ai.cfg();
    $('.ai-prov', body).value = cfg.provider; $('.ai-model', body).value = cfg.model;
    $('.ai-url', body).value = cfg.baseUrl; $('.ai-key', body).value = cfg.apiKey;
    $('.ai-proxy', body).checked = cfg.proxyFirst; $('.ai-stream', body).checked = cfg.stream;
    const msgs = $('.ai-msgs', body);
    const add = (role, text) => {
      const d = document.createElement('div'); d.className = 'ai-m ai-' + role; d.textContent = text; msgs.appendChild(d);
      msgs.scrollTop = msgs.scrollHeight; return d;
    };
    const save = () => {
      App.ai.setCfg({ provider: $('.ai-prov', body).value, model: $('.ai-model', body).value, baseUrl: $('.ai-url', body).value, apiKey: $('.ai-key', body).value, proxyFirst: $('.ai-proxy', body).checked, stream: $('.ai-stream', body).checked });
      toast('AI 配置已保存');
    };
    $('.ai-prov', body).onchange = () => { const p = CVS.AI_PROVIDERS[$('.ai-prov', body).value]; $('.ai-url', body).value = p.baseUrl; $('.ai-model', body).value = p.model; save(); };
    $$('.ai-cfg input', body).forEach((i) => (i.onchange = save));
    const send = async (text) => {
      if (!text.trim()) return;
      add('user', text);
      const d = add('assistant', '思考中…');
      let full = '';
      try {
        await App.ai.chat([{ role: 'user', content: text }], {
          onDelta: (_, f) => { full = f; d.textContent = full; msgs.scrollTop = msgs.scrollHeight; },
        });
        if (!full) d.textContent = '(空响应，检查模型/密钥配置)';
        App.log?.info('AI 回复完成，长度 ' + full.length, { source: 'ai' });
      } catch (e) { d.textContent = '❌ ' + e.message; App.log?.error('AI 失败: ' + e.message, { source: 'ai' }); }
    };
    $('.ai-send', body).onclick = () => { const t = $('textarea', body); send(t.value); t.value = ''; };
    $('textarea', body).onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('.ai-send', body).click(); } };
    $('.ai-stop', body).onclick = () => App.ai.stop();
    $$('.ai-quick button', body).forEach((b) => {
      b.onclick = async () => {
        const q = b.dataset.q;
        if (q === 'log') {
          const dg = App.log.digest({ limit: 30 });
          if (!dg.samples.length) return toast('暂无 error/warn 日志');
          add('user', '【诊断日志摘要】'); const d = add('assistant', '分析中…'); let full = '';
          try { full = await App.ai.analyzeLogs(dg, '项目：' + (App.vfs?.root || '')); d.textContent = full; }
          catch (e) { d.textContent = '❌ ' + e.message; }
        } else if (q === 'code') {
          const p = App.vfs?.current || Object.keys(App.files).pop();
          if (!p) return toast('请先打开文件');
          const c = App.files[p]?.content ?? '';
          const issues = await post('/api/lint', { path: p, content: c });
          const d = add('assistant', '审查中…'); let full = '';
          try { full = await App.ai.reviewCode(p, c, issues.diagnostics || []); d.textContent = full; } catch (e) { d.textContent = '❌ ' + e.message; }
        } else {
          const t = prompt('描述界面，例如：一个登录框，用户名、密码、登录按钮');
          if (!t) return;
          try {
            const r = await App.ai.nlToCanvas(t, { nodes: App.canvas.doc.nodes.length });
            const arr = JSON.parse(r.replace(/^```(json)?|```$/g, '').trim());
            let n = 0;
            for (const op of arr) {
              if (op.op === 'add') { App.canvas.addNode({ type: op.type || 'rect', x: op.x ?? 40, y: op.y ?? 40, w: op.w, h: op.h, label: op.label || '', code: op.code || '' }); n++; }
              else if (op.op === 'delete' && op.id) App.canvas.deleteSelected();
              else if (op.op === 'connect' && op.from && op.to) App.canvas.addEdge(op.from, op.to);
            }
            toast(`已根据描述生成 ${n} 个节点`); App.log?.info('AI 生成画布节点 ' + n, { source: 'ai' });
          } catch (e) { add('assistant', '❌ 生成失败：' + e.message); }
        }
      };
    });
  },
};
registerPanel({ type: 'ai', title: 'AI 助手', mount: (body) => AIChat.mount(body) });

/* ======================= 预览窗口（设备视图） ======================= */
registerPanel({
  type: 'preview', title: '预览', mount: (body, params) => {
    const s = (params.device && App.devices[params.device]) || '';
    const [w, h] = s.split('x').map(Number);
    body.innerHTML = `<div class="pv"><div class="pv-bar"><button data-d="desktop">🖥电脑</button><button data-d="tablet">📱平板</button><button data-d="iphone">📲iPhone</button><button data-d="android">🤖Android</button>
      <input class="pv-size" placeholder="WxH 自定义"><button class="pv-reload">刷新</button><button class="pv-pick">审查元素</button><span class="pv-info"></span></div>
      <div class="pv-stage"><div class="pv-frame"><iframe src="${params.src || '/api/build/files?path=index.html'}"></iframe></div><div class="pv-box"></div></div></div>`;
    const frame = $('.pv-frame', body), iframe = $('iframe', body);
    const apply = () => {
      if (w && h) { frame.style.width = w + 'px'; frame.style.height = h + 'px'; frame.classList.add('phone'); $('.pv-info', body).textContent = `${w}×${h}`; }
      else { frame.style.width = '100%'; frame.style.height = '100%'; frame.classList.remove('phone'); $('.pv-info', body).textContent = '自适应'; }
    };
    apply();
    $$('[data-d]', body).forEach((b) => (b.onclick = () => { const d = b.dataset.d; const [dw, dh] = (App.devices[d] || '').split('x').map(Number); params.device = d; if (dw) { $('.pv-size', body).value = App.devices[d]; } apply(); iframe.src = iframe.src; }));
    $('.pv-size', body).onchange = (e) => { const [a, b] = e.target.value.split('x').map(Number); if (a > 200 && b > 200) { frame.style.width = a + 'px'; frame.style.height = b + 'px'; frame.classList.add('phone'); } };
    $('.pv-reload', body).onclick = () => { iframe.src = iframe.src; };
    $('.pv-pick', body).onclick = () => { iframe.contentWindow?.postMessage({ cvs: 'pick' }, '*'); $('.pv-info', body).textContent = '点击预览页中的元素查看信息'; };
    window.addEventListener('message', (e) => { if (e.data?.cvs === 'picked') $('.pv-box', body).textContent = JSON.stringify(e.data.info); });
  },
});

/* ======================= 依赖图窗口 ======================= */
registerPanel({
  type: 'graph', title: '依赖图', mount: async (body) => {
    body.innerHTML = '<div class="cv-hint">加载中…</div>';
    const d = await api('/api/graph');
    if (d.error) { body.innerHTML = `<div class="cv-hint">❌ ${esc(d.error)}</div>`; return; }
    const nodes = (d.nodes || []).map((n, i) => ({ id: n.id || n.path, label: n.id || n.path, kind: n.ext || '', x: 80 + (i % 6) * 150, y: 60 + Math.floor(i / 6) * 90 }));
    const edges = (d.edges || []).map((e) => ({ id: 'e' + Math.random().toString(36).slice(2, 7), from: e.from, to: e.to, kind: 'flow', label: '' }));
    body.innerHTML = '<div class="graphhost"></div>';
    const g = new CanvasEngine($('.graphhost', body), { onSelect: () => {} });
    g.doc.nodes = nodes; g.doc.edges = edges; g.fit();
    const cycles = d.cycles || d.circular || [];
    if (cycles.length) App.log?.warn('检测到循环依赖：' + JSON.stringify(cycles).slice(0, 300), { source: 'graph' });
  },
});

/* ======================= 启动 ======================= */
function buildMenu() {
  const M = [
    ['文件', [['新建画布文件', () => { App.canvas.doc = { nodes: [], edges: [], meta: { name: 'page' } }; App.canvas._pushHistory(); }],
      ['打开项目目录', () => toast('请在左侧“项目路径”中输入后点导入')],
      ['保存画布 JSON', () => dl('page.json', App.canvas.toJSON())],
      ['导出 HTML', () => dl('page.html', App.canvas.toHTML())],
      ['导出 PNG(需浏览器支持)', () => App.canvas.canvas.toDataURL && dl('page.png', dataURLtoBlob(App.canvas.canvas.toDataURL()))]]],
    ['编辑', [['撤销', () => App.canvas.undo()], ['重做', () => App.canvas.redo()], ['复制', () => App.canvas.copy()], ['粘贴', () => App.canvas.paste()], ['删除', () => App.canvas.deleteSelected()], ['全选', () => App.canvas.select(App.canvas.doc.nodes.map((n) => n.id))]]],
    ['视图', [['适应画布', () => App.canvas.fit()], ['放大', () => App.canvas.zoomBy(1.2)], ['缩小', () => App.canvas.zoomBy(1 / 1.2)], ['100%', () => App.canvas.zoomTo(1)], ['切换网格', () => { App.canvas.doc.meta.grid = !App.canvas.doc.meta.grid; }]]],
    ['窗口', [['日志监控', () => WM.open({ type: 'log', title: '日志监控', singleton: true, width: 700, height: 380 })],
      ['AI 助手', () => WM.open({ type: 'ai', title: 'AI 助手', singleton: true, width: 460, height: 560 })],
      ['依赖图', () => WM.open({ type: 'graph', title: '依赖图', width: 700, height: 480 })],
      ['预览(电脑)', () => WM.open({ type: 'preview', title: '预览·电脑', params: { device: 'desktop' }, width: 900, height: 620 })],
      ['预览(手机)', () => WM.open({ type: 'preview', title: '预览·iPhone', params: { device: 'iphone' }, width: 430, height: 880 })],
      ['代码检查智能体', () => WM.open({ type: 'audit', title: '代码检查智能体', width: 860, height: 620 })]
      ['节点↔源码映射', () => WM.open({ type: 'cvsmap', title: '节点↔源码映射', width: 720, height: 560 })],
      ['保存布局', () => WM.save()], ['重置布局', () => { localStorage.removeItem('cvs.layout.v2'); toast('已重置，刷新生效'); }]]],
    ['帮助', [['快捷键', () => toast('V选择 H抓手 R矩形 T文本 I图片 F画框 C连线｜Del删除 Ctrl+Z撤销 Ctrl+C/V 滚轮缩放', 4000)], ['关于 CodeVision Studio', () => toast('CodeVision Studio — 图形化开发 · 窗口工具 · 日志AI')]]],
  ];
  const bar = $('#menu'); bar.innerHTML = '';
  for (const [name, items] of M) {
    const d = document.createElement('div'); d.className = 'menu'; d.textContent = name;
    const m = document.createElement('div'); m.className = 'menu-pop';
    for (const [t, fn] of items) { const i = document.createElement('div'); i.textContent = t; i.onclick = () => { fn(); closeAll(); }; m.appendChild(i); }
    d.onclick = (e) => { e.stopPropagation(); const on = m.classList.contains('on'); closeAll(); if (!on) m.classList.add('on'); };
    d.appendChild(m); bar.appendChild(d);
  }
  const closeAll = () => $$('.menu-pop').forEach((x) => x.classList.remove('on'));
  document.addEventListener('click', closeAll);
}

CVS.openAgent = (task) => { WM.open({ type: 'agent', title: '自动修复', width: 820, height: 620 }); setTimeout(() => { const t = document.querySelector('.agentview textarea'); if (t) { t.value = task; t.dispatchEvent(new Event('input')); } }, 300); };
function dl(name, data) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
}
function dataURLtoBlob(u) { const [h, b] = u.split(','); return new Blob([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))], { type: h.match(/data:(.*?);/)[1] }); }

function connectWS() {
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws');
  App.ws = ws;
  ws.onopen = () => App.log?.info('已连接服务端', { source: 'ws' });
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch (_) { return; }
    const p = m.payload || {};
    (CVS._wsH||[]).forEach(f=>f(m));
    if (m.type === 'logcenter:push') App.log?.push(p.level || 'info', p.msg || '', { source: p.source || 'server' });
    else if (m.type === 'ai:delta') { /* AIChat 自行订阅 */ document.dispatchEvent(new CustomEvent('ai:delta', { detail: p })); }
    else App.log?.debug('WS ' + m.type, { source: 'ws', msg: typeof p === 'object' ? JSON.stringify(p).slice(0, 500) : String(p) });
  };
  ws.onclose = () => setTimeout(connectWS, 2000);
}

function init() {
  App.log = new LogCenter({ max: 2000 });
  App.ai = new AIClient({ onLog: (lv, m) => App.log.push(lv, m, { source: 'ai' }) });
  window.CVSLog = App.log; window.CVSAI = App.ai;   // 控制台可用 CVSLog.info(...) / CVSAI.chat(...)
  CanvasPage.init();
  buildMenu();
  connectWS();

  // 文档式工具栏
  $$('[data-win]').forEach((b) => (b.onclick = () => {
    const t = b.dataset.win;
    if (t === 'code') return App.openFile(App.vfs?.current || 'index.html');
    WM.open({ type: t, title: b.textContent.trim(), singleton: true, width: t === 'ai' ? 460 : 720, height: t === 'ai' ? 560 : 440 });
  }));
  // 页面切换
  $$('[data-page]').forEach((b) => (b.onclick = () => {
    App.page = b.dataset.page;
    $$('[data-page]').forEach((x) => x.classList.toggle('on', x === b));
    $('#pageCanvas').style.display = App.page === 'canvas' ? '' : 'none';
    $('#pageCode').style.display = App.page === 'code' ? '' : 'none';
    if (App.page === 'code' && App.vfs?.current) App.openFile(App.vfs.current);
  }));
  $('#cvNew')?.addEventListener('click', () => $$('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === 'select')));
  document.addEventListener('keydown', (e) => {
    if (/input|textarea|select/i.test(e.target.tagName)) return;
    if (e.ctrlKey && e.key === 'z') { e.preventDefault(); App.canvas.undo(); }
    if (e.ctrlKey && e.key === 'y') { e.preventDefault(); App.canvas.redo(); }
  });
  App.log.info('CodeVision Studio 就绪', { source: 'app' });
}
document.addEventListener('DOMContentLoaded', init);
