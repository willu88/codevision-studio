'use strict';
// CodeVision Studio 前端：真实文件系统 / 真实调试(CDP) / 真实构建 / 真实测试
const $ = (s) => document.querySelector(s);
const api = async (url, opt) => {
  try { const r = await fetch(url, opt); return await r.json(); } catch (e) { return { error: e.message }; }
};
const post = (u, b) => api(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const State = { file: null, dirty: false, problems: [], debug: false, callFrames: [], selected: new Set() };

/* ---------- 文件树 ---------- */
const Tree = {
  async load() {
    const d = await api('/api/tree');
    $('#tree').innerHTML = '';
    (d.children || d.tree || d.files || []).forEach((n) => $('#tree').appendChild(this.node(n, '')));
  },
  node(n, base) {
    const p = base ? base + '/' + n.name : n.name;
    const el = document.createElement('div');
    el.className = 'node ' + (n.type === 'dir' ? 'dir' : 'file');
    el.innerHTML = (n.type === 'dir' ? '📁 ' : '📄 ') + esc(n.name);
    el.onclick = async () => {
      if (n.type === 'dir') el.classList.toggle('open');
      else await Editor.open(p);
    };
    el.oncontextmenu = (e) => { e.preventDefault(); this.menu(e, p, n.type); };
    if (n.type === 'dir') {
      const box = document.createElement('div'); box.className = 'children';
      (n.children || []).forEach((c) => box.appendChild(this.node(c, p)));
      el.after(box); el.onclick = async () => { el.classList.toggle('open'); if (!box.children.length) { const dd = await api('/api/tree?path=' + encodeURIComponent(p)); (dd.children || []).forEach((c) => box.appendChild(this.node(c, p))); } };
    }
    return el;
  },
  menu(e, p, type) {
    document.querySelectorAll('.ctx').forEach((x) => x.remove());
    const m = document.createElement('div'); m.className = 'ctx'; m.style.cssText = 'position:fixed;left:' + e.clientX + 'px;top:' + e.clientY + 'px';
    m.innerHTML = `<div>新建文件</div><div>新建文件夹</div><div>重命名</div><div class="danger">删除</div>`;
    m.onclick = async (ev) => {
      const t = ev.target.textContent; const dir = type === 'dir' ? p : p.split('/').slice(0, -1).join('/');
      if (t === '新建文件') { const n = prompt('文件名'); n && await put('/api/file', { path: dir + '/' + n, content: '' }); }
      if (t === '新建文件夹') { const n = prompt('文件夹名'); n && await put('/api/file/mkdir', { path: dir + '/' + n }); }
      if (t === '重命名') { const n = prompt('新名称', p.split('/').pop()); if (n) { await put('/api/file/rename', { path: p, name: n }); } }
      if (t === '删除') { confirm('删除 ' + p + '？') && await fetch('/api/file?path=' + encodeURIComponent(p), { method: 'DELETE' }); }
      m.remove(); Tree.load();
    };
    document.body.appendChild(m); setTimeout(() => m.remove(), 4000);
  },
  async search(q) {
    const d = await post('/api/file/search', { query: q });
    $('#tree').innerHTML = '';
    (d.results || d.files || []).forEach((r) => {
      const el = document.createElement('div'); el.className = 'node file';
      el.innerHTML = '🔎 ' + esc(r.path || r); el.onclick = () => Editor.open(r.path || r); $('#tree').appendChild(el);
    });
  },
};

/* ---------- 编辑器（高亮 + 错误色块） ---------- */
const LANG = { js: 'javascript', ts: 'javascript', json: 'json', html: 'html', css: 'css', md: 'md' };
const Editor = {
  async open(path) {
    if (State.dirty && !confirm('放弃未保存修改？')) return;
    const d = await api('/api/file?path=' + encodeURIComponent(path));
    State.file = path; State.dirty = false;
    $('#code').value = d.content ?? '';
    $('#code').dataset.lang = LANG[d.lang] || 'plaintext';
    this.render(); this.gutter(); this.lint();
    $('#currentFile').textContent = path;
    document.querySelectorAll('#tree .node').forEach((n) => n.classList.toggle('active', n.textContent.endsWith(path.split('/').pop())));
  },
  async save() {
    if (!State.file) return;
    const r = await put('/api/file', { path: State.file, content: $('#code').value });
    State.dirty = false; $('#currentFile').textContent = State.file + ' 已保存';
    this.lint(); if (Preview.frame) Preview.reload();
    return r;
  },
  render() {
    const code = $('#code').value, lang = $('#code').dataset.lang || 'plaintext';
    const lines = code.split('\n');
    const probByLine = {}; State.problems.filter((p) => p.file === State.file).forEach((p) => { (probByLine[p.line] = probByLine[p.line] || []).push(p); });
    const hl = this._hl(esc(code), lang);
    const html = hl.split('\n').map((l, i) => {
      const ps = probByLine[i + 1] || [];
      const cls = ps.some((p) => p.severity === 'error') ? 'err' : ps.length ? 'warn' : '';
      const bp = Debug.breakpoints.has(State.file + ':' + (i + 1)) ? 'bp' : '';
      const cur = Debug.line === i + 1 && Debug.activeFile === State.file ? 'cur' : '';
      const tip = ps.map((p) => esc(p.message)).join('\n');
      return `<div class="l ${cls} ${bp} ${cur}" data-i="${i + 1}" title="${tip}">${l || ' '}</div>`;
    }).join('');
    $('#codeLayer').innerHTML = html;
    this.gutter();
  },
  gutter() {
    const n = $('#code').value.split('\n').length;
    const probLines = {}; State.problems.filter((p) => p.file === State.file).forEach((p) => { probLines[p.line] = p.severity; });
    let h = '';
    for (let i = 1; i <= n; i++) h += `<div class="gl${probLines[i] ? ' ' + probLines[i] : ''}${Debug.breakpoints.has(State.file + ':' + i) ? ' bp' : ''}${Debug.line === i && Debug.activeFile === State.file ? ' cur' : ''}" data-i="${i}">${i}</div>`;
    $('#gutter').innerHTML = h;
  },
  _hl(s, lang) {
    if (lang === 'javascript') {
      return s.replace(/(\/\/.*$|\/\*[\s\S]*?\*\/)|('(?:\\.|[^'])*'|"(?:\\.|[^"])*"|`(?:\\.|[^`])*`)|(\b(?:const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|super|try|catch|finally|throw|typeof|instanceof|await|async|yield|import|from|export|default|null|undefined|true|false|this|delete|void)\b)|(\b\d+(?:\.\d+)?\b)|([{}()\[\].,;:?!=<>+\-*/%|&^~]+)|(\b[A-Za-z_$][\w$]*(?=\s*\())/gm,
        (m, c, str, k, num, op, fn) => c ? `<span class="c">${c}</span>` : str ? `<span class="s">${str}</span>` : k ? `<span class="k">${k}</span>` : num ? `<span class="n">${num}</span>` : op ? `<span class="o">${op}</span>` : fn ? `<span class="f">${fn}</span>` : m);
    }
    if (lang === 'json') return s.replace(/("(?:\\.|[^"])*")(\s*:)?/g, (m, a, b) => b ? `<span class="k">${a}</span>:` : `<span class="s">${a}</span>`).replace(/\b(-?\d+)\b/g, '<span class="n">$1</span>');
    if (lang === 'html') return s.replace(/(&lt;\/?)([\w-]+)|([\w-]+)(=)("[^"]*")/g, (m, a, t, attr, eq, v) => t ? `${a}<span class="k">${t}</span>` : `<span class="f">${attr}</span>${eq}<span class="s">${v}</span>`);
    if (lang === 'css') return s.replace(/([\w-]+)(\s*:)|([.#]?[\w-]+)(\s*\{)|("[^"]*")/g, (m, a, b, c, d, str) => str ? `<span class="s">${str}</span>` : b ? `<span class="f">${a}</span>${b}` : d ? `<span class="k">${c}</span>${d}` : m);
    return s;
  },
  async lint() {
    if (!State.file) return;
    const d = await post('/api/lint', { path: State.file, content: $('#code').value });
    const all = await post('/api/lint/all', {});
    State.problems = (all.problems || all.issues || []).map((p) => ({ file: p.file || p.path, line: p.line || p.start?.line || 1, message: p.message || p.text, severity: p.severity || 'warning', rule: p.rule, suggestion: p.suggestion || p.fix }));
    this.render(); Problems.render();
  },
};
const put = (u, b) => post(u, b);

$('#code').addEventListener('input', () => { State.dirty = true; Editor.render(); });
$('#code').addEventListener('scroll', () => { $('#gutter').scrollTop = $('#code').scrollTop; $('#codeLayer').scrollTop = $('#code').scrollTop; });
$('#gutter').addEventListener('click', (e) => {
  const i = +e.target.dataset.i; if (!i || !State.file) return;
  Debug.toggleBreakpoint(State.file, i);
});
$('#codeLayer').addEventListener('click', (e) => { const l = e.target.closest('.l'); if (l && e.detail === 2) Debug.toggleBreakpoint(State.file, +l.dataset.i); });
$('#code').addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 's') { e.preventDefault(); Editor.save(); }
  if (e.ctrlKey && e.key === '/') { e.preventDefault(); }
  if (e.key === 'F9') { e.preventDefault(); Debug.action('continue'); }
  if (e.key === 'F10') { e.preventDefault(); Debug.stepOver(); }
  if (e.key === 'F11') { e.preventDefault(); Debug.stepIn(); }
});
$('#searchInput').addEventListener('input', (e) => e.target.value.trim() ? Tree.search(e.target.value.trim()) : Tree.load());

/* ---------- 问题面板 ---------- */
const Problems = {
  render() {
    const list = State.problems;
    $('#badgeErr').textContent = list.filter((p) => p.severity === 'error').length;
    $('#badgeWarn').textContent = list.filter((p) => p.severity !== 'error').length;
    $('#problems').innerHTML = list.map((p, i) => `<div class="prob ${p.severity}" data-i="${i}"><b>${p.severity === 'error' ? '❌' : '⚠️'}</b> ${esc(p.file)}:${p.line} — ${esc(p.message)}${p.suggestion ? `<div class="sug">💡 ${esc(p.suggestion)}</div>` : ''}</div>`).join('') || '<div class="empty">暂无问题</div>';
    $('#problems').querySelectorAll('.prob').forEach((el) => el.onclick = async () => { const p = list[+el.dataset.i]; await Editor.open(p.file); $('#codeLayer').querySelector('.l[data-i="' + p.line + '"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
  },
};

/* ---------- 预览 + 设备视图 ---------- */
const Preview = {
  frame: null, device: 'desktop',
  init() { this.frame = $('#preview'); this.apply(); },
  set(d) { this.device = d; this.apply(); },
  apply() {
    const s = { desktop: ['100%', '100%', false], tablet: ['820px', '1180px', true], phone: ['390px', '844px', true], android: ['412px', '915px', true] }[this.device];
    const box = $('#deviceBox');
    box.style.width = s[0]; box.style.height = s[1]; box.classList.toggle('frame', s[2]);
    $('#preview').style.pointerEvents = this.device === 'desktop' ? 'auto' : 'auto';
    document.querySelectorAll('.devbtn').forEach((b) => b.classList.toggle('active', b.dataset.d === this.device));
    if (this.device !== 'desktop') this.frame.style.width = s[0];
  },
  async reload() {
    const url = (await post('/api/build/files', {})).url || '/api/build/files';
    this.frame.src = url + '?t=' + Date.now();
    State.log?.('info', '预览已刷新');
  },
  inspect() { this.frame.contentWindow?.postMessage({ type: 'setInspect', value: true }, '*'); },
};

/* ---------- 调试（真实 CDP） ---------- */
const Debug = {
  breakpoints: new Set(), line: null, activeFile: null, target: 'node',
  async start(target) {
    this.target = target || 'node';
    const r = await post('/api/debug/start', { target: this.target, file: State.file || 'src/main.js' });
    if (r.error) return Log.add('err', r.error);
    this.breakpoints.forEach((k) => { const [f, l] = k.split(':'); this._bp(f, +l); });
    this.running = true; Log.add('info', '调试已启动：' + (r.kind || this.target));
    $('#dbgState').textContent = '运行中';
  },
  async _bp(file, line) { await post('/api/debug/breakpoint', { file, line }); },
  toggleBreakpoint(file, line) {
    const k = file + ':' + line;
    if (this.breakpoints.has(k)) { this.breakpoints.delete(k); fetch('/api/debug/breakpoint?file=' + encodeURIComponent(file) + '&line=' + line, { method: 'DELETE' }); }
    else { this.breakpoints.add(k); this._bp(file, line); }
    Editor.render();
  },
  action(a) { return post('/api/debug/' + a, {}); },
  stepOver() { return this.action('stepOver'); },
  stepIn() { return this.action('stepIn'); },
  async evaluate(expr) {
    const r = await post('/api/debug/evaluate', { expression: expr });
    Log.add('info', '› ' + expr + '  =>  ' + (r.result?.description ?? r.error ?? JSON.stringify(r)));
    return r;
  },
  stop() { this.action('stop'); this.line = null; Editor.render(); $('#dbgState').textContent = '未启动'; },
  onPaused(p) {
    this.line = p.line; this.activeFile = p.file || State.file;
    $('#dbgState').textContent = '已暂停'; $('#callstack').innerHTML = (p.callFrames || []).map((f, i) => `<div class="cf ${i ? '' : 'cur'}" data-i="${i}">${esc(f.functionName || '(匿名)')} @ ${esc(f.url || '')}:${f.line}</div>`).join('');
    if (this.activeFile && this.activeFile !== State.file) Editor.open(this.activeFile); else Editor.render();
    this.loadScopes();
  },
  async loadScopes() {
    const d = await api('/api/debug/scopes');
    $('#scopes').innerHTML = (d.scopes || []).map((s) => `<details open><summary>${esc(s.name)}</summary>${(s.object?.properties || []).map((p) => `<div>${esc(p.name)} = ${esc(p.value?.description ?? '')}</div>`).join('')}</details>`).join('');
  },
};

/* ---------- WebSocket ---------- */
function connectWS() {
  const ws = new WebSocket('ws://' + location.host + '/ws');
  ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', payload: { channels: ['debug', 'fs', 'test', 'build', 'log'] } }));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data || '{}');
    if (m.type === 'debug:paused' || m.channel === 'debug' && m.payload?.event === 'paused') Debug.onPaused(m.payload || m);
    else if (m.type?.startsWith('debug:')) Log.add('info', m.type + ' ' + JSON.stringify(m.payload || '').slice(0, 300));
    else if (m.type?.startsWith('test:')) Log.add('info', '[测试] ' + JSON.stringify(m.payload || '').slice(0, 500));
    else if (m.type?.startsWith('fs:')) Tree.load();
  };
  ws.onclose = () => setTimeout(connectWS, 1500);
}

/* ---------- 依赖图 / 分析 / 测试 / 构建 ---------- */
const Graph = {
  async draw() {
    const d = await api('/api/graph'); const cv = $('#graph'); const g = cv.getContext('2d');
    const nodes = d.nodes || [], edges = d.edges || [];
    cv.width = cv.clientWidth; cv.height = cv.clientHeight;
    const R = 26, cx = cv.width / 2, cy = cv.height / 2;
    nodes.forEach((n, i) => { const a = i / nodes.length * Math.PI * 2; n.x = cx + Math.min(cv.width, cv.height) / 3 * Math.cos(a); n.y = cy + Math.min(cv.width, cv.height) / 3 * Math.sin(a); n.c = n.external ? '#f0a' : /\.vue$/.test(n.id || n.path) ? '#42b883' : /\.css|less|scss$/.test(n.id || n.path) ? '#e91e63' : /\.json$/.test(n.id || n.path) ? '#fbc02d' : '#4fc3f7'; });
    const idx = {}; nodes.forEach((n, i) => idx[n.id || n.path] = i);
    g.clearRect(0, 0, cv.width, cv.height); g.strokeStyle = '#888';
    edges.forEach((e) => { const a = nodes[idx[e.from]], b = nodes[idx[e.to]]; if (a && b) { g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); } });
    nodes.forEach((n) => { g.fillStyle = n.c; g.beginPath(); g.arc(n.x, n.y, R * 0.6, 0, 7); g.fill(); g.fillStyle = '#ddd'; g.fillText((n.id || n.path).split('/').pop(), n.x - 20, n.y + 4); });
    cv.onclick = (ev) => { const r = cv.getBoundingClientRect(); const x = ev.clientX - r.left, y = ev.clientY - r.top; const h = nodes.find((n) => Math.hypot(n.x - x, n.y - y) < 20); h && Editor.open(h.id || h.path); };
    $('#graphInfo').textContent = `${nodes.length} 个文件 · ${edges.length} 条依赖` + (d.cycles?.length ? ` · ${d.cycles.length} 个循环依赖` : '');
  },
};
const Analyze = {
  async run() {
    const d = await api('/api/analyze');
    const s = d.summary || d;
    $('#score').innerHTML = `<div class="score s${s.grade || s.level || 'E'}"><b>${s.score ?? '-'}</b><span>${s.grade ?? ''}</span></div>
      <table>${Object.entries(s.breakdown || s.deductions || {}).slice(0, 12).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>
      <h4>重复代码块</h4>${(d.duplicates || []).slice(0, 5).map((x) => `<div class="sug">${esc(x.file || '')} ×${x.count ?? ''}</div>`).join('')}
      <h4>优化建议</h4>${(d.suggestions || []).map((x) => `<div class="sug">💡 ${esc(typeof x === 'string' ? x : x.message || JSON.stringify(x))}</div>`).join('')}`;
  },
};
const Runner = {
  async test() {
    Log.add('info', '开始运行测试…');
    const r = await post('/api/test/run', {});
    Log.add(r.error ? 'err' : 'info', '测试结果：' + JSON.stringify(r).slice(0, 1500));
    const cov = await post('/api/test/coverage', {});
    Log.add('info', '覆盖率：' + JSON.stringify(cov.summary || cov.error || cov).slice(0, 500));
  },
  async build() {
    Log.add('info', '开始构建…');
    const r = await post('/api/build', {});
    Log.add(r.error ? 'err' : 'info', '构建结果：' + JSON.stringify(r).slice(0, 800));
  },
};

const Log = {
  add(kind, msg) {
    const el = document.createElement('div'); el.className = 'log ' + kind; el.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    $('#console').appendChild(el); $('#console').scrollTop = 1e9;
  },
};
State.log = (k, m) => Log.add(k, m);

/* ---------- 启动 ---------- */
document.addEventListener('DOMContentLoaded', () => {
  Preview.init();
  $('#btnOpen')?.addEventListener('click', async () => {
    const p = $('#projPath').value.trim(); if (!p) return;
    const r = await post('/api/projects/open', { root: p });
    r.error ? Log.add('err', r.error) : (Log.add('info', '已打开项目 ' + (r.root || p)), Tree.load(), Analyze.run());
  });
  $('#btnSave').onclick = () => Editor.save();
  document.querySelectorAll('.devbtn').forEach((b) => b.onclick = () => Preview.set(b.dataset.d));
  $('#btnRun').onclick = () => Preview.reload();
  $('#btnInspect').onclick = () => Preview.inspect();
  $('#btnDebug').onclick = () => Debug.start($('#dbgTarget')?.value);
  $('#btnStepOver').onclick = () => Debug.stepOver();
  $('#btnStepIn').onclick = () => Debug.stepIn();
  $('#btnStop').onclick = () => Debug.stop();
  $('#consoleInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { Debug.evaluate(e.target.value); e.target.value = ''; } });
  document.querySelectorAll('.tabbar .tab').forEach((t) => t.onclick = () => {
    document.querySelectorAll('.tabbar .tab').forEach((x) => x.classList.remove('active')); t.classList.add('active');
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + t.dataset.p));
    if (t.dataset.p === 'graph') Graph.draw(); if (t.dataset.p === 'analyze') Analyze.run();
  });
  $('#btnTest').onclick = () => Runner.test();
  $('#btnBuild').onclick = () => Runner.build();
  connectWS();
  api('/api/projects').then((d) => { if (d.root) { Log.add('info', '当前项目：' + d.root); Tree.load(); } });
});
