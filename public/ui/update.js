'use strict';

/**
 * update.js（前端）—— 版本徽章 + 检查更新 + 一键热更新
 *
 * 约定的挂载点（两个页面都放，缺了就当没有，不报错）：
 *   #verBadge  版本文字（例：v2.6.22）
 *   #verBtn    检查/应用按钮
 *   #verHint   一行提示（放不下就退化成 title）
 *
 * 交互规矩：
 *   · 不用 confirm()/alert()：内置 WebView 里 confirm 会把 renderer 卡死（踩过）；
 *     所以"要更新"和"确认更新"是同一个按钮的两次点击，第一次只提示不落盘。
 *   · 任何写盘动作只有用户第二次点击才发生（人点即授权）。
 */
(function () {
  const el = (id) => document.getElementById(id);
  let VER = null;        // 当前版本信息
  let PLAN = null;       // 待确认的更新计划
  let BUSY = false;

  function hint(msg, level) {
    const h = el('verHint');
    if (h) {
      h.textContent = msg || '';
      h.style.color = level === 'warn' ? 'var(--warn, #d29922)'
        : level === 'ok' ? 'var(--ok, #3fb950)'
          : level === 'err' ? 'var(--err, #f85149)' : '';
      return;
    }
    const st = el('stMsg');
    if (st) st.textContent = msg || '就绪';
    else if (el('verBadge')) el('verBadge').title = msg || '';
  }

  function paint(text, title, cls) {
    const b = el('verBadge');
    if (!b) return;
    b.textContent = text;
    if (title !== undefined) b.title = title;
    b.className = 'muted mono' + (cls ? ' ' + cls : '');
    b.style.color = cls === 'new' ? 'var(--acc, #2f81f7)' : cls === 'err' ? 'var(--err,#f85149)' : '';
  }

  async function load() {
    try {
      const r = await fetch('/api/version', { cache: 'no-store' });
      VER = await r.json();
      const b = VER.build || {};
      const tail = (b.rev ? ' · ' + b.rev : '') + (VER.packed ? ' · 安装版' : ' · 源码版');
      paint('v' + VER.version, 'CodeVision ' + VER.version + tail + '\n更新源：' + VER.repo);
      // 编辑台里的构建戳（#eStamp）原来写死版本号，这里统一刷成真实版本
      const stamp = el('eStamp');
      if (stamp) stamp.textContent = 'v' + VER.version + (b.rev ? ' r' + b.rev : '');
    } catch (_) {
      paint('v?', '取不到版本（后端没起？）', 'err');
    }
  }

  async function doCheck() {
    if (BUSY) return;
    BUSY = true;
    const btn = el('verBtn');
    if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
    hint('正在查更新源…');
    try {
      const r = await fetch('/api/update/check?t=' + Date.now(), { cache: 'no-store' });
      const u = await r.json();
      if (!u.ok) { hint('查更新失败：' + (u.reason || '未知'), 'err'); return; }
      if (!u.hasUpdate) {
        PLAN = null;
        hint('已是最新版本 v' + u.current, 'ok');
        if (btn) btn.textContent = '⟳ 检查更新';
        return;
      }
      if (u.level === 'full') {
        PLAN = null;
        hint('新版 v' + u.latest + ' 需要整包升级（含后台逻辑改动），请下载 Setup 安装包', 'warn');
        if (u.assets.setup && u.assets.setup.url) window.open(u.assets.setup.url, '_blank');
        if (btn) btn.textContent = '⟳ 检查更新';
        return;
      }
      PLAN = u;
      paint('v' + u.current + ' → v' + u.latest, '再点一次即应用热更新（只替换界面文件，不影响你的项目）', 'new');
      hint('有新版 v' + u.latest + '（热更新 ' + Math.round((u.assets.web.size || 0) / 1024) + ' KB）。再点一次「立即更新」才会写入。', 'warn');
      if (btn) btn.textContent = '⬇ 立即更新';
    } catch (e) {
      hint('查更新异常：' + e.message, 'err');
    } finally {
      BUSY = false;
      if (btn) btn.disabled = false;
    }
  }

  async function doApply() {
    if (BUSY || !PLAN) return;
    BUSY = true;
    const btn = el('verBtn');
    if (btn) { btn.disabled = true; btn.textContent = '正在下载…'; }
    hint('下载并校验热更新包…');
    try {
      const r = await fetch('/api/update/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ level: 'hot' }) });
      const a = await r.json();
      if (!a.ok) { hint('热更新失败：' + (a.error || '未知'), 'err'); return; }
      PLAN = null;
      paint('v' + a.applied, '已就地更新到 ' + a.applied, 'ok');
      hint('已更新 ' + a.files + ' 个界面文件：' + a.from + ' → ' + a.applied + '。重开窗口（或 F5）生效。', 'ok');
      if (btn) btn.textContent = '↻ 重新载入';
      if (btn) btn.onclick = () => window.location.reload();
    } catch (e) {
      hint('热更新异常：' + e.message, 'err');
    } finally {
      BUSY = false;
      if (btn && btn.textContent === '正在下载…') btn.disabled = false;
    }
  }

  function bind() {
    const btn = el('verBtn');
    if (btn) {
      btn.addEventListener('click', () => {
        if (PLAN) return doApply();
        if (btn.textContent === '↻ 重新载入') return window.location.reload();
        return doCheck();
      });
    }
    load();
  }

  window.CVSVer = { load, doCheck, doApply, get version() { return VER && VER.version; } };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
}());
