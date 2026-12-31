/* runpanel.js — 运行面板：检测脚本 / 启停 / 增量日志 / 人话解释 */
(function () {
  'use strict';
  const { esc, st } = CV.util;
  const $ = (id) => document.getElementById(id);

  const S = { seq: 0, running: false, timer: null, lastHintKey: '' };

  function badge(text, kind) {
    const el = $('runState');
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  function fillScripts(info) {
    const sel = $('runScript');
    sel.innerHTML = '';
    const list = (info && info.scripts) || [];
    if (!list.length) {
      const o = document.createElement('option');
      o.textContent = info && info.hasPackage ? '（无 scripts）' : '（无 package.json）';
      o.value = '';
      sel.appendChild(o);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    for (const s of list) {
      const o = document.createElement('option');
      o.value = s.name;
      o.textContent = s.name + (s.likely ? ' ★' : '');
      o.title = s.cmd;
      if (info.suggested && info.suggested.script === s.name) o.selected = true;
      sel.appendChild(o);
    }
    if (info.suggested && info.suggested.port && !$('runPort').value) {
      $('runPort').placeholder = '自动（建议 ' + info.suggested.port + '）';
    }
  }

  function renderWarnings(info) {
    const box = $('runHints');
    const ws = (info && info.warnings) || [];
    box.innerHTML = ws.map((w) => `<div class="hint"><div class="w">${esc(w)}</div></div>`).join('');
  }

  async function refresh() {
    try {
      const info = await CV.api.get('/api/run/can');
      fillScripts(info.info);
      renderWarnings(info.info);
      const s = await CV.api.get('/api/run/status');
      applyStatus(s);
      if (s.running) startPoll();
      return info;
    } catch (e) {
      badge('检测失败', 'err');
      st('运行检测失败：' + e.message, 'err');
      return null;
    }
  }

  function applyStatus(s) {
    S.running = !!s.running;
    if (s.running) badge(`运行中 :${s.port}`, 'run');
    else if (s.exitCode) badge(`已退出 ${s.exitCode}`, 'err');   // 只有真失败才标红
    else badge('未运行');
    $('btnRunStop').disabled = !s.running;
    $('btnRunGo').disabled = !!s.running;
    if (s.url) showUrl(s.url);
    if (s.running && s.script) $('runScript').value = s.script;
  }

  function showUrl(url) {
    const box = $('runUrl');
    box.classList.remove('hidden');
    box.innerHTML = `已就绪：<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`;
  }

  function appendLogs(logs) {
    const pre = $('runLog');
    if (!logs || !logs.length) return;
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 24;
    const html = logs.map((l) => {
      const cls = l.stream === 'err' ? 'err' : l.stream === 'sys' ? 'sys' : '';
      return `<span class="${cls}">${esc(l.text)}</span>`;
    }).join('\n');
    pre.insertAdjacentHTML('beforeend', (pre.textContent ? '\n' : '') + html);
    if (pre.textContent.length > 40000) pre.textContent = pre.textContent.slice(-30000);
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }

  async function poll() {
    try {
      const r = await CV.api.get('/api/run/log?since=' + S.seq);
      appendLogs(r.logs);
      S.seq = r.seq || S.seq;
      const s = await CV.api.get('/api/run/status');
      const wasRunning = S.running;
      applyStatus(s);
      if (!s.running) {
        stopPoll();
        if (wasRunning) {
          const ok = s.exitCode === 0;
          st(ok ? '进程正常结束（code=0）' : `运行进程已退出（code=${s.exitCode}）`, ok ? 'ok' : 'err');
          offerHints();
        }
      }
    } catch (_) { /* 静默重试 */ }
  }

  function startPoll() {
    if (S.timer) return;
    S.timer = setInterval(poll, 1200);
    poll();
  }
  function stopPoll() {
    clearInterval(S.timer);
    S.timer = null;
  }

  /** 退出后用最后日志求一次「人话」，有命中就展示 */
  async function offerHints() {
    const text = $('runLog').textContent.slice(-4000);
    if (!text.trim()) return;
    try {
      const r = await CV.api.post('/api/run/explain', { text, limit: 3 });
      const box = $('runHints');
      const key = (r.matches || []).map((m) => m.id).join(',');
      if (!key || key === S.lastHintKey) return;
      S.lastHintKey = key;
      box.innerHTML = (r.matches || []).map((m) => `
        <div class="hint">
          <div class="t">${esc(m.title)}</div>
          <div class="w">${esc(m.why)}</div>
          <div class="w" style="color:var(--fg)">👉 ${esc(m.do)}</div>
          ${m.snippet ? `<div class="a">${esc(m.snippet)}</div>` : ''}
        </div>`).join('');
    } catch (_) {}
  }

  async function start() {
    const script = $('runScript').value;
    if (!script) return st('没有可运行的脚本', 'err');
    const port = $('runPort').value ? Number($('runPort').value) : undefined;
    $('runLog').textContent = '';
    S.seq = 0;
    badge('启动中…', 'run');
    st('正在启动 ' + script + ' …');
    try {
      const r = await CV.api.post('/api/run/start', { script, port });
      if (!r.ok) throw new Error(r.error || '启动失败');
      if (r.adjusted) appendLogs([{ stream: 'sys', text: `[提示] 端口 ${r.wantPort} 被占用，已用 ${r.port}` }]);
      showUrl(r.url);
      badge(`运行中 :${r.port}`, 'run');
      S.running = true;
      $('btnRunStop').disabled = false;
      $('btnRunGo').disabled = true;
      startPoll();
      st('已启动：' + r.url, 'ok');
    } catch (e) {
      badge('启动失败', 'err');
      st(e.message, 'err');
      appendLogs([{ stream: 'err', text: e.message }]);
      offerHints();
    }
  }

  async function stop() {
    badge('停止中…');
    try {
      await CV.api.post('/api/run/stop', {});
      badge('未运行');
      $('btnRunStop').disabled = true;
      $('btnRunGo').disabled = false;
      stopPoll();
      st('已停止', 'ok');
    } catch (e) {
      st('停止失败：' + e.message, 'err');
    }
  }

  function bind() {
    $('btnRunGo').onclick = start;
    $('btnRunStop').onclick = stop;
    $('btnRun').onclick = () => {
      start();
    };
    CV.on('run:log', (rec) => {
      if (!rec) return;
      if (rec.seq > S.seq) { appendLogs([rec]); S.seq = rec.seq; }
    });
    CV.on('run:start', (p) => { if (p && p.url) showUrl(p.url); });
    CV.on('run:exit', async (p) => {
      try { applyStatus(await CV.api.get('/api/run/status')); } catch (_) { badge('未运行'); }
      $('btnRunStop').disabled = true;
      $('btnRunGo').disabled = false;
      if (p && p.stopped) st('已停止（按请求）', 'ok');
      else if (p && p.code === 0) st('进程正常结束（code=0）', 'ok');
      offerHints();
    });
    CV.on('ws:open', () => { if (S.running) poll(); });
  }

  bind();
  window.RunPanel = { refresh, start, stop, offerHints };
})();
