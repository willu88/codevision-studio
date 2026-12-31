/* planpanel.js — 「只修 3 条」：先看 diff，再点应用，随时可撤销 */
(function () {
  'use strict';
  const { esc, st } = CV.util;
  const $ = (id) => document.getElementById(id);

  let steps = [];
  let history = [];   // 本轮已应用的 {changeId, file, rule}

  function setState(text, kind) {
    const el = $('planState');
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  function diffHtml(step) {
    if (step.kind !== 'patch') return '';
    if (step.fullRewrite) {
      return `<div class="diff"><div class="ln add">+ ${esc(step.after)}</div></div>`;
    }
    const rows = (step.diff || []).map((d) => {
      const cls = d.type === 'add' ? 'add' : d.type === 'del' ? 'del' : 'ctx';
      const sign = d.type === 'add' ? '+' : d.type === 'del' ? '-' : ' ';
      return `<div class="ln ${cls}"><span class="n">${d.n}</span>${sign} ${esc(d.text)}</div>`;
    }).join('');
    return `<div class="diff">${rows}</div>`;
  }

  function render() {
    const box = $('planList');
    if (!steps.length && !history.length) {
      setState('无需修复', 'ok');
      box.innerHTML = '<div class="muted pad">没发现可以确定性修的问题。可疑但不能自动改的，请看「体检」。</div>';
      return;
    }
    setState(steps.length ? `${steps.length} 条待处理` : '已处理', steps.length ? 'warn' : 'ok');

    box.innerHTML = steps.map((s, i) => `
      <div class="step">
        <div class="step-h">
          <span class="sev ${s.severity === 'error' ? 'err' : 'warn'}">${s.severity === 'error' ? '必须' : '建议'}</span>
          <span class="step-t">${esc(s.title)}</span>
        </div>
        <div class="step-w">${esc(s.why)}</div>
        <div class="step-f">${esc(s.file)}${s.line ? ':' + s.line : ''} <span class="rule">${esc(s.rule)}</span></div>
        ${diffHtml(s)}
        <div class="step-acts">
          ${s.kind === 'patch'
            ? `<button class="btn small primary" data-apply="${i}">应用这条</button>`
            : `<button class="btn small primary" data-action="${i}">${esc((s.action && s.action.label) || '处理')}</button>`}
          <button class="btn small" data-open="${i}">看代码</button>
        </div>
      </div>`).join('') + history.map((h) => `
      <div class="step done">
        <div class="step-h"><span class="sev ok">已改</span><span class="step-t">${esc(h.rule)}</span></div>
        <div class="step-f">${esc(h.file)} <span class="rule">${esc(h.changeId)}</span></div>
        <div class="step-acts"><button class="btn small" data-undo="${esc(h.changeId)}">撤销这次改动</button></div>
      </div>`).join('');

    box.querySelectorAll('button[data-apply]').forEach((b) => {
      b.onclick = () => apply(steps[Number(b.dataset.apply)], b);
    });
    box.querySelectorAll('button[data-action]').forEach((b) => {
      b.onclick = () => runAction(steps[Number(b.dataset.action)], b);
    });
    box.querySelectorAll('button[data-open]').forEach((b) => {
      b.onclick = () => {
        const s = steps[Number(b.dataset.open)];
        if (window.Editor) {
          Editor.open(s.file).then(() => { if (s.line) Editor.gotoLine(s.line); });
        }
      };
    });
    box.querySelectorAll('button[data-undo]').forEach((b) => {
      b.onclick = () => undo(b.dataset.undo, b);
    });
  }

  async function apply(step, btn) {
    if (!step) return;
    btn.disabled = true;
    btn.textContent = '应用中…';
    try {
      // 带上界面显示的那一行，服务端据此判断"你看到的 diff 是否已过期"
      const r = await CV.api.post('/api/plan/apply', { id: step.id, before: step.before });
      history.unshift({ changeId: r.changeId, file: r.file, rule: step.rule });
      steps = steps.filter((s) => s.id !== step.id);
      render();
      const err = r.lint && r.lint.error;
      st(`已应用：${step.rule}${err ? '（该文件仍有 ' + err + ' 个错误）' : ''}`, 'ok');
      if (window.HealthPanel) HealthPanel.run();
      if (window.Editor && Editor.S.path === r.file) Editor.open(r.file);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '应用这条';
      st(e.message, 'err');
      // 过期/失效都意味着需要重算
      refresh();
    }
  }

  async function runAction(step, btn) {
    const a = step && step.action;
    if (!a) return;
    btn.disabled = true;
    btn.textContent = '处理中…';
    try {
      const r = await CV.api.post(a.api, a.payload || {});
      if (r.running) { st('已开始安装依赖，看体检面板进度', 'ok'); if (window.HealthPanel) HealthPanel.run(); }
      else if (r.ok) { st(r.message || '已完成', 'ok'); steps = steps.filter((s) => s.id !== step.id); render(); }
      else { st(r.error || '未能完成', 'err'); btn.disabled = false; btn.textContent = a.label; }
    } catch (e) {
      st(e.message, 'err');
      btn.disabled = false;
      btn.textContent = a.label;
    }
  }

  async function undo(changeId, btn) {
    btn.disabled = true;
    btn.textContent = '撤销中…';
    try {
      const r = await CV.api.post('/api/plan/undo', { changeId });
      history = history.filter((h) => h.changeId !== changeId);
      st('已撤销：' + r.file, 'ok');
      render();
      await refresh();
      if (window.Editor && Editor.S.path === r.file) Editor.open(r.file);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '撤销这次改动';
      st(e.message, 'err');
    }
  }

  async function refresh() {
    try {
      const r = await CV.api.get('/api/plan?limit=3');
      steps = r.steps || [];
      render();
      return r;
    } catch (e) {
      $('planList').innerHTML = `<div class="muted pad">${esc(e.message)}</div>`;
      setState('检查失败', 'err');
      return null;
    }
  }

  window.PlanPanel = { refresh, render };
})();
