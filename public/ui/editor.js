/* editor.js — 单文件编辑：打开 / 脏标记 / 保存（带 mtime 冲突检测） / 实时 lint */
(function () {
  'use strict';
  const { esc, st, basename, ext } = CV.util;

  const S = { path: null, mtime: 0, dirty: false, diag: [], saveTimer: null, lintTimer: null, lintSeq: 0 };

  const $ = (id) => document.getElementById(id);

  function setDirty(v) {
    S.dirty = v;
    $('dirty').classList.toggle('hidden', !v);
  }

  function showEditor(on) {
    $('welcome').classList.toggle('hidden', on);
    $('editorWrap').classList.toggle('hidden', !on);
  }

  async function open(p) {
    if (S.dirty && !confirm(`「${basename(S.path)}」有未保存修改，放弃并打开新文件？`)) return;
    st('读取 ' + p + ' …');
    try {
      const r = await CV.api.get('/api/file?path=' + encodeURIComponent(p));
      if (r.directory) return st('目录：' + p);
      if (r.binary) { st('二进制文件，暂不支持编辑', 'err'); return; }
      S.path = p; S.mtime = r.mtime || 0; S.diag = [];
      $('editor').value = r.content || '';
      $('editor').readOnly = false;
      $('fileName').textContent = p;
      $('langBadge').textContent = (r.language || ext(p) || '').toString().toUpperCase();
      $('stFile').textContent = p + '  ·  ' + ((r.content || '').split('\n').length) + ' 行';
      setDirty(false);
      renderDiag([]);
      showEditor(true);
      if (window.Tree) Tree.setActive(p);
      $('editor').focus();
      st('已打开 ' + basename(p), 'ok');
      lintSoon(500);
    } catch (e) {
      st(e.message, 'err');
    }
  }

  async function save() {
    if (!S.path) return;
    st('保存中…');
    try {
      const r = await CV.api.put('/api/file', {
        path: S.path, content: $('editor').value, expectMtime: S.mtime,
      });
      S.mtime = r.mtime || S.mtime;
      setDirty(false);
      st('已保存 ' + basename(S.path), 'ok');
      lintSoon(200);
    } catch (e) {
      if (e.status === 409) {
        st('文件已被外部修改，未覆盖。请重新打开该文件', 'err');
      } else st('保存失败：' + e.message, 'err');
    }
  }

  /* ---------------- 诊断 ---------------- */
  function renderDiag(list) {
    const box = $('diag');
    S.diag = list || [];
    $('stDiag').textContent = S.diag.length ? `${S.diag.length} 条提示` : '';
    if (!S.diag.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    box.innerHTML = S.diag.slice(0, 80).map((d, i) => {
      const sev = d.severity === 'error' ? 'err' : 'warn';
      const line = d.line || d.lineNumber || 0;
      const rule = d.rule || d.code || '';
      return `<div class="d ${sev}"><span class="ln" data-i="${i}">${line}:${d.column || 1}</span>` +
        `<span class="rule">${esc(rule)}</span><span>${esc(d.message || d.msg || '')}</span></div>`;
    }).join('');
    box.querySelectorAll('.ln').forEach((el) => {
      el.onclick = () => {
        const d = S.diag[Number(el.dataset.i)];
        gotoLine(d.line || d.lineNumber || 1);
      };
    });
  }

  function gotoLine(n) {
    const ta = $('editor');
    const lines = ta.value.split('\n');
    let pos = 0;
    for (let i = 0; i < Math.min(n - 1, lines.length); i++) pos += lines[i].length + 1;
    ta.focus();
    ta.setSelectionRange(pos, pos + (lines[n - 1] || '').length);
    const lh = 21; // 13px * 1.65 ≈ 21
    ta.scrollTop = Math.max(0, (n - 1) * lh - ta.clientHeight / 2);
  }

  function lintSoon(delay) {
    clearTimeout(S.lintTimer);
    S.lintTimer = setTimeout(doLint, delay == null ? 600 : delay);
  }

  async function doLint() {
    if (!S.path) return;
    const seq = ++S.lintSeq;
    try {
      const r = await CV.api.post('/api/lint', { path: S.path, content: $('editor').value });
      if (seq !== S.lintSeq) return; // 丢弃过期结果
      renderDiag(r.diagnostics || []);
    } catch (_) { /* lint 失败不打断编辑 */ }
  }

  /* ---------------- 绑定 ---------------- */
  function bind() {
    const ta = $('editor');

    ta.addEventListener('input', () => {
      if (!S.dirty) setDirty(true);
      lintSoon(700);
    });

    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const s = ta.selectionStart, t = ta.selectionEnd;
        ta.setRangeText('  ', s, t, 'end');
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save();
      }
    });

    ta.addEventListener('keyup', cursorInfo);
    ta.addEventListener('click', cursorInfo);

    $('btnSave').onclick = save;
  }

  function cursorInfo() {
    const ta = $('editor');
    const upto = ta.value.slice(0, ta.selectionStart);
    const line = upto.split('\n').length;
    const col = ta.selectionStart - upto.lastIndexOf('\n');
    $('stFile').textContent = `${S.path || ''}  ·  ${line}:${col}`;
  }

  bind();
  window.Editor = { open, save, S, showEditor, gotoLine };
})();
