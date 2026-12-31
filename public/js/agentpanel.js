'use strict';
/* ============================================================
 *  AgentPanel — 「日志 → 模型 → 本地改动」闭环面板
 *  依赖：app2.js（App/WM/toast）、aiclient.js
 *  后端：/api/agent/fix (SSE) · /abort · /journal · /undo · /tools
 * ============================================================ */
const CVS = window.CVS = window.CVS || {};
const AGENT = {
  es: null, running: false, journal: [],
  TOOLS: ['read_file', 'write_file', 'edit_file', 'list_dir', 'search', 'lint', 'run', 'delete_file'],
};

/* 在 AI 窗口中挂载一个「自动修复」标签页；也可单独以 agent 面板打开 */
function agentView(body) {
  body.innerHTML = `<div class="aichat agentview">
    <div class="ai-bar">
      <label title="只让模型读文件、跑检查，不实际改动"><input type="checkbox" class="ag-dry"> 预演(不改文件)</label>
      <label title="把日志证据一起发给模型"><input type="checkbox" class="ag-log" checked> 附带日志</label>
      <button class="ag-stop">停止</button><button class="ag-undo">回滚上次改动</button>
    </div>
    <div class="ai-quick">
      <button data-q="fixlog">🩺 根据日志自动修复</button><button data-q="lint">🧹 检查并修复当前文件</button><button data-q="test">🧪 跑测试并修复</button>
    </div>
    <div class="ag-timeline"></div>
    <div class="ai-input"><textarea rows="2" placeholder="描述要让模型在本地做的事，如：把 index.js 里的 == 改成 ===，改完跑测试"></textarea><button class="ag-send">执行</button></div>
    <details class="ai-cfg"><summary>可用工具（模型可调用，均限制在项目目录内）</summary><div class="cv-hint">${AGENT.TOOLS.join(' / ')}<br>写/删前自动备份到 .cvs/backup；命令仅白名单 npm/node/npx/pnpm/yarn/git/tsc/eslint</div></details>
  </div>`;
  const tl = $('.ag-timeline', body);
  const add = (cls, html) => {
    const d = document.createElement('div'); d.className = 'ai-m ' + cls; d.innerHTML = html;
    tl.appendChild(d); tl.scrollTop = tl.scrollHeight; return d;
  };
  const busy = (on) => { AGENT.running = on; $('.ag-send', body).disabled = !!on; };

  const send = async (task) => {
    if (AGENT.running) return toast('已有任务在执行，可点停止');
    const dry = $('.ag-dry', body).checked;
    const withLog = $('.ag-log', body).checked;
    tl.innerHTML = '';
    const status = add('ai-assistant', '⏳ 连接模型…');
    busy(true);
    try {
      const digest = withLog && window.CVSLog ? window.CVSLog.digest({ limit: 30 }) : null;
      const extra = '项目根目录：' + (window.App?.vfs?.root || '(当前已打开项目)');
      const es = AGENT.es = new EventSource('/api/agent/fix', { withCredentials: false });
      // EventSource 只能 GET：改用 fetch SSE 以 POST 传任务
      es.close(); AGENT.es = null;
      const r = await fetch('/api/agent/fix', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task, digest, extra, dryRun: dry }),
      });
      if (!r.ok || !r.body) throw new Error((await r.text().catch(() => '')).slice(0, 300) || r.status);
      const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      let evt = '';
      while (true) {
        const { done, value } = await rd.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/); buf = lines.pop() || '';
        for (const ln of lines) {
          if (ln.startsWith('event:')) evt = ln.slice(6).trim();
          else if (ln.startsWith('data:')) {
            let d; try { d = JSON.parse(ln.slice(5).trim()); } catch (_) { continue; }
            handle(evt, d, status);
          }
        }
      }
    } catch (e) {
      status.innerHTML = '❌ ' +window.CVS.esc(e.message);
      window.CVSLog?.error('Agent 失败: ' + e.message, { source: 'agent' });
    } finally { busy(false); refreshJournal(); }
  };
  function handle(evt, d, status) {
    if (evt === 'round') status.innerHTML = `🔄 第 ${d.round}/${d.max} 轮`;
    else if (evt === 'text') add('ai-assistant', window.CVS.esc(d.content));
    else if (evt === 'tool') {
      const args = window.CVS.esc(typeof d.args === 'string' ? d.args : JSON.stringify(d.args));
      add('ai-user', `🔧 <b>${window.CVS.esc(d.name)}</b> <span class="cv-hint">${args.slice(0, 240)}</span>`);
    } else if (evt === 'toolresult') {
      const okk = d.ok !== false && !/^error/i.test(d.content || '');
      add('ai-assistant', `<pre class="ag-pre ${okk ? '' : 'ag-err'}">${window.CVS.esc((d.content || '').slice(0, 1500))}</pre>`);
      if (window.CVSLog) (okk ? CVSLog.info : CVSLog.error)(`工具 ${d.name} 完成`, { source: 'agent' });
    } else if (evt === 'done') {
      status.innerHTML = `✅ 完成（${d.rounds} 轮，${(d.journal || []).length} 条改动记录）`;
      if (window.App?.openFile) for (const j of (d.journal || [])) if (j.op === 'edit' || j.op === 'write') window.App.log?.info('本地文件已改动：' + j.path, { source: 'agent' });
    } else if (evt === 'error') add('ai-assistant', '❌ ' + window.CVS.esc(d.message));
    else if (evt === 'abort') status.innerHTML = '⏹ 已停止';
  }
  const refreshJournal = async () => {
    try { const j = await (await fetch('/api/agent/journal')).json(); AGENT.journal = j.journal || []; } catch (_) {}
  };
  $('.ag-send', body).onclick = () => { const t = $('textarea', body); if (t.value.trim()) { send(t.value); t.value = ''; } };
  $('textarea', body).onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('.ag-send', body).click(); } };
  $('.ag-stop', body).onclick = async () => { await fetch('/api/agent/abort', { method: 'POST' }); toast('已请求停止'); };
  $('.ag-undo', body).onclick = async () => {
    const j = AGENT.journal.filter((x) => ['write', 'edit', 'delete'].includes(x.op));
    if (!j.length) return toast('没有可回滚的改动');
    const p = j[j.length - 1].path;
    if (!confirm('回滚最近一次改动：' + p + '？')) return;
    const r = await (await fetch('/api/agent/undo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) })).json();
    toast(r.ok ? '已回滚 ' + p : '回滚失败：' + (r.error || '')); add('ai-assistant', '↩️ 回滚 ' + window.CVS.esc(p) + '：' + (r.ok ? '成功' : '失败'));
    refreshJournal();
  };
  $$('.ai-quick button', body).forEach((b) => {
    b.onclick = () => {
      const q = b.dataset.q;
      const cur = window.App?.files && Object.keys(window.App.files).pop();
      if (q === 'fixlog') send('根据运行时日志与监控证据定位错误根因，读取相关文件确认后做最小化修复，改完复检。');
      else if (q === 'lint') send('对当前文件 ' + (cur || '?') + ' 做静态检查，逐个修复 error 与 warning（优先真实 BUG），改完复检。');
      else if (q === 'test') send('运行项目测试（run: npm test），若失败根据报错日志定位并修复代码，再跑一次测试验证。');
    };
  });
  refreshJournal();
  return { destroy: () => { if (AGENT.es) { AGENT.es.close(); AGENT.es = null; } } };
}
CVS.agentView = agentView;
CVS.AGENT = AGENT;
if (window.registerPanel) registerPanel({ type: 'agent', title: '自动修复', mount: (body) => agentView(body) });
else document.addEventListener('DOMContentLoaded', () => window.registerPanel && registerPanel({ type: 'agent', title: '自动修复', mount: (body) => agentView(body) }));
