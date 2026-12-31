/* devtools.js — S5：编译打包（APP/APK/EXE）+ 旧版重工具（代码地图 / 测试 / 审计）+ 汤元保活显示
 *
 * 为什么放在同一块：初学者只关心"我这东西怎么变成能装/能双击的"，顺带能看一眼代码结构、
 * 跑一下测试、查一下明显问题就够了。这里不放任何会悄悄改代码的操作。
 */
(function () {
  'use strict';
  const { esc, st } = CV.util;
  const $ = (id) => document.getElementById(id);

  /* ---------------- 编译打包 ---------------- */
  let presets = null;
  let logTimer = null;
  let sinceSeq = 0;

  function setCp(text, kind) {
    const el = $('cpState');
    if (!el) return;
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  function fillPresets(list, detected, tc) {
    const sel = $('cpPreset');
    sel.innerHTML = list.map((p) => `<option value="${esc(p.id)}"${p.ready ? '' : ' data-x="1"'}>${esc(p.name)}${p.ready ? '' : '（环境不足）'}</option>`).join('');
    const d = detected || {};
    const sig = (d.signals || []).slice(0, 4).join(' · ');
    const env = tc
      ? `<div class="small">工具链：JDK <b>${tc.javaHome ? esc(tc.javaHome) : '缺'}</b>`
        + ` · SDK <b>${tc.androidSdk ? esc(tc.androidSdk) : '缺'}</b>`
        + (tc.platforms && tc.platforms.length ? ' · ' + esc(tc.platforms.join('/')) : '')
        + ` · adb <b>${tc.adb ? '有' : '缺'}</b></div>`
      : '';
    $('cpHint').innerHTML = `<div>项目类型：<b>${esc(d.kind || '未识别')}</b>${sig ? ' · ' + esc(sig) : ''}</div>`
      + env
      + ((d.notes && d.notes.length) ? `<div class="st-bad small">${esc(d.notes.join('；'))}</div>` : '')
      + (((tc && tc.notes) || []).length ? `<div class="st-bad small">${esc(tc.notes.join('；'))}</div>` : '');
  }

  function renderPresetHint() {
    if (!presets) return;
    const id = $('cpPreset').value;
    const p = (presets.presets || []).find((x) => x.id === id);
    if (!p) return;
    $('cpHint').innerHTML = `<div><b>${esc(p.name)}</b> · 预计 ${esc(p.minutes || '-')}</div>`
      + `<div class="mono small">${esc(p.cmd.join(' '))}</div>`
      + (p.out ? `<div class="small">产物：<span class="mono">${esc(p.out)}</span></div>` : '')
      + (p.need ? `<div class="st-bad small">${esc(p.need)}</div>` : '<div class="small st-ok">环境就绪，可以点开始构建</div>');
  }

  async function scan() {
    setCp('检测中', 'warn');
    try {
      presets = await CV.api.get('/api/compile/presets', { timeout: 20000 });
      fillPresets(presets.presets || [], presets.detected, presets.toolchain);
      renderPresetHint();
      renderArtifacts(presets.artifacts || []);
      renderDiag(presets.status && presets.status.diagnosis);
      setCp(presets.status && presets.status.running ? '构建中' : '已检测', 'ok');
      if (presets.status && presets.status.running) startPolling();
    } catch (e) {
      setCp('检测失败', 'err');
      $('cpHint').innerHTML = `<div class="st-bad small">${esc(e.message)}</div>`;
    }
  }

  function renderArtifacts(list) {
    const box = $('cpArts');
    if (!box) return;
    if (!list || !list.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.innerHTML = '<div class="muted small">已有产物（点路径可复制）：</div>'
      + list.slice(0, 8).map((a) => `<div class="mono small sel" title="点击复制">${esc(a.path)} · ${Math.round(a.bytes / 1024)}KB</div>`).join('');
  }

  async function runBuild() {
    const id = $('cpPreset').value;
    if (!id) return;
    sinceSeq = 0;
    $('cpLog').classList.remove('hidden');
    $('cpLog').textContent = '';
    renderDiag(null);
    setCp('构建中', 'warn');
    try {
      const r = await CV.api.post('/api/compile/run', { id }, { timeout: 20000 });
      if (!r.ok) {
        // 制度：真机测试包必须先由人确认"包里带哪些监控端口 / 诊断日志 / 端口 API"。
        // 这里不偷偷补一张通行证，而是把人送到出包台去签字。
        if (r.code === 'GATE_REQUIRED' || r.code === 'GATE_EXPIRED') {
          setCp('先确认包里有什么', 'warn');
          $('cpLog').textContent = (r.error || '') + '\n\n'
            + '这个包要装到真机上跑，先得弄清它里面带哪些监控端口、诊断日志、端口 API。\n'
            + '已为你打开「出包台」：看完清单点「同意，继续」，通行证 30 分钟有效。';
          openPack();
          return;
        }
        setCp('没开始', 'err');
        $('cpLog').textContent = '没能开始：' + (r.error || r.code || '');
        return;
      }
      st('开始构建：' + (r.name || id), 'ok');
      startPolling();
    } catch (e) {
      setCp('失败', 'err');
      $('cpLog').textContent = '请求失败：' + e.message;
    }
  }

  /* 失败归因：一句话结论 + 两条怎么办。认不出来就老实说认不出来 */
  function renderDiag(d) {
    const box = $('cpDiag');
    if (!box) return;
    if (!d || d.ok) { box.className = 'hidden'; box.innerHTML = ''; return; }
    box.className = 'rwbox';
    box.innerHTML = `<div class="st-bad small"><b>${esc(d.summary)}</b></div>`
      + (d.where ? `<div class="muted small">位置：<span class="mono">${esc(d.where)}</span></div>` : '')
      + (d.hints || []).map((h) => `<div class="small">· ${esc(h)}</div>`).join('');
  }

  function appendLog(lines) {
    const el = $('cpLog');
    if (!el || !lines || !lines.length) return;
    el.classList.remove('hidden');
    const text = lines.map((l) => (l.level === 'cmd' ? l.text : (l.level === 'err' ? '✗ ' : '') + l.text)).join('\n');
    el.textContent += (el.textContent ? '\n' : '') + text;
    el.scrollTop = el.scrollHeight;
  }

  function startPolling() {
    if (logTimer) return;
    const tick = async () => {
      try {
        const r = await CV.api.get('/api/compile/log?since=' + sinceSeq, { timeout: 12000 });
        appendLog(r.lines || []);
        if (typeof r.seq === 'number') sinceSeq = r.seq;
        if (r.status && r.status.running) {
          setCp('构建中', 'warn');
          renderDiag(null);
        } else {
          renderDiag(r.status && r.status.diagnosis);
          const dg = r.status && r.status.diagnosis;
          setCp(dg && dg.ok === false ? '失败' : '构建结束', dg && dg.ok === false ? 'err' : 'ok');
          const arts = await CV.api.get('/api/compile/artifacts', { timeout: 10000 }).catch(() => null);
          if (arts) renderArtifacts(arts.artifacts || []);
          stopPolling();
        }
      } catch (_) { /* 网络抖动继续轮询 */ }
    };
    logTimer = setInterval(tick, 1500);
    tick();
  }

  function stopPolling() {
    if (logTimer) clearInterval(logTimer);
    logTimer = null;
  }

  async function stopBuild() {
    try {
      const r = await CV.api.post('/api/compile/stop', {}, { timeout: 8000 });
      setCp(r.ok ? '已停止' : '停止失败', r.ok ? 'warn' : 'err');
      stopPolling();
    } catch (e) {
      setCp('停止失败', 'err');
    }
  }

  /* 全局搜索：旧版最常用的工具，改成"边打边搜"，点了能直接跳文件 */
  async function findInFiles() {
    const kw = ($('dtQuery') && $('dtQuery').value || '').trim();
    if (!kw) { dtOut('<div class="muted small pad">先在上面输入要搜的内容。</div>'); return; }
    setDt('搜索中', 'warn');
    dtOut(`<div class="muted small pad">正在全项目找「${esc(kw)}」…</div>`);
    try {
      const r = await CV.api.post('/api/file/search', { query: kw, limit: 200 }, { timeout: 60000 });
      const list = r.results || [];
      if (!list.length) { dtOut(`<div class="small st-ok">没找到「${esc(kw)}」。</div>`); setDt('没找到', 'warn'); return; }
      dtOut(`<div class="small">找到 ${list.length} 处（最多 200）</div>`
        + list.slice(0, 60).map((h) => `<div class="small sel sf" data-f="${esc(h.file)}" data-l="${h.line || 1}" title="点击打开">`
          + `<span class="mono">${esc(h.file)}${h.line ? ':' + h.line : ''}</span> · ${esc(h.text || '')}</div>`).join(''));
      setDt(list.length + ' 处', 'ok');
    } catch (e) {
      dtOut(`<div class="st-bad small">搜索失败：${esc(e.message)}</div>`);
      setDt('失败', 'err');
    }
  }

  /* 点搜索结果 → 在编辑器里打开并跳到那一行（编辑器自己提供的 open/gotoLine） */
  function bindSearchJump() {
    $('dtBox').addEventListener('click', async (e) => {
      const row = e.target.closest && e.target.closest('.sf');
      if (!row || !window.Editor) return;
      const file = row.getAttribute('data-f');
      const line = Number(row.getAttribute('data-l') || 1);
      try {
        await window.Editor.open(file);
        if (line > 1 && typeof window.Editor.gotoLine === 'function') window.Editor.gotoLine(line);
      } catch (_) { st('打开失败：' + file, 'err'); }
    });
  }

  /* ---------------- 旧版重工具 ---------------- */
  function dtOut(html) { $('dtBox').innerHTML = html; }
  function setDt(text, kind) {
    const el = $('dtState');
    if (!el) return;
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  async function showMap() {
    setDt('分析中', 'warn');
    dtOut('<div class="muted small pad">正在扫项目、数函数与调用边…</div>');
    try {
      const r = await CV.api.get('/api/viz/project', { timeout: 60000 });
      const c = (r.summary && r.summary.counts) || {};
      const hot = ((r.summary && r.summary.hotSpots) || []).slice(0, 8)
        .map((h) => `<div class="mono small">${esc(h.file)}:${h.line} · ${esc(h.name)} · 复杂度 ${h.complexity} · ${h.lines} 行</div>`).join('');
      dtOut(`<div class="small">扫描 ${r.scanned || 0} 个文件，纳入 ${r.files || 0} 个；节点 <b>${c.total || 0}</b>（函数 ${c.functions || 0} / 箭头 ${c.arrows || 0} / 方法 ${c.methods || 0}），调用边 <b>${r.edges || 0}</b>（跨文件 ${r.crossEdges || 0}）</div>`
        + `<div class="small">平均函数 ${r.summary ? r.summary.avgLines : '-'} 行，平均复杂度 ${r.summary ? r.summary.avgComplexity : '-'}，最高 ${r.summary ? r.summary.maxComplexity : '-'}</div>`
        + (hot ? '<div class="muted small pad-top">最该拆的函数：</div>' + hot : ''));
      setDt('地图就绪', 'ok');
    } catch (e) {
      dtOut(`<div class="st-bad small">失败：${esc(e.message)}</div>`);
      setDt('失败', 'err');
    }
  }

  async function listTests() {
    try { return await CV.api.get('/api/test/files', { timeout: 20000 }); } catch (_) { return { files: [] }; }
  }

  async function runTests() {
    setDt('跑测试', 'warn');
    dtOut('<div class="muted small pad">先看有哪些测试文件…</div>');
    const f = await listTests();
    const files = (f && f.files) || [];
    if (!files.length) {
      dtOut('<div class="small">没发现测试文件。可以先用「体检」看能不能跑起来，或在项目里加一个 *.test.js / *.spec.js。</div>');
      setDt('没有测试', 'warn');
      return;
    }
    dtOut(`<div class="muted small">发现 ${files.length} 个测试文件，正在跑（这一步可能要 10 秒以上）…</div>`);
    try {
      const r = await CV.api.post('/api/test/run', { files: files.slice(0, 30), timeout: 120000 }, { timeout: 180000 });
      const sum = r.summary || {};
      dtOut(`<div class="small">通过 <b class="st-ok">${sum.pass || 0}</b> · 失败 <b class="st-bad">${sum.fail || 0}</b> · 总 ${sum.total || 0}${r.durationMs ? ' · ' + Math.round(r.durationMs / 1000) + 's' : ''}</div>`
        + (r.failed && r.failed.length
          ? '<div class="muted small pad-top">失败项：</div>' + r.failed.slice(0, 12).map((x) => `<div class="st-bad small">${esc(x.name || '')} ${esc(x.message || '')}</div>`).join('')
          : '<div class="small st-ok pad-top">全绿，可以放心继续改。</div>'));
      setDt(sum.fail ? '有失败' : '全部通过', sum.fail ? 'err' : 'ok');
    } catch (e) {
      dtOut(`<div class="st-bad small">跑测试失败：${esc(e.message)}</div>`);
      setDt('失败', 'err');
    }
  }

  async function runAudit() {
    setDt('审计中', 'warn');
    dtOut('<div class="muted small pad">正在按规则扫明显问题（空 catch、调试残留、危险 innerHTML 等）…</div>');
    try {
      const r = await CV.api.post('/api/audit', {}, { timeout: 120000 });
      const issues = r.issues || [];
      if (!issues.length) {
        dtOut('<div class="small st-ok">没扫出明显问题。要更细的检查用「体检」或「修复建议」。</div>');
        setDt('干净', 'ok');
        return;
      }
      const bySev = issues.reduce((a, i) => { const k = i.severity || 'info'; a[k] = (a[k] || 0) + 1; return a; }, {});
      dtOut(`<div class="small">共 ${issues.length} 条：${Object.entries(bySev).map(([k, v]) => k + ' ' + v).join(' · ')}</div>`
        + issues.slice(0, 15).map((i) => `<div class="small">${esc(i.severity || '')} · <span class="mono">${esc(i.file || '')}:${i.line || ''}</span> · ${esc(i.message || i.rule || '')}</div>`).join(''));
      setDt(issues.length ? '有 ' + issues.length + ' 条' : '干净', issues.length ? 'warn' : 'ok');
    } catch (e) {
      dtOut(`<div class="st-bad small">审计失败：${esc(e.message)}</div>`);
      setDt('失败', 'err');
    }
  }

  /* ---------------- 汤元保活状态 ---------------- */
  async function loadKeepalive() {
    const el = $('kaLine');
    if (!el) return;
    try {
      const r = await CV.api.get('/api/integrations/keepalive', { timeout: 8000 });
      const s = r.state || {};
      const ok = s.ok === true;
      el.innerHTML = `保活：${ok ? '<span class="st-ok">网关通</span>' : (s.ok === false ? '<span class="st-bad">网关断</span>' : '未探测')}`
        + ` · 实际走 <b>${esc(s.effective || '-')}</b>`
        + `<span class="muted">${s.checkedAt ? ' · ' + esc(String(s.checkedAt).slice(11, 19)) : ''}${s.latencyMs ? ' · ' + s.latencyMs + 'ms' : ''}</span>`
        + (s.reason ? `<div class="muted" style="font-size:11px">${esc(s.reason)}</div>` : '');
    } catch (_) {
      el.textContent = '保活：状态读取失败';
    }
  }

  /* 装到手机：打出来还得能装上去，否则"编译成功"对初学者等于没成功 */
  async function installToPhone() {
    setCp('查手机', 'warn');
    let dv = null;
    try { dv = await CV.api.get('/api/compile/devices', { timeout: 25000 }); } catch (_) { dv = null; }
    if (!dv || !dv.ok) {
      setCp('没装 adb', 'err');
      st((dv && dv.error) || 'adb 不可用', 'err');
      return;
    }
    if (!dv.ready) {
      setCp('没连手机', 'err');
      $('cpLog').classList.remove('hidden');
      $('cpLog').textContent = (dv.hint || '没检测到手机') + '\n'
        + '步骤：① 手机设置里开「开发者选项」→ 打开「USB 调试」 ② 用数据线连电脑（不是充电线）'
        + ' ③ 手机弹窗点「允许」 ④ 回来再点一次「装到手机」';
      return;
    }
    setCp('安装中', 'warn');
    $('cpLog').classList.remove('hidden');
    $('cpLog').textContent = '把 APK 推进手机（' + dv.ready + ' 台设备在线）…';
    try {
      const r = await CV.api.post('/api/compile/install', {}, { timeout: 200000 });
      if (!r.ok && (r.code === 'GATE_REQUIRED' || r.code === 'GATE_EXPIRED')) {
        setCp('先确认包里有什么', 'warn');
        $('cpLog').textContent = (r.error || '') + '\n\n'
          + '装上真机的那个包，必须先让人知道它里面有什么（诊断口 / 日志环 / 监测端口）。\n'
          + '已为你打开「出包台」，点「同意，继续」再回来装。';
        openPack();
        return;
      }
      $('cpLog').textContent = (r.ok ? '装好了：' : '没装上：') + (r.apk || '') + '\n' + (r.output || r.error || '');
      setCp(r.ok ? '已装到手机' : '安装失败', r.ok ? 'ok' : 'err');
      if (!r.ok && r.code === 'NO_APK') $('cpLog').textContent = r.error;
    } catch (e) {
      setCp('安装失败', 'err');
      $('cpLog').textContent = '请求失败：' + e.message;
    }
  }

  /* 依赖图：旧版有「依赖图」窗口，新版直接在这里给结论——谁依赖谁、有没有绕圈子 */
  async function showGraph() {
    setDt('分析中', 'warn');
    dtOut('<div class="muted small pad">正在读 import/require 关系…</div>');
    try {
      const r = await CV.api.get('/api/graph', { timeout: 60000 });
      const nodes = r.nodes || [], edges = r.edges || [], cycles = r.cycles || [];
      const inner = edges.filter((e) => !e.external);
      const ext = edges.length - inner.length;
      const missing = edges.filter((e) => e.missing).length;
      const inDeg = {};
      inner.forEach((e) => { inDeg[e.to] = (inDeg[e.to] || 0) + 1; });
      const hot = Object.entries(inDeg).sort((a, b) => b[1] - a[1]).slice(0, 10);
      dtOut(`<div class="small">文件 <b>${nodes.length}</b> 个，内部依赖 <b>${inner.length}</b> 条（npm 包/Node 内置 ${ext}${missing ? '，路径算不出来 ' + missing : ''}）</div>`
        + (missing ? '<div class="muted small">「路径算不出来」多半是动态 require（require(\'./x/\' + name)）或 @ 别名，不一定是坏代码。</div>' : '')
        + (cycles.length
          ? `<div class="st-bad small pad-top">绕圈子了（循环依赖 ${cycles.length} 处，最好拆开）：</div>`
            + cycles.slice(0, 5).map((c) => `<div class="mono small st-bad">${esc(c.join(' → '))}</div>`).join('')
          : '<div class="small st-ok pad-top">没有循环依赖。</div>')
        + (hot.length ? '<div class="muted small pad-top">被引用最多的文件（改它要小心）：</div>'
          + hot.map(([f, n]) => `<div class="mono small">${esc(f)} · ${n} 处引用</div>`).join('') : '')
        + '<div class="muted small pad-top">要看单个文件的上下游，点上面「依赖图」按钮旁的完整视图：<a href="/tools.html?tab=graph" target="_blank">在工具台打开</a></div>');
      setDt(cycles.length ? '有 ' + cycles.length + ' 处循环' : '依赖清晰', cycles.length ? 'warn' : 'ok');
    } catch (e) {
      dtOut(`<div class="st-bad small">读依赖失败：${esc(e.message)}（先打开一个项目）</div>`);
      setDt('失败', 'err');
    }
  }

  /* ---------------- 签名与上架 ----------------
   * 为什么要有这块：能打出 APK ≠ 能上架。商店要 release 签名 + v2/v3 方案 + 对齐。
   * 口令只在页面内存里待着，不写 localStorage，也不回显到控制台。
   */
  const sg = { keystore: '', alias: '', password: '' };

  function sgStatusBadge(st) {
    const map = { ok: ['已具备', 'ok'], warn: ['要改', 'warn'], missing: ['缺', 'err'], unknown: ['待确认', ''] };
    return map[st] || map.unknown;
  }

  async function showSign() {
    setDt('查上架条件', 'warn');
    dtOut('<div class="muted small pad">正在查本机签名工具、密钥库、最新产物签名…</div>');
    try {
      const r = await CV.api.get('/api/sign/checklist', { timeout: 120000 });
      const sc = r.score || {};
      const blocking = (r.items || []).filter((i) => i.status === 'missing');
      const head = blocking.length
        ? `<div class="st-bad small">还不能上架：缺 ${blocking.length} 项 —— ${blocking.map((b) => esc(b.title)).join('、')}</div>`
        : '<div class="st-ok small">签名相关的硬条件都齐了，可以去商店提交。</div>';
      const group = (area, label) => {
        const list = (r.items || []).filter((i) => i.area === area);
        if (!list.length) return '';
        return `<div class="muted small pad-top">${label}</div>` + list.map((i) => {
          const [txt, kind] = sgStatusBadge(i.status);
          return `<div class="small"><span class="badge${kind ? ' ' + kind : ''}">${txt}</span> ${esc(i.title)}`
            + (i.detail ? `<div class="muted mono" style="font-size:11px;padding-left:4px">${esc(String(i.detail).slice(0, 220))}</div>` : '')
            + (!i.status || i.status !== 'ok' ? `<div class="muted" style="font-size:11px;padding-left:4px">怎么办：${esc(i.how || '')}</div>` : '')
            + '</div>';
        }).join('');
      };
      dtOut(head
        + `<div class="small muted pad-top">统计：具备 ${sc.ok || 0} · 要改 ${sc.warn || 0} · 缺 ${sc.missing || 0} · 待确认 ${sc.unknown || 0}</div>`
        + group('android', 'Android（APK 上架）')
        + group('windows', 'Windows（EXE 分发）')
        + group('common', '通用')
        + `<div class="muted small pad-top">密钥库目录：<span class="mono">${esc(r.keysDir || '')}</span>`
        + (r.latestApk ? `<br>最新产物：<span class="mono">${esc(r.latestApk)}</span>` : '')
        + '</div>'
        + '<div class="muted small">要现在生成一个上架用密钥库，点上面「生成密钥库」；已有密钥库就直接点「签名 APK」。</div>');
      setDt(blocking.length ? '缺 ' + blocking.length + ' 项' : '可上架', blocking.length ? 'warn' : 'ok');
    } catch (e) {
      dtOut(`<div class="st-bad small">查上架条件失败：${esc(e.message)}（先打开一个项目）</div>`);
      setDt('失败', 'err');
    }
  }

  async function makeKey() {
    const name = (window.prompt('密钥库叫什么名字？（文件名，别用中文）', 'release') || '').trim();
    if (!name) return;
    const alias = (window.prompt('alias（密钥库里的条目名，建议和名字一致）', name) || '').trim() || name;
    setDt('生成密钥库', 'warn');
    dtOut('<div class="muted small pad">正在生成 4096 位 RSA 密钥与自签证书（有效期约 27 年）…</div>');
    try {
      const r = await CV.api.post('/api/sign/keystore', { name, alias }, { timeout: 120000 });
      if (!r.ok) {
        dtOut(`<div class="st-bad small">没生成：${esc(r.error || r.code || '')}</div>`
          + (r.output ? `<div class="mono small">${esc(String(r.output).slice(-800))}</div>` : ''));
        setDt('生成失败', 'err');
        return;
      }
      sg.keystore = r.path; sg.alias = r.alias; sg.password = r.password || sg.password;
      dtOut(`<div class="st-ok small">密钥库已生成：<span class="mono">${esc(r.path)}</span></div>`
        + (r.password
          ? `<div class="small pad-top">口令（<b>只显示这一次</b>，已经存到旁边的文本文件里）：</div>
             <div class="mono" style="font-size:15px;letter-spacing:1px;word-break:break-all">${esc(r.password)}</div>`
          : '')
        + `<div class="small pad-top">证书指纹 SHA-256：<div class="mono" style="word-break:break-all">${esc((r.cert && r.cert.sha256) || '')}</div></div>`
        + `<div class="small">所有者：${esc((r.cert && r.cert.owner) || '')}<br>算法：${esc((r.cert && r.cert.algorithm) || '')}<br>有效期：${esc((r.cert && r.cert.validFrom) || '')}</div>`
        + (r.secretFile ? `<div class="st-bad small pad-top">口令文件：<span class="mono">${esc(r.secretFile)}</span> —— 抄进密码管理器后把它删掉，别留在硬盘上。</div>` : '')
        + '<div class="muted small pad-top">下一步：① 复制上面的口令妥善保存 ② 点「签名 APK」用它签最新产物 ③ 上传商店时用同一个密钥库，否则老用户无法覆盖升级。</div>');
      setDt('密钥库就绪', 'ok');
    } catch (e) {
      dtOut(`<div class="st-bad small">请求失败：${esc(e.message)}</div>`);
      setDt('失败', 'err');
    }
  }

  async function signApkPanel() {
    let keys = [];
    try { const k = await CV.api.get('/api/sign/keys', { timeout: 15000 }); keys = (k && k.keys) || []; } catch (_) {}
    let latest = '';
    try { const c = await CV.api.get('/api/sign/checklist', { timeout: 120000 }); latest = c.latestApk || ''; } catch (_) {}
    const opts = keys.map((k) => `<option value="${esc(k.path)}">${esc(k.name)}</option>`).join('');
    dtOut(`<div class="small">要签的包：<span class="mono">${esc(latest || '（还没打出 APK，先去「编译打包」跑一次）')}</span></div>`
      + `<div class="row pad-top"><span class="small">密钥库</span><input id="sgKs" class="wide" placeholder=".keystore 路径" value="${esc(sg.keystore || '')}" list="sgKsList">
         <datalist id="sgKsList">${opts}</datalist></div>`
      + `<div class="row"><input id="sgAlias" placeholder="alias" value="${esc(sg.alias || '')}"><input id="sgPw" type="password" placeholder="密钥库口令"></div>`
      + `<div class="row"><button class="btn small" data-act="dosign">开始签名</button><span class="muted small">会先对齐再签 v2/v3，输出成 *.signed.apk，原包不动</span></div>`
      + '<div id="sgLog" class="mono small"></div>');
    setDt(latest ? '待签名' : '没有 APK', latest ? '' : 'warn');
  }

  async function doSign() {
    const ksEl = $('sgKs'), alEl = $('sgAlias'), pwEl = $('sgPw');
    const log = $('sgLog');
    if (!ksEl || !alEl || !pwEl) return;
    const keystore = ksEl.value.trim(), alias = alEl.value.trim(), password = pwEl.value;
    if (!keystore || !alias || !password) {
      log.textContent = '三样都要填：密钥库路径、alias、口令';
      return;
    }
    sg.keystore = keystore; sg.alias = alias; sg.password = password;
    let latest = '';
    try { const c = await CV.api.get('/api/sign/checklist', { timeout: 120000 }); latest = c.latestApk || ''; } catch (_) {}
    if (!latest) { log.textContent = '没找到可签的 APK'; return; }
    log.textContent = '签名中（大包要等一会儿，不要关页面）…';
    setDt('签名中', 'warn');
    try {
      const r = await CV.api.post('/api/sign/apk', { apk: latest, keystore, alias, password }, { timeout: 600000 });
      pwEl.value = '';
      if (!r.ok) {
        log.textContent = '没签成：' + (r.error || r.code || '') + '\n' + String(r.output || '').slice(-600);
        setDt('签名失败', 'err');
        return;
      }
      const v = r.verify || {};
      log.innerHTML = `<span class="st-ok">签好了：${esc(r.out)}</span>\n`
        + `对齐：${r.aligned ? '是' : '否'} · v1/v2/v3：${v.schemes ? [v.schemes.v1 ? 'v1' : '', v.schemes.v2 ? 'v2' : '', v.schemes.v3 ? 'v3' : ''].filter(Boolean).join('+') || '无' : '-'}\n`
        + `证书 SHA-256：${esc(v.sha256 || '')}\n`
        + ((v.problems && v.problems.length) ? '还有问题：' + esc(v.problems.join('；')) : '这个包已经具备上架签名条件');
      setDt('已签名', 'ok');
    } catch (e) {
      log.textContent = '请求失败：' + e.message;
      setDt('失败', 'err');
    }
  }

  function bindSign() {
    const box = $('dtBox');
    if (!box || box.__sgBound) return;
    box.__sgBound = true;
    box.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('[data-act]');
      if (!b) return;
      if (b.getAttribute('data-act') === 'dosign') doSign();
    });
  }

  /* 画布 / 动效是旧版的两个独立工作区，直接在新标签页里开工具台，互不干扰 */
  function openTool(tab) {
    const w = window.open('/tools.html?tab=' + tab, '_blank');
    if (!w) st('浏览器拦了新窗口：请允许本页弹窗后重试', 'err');
  }

  /* 预览：旧版「窗口 → 预览(电脑)/(手机)」的补齐。
   * 用独立窗口而不是页面内浮层，是因为要一边看代码一边看手机视口，还能拖到第二块屏。
   * 同一个设备档位复用同一个窗口（window.name），不会点一次开一堆。 */
  function openPreview(device) {
    const allowed = ['desktop', 'tablet', 'iphone', 'android'];
    let dev = device;
    if (!dev) {
      try { dev = localStorage.getItem('cvs.pv.device') || 'iphone'; } catch (_) { dev = 'iphone'; }
    }
    if (allowed.indexOf(dev) < 0) dev = 'iphone';
    try { localStorage.setItem('cvs.pv.device', dev); } catch (_) {}

    const phone = dev === 'iphone' || dev === 'android';
    const feat = phone
      ? 'width=440,height=940,menubar=no,toolbar=no,location=no,status=no'
      : 'width=1040,height=780,menubar=no,toolbar=no,location=no,status=no';
    const url = '/preview.html?device=' + dev + '&v=2.6.16';
    const w = window.open(url, 'cvs-preview-' + dev, feat);
    if (!w) {
      st('浏览器拦了新窗口：请允许本页弹窗后重试', 'err');
      return;
    }
    try { w.focus(); } catch (_) {}
  }

  /** 调试台 / 编辑台：可视化开发的两个主工作面，独立窗口，可并排 */
  function openDesk(mode) {
    const m = mode === 'edit' ? 'edit' : 'debug';
    const feat = m === 'debug'
      ? 'width=1520,height=940,menubar=no,toolbar=no,location=no,status=no'
      : 'width=1520,height=940,menubar=no,toolbar=no,location=no,status=no';
    const w = window.open('/desk.html?mode=' + m, 'cvs-desk', feat);
    if (!w) { location.href = '/desk.html?mode=' + m; return; }
    try { w.focus(); } catch (_) {}
  }

  /** 出包台：真机测试包先过闸门（列出包里带哪些端口/日志/监测），同意后才编译、才推送 */
  function openPack() {
    const feat = 'width=1180,height=900,menubar=no,toolbar=no,location=no,status=no';
    const w = window.open('/pack.html', 'cvs-pack', feat);
    if (!w) { location.href = '/pack.html'; return; }
    try { w.focus(); } catch (_) {}
  }

  function bind() {
    const b1 = $('cpScan'); if (b1) b1.addEventListener('click', scan);
    const b2 = $('cpRun'); if (b2) b2.addEventListener('click', runBuild);
    const b3 = $('cpStop'); if (b3) b3.addEventListener('click', stopBuild);
    const b4 = $('cpInstall'); if (b4) b4.addEventListener('click', installToPhone);
    const sel = $('cpPreset'); if (sel) sel.addEventListener('change', renderPresetHint);
    const c1 = $('dtMap'); if (c1) c1.addEventListener('click', showMap);
    const c2 = $('dtTest'); if (c2) c2.addEventListener('click', runTests);
    const c3 = $('dtAudit'); if (c3) c3.addEventListener('click', runAudit);
    const c4 = $('dtFind'); if (c4) c4.addEventListener('click', findInFiles);
    const c5 = $('dtGraph'); if (c5) c5.addEventListener('click', showGraph);
    const c6 = $('dtCanvas'); if (c6) c6.addEventListener('click', () => openTool('canvas'));
    const c7 = $('dtVv'); if (c7) c7.addEventListener('click', () => openTool('vv'));
    const s1 = $('dtSign'); if (s1) s1.addEventListener('click', showSign);
    const s2 = $('dtKey'); if (s2) s2.addEventListener('click', makeKey);
    const s3 = $('dtSignApk'); if (s3) s3.addEventListener('click', signApkPanel);
    const p1 = $('dtPvPc'); if (p1) p1.addEventListener('click', () => openPreview('desktop'));
    const p2 = $('dtPvPhone'); if (p2) p2.addEventListener('click', () => openPreview('iphone'));
    const p3 = $('btnPreview'); if (p3) p3.addEventListener('click', () => openPreview());

    // 顶部一级入口：调试台 / 编辑台（可视化开发的两个主工作面）
    const d1 = $('btnDebugDesk'); if (d1) d1.addEventListener('click', () => openDesk('debug'));
    const d2 = $('btnEditDesk'); if (d2) d2.addEventListener('click', () => openDesk('edit'));
    // 出包台：真机测试包先过闸门（问清包里带哪些端口/日志），再编译、再推送
    const d3 = $('btnPack'); if (d3) d3.addEventListener('click', openPack);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'F2') { e.preventDefault(); openDesk('debug'); }
      if (e.key === 'F3') { e.preventDefault(); openDesk('edit'); }
      if (e.key === 'F4') { e.preventDefault(); openPack(); }
    });
    const q = $('dtQuery');
    if (q) q.addEventListener('keydown', (e) => { if (e.key === 'Enter') findInFiles(); });
    const box = $('dtBox'); if (box) bindSearchJump();
    bindSign();
  }

  window.DevTools = { load: async () => { await scan(); await loadKeepalive(); }, scan, loadKeepalive, openPreview, openTool, openDesk };
  document.addEventListener('DOMContentLoaded', () => { bind(); scan(); loadKeepalive(); });
  if (document.readyState !== 'loading') { bind(); scan(); loadKeepalive(); }
  setInterval(loadKeepalive, 25000);
})();
