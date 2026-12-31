/* healthpanel.js — 体检面板：8 类检查 + 两类安全修复（安装依赖 / 建 .env） */
(function () {
  'use strict';
  const { esc, st } = CV.util;
  const $ = (id) => document.getElementById(id);

  const MK = { ok: '✓', warn: '!', error: '✕' };
  const KIND = { ok: 'ok', warn: 'warn', error: 'err' };
  let fixTimer = null;

  function setState(text, kind) {
    const el = $('healthState');
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  function render(data) {
    const list = $('healthList');
    const checks = (data && data.checks) || [];
    if (!checks.length) { list.innerHTML = '<div class="muted pad">没有可检查项</div>'; return; }
    list.innerHTML = checks.map((c, i) => `
      <div class="check ${c.level}">
        <span class="mk">${MK[c.level] || '·'}</span>
        <span class="bd">
          <div class="ti">${esc(c.title)}</div>
          ${c.detail ? `<div class="de">${esc(c.detail)}</div>` : ''}
          ${c.action ? `<div class="act"><button class="btn small" data-i="${i}">${esc(c.action.label)}</button></div>` : ''}
        </span>
      </div>`).join('');

    list.querySelectorAll('button[data-i]').forEach((btn) => {
      btn.onclick = () => doAction(checks[Number(btn.dataset.i)], btn);
    });

    const s = data.summary || {};
    if (s.error) setState(`${s.error} 个问题`, 'err');
    else if (s.warn) setState(`${s.warn} 个提醒`, 'warn');
    else setState('全部正常', 'ok');
  }

  async function doAction(check, btn) {
    const a = check.action || {};
    if (a.kind === 'cmd') {
      try { await navigator.clipboard.writeText(a.cmd); st('命令已复制，粘贴到终端执行', 'ok'); }
      catch (_) { st('复制失败，请手动抄写：' + a.cmd, 'err'); }
      showFix(`需要你手动执行：\n\n${a.cmd}\n\n复制后粘贴到终端（PowerShell / 终端）回车即可。`);
      return;
    }
    if (a.kind === 'api') {
      if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
      try {
        const r = await CV.api.post(a.api, a.payload || {});
        if (r.running) {
          showFix('开始执行，稍等…');
          pollFix(a.payload && a.payload.id);
        } else if (r.ok) {
          showFix(r.message || '已完成');
          st(r.message || '已修复', 'ok');
          await run();
        } else {
          showFix('未能自动修复：' + (r.error || '未知原因'));
          st(r.error || '未能修复', 'err');
          if (btn) { btn.disabled = false; btn.textContent = a.label; }
        }
      } catch (e) {
        showFix('请求失败：' + e.message);
        st(e.message, 'err');
        if (btn) { btn.disabled = false; btn.textContent = a.label; }
      }
    }
  }

  function showFix(text) {
    const pre = $('fixLog');
    pre.classList.remove('hidden');
    pre.textContent = text;
    pre.scrollTop = pre.scrollHeight;
  }

  function appendFix(line) {
    const pre = $('fixLog');
    pre.classList.remove('hidden');
    pre.textContent += '\n' + line;
    pre.scrollTop = pre.scrollHeight;
  }

  function pollFix(id) {
    clearInterval(fixTimer);
    const target = id || 'install-deps';
    fixTimer = setInterval(async () => {
      try {
        const r = await CV.api.get('/api/health/fix/status?id=' + encodeURIComponent(target));
        const lines = (r.logs || []).map((l) => l.text).join('\n');
        showFix(lines || '（等待输出…）');
        if (!r.running) {
          clearInterval(fixTimer); fixTimer = null;
          appendFix(`\n— 结束（code=${r.code}）`);
          st(r.code === 0 ? '依赖安装完成' : '安装未成功，看日志最后几行', r.code === 0 ? 'ok' : 'err');
          await run();
        }
      } catch (e) {
        clearInterval(fixTimer); fixTimer = null;
        appendFix('\n轮询失败：' + e.message);
      }
    }, 1000);
  }

  async function run() {
    setState('检查中…');
    try {
      const data = await CV.api.get('/api/health');
      render(data);
      st(data.ok ? '体检通过' : '体检发现问题，按提示处理', data.ok ? 'ok' : 'err');
      return data;
    } catch (e) {
      $('healthList').innerHTML = `<div class="muted pad">${esc(e.message)}</div>`;
      setState('检查失败', 'err');
      return null;
    }
  }

  function bind() {
    $('btnHealth').onclick = () => run();
  }

  bind();
  window.HealthPanel = { run };
})();
