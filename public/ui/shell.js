/* shell.js — 启动编排：打开文件夹 / 最近项目 / 拖进项目文件夹 / 全局快捷键 */
(function () {
  'use strict';
  const { esc, st, basename } = CV.util;
  const $ = (id) => document.getElementById(id);

  let projects = [];

  function setProject(root, name) {
    $('projName').textContent = name || basename(root) || '未打开项目';
    $('projPath').textContent = root || '';
    $('projPath').title = root || '';
    document.title = (name || basename(root) || 'CodeVision') + ' — CodeVision';
  }

  async function openRoot(root) {
    if (!root) return;
    st('打开 ' + root + ' …');
    try {
      const r = await CV.api.post('/api/projects/open', { root });
      setProject(r.root, r.name);
      projects = r.projects || [];
      renderRecent(projects.slice(1));
      if (window.Editor) Editor.showEditor(false);
      await Tree.load();
      await RunPanel.refresh();
      await HealthPanel.run();
      await PlanPanel.refresh();
      if (window.McpPanel) await McpPanel.load();
      st('已打开 ' + r.name, 'ok');
    } catch (e) {
      st('打开失败：' + e.message, 'err');
    }
  }

  /**
   * 拖项目文件夹进来 —— 与「打开文件夹」等价，是同一件事的第二个入口。
   *
   * 为什么拖放不自己解析：浏览器（含 WebView2 里的页面）拿不到从资源管理器拖进来的
   * 文件夹的真实绝对路径，DropDataTransfer 里只有 File 对象（名字、大小、类型），
   * 没有盘符路径，而打开项目要的正是那条绝对路径。
   * 所以由原生外壳（shell\AppShell.cs）在 WinForms 层接住系统拖放（CF_HDROP 里有全路径），
   * 再以 { type:'cvs:drop', paths:[…] } 投给页面，这里只负责按顺序把每个目录开成项目。
   */
  function hostDrop(ev) {
    const d = ev && ev.data;
    if (!d || d.type !== 'cvs:drop' || !d.paths || !d.paths.length) return;
    const list = d.paths.slice(0);
    (async function run() {
      for (let i = 0; i < list.length; i++) await openRoot(list[i]);
    })();
  }

  function setupDrop() {
    const host = (window.chrome && window.chrome.webview) ? window.chrome.webview : null;
    if (host && typeof host.addEventListener === 'function') {
      host.addEventListener('message', hostDrop);
      return;
    }
    // 纯浏览器窗口（开发时直接开 5178/5197 看页面）：明确告诉用户这条路不通、该怎么走，
    // 而不是把拖放默默吞掉、让人以为是页面卡住了。
    let told = false;
    document.addEventListener('dragover', (e) => {
      const t = e.dataTransfer;
      if (!t || Array.prototype.indexOf.call(t.types || [], 'Files') < 0) return;
      e.preventDefault();
      if (t.dropEffect) t.dropEffect = 'none';
      if (!told) { told = true; st('浏览器窗口拿不到文件夹的真实路径：请把文件夹拖到桌面版窗口，或用「打开文件夹」', 'err'); }
    });
    document.addEventListener('dragleave', () => { told = false; });
    document.addEventListener('drop', (e) => { e.preventDefault(); told = false; });
  }

  async function pickFolder() {
    const btn = $('btnOpen');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '选择中…';
    try {
      const r = await CV.api.post('/api/dialog/pick-folder', { initial: $('projPath').textContent || '' }, { timeout: 190000 });
      if (r.ok && r.path) await openRoot(r.path);
      else if (r.unsupported) {
        st('本系统不支持对话框，请在右侧输入框粘贴路径', 'err');
        $('manualPath').focus();
      } else if (r.cancelled) st('已取消');
      else st(r.error || '选择失败', 'err');
    } catch (e) {
      st('选择目录失败：' + e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  function renderRecent(list) {
    const box = $('recent');
    const items = (list || []).filter(Boolean).slice(0, 6);
    if (!items.length) { box.innerHTML = ''; return; }
    box.innerHTML = '<span class="muted" style="font-size:12px;align-self:center">最近：</span>' +
      items.map((p) => `<span class="chip" data-p="${esc(p)}" title="${esc(p)}">${esc(basename(p))}</span>`).join('');
    box.querySelectorAll('.chip').forEach((el) => {
      el.onclick = () => openRoot(el.dataset.p);
    });
  }

  async function boot() {
    try {
      const r = await CV.api.get('/api/projects');
      projects = r.projects || [];
      if (r.root) {
        setProject(r.root);
        renderRecent(projects.filter((p) => p !== r.root));
        await Tree.load();
        await RunPanel.refresh();
        await HealthPanel.run();
        await PlanPanel.refresh();
        if (window.McpPanel) await McpPanel.load();
      } else {
        renderRecent(projects);
        $('welcome').classList.remove('hidden');
      }
    } catch (e) {
      st('初始化失败：' + e.message, 'err');
    }
  }

  function bind() {
    $('btnOpen').onclick = pickFolder;
    $('btnRefresh').onclick = () => Tree.load();
    $('manualPath').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const v = $('manualPath').value.trim().replace(/^["']|["']$/g, '');
        if (v) openRoot(v);
      }
    });
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); pickFolder(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r' && e.shiftKey) { e.preventDefault(); HealthPanel.run(); }
    });
    window.addEventListener('beforeunload', (e) => {
      if (window.Editor && Editor.S.dirty) { e.preventDefault(); e.returnValue = ''; }
    });
    CV.on('ws:open', () => st('已连接本地服务', 'ok'));
    CV.on('ws:close', () => st('与本地服务的连接断开，正在重连…', 'err'));
  }

  setupDrop();
  bind();
  window.Shell = { openRoot, pickFolder, boot };
  boot();
})();
