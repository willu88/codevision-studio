/* rewrite.js — AI 改写面板：先生成提案（不写盘）→ 看 diff → 点「确认执行」才落盘 → 可撤销 */
(function () {
  'use strict';
  const { esc, st } = CV.util;
  const $ = (id) => document.getElementById(id);

  let cur = null;        // 当前提案（只在内存里）
  let busy = false;

  function setState(text, kind) {
    const el = $('rwState');
    if (!el) return;
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  function useCurrentFile() {
    if (window.Editor && Editor.S && Editor.S.path) {
      $('rwFile').value = Editor.S.path;
      st('已填入当前文件：' + Editor.S.path, 'ok');
    } else {
      st('先从左边的文件树打开一个文件，或直接手填相对路径（如 server/index.js）', 'err');
    }
  }

  function renderConfig(c) {
    const el = $('rwCfg');
    if (!el) return;
    if (!c || !c.ready) {
      el.innerHTML = c && c.localDetected
        ? '检测到本机模型在跑 —— 设 <code>CVS_AI_LINE=local</code>（或 <code>CVS_AI_PROVIDER=ollama</code>）即可用；也可放 <code>cvs.ai.json</code>'
        : '未配置模型 —— 本机 <b>Ollama</b> 免密钥：设 <code>CVS_AI_PROVIDER=ollama</code>；或放 <code>cvs.ai.json</code>；或走本地网关 <code>CVS_AI_LINE=tangyuan</code>';
      setState(c && c.localDetected ? '本机模型待选线' : '未配置模型', 'warn');
    } else {
      el.textContent = `${c.provider || ''} ${c.model || ''} ${c.line && c.line !== 'none' ? '· ' + c.line : ''}`.trim();
      setState('需你确认才写', 'ok');
    }
  }

  async function loadConfig() {
    try { renderConfig(await CV.api.get('/api/rewrite/config')); } catch (_) { renderConfig(null); }
  }

  function diffHtml(rows) {
    return `<div class="diff big">${(rows || []).map((d) => {
      const cls = d.type === 'add' ? 'add' : d.type === 'del' ? 'del' : 'ctx';
      const sign = d.type === 'add' ? '+' : d.type === 'del' ? '-' : ' ';
      return `<div class="ln ${cls}"><span class="n">${d.n}</span>${sign} ${esc(d.text)}</div>`;
    }).join('')}</div>`;
  }

  function renderProposal(p) {
    cur = p;
    const box = $('rwBox');
    box.classList.remove('hidden');
    box.innerHTML = `
      <div class="rw-h">
        <b>提案已生成（还没有写盘）</b>
        <span class="badge warn">待确认</span>
      </div>
      <div class="step-f">${esc(p.file)} · +${p.stats.added} / -${p.stats.removed} 行 · 第 ${p.stats.startLine} 行起${p.truncated ? ' · diff 已截断' : ''}</div>
      ${diffHtml(p.diff)}
      <div class="rw-acts">
        <button id="rwApply" class="btn small primary">确认执行（写入并留撤销点）</button>
        <button id="rwDrop" class="btn small">放弃</button>
      </div>
      <div class="muted small">写入前会再校验一次「文件是否还是你看到的那份」，写入后会自动 lint；错误变多会立刻回滚。</div>`;
    $('rwApply').onclick = applyProposal;
    $('rwDrop').onclick = () => { cur = null; box.classList.add('hidden'); setState('已放弃提案', 'warn'); };
    setState('待确认', 'warn');
  }

  function renderError(r) {
    const box = $('rwBox');
    box.classList.remove('hidden');
    const lines = [`<div class="rw-h"><b>没生成提案</b><span class="badge err">${esc(r.code || 'ERROR')}</span></div>`,
      `<div class="step-w">${esc(r.error || '未知错误')}</div>`];
    if (r.detail) lines.push(`<pre class="log">${esc(r.detail)}</pre>`);
    if (r.howto) {
      const ex = r.howto.example ? JSON.stringify(r.howto.example, null, 2) : '';
      lines.push(`<div class="step-f">放到项目根目录的 ${esc(r.howto.file)}：</div><pre class="log">${esc(ex)}</pre>`);
      if (r.howto.env) lines.push(`<div class="step-f">或设环境变量：</div><pre class="log">${esc(r.howto.env.join('\n'))}</pre>`);
    }
    box.innerHTML = lines.join('');
    setState('未生成', 'err');
  }

  async function generate() {
    if (busy) return;
    const file = $('rwFile').value.trim();
    const goal = $('rwGoal').value.trim();
    if (!file) { st('先填要改的文件（点「用当前文件」）', 'err'); return; }
    if (!goal) { st('写一句想让它做什么，越具体越好', 'err'); $('rwGoal').focus(); return; }
    const btn = $('rwGen');
    busy = true; btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '模型思考中…';
    setState('生成中', 'run');
    st('模型生成中，长文件可能要 30 秒以上…');
    try {
      const r = await CV.api.post('/api/rewrite/propose', { file, goal }, { timeout: 200000 });
      renderProposal(r.proposal);
      st('提案已生成，确认后才写盘', 'ok');
    } catch (e) {
      if (e.data && (e.data.code || e.data.error)) renderError(e.data);
      else renderError({ error: e.message });
      st(e.message, 'err');
    } finally {
      busy = false; btn.disabled = false; btn.textContent = old;
    }
  }

  async function applyProposal() {
    if (!cur) return;
    const btn = $('rwApply');
    btn.disabled = true;
    btn.textContent = '写入中…';
    try {
      const r = await CV.api.post('/api/rewrite/apply', { proposalId: cur.id, confirm: true, beforeSha: cur.beforeSha });
      const box = $('rwBox');
      box.innerHTML = `
        <div class="rw-h"><b>已写入</b><span class="badge ok">完成</span></div>
        <div class="step-f">${esc(r.file)} <span class="rule">${esc(r.changeId)}</span></div>
        <div class="rw-acts"><button id="rwUndo" class="btn small">撤销这次改动</button>
          <button class="btn small" data-open="${esc(r.file)}">看代码</button></div>`;
      $('rwUndo').onclick = async () => {
        const u = await CV.api.post('/api/plan/undo', { changeId: r.changeId });
        st('已撤销：' + u.file, 'ok');
        box.innerHTML = '<div class="muted small pad">已还原到 AI 改写之前。</div>';
        if (window.Editor && Editor.S.path === r.file) Editor.open(r.file);
        if (window.HealthPanel) HealthPanel.run();
        if (window.PlanPanel) PlanPanel.refresh();
      };
      box.querySelectorAll('button[data-open]').forEach((b) => {
        b.onclick = () => Editor.open(b.dataset.open);
      });
      setState('已写入', 'ok');
      st('AI 改动已写入（可撤销）', 'ok');
      if (window.HealthPanel) HealthPanel.run();
      if (window.PlanPanel) PlanPanel.refresh();
      if (window.Editor && Editor.S.path === r.file) Editor.open(r.file);
      cur = null;
    } catch (e) {
      if (e.data) renderError(e.data); else renderError({ error: e.message });
      st(e.message, 'err');
    }
  }

  function bind() {
    $('rwUseCur').onclick = useCurrentFile;
    $('rwGen').onclick = generate;
    $('rwGoal').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); generate(); }
    });
  }

  bind();
  loadConfig();
  window.RewritePanel = { generate, loadConfig, useCurrentFile };
})();
