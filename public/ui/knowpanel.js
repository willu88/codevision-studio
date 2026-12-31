/* knowpanel.js — 看懂代码：本篇导读 / 仓库地图 / 报错即定位 / 挑上下文（全部零 token） */
(function () {
  'use strict';
  const { esc, st, basename } = CV.util;
  const $ = (id) => document.getElementById(id);

  function setState(text, kind) {
    const el = $('kwState');
    if (!el) return;
    el.textContent = text;
    el.className = 'badge' + (kind ? ' ' + kind : '');
  }

  const box = () => $('kwBox');
  const curFile = () => (window.Editor && Editor.S && Editor.S.path) || '';

  function goto(file, line) {
    if (!window.Editor) return;
    Editor.open(file).then(() => { if (line) Editor.gotoLine(line); });
  }

  function bulletsHtml(r) {
    return `
      <div class="kw-head">${esc(r.headline)}</div>
      ${r.bullets.map((b) => `<div class="kw-row"><span class="kw-l">${esc(b.label)}</span><span class="kw-t">${esc(b.text)}</span></div>`).join('')}
      ${(r.hints && r.hints.length) ? `<div class="kw-hints">${r.hints.map((h) => `<div class="hint"><div class="w">${esc(h)}</div></div>`).join('')}</div>` : ''}
      ${(r.symbols && r.symbols.length) ? `<div class="kw-syms">${r.symbols.slice(0, 12).map((s) =>
        `<span class="sym" data-f="${esc(r.file)}" data-l="${s.line}" title="${esc(s.kind)}${s.exported ? ' · 导出' : ''}">${esc(s.name)}<i>${s.line}</i></span>`).join('')}</div>` : ''}`;
  }

  async function brief(file) {
    const f = file || curFile();
    if (!f) { st('先在文件树里打开一个文件', 'err'); return; }
    setState('分析中', 'run');
    box().innerHTML = '<div class="muted pad">正在读这个文件…</div>';
    try {
      const r = await CV.api.get('/api/guide/file?path=' + encodeURIComponent(f));
      box().innerHTML = bulletsHtml(r);
      box().querySelectorAll('.sym').forEach((el) => {
        el.onclick = () => goto(el.dataset.f, Number(el.dataset.l));
      });
      setState(r.role, 'ok');
    } catch (e) {
      box().innerHTML = `<div class="muted pad">${esc(e.message)}</div>`;
      setState('导读失败', 'err');
    }
  }

  async function map() {
    setState('扫仓库', 'run');
    box().innerHTML = '<div class="muted pad">正在扫项目结构…</div>';
    try {
      const r = await CV.api.get('/api/guide/map');
      const t = r.totals;
      box().innerHTML = `
        <div class="kw-head">${t.files} 个文件 / ${t.symbols} 个符号 / ${t.edges} 条内部依赖${t.cycles ? ` / ⚠️ ${t.cycles} 个循环` : ''}</div>
        <div class="muted small">${esc(r.hint)}</div>
        <div class="kws">${r.files.map((f) => `
          <div class="kwf" data-f="${esc(f.file)}">
            <div class="kwf-h"><span class="kwf-n">${esc(f.file)}</span><span class="badge">被引用 ${f.inDegree}</span></div>
            <div class="kwf-m">${esc(f.role)} · ${f.symbols} 个符号 · ${f.lines} 行</div>
            ${f.exports.length ? `<div class="kwf-x">${f.exports.slice(0, 6).map((x) => `<span class="chip2">${esc(x)}</span>`).join('')}</div>` : ''}
          </div>`).join('')}</div>`;
      box().querySelectorAll('.kwf').forEach((el) => {
        el.onclick = () => brief(el.dataset.f);
      });
      setState('地图就绪', 'ok');
    } catch (e) {
      box().innerHTML = `<div class="muted pad">${esc(e.message)}</div>`;
      setState('地图失败', 'err');
    }
  }

  async function locate() {
    const stack = $('kwStack').value.trim();
    if (!stack) { st('把报错整段粘进下面的框', 'err'); $('kwStack').focus(); return; }
    setState('解析中', 'run');
    box().innerHTML = '<div class="muted pad">正在把栈对到你的文件…</div>';
    try {
      const r = await CV.api.post('/api/guide/stack', { stack });
      box().innerHTML = `
        <div class="kw-head">${esc(r.note)}</div>
        <div class="kw-focus" data-f="${esc(r.focus.file)}" data-l="${r.focus.line}">
          <div class="kwf-h"><span class="kwf-n">${esc(r.focus.file)}:${r.focus.line}</span>
            ${r.focus.fn ? `<span class="chip2">${esc(r.focus.fn)}()</span>` : ''}</div>
          <div class="diff"><div class="ln del"><span class="n">${r.focus.line}</span>${esc(r.focus.code)}</div></div>
        </div>
        ${r.callers.length ? `<div class="kw-l">谁调用了它（改之前先看这里）</div>
        <div class="kws">${r.callers.map((c) => `
          <div class="kwf" data-f="${esc(c.file)}" data-l="${c.line}">
            <div class="kwf-h"><span class="kwf-n">${esc(c.name)}()</span><span class="badge">第 ${c.line} 行</span></div>
            <div class="kwf-m">${esc(c.file)}</div>
          </div>`).join('')}</div>` : '<div class="muted small">没找到调用者（可能是入口或被页面直接调用）。</div>'}`;
      box().querySelectorAll('[data-l]').forEach((el) => {
        el.onclick = () => goto(el.dataset.f, Number(el.dataset.l));
      });
      setState('已定位', 'ok');
    } catch (e) {
      const d = e.data || {};
      box().innerHTML = `<div class="muted pad">${esc(d.error || e.message)}</div>`;
      setState('没定位到', 'err');
    }
  }

  async function pickContext() {
    const q = $('kwQ').value.trim();
    if (!q) { st('先写一句你要问的问题', 'err'); $('kwQ').focus(); return; }
    setState('挑选中', 'run');
    try {
      const r = await CV.api.post('/api/guide/context', { query: q });
      if (!r.picked.length) {
        box().innerHTML = `<div class="muted pad">${esc(r.note)}</div>`;
        setState('没命中', 'warn');
        return;
      }
      const text = r.picked.map((p) => `${p.file}:${p.line}  ${p.name}()${p.exported ? ' [导出]' : ''}`).join('\n');
      box().innerHTML = `
        <div class="kw-head">${esc(r.note)}</div>
        <pre class="log">${esc(text)}</pre>
        <div class="rw-acts"><button id="kwCopy" class="btn small">复制这段上下文</button></div>`;
      $('kwCopy').onclick = async () => {
        try { await navigator.clipboard.writeText(text); st('已复制，可直接贴给任何模型', 'ok'); } catch (_) { st('复制失败，请手动选中复制', 'err'); }
      };
      setState('已挑好', 'ok');
    } catch (e) {
      box().innerHTML = `<div class="muted pad">${esc(e.message)}</div>`;
      setState('失败', 'err');
    }
  }

  function bind() {
    $('kwBrief').onclick = () => brief();
    $('kwMap').onclick = map;
    $('kwLocate').onclick = locate;
    $('kwPick').onclick = pickContext;
  }

  bind();
  window.KnowPanel = { brief, map, locate, pickContext, current: curFile };
})();
