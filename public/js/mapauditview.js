'use strict';
/* ============================================================
 *  MapAuditView — ①节点↔源码映射面板  ②AI 代码检查智能体面板
 *  映射：POST /api/cvsmap/scan 扫描 data-cvs-id / @cvs-id，与画布节点对账
 *  审计：POST /api/audit · GET /api/audit/issues · POST /api/audit/baseline
 * ============================================================ */
const CVS = window.CVS = window.CVS || {};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const api = (u, o) => fetch(u, o).then((r) => r.json()).catch((e) => ({ error: e.message }));
const GRP = { leak: ['🩺补漏', '#3fb950'], bug: ['🐞纠错', '#f78166'], sec: ['🛡防黑', '#db61a2'], arch: ['🧱架构', '#58a6ff'] };
const SEV = { error: '❌', warning: '⚠', info: 'ℹ' };

function locHTML(l) {
  const tag = l.tag ? ' <span class="cv-hint">&lt;' + esc(l.tag) + '&gt;</span>' : '';
  return '<a href="#" data-file="' + esc(l.file) + '" data-line="' + l.line + '">' + esc(l.file) + ':' + l.line + '</a>' + tag;
}
function rowHTML(x) {
  const locs = x.linked ? x.locations.map(locHTML).join(' ') : '<span class="ma-warn">未绑定</span> <span class="cv-hint">' + esc(x.suggest) + '</span>';
  return '<div class="ma-row ' + (x.linked ? 'ok' : 'no') + '">' +
    '<div class="ma-id"><b>' + esc(x.id) + '</b> <span class="cv-hint">' + esc(x.type) + (x.label ? ' · ' + esc(x.label) : '') + '</span></div>' +
    '<div class="ma-loc">' + locs + '</div></div>';
}
function bindOpen(root) {
  (root.querySelectorAll ? root.querySelectorAll('a[data-file]') : []).forEach((a) => {
    a.onclick = (e) => { e.preventDefault(); if (window.App && App.openFile) App.openFile(a.dataset.file, Number(a.dataset.line)); };
  });
}

/* ---------------- 节点↔源码映射面板 ---------------- */
function mapView(body) {
  body.innerHTML = '<div class="ma">' +
    '<div class="ma-bar"><button class="ma-scan">🔍 扫描源码映射</button><button class="ma-copy">复制映射表</button>' +
    '<span class="ma-rate cv-hint">未扫描</span></div>' +
    '<div class="ma-hint cv-hint">在画布导出/源码元素上加 <b>data-cvs-id="节点ID"</b> 或注释 <b>// @cvs-id 节点ID</b>，图形改动即可直接定位到代码行，模型不用猜。</div>' +
    '<div class="ma-list"></div></div>';
  const list = body.querySelector('.ma-list'), rate = body.querySelector('.ma-rate');
  let last = null;
  const scan = async () => {
    rate.textContent = '扫描中…';
    let doc = { nodes: [], edges: [] };
    try { if (window.App && App.canvas && App.canvas.doc) doc = JSON.parse(JSON.stringify(App.canvas.doc)); } catch (_) {}
    const r = await api('/api/cvsmap/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ doc }) });
    if (r.error) { rate.textContent = '❌ ' + r.error; return; }
    last = r;
    rate.innerHTML = '绑定率 <b>' + r.rate + '%</b>（' + r.linked + '/' + r.total + '）' + (r.orphanCount ? ' · 孤儿ID ' + r.orphanCount : '');
    const rows = (r.rows || []).map(rowHTML).join('');
    const orph = (r.orphan || []).length ? '<div class="ma-orphan cv-hint">孤儿ID（源码有、画布无）：' + r.orphan.map((o) => esc(o.id) + '@' + o.locations.map((l) => l.file + ':' + l.line).join(',')).join('；') + '</div>' : '';
    list.innerHTML = rows + orph;
    bindOpen(list);
  };
  body.querySelector('.ma-scan').onclick = scan;
  body.querySelector('.ma-copy').onclick = () => {
    if (!last) return;
    navigator.clipboard && navigator.clipboard.writeText(JSON.stringify(last.rows, null, 2));
    if (typeof toast === 'function') toast('映射表已复制');
  };
  scan();
  return { scan: scan };
}

/* ---------------- AI 代码检查智能体面板 ---------------- */
function issueHTML(i, k) {
  const g = GRP[i.group] || ['❓', '#8b949e'];
  const tags = (i.known ? '<span class="cv-hint">基线</span>' : '') + (i.ai ? '<span class="cv-hint">AI</span>' : '');
  return '<div class="au-i ' + i.severity + ' ' + (i.known ? 'known' : '') + ' ' + (i.ai ? 'aif' : '') + '">' +
    '<div class="au-t"><span>' + (SEV[i.severity] || '') + '</span> <a href="#" data-k="' + k + '">' + esc(i.file) + ':' + i.line + '</a>' +
    ' <span class="cv-hint">' + esc(i.rule) + '</span> ' + tags + '</div>' +
    '<div class="au-m">' + esc(i.msg) + '</div><div class="au-s cv-hint">建议：' + esc(i.suggest) + '</div></div>';
}
function auditView(body) {
  body.innerHTML = '<div class="ma">' +
    '<div class="ma-bar"><button class="au-run">▶ 立即审计</button>' +
    '<label><input type="checkbox" class="au-ai" checked> AI复审</label>' +
    '<button class="au-base">📌 接受基线</button><button class="au-fix">🤖 自动修复Error</button>' +
    '<select class="au-flt"><option value="">全部</option><option value="new">仅新增</option><option value="sec">防黑</option><option value="arch">架构</option><option value="leak">补漏</option><option value="bug">纠错</option></select>' +
    '<span class="au-sum cv-hint">尚未审计</span></div>' +
    '<div class="au-cards"></div><div class="au-list"></div></div>';
  const list = body.querySelector('.au-list'), cards = body.querySelector('.au-cards');
  let cur = null;
  const render = () => {
    if (!cur) return;
    const s = cur.summary || {};
    const col = s.health >= 75 ? '#3fb950' : (s.health >= 60 ? '#d29922' : '#f85149');
    body.querySelector('.au-sum').innerHTML = '健康分 <b style="color:' + col + '">' + s.health + '</b> ' + esc(s.grade) +
      ' · ' + s.files + '文件 ' + s.ms + 'ms · E' + s.bySeverity.error + ' W' + s.bySeverity.warning + ' I' + s.bySeverity.info + (s.ai ? ' · AI' + s.ai : '');
    let h = '';
    ['sec', 'arch', 'leak', 'bug'].forEach((g) => { h += '<div class="au-card" style="border-color:' + GRP[g][1] + '"><div>' + GRP[g][0] + '</div><b>' + (s.byGroup[g] || 0) + '</b></div>'; });
    h += '<div class="au-card"><div>🧬重复块</div><b>' + (s.duplicates || 0) + '</b></div>';
    if (cur.trends) h += '<div class="au-card"><div>📈总行数</div><b>' + cur.trends.totalLines + '</b></div><div class="au-card"><div>🏗大文件</div><b>' + cur.trends.godFiles + '</b></div>';
    cards.innerHTML = h;
    const f = body.querySelector('.au-flt').value;
    let arr = cur.issues || [];
    if (f === 'new') arr = arr.filter((i) => !i.known); else if (GRP[f]) arr = arr.filter((i) => i.group === f);
    const w = { error: 0, warning: 1, info: 2 };
    arr = arr.slice().sort((a, b) => w[a.severity] - w[b.severity]).slice(0, 300);
    list.innerHTML = arr.map(issueHTML).join('') || '<div class="cv-hint">🎉 没有匹配的问题</div>';
    list.querySelectorAll('a[data-k]').forEach((a) => {
      a.onclick = (e) => { e.preventDefault(); const i = arr[Number(a.dataset.k)]; if (window.App && App.openFile) App.openFile(i.file, i.line); };
    });
  };
  const run = async () => {
    body.querySelector('.au-sum').textContent = '审计中…';
    cur = await api('/api/audit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ai: body.querySelector('.au-ai').checked }) });
    if (cur.error) { body.querySelector('.au-sum').textContent = '❌ ' + cur.error; return; }
    render();
  };
  body.querySelector('.au-run').onclick = run;
  body.querySelector('.au-flt').onchange = render;
  body.querySelector('.au-base').onclick = async () => {
    const r = await api('/api/audit/baseline', { method: 'POST' });
    if (typeof toast === 'function') toast(r.ok ? '基线已保存，历史债不再刷屏' : '失败');
    run();
  };
  body.querySelector('.au-fix').onclick = () => {
    const errs = (cur && cur.issues || []).filter((i) => i.severity === 'error' && i.group !== 'sec').slice(0, 5);
    if (!errs.length) { if (typeof toast === 'function') toast('没有可自动修复的 Error'); return; }
    const task = '审计智能体发现以下高危问题，请逐个确认后最小化修复，改完对每个文件复检 lint：\n' +
      errs.map((i) => '- ' + i.file + ':' + i.line + ' [' + i.rule + '] ' + i.msg + '｜建议：' + i.suggest).join('\n');
    if (CVS.openAgent) CVS.openAgent(task); else if (typeof toast === 'function') toast('请打开“自动修复”窗口并粘贴任务');
  };
  const h = (m) => { if (m && m.type === 'audit:report') { cur = { summary: m.payload.summary, issues: m.payload.issues, trends: m.payload.trends }; render(); } };
  CVS.onWS(h);
  run();
  return { destroy: () => CVS.offWS(h) };
}
CVS.mapView = mapView; CVS.auditView = auditView;
if (window.registerPanel) {
  registerPanel({ type: 'cvsmap', title: '节点映射', mount: (b) => mapView(b) });
  registerPanel({ type: 'audit', title: '代码检查智能体', mount: (b) => auditView(b) });
}
