/* mcp.js — 「接入其他 AI」面板：把本工具的能力以 MCP 交出去，别的智能体就能看懂/修/验这台机器上的项目
 *
 * 为什么放在界面上而不是写进文档：初学者不会去读 README 里的 JSON；
 * 这里直接给出可复制的配置，点了就进剪贴板，粘到客户端里就能用。
 *
 * S4-7：按汤元源码核对后，「算力线路」不再把 5053 当成万能口——
 *   汤元 = 5000 入口（OpenAI 兼容 / 编排链 / 信箱）+ 5053 角色网关（只有 /health /status），两个端口分开显示。
 */
(function () {
  'use strict';
  const { esc, st } = CV.util;
  const $ = (id) => document.getElementById(id);

  let info = null;

  function setState(text, kind) {
    const el = $('mcpState');
    if (!el) return;
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  async function copy(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      st(okMsg || '已复制到剪贴板', 'ok');
    } catch (_) {
      // 剪贴板被浏览器禁用时退化为"选中文本让用户自己 Ctrl+C"
      const box = $('mcpBox');
      if (box) {
        const r = document.createRange();
        r.selectNodeContents(box);
        const sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(r); }
      }
      st('浏览器不允许自动复制，已帮你选中文本，按 Ctrl+C 即可', 'warn');
    }
  }

  function snippetText() {
    if (!info) return '';
    const s = (info.snippets && info.snippets.stdio && info.snippets.stdio.mcpServers) || {};
    return JSON.stringify({ mcpServers: s }, null, 2);
  }

  /* 一段能直接粘给任何 AI 对话框的话：命令、地址、项目根、红线都在里面，
     对方不需要先去读文档才知道怎么接。 */
  function promptText() {
    if (!info) return '';
    const cfg = (info.snippets && info.snippets.stdio && info.snippets.stdio.mcpServers && info.snippets.stdio.mcpServers.codevision) || {};
    const argLine = (cfg.args || []).join(' ');
    const root = info.root || '';
    const lines = [
      '我在用本地开发工具 CodeVision Studio（这台机器上已装好，应用窗口开着）。请按 MCP 接入它，两种接法挑一种：',
      'A) stdio：启动命令 ' + (cfg.command || '') + ' ' + argLine,
      'B) HTTP：POST ' + info.http.url + '（JSON-RPC 2.0，单条即可，无需 SSE）',
      root ? '当前项目根：' + root + '（已打开，不必再调 cvs_open）' : '还没有打开项目：先调 cvs_open，参数 {"path":"D:\\你的项目"}，然后再开工。',
      '开工顺序：cvs_status → cvs_health。要改代码先 cvs_plan 或 cvs_rewrite 看 diff，等我确认后再 cvs_apply（confirm:true）；可用 cvs_undo 撤销。',
      '红线：不要跳过 diff 写盘，不要换项目根，工具清单自己 tools/list 取（共 ' + info.tools.length + ' 个），不要凭记忆编工具名。',
    ];
    return lines.join('\n');
  }

  /* 应用的服务端口是随机分配的、只在本机回环上，界面上不打出来（产品形态要求：
     它看起来该是一个桌面应用，而不是"某个网址"）。复制按钮里给的是真实地址。 */
  const maskPort = (s) => String(s || '').replace(/(127\.0\.0\.1|127\.0\.0\.27|localhost):\d{2,5}/g, '$1:•••••');

  function render() {
    if (!info) return;
    setState('已就绪 · ' + info.tools.length + ' 个工具', 'ok');
    const http = info.http.url;
    const names = info.tools.map((t) => `<code>${esc(t.name)}</code>`).join(' ');
    $('mcpBox').innerHTML = `
      <div class="muted small">接法一 · stdio（客户端自己拉起后台，最常见）：把它给 Claude Desktop / Cursor / Cline / 元宝 / 千问</div>
      <pre class="code">${esc(snippetText())}</pre>
      <div class="muted small pad-top">接法二 · HTTP（客户端只支持远程 MCP，或你想用 curl/fetch 直接打；端口由应用随机分配，不对外显示）</div>
      <div class="mono sel">${esc(maskPort(http))}</div>
      <div class="muted small pad-top">当前项目根：<span class="mono">${esc(info.root || '（还没打开，智能体需先调 cvs_open）')}</span></div>
      <div class="muted small pad-top">先自检一句（命令行跑，能列工具就通了）：</div>
      <pre class="code">${esc(maskPort(info.guide.quickCheck))}</pre>
      <div class="muted small pad-top">可用工具 ${info.tools.length} 个：${names}</div>
      <div class="muted small pad-top">红线：${esc(info.guide.rule)}</div>`;
  }

  /* 在应用里当场打一次 tools/list：通了说明这条链路真能用，不通会给出原因 */
  async function selfTest() {
    const box = $('mcpTestOut');
    if (box) { box.classList.remove('hidden'); box.innerHTML = '<div class="muted small pad">正在打 tools/list …</div>'; }
    try {
      const r = await CV.api.post('/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { timeout: 15000 });
      const list = (r && r.result && r.result.tools) || [];
      const names = list.map((t) => t.name).join(' ');
      if (box) {
        box.innerHTML = `<div class="small"><b class="st-ok">链路通</b>：tools/list 返回 ${list.length} 个工具</div>`
          + `<div class="muted small pad-top mono">${esc(names)}</div>`;
      }
      st('链路通：' + list.length + ' 个工具', 'ok');
    } catch (e) {
      if (box) box.innerHTML = `<div class="small st-bad">链路不通：${esc(e.message)}</div>`;
      st('链路不通', 'err');
    }
  }

  /* ---------------- 唤醒智能体：把一句话指令送到那个客户端的输入框 ----------------
   * 真正的"启动/举窗口/粘剪贴板"是外壳（Win32）做的，这里只管发起和看结果；
   * 目标列表来自 %LOCALAPPDATA%\CodeVision\agent.json，不写死任何品牌。 */
  let wakeTimer = null;

  function wakeOut(html) {
    const el = $('wakeOut');
    if (!el) return;
    el.classList.remove('hidden');
    el.innerHTML = html;
  }

  async function loadTargets() {
    const box = $('wakeList');
    if (!box) return;
    try {
      const d = await CV.api.get('/api/agent/targets');
      if (!d.configured || !(d.targets || []).length) {
        box.innerHTML = '<div class="muted small pad">还没配置可唤起的智能体。点下面「生成 agent.json 模板」，把 exe 换成你要唤起的那支程序，保存后再刷新。</div>'
          + '<div class="row"><button id="wakeTpl" class="btn small primary">生成 agent.json 模板</button>'
          + '<button id="wakePath" class="btn small">复制配置文件路径</button></div>';
        const bt = $('wakeTpl');
        if (bt) bt.addEventListener('click', async () => {
          try {
            const r = await CV.api.post('/api/agent/targets/template', {});
            st(r.existed ? '文件已存在，未覆盖' : '模板已生成，请改 exe 路径', r.existed ? 'warn' : 'ok');
            loadTargets();
          } catch (e) { st('生成失败：' + e.message, 'err'); }
        });
        const bp = $('wakePath');
        if (bp) bp.addEventListener('click', () => copy(d.file || '', '已复制 agent.json 路径'));
        return;
      }
      box.innerHTML = (d.targets || []).map((t) => {
        const bad = !t.exists;
        return `<div class="line${bad ? ' dim' : ''}"><span class="nm">${esc(t.name)}</span>`
          + `<span class="muted small">${bad ? '程序不存在' : (t.paste ? '粘贴指令（不发送）' : '只举到前台')}</span>`
          + `<div class="row"><button class="btn small primary" data-wake="${esc(t.name)}" ${bad ? 'disabled' : ''}>唤醒</button></div></div>`;
      }).join('');
      box.querySelectorAll('[data-wake]').forEach((b) => {
        b.addEventListener('click', () => wake(b.getAttribute('data-wake')));
      });
    } catch (e) {
      box.innerHTML = `<div class="muted small pad">读取失败：${esc(e.message)}</div>`;
    }
  }

  async function wake(name) {
    if (wakeTimer) { clearInterval(wakeTimer); wakeTimer = null; }
    wakeOut(`<div class="muted small pad">正在唤起「${esc(name)}」…</div>`);
    try {
      const r = await CV.api.post('/api/agent/wake', { target: name }, { timeout: 15000 });
      const id = r.id;
      let n = 0;
      wakeTimer = setInterval(async () => {
        n += 1;
        try {
          const s = await CV.api.get('/api/agent/wake/result?id=' + encodeURIComponent(id));
          if (!s.pending && s.result) {
            clearInterval(wakeTimer); wakeTimer = null;
            const ok = s.result.ok;
            wakeOut(`<div class="small ${ok ? '' : 'st-bad'}"><b class="${ok ? 'st-ok' : ''}">${ok ? '已唤醒' : '没成功'}</b>：${esc(s.result.why || '')}</div>`);
            st(ok ? '已唤醒 ' + name : '唤醒失败：' + (s.result.why || ''), ok ? 'ok' : 'warn');
          } else if (n > 12) {
            clearInterval(wakeTimer); wakeTimer = null;
            wakeOut('<div class="small st-bad">外壳没回应（超过 12 秒）：确认应用窗口还开着</div>');
          }
        } catch (_) { /* 继续轮询 */ }
      }, 900);
    } catch (e) {
      wakeOut(`<div class="small st-bad">发起失败：${esc(e.message)}</div>`);
    }
  }

  async function load() {
    try {
      info = await CV.api.get('/api/mcp/info');
      render();
    } catch (e) {
      setState('未就绪', 'warn');
      $('mcpBox').innerHTML = `<div class="muted small pad">读取失败：${esc(e.message)}</div>`;
    }
  }

  /* ---------------- 算力线路：本机 / 本地网关 / 云端预留 ---------------- */
  let linesData = null;

  function badge(ok, onText, offText) {
    return ok ? `<span class="st st-ok">${esc(onText)}</span>` : `<span class="st st-bad">${esc(offText)}</span>`;
  }

  function lineRow(l) {
    const on = linesData && linesData.active === l.id ? ' on' : '';
    const addr = l.base || '（未配置）';
    // 汤元是两个端口：入口（能不能出结果）与角色网关（三个角色在不在岗）分开报，避免又混成一个"通/不通"
    const stHtml = l.id === 'tangyuan'
      ? `${badge(l.hubUp, '入口通', '入口不通')} ${badge(l.gatewayUp, '角色在', '角色未起')}`
      : (l.id === 'cloud'
        ? (!l.configured ? '<span class="st st-off">预留位</span>' : badge(l.reachable, '通', '不通'))
        : badge(l.reachable, '通', '不通'));
    const extra = l.id === 'tangyuan' && l.gateway && l.gateway !== l.base
      ? `<span class="addr dim" title="${esc(l.gateway)}">· 角色 ${esc(l.gateway.replace(/^https?:\/\//, ''))}</span>` : '';
    return `<div class="line${on}"><span class="nm">${esc(l.label)}</span>`
      + `<span class="addr" title="${esc(addr)}">${esc(addr)}${l.model ? ' · ' + esc(l.model) : ''}</span>${extra}${stHtml}</div>`;
  }

  async function loadLines() {
    try {
      linesData = await CV.api.get('/api/integrations/lines', { timeout: 20000 });
      const list = (linesData.lines || []).map(lineRow).join('');
      $('lineList').innerHTML = list || '<div class="muted small pad">没有可用的线路</div>';
    } catch (e) {
      $('lineList').innerHTML = `<div class="muted small pad">探测失败：${esc(e.message)}</div>`;
    }
  }

  function out(html) {
    const el = $('lineOut');
    if (!el) return;
    el.classList.remove('hidden');
    el.innerHTML = html;
  }

  /* 汤元：查真实接入面（入口 / 编排链 / 信箱），不再假装"注册成功" */
  async function testTangyuan() {
    const btn = $('lineTyOn');
    btn.disabled = true;
    out('<div class="muted small pad">正在问汤元：入口通不通、三个角色在不在岗…</div>');
    try {
      const r = await CV.api.get('/api/integrations/tangyuan', { timeout: 20000 });
      const faces = (r.faces || []).map((f) => `<div class="small">${esc(f.name)} — <span class="mono">${esc(f.url)}</span>`
        + `<span class="muted">（${esc(f.use)}${f.needKey ? '，需 Key' : ''}）</span></div>`).join('');
      let roleLine = '';
      if (r.roles) {
        roleLine = Object.entries(r.roles).map(([k, v]) =>
          `${esc(k)}: ${esc(v.status || '?')}${v.model ? ' · ' + esc(v.model) : ''}${v.handled ? ' · 已处理' + v.handled : ''}`
        ).join(' ｜ ');
      } else {
        roleLine = '5053 角色网关没起（三个角色不在岗）：只走入口也能出结果；要用策划/复核/执行就起 gateway_5053.py';
      }
      const head = r.hubUp
        ? `<b class="st-ok">汤元入口通了</b>（${esc(r.hub)}，API ${esc(r.version || 'V8')}${r.hasKey ? '，Key 已就绪' : '，未找到 Key'}）`
        : `<b class="st-bad">汤元入口不通</b>：先把汤元后端起来（python web_ui_v6.py，端口 5000）`;
      out(`<div class="small">${head}</div>`
        + `<div class="muted small">角色网关：${esc(r.gateway)} · ${r.gatewayUp ? '在线' : '未起'}</div>`
        + `<div class="small pad-top">${roleLine}</div>`
        + '<div class="muted small pad-top">三个接入面（各用其长）：</div>' + faces
        + '<div class="muted small pad-top">启动命令：</div>'
        + '<pre class="code">python D:\\tangyuan\\web_ui_v6.py\npython D:\\tangyuan\\ruflo_gateway\\gateway_5053.py</pre>'
        + '<div class="row"><button id="lineTyChat" class="btn small primary">试一句（入口）</button>'
        + '<button id="lineTyChain" class="btn small">跑一次三段链（约 1–3 分钟）</button></div>'
        + '<div id="lineTyResult" class="pad-top"></div>');
      const bc = $('lineTyChat');
      if (bc) bc.addEventListener('click', () => tryTangyuanChat());
      const bch = $('lineTyChain');
      if (bch) bch.addEventListener('click', () => runTangyuanChain());
      st(r.hubUp ? '汤元入口可用' + (r.gatewayUp ? '，三个角色在岗' : '，角色网关未起') : '汤元入口不通：先起 5000', r.hubUp ? 'ok' : 'warn');
      await loadLines();
    } catch (e) {
      out(`<div class="small st-bad">检查失败：${esc(e.message)}</div>`);
    } finally {
      btn.disabled = false;
    }
  }

  async function tryTangyuanChat() {
    const box = $('lineTyResult');
    if (box) box.innerHTML = '<div class="muted small">正在问汤元入口（首次可能要 10s 以上）…</div>';
    try {
      const r = await CV.api.post('/api/integrations/tangyuan/chat', { messages: [{ role: 'user', content: '只回一个词：通' }] }, { timeout: 130000 });
      if (box) {
        box.innerHTML = r.ok
          ? `<div class="small"><b class="st-ok">入口能出结果</b>：模型 ${esc(r.model || '')} · ${r.ms}ms · 回「${esc(r.text)}」</div>`
          : `<div class="small st-bad">入口报错：${esc(r.error || r.code || '')}</div>`;
      }
    } catch (e) {
      if (box) box.innerHTML = `<div class="small st-bad">失败：${esc(e.message)}</div>`;
    }
  }

  async function runTangyuanChain() {
    const box = $('lineTyResult');
    if (box) box.innerHTML = '<div class="muted small">正在跑策划→复核→执行（本机小模型串行，慢，别关页面）…</div>';
    try {
      const r = await CV.api.post('/api/integrations/tangyuan/chain',
        { question: '把「给这个项目加一个健康检查接口」拆成三步可执行方案', timeoutMs: 300000 }, { timeout: 310000 });
      if (!box) return;
      if (!r.ok) { box.innerHTML = `<div class="small st-bad">三段链失败：${esc(r.error || r.code || '')}</div>`; return; }
      const src = Object.entries(r.sources || {}).map(([k, v]) => `${k}=${v}`).join(' / ');
      box.innerHTML = `<div class="small"><b class="st-ok">三段链完成</b> · ${r.ms}ms · ${esc(src)}</div>`
        + `<div class="muted small pad-top">策划</div><pre class="log">${esc((r.plan || '').slice(0, 1200))}</pre>`
        + `<div class="muted small pad-top">复核</div><pre class="log">${esc((r.review || '').slice(0, 600))}</pre>`
        + `<div class="muted small pad-top">执行</div><pre class="log">${esc((r.execution || '').slice(0, 1600))}</pre>`;
    } catch (e) {
      if (box) box.innerHTML = `<div class="small st-bad">失败：${esc(e.message)}</div>`;
    }
  }

  async function testCloud() {
    const btn = $('lineCloudTest');
    btn.disabled = true;
    out('<div class="muted small pad">正在检查云端预留位…</div>');
    try {
      const s = await CV.api.get('/api/integrations/cloud');
      if (!s.configured) {
        out(`<div class="small"><b>云端接口是预留位</b>：未配置，本进程不会发出任何请求。</div>`
          + '<div class="muted small pad-top">两种启用方式（二者其一）：</div>'
          + `<pre class="code">${esc((s.envHowto || []).join('\n'))}</pre>`
          + `<div class="muted small pad-top">或放一份 cvs.cloud.json：</div>`
          + `<pre class="code">${esc(JSON.stringify(s.template, null, 2))}</pre>`
          + `<div class="row"><button id="lineCopyCloud" class="btn small">复制模板</button></div>`);
        const b = $('lineCopyCloud');
        if (b) b.addEventListener('click', () => copy(JSON.stringify(s.template, null, 2), '已复制 cvs.cloud.json 模板'));
        st('云端为预留位：未配置，未发请求', 'warn');
        return;
      }
      const r = await CV.api.post('/api/integrations/cloud/test', {}, { timeout: 40000 });
      out(r.ok
        ? `<div class="small"><b class="st-ok">云端连通</b>（经 ${esc(r.via)}，${r.ms}ms）</div>`
        : `<div class="small"><b class="st-bad">云端不通</b>：${esc(r.error || r.code || '')}</div>`);
      st(r.ok ? '云端线路可用' : '云端线路不通', r.ok ? 'ok' : 'err');
    } catch (e) {
      out(`<div class="small st-bad">检查失败：${esc(e.message)}</div>`);
    } finally {
      btn.disabled = false;
    }
  }

  function bind() {
    const btnCopy = $('mcpCopy');
    if (btnCopy) btnCopy.addEventListener('click', () => copy(snippetText(), '已复制 MCP 客户端配置，粘到客户端的 mcpServers 里即可'));
    const btnPrompt = $('mcpPrompt');
    if (btnPrompt) btnPrompt.addEventListener('click', () => copy(promptText(), '已复制一句话指令：粘给任何 AI 对话框，它就知道怎么接进来'));
    const btnTest = $('mcpTest');
    if (btnTest) btnTest.addEventListener('click', selfTest);
    const btnCurl = $('mcpCurl');
    if (btnCurl) btnCurl.addEventListener('click', () => copy(info ? info.guide.quickCheck : '', '已复制自检命令'));
    const btnReload = $('mcpReload');
    if (btnReload) btnReload.addEventListener('click', () => { load(); loadLines(); loadTargets(); });
    const b1 = $('lineProbe');
    if (b1) b1.addEventListener('click', loadLines);
    const b2 = $('lineTyOn');
    if (b2) b2.addEventListener('click', testTangyuan);
    const b3 = $('lineCloudTest');
    if (b3) b3.addEventListener('click', testCloud);
  }

  // 项目切换后 root 会变，配置里的 CVS_ROOT 要跟着变 —— 由 shell 在打开项目后调 McpPanel.load()
  window.McpPanel = { load: async () => { await load(); await loadLines(); await loadTargets(); }, loadLines, loadTargets };
  document.addEventListener('DOMContentLoaded', () => { bind(); load(); loadLines(); loadTargets(); });
  if (document.readyState !== 'loading') { bind(); load(); loadLines(); loadTargets(); }
})();
