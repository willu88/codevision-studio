/* tree.js — 项目文件树（懒展开、点击打开） */
(function () {
  'use strict';
  const { esc } = CV.util;

  const ICO = {
    dir: '▸', js: 'JS', ts: 'TS', json: '{}', html: '<>', css: '#', md: 'M',
    png: '▣', jpg: '▣', svg: '▣', zip: '▤', lock: '🔒',
  };
  const TEXT_EXT = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'json', 'html', 'htm', 'css', 'scss',
    'md', 'txt', 'yml', 'yaml', 'xml', 'svg', 'sh', 'ps1', 'bat', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'env', 'toml', 'ini']);

  const state = { root: null, openDirs: new Set(), activePath: null };

  function render(list, parentPath, host) {
    host.innerHTML = '';
    if (!list || !list.length) {
      host.innerHTML = '<div class="muted pad" style="padding:10px">（空目录）</div>';
      return;
    }
    for (const node of list) {
      const p = parentPath ? parentPath + '/' + node.name : node.name;
      const el = document.createElement('div');
      if (node.type === 'dir') {
        const open = state.openDirs.has(p);
        el.className = 'dir';
        el.innerHTML = `<span class="caret">${open ? '▾' : '▸'}</span><span class="ico">${ICO.dir}</span><span>${esc(node.name)}</span>`;
        const kids = document.createElement('div');
        kids.className = 'kids';
        if (open) render(node.children, p, kids); else kids.classList.add('hidden');
        el.onclick = (e) => {
          e.stopPropagation();
          const nowOpen = !state.openDirs.has(p);
          if (nowOpen) state.openDirs.add(p); else state.openDirs.delete(p);
          el.querySelector('.caret').textContent = nowOpen ? '▾' : '▸';
          kids.classList.toggle('hidden', !nowOpen);
          if (nowOpen) render(node.children, p, kids);
        };
        host.appendChild(el);
        host.appendChild(kids);
      } else {
        const ext = String(node.ext || '').replace('.', '');
        el.className = 'file' + (p === state.activePath ? ' active' : '');
        el.dataset.path = p;
        el.innerHTML = `<span class="caret"></span><span class="ico">${esc(ICO[ext] || '·')}</span><span>${esc(node.name)}</span>`;
        el.onclick = () => { if (window.Editor) Editor.open(p); };
        el.title = p + (node.size ? ` · ${fmtSize(node.size)}` : '');
        host.appendChild(el);
      }
    }
  }

  function fmtSize(n) {
    if (n < 1024) return n + 'B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'K';
    return (n / 1024 / 1024).toFixed(1) + 'M';
  }

  async function load() {
    const host = document.getElementById('tree');
    try {
      const r = await CV.api.get('/api/tree');
      state.root = r.root;
      render(r.tree, '', host);
    } catch (e) {
      host.innerHTML = `<div class="muted pad" style="padding:10px">${esc(e.message)}</div>`;
    }
  }

  function setActive(p) {
    state.activePath = p;
    for (const el of document.querySelectorAll('#tree .file')) {
      el.classList.toggle('active', el.dataset.path === p);
    }
  }

  window.Tree = { load, setActive, state, isText: (p) => TEXT_EXT.has(CV.util.ext(p)) };
})();
