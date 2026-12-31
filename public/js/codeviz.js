/* CodeViz — 代码可视化：函数结构 / 依赖关系 / 复杂度热力图 */
(function (g) {
  const COLORS = { fn: '#4ea1ff', method: '#7ee0c0', comp: '#c792ea', hook: '#f7c96a', var: '#9aa4b2', node: '#f78c6c' };
  const DEPS = /(?:require\(\s*['"]([^'"]+)|from\s+['"]([^'"]+)|import\(\s*['"]([^'"]+))/g;
  const DEF = /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)|(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|[A-Za-z_$][\w$]*)\s*=>|(?:^|\n)\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/g;

  const KW = new Set(['if', 'else', 'for', 'while', 'do', 'switch', 'catch', 'finally', 'try', 'return', 'typeof', 'instanceof', 'new', 'delete', 'void', 'throw', 'await', 'async', 'yield', 'function', 'class', 'extends', 'const', 'let', 'var', 'of', 'in', 'case', 'break', 'continue', 'with', 'debugger', 'super', 'this', 'null', 'undefined', 'true', 'false', 'static', 'get', 'set']);
  function callNames(body) {
    const out = [], re = /(?:^|[^.\w])([A-Za-z_$][\w$]*)\s*\(/g;
    let m;
    while ((m = re.exec(body))) { const n = m[1]; if (!KW.has(n)) out.push(n); }
    return [...new Set(out)];
  }
  function analyze(text, file) {
    const nodes = [], links = [], lines = text.split('\n'), seen = new Set();
    const clean = text.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\/\/.*$|\/\*[\s\S]*?\*\//gm, ' ');
    const cl = clean.split('\n');
    const rl = lines.map((l) => l.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\/\/.*$/g, ' '));
    let pos = 0, scanFrom = 0;
    while (pos < clean.length) {
      const seg = clean.slice(pos);
      DEF.lastIndex = 0;
      m = DEF.exec(seg);
      if (!m) break;
      const realIdx = pos + m.index;
      pos = realIdx + m[0].length;
      const nm = m[1] || m[3] || m[5];
      if (!nm) continue;
      let at = -1;
      const pat = new RegExp('(^|[^\\w$.])' + nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(?:\\([^()]*\\)|\\([\\s\\S]*?\\))\\s*(?:\\{|=>)');
      for (let i = scanFrom; i < rl.length; i++) { if (pat.test(rl[i])) { at = i + 1; scanFrom = i + 1; break; } }
      if (at < 0) { pos = realIdx + m[0].length; continue; }
      const defLine = rl[at - 1];
      const bi = defLine.indexOf('{');
      let end = at;
      if (bi >= 0) {
        let d = 0, done = false;
        for (let i = at - 1; i < cl.length; i++) {
          const L = cl[i] || '';
          for (let j = i === at - 1 ? bi : 0; j < L.length; j++) {
            if (L[j] === '{') d++;
            else if (L[j] === '}' && --d <= 0) { done = true; break; }
          }
          end = i + 1;
          if (done) break;
        }
      }
      const cbody = clean.split('\n').slice(at - 1, end).join('\n');
      const kind = /^(use[A-Z]|on[A-Z])/.test(nm) ? 'hook' : /^[A-Z]/.test(nm) ? 'comp' : /^(get|set|is|has|to|from)[A-Z]/.test(nm) ? 'get' : 'fn';
      let uid = nm, k = 2; while (seen.has(uid)) uid = nm + '#' + (k++); seen.add(uid);
      nodes.push({ id: uid, name: nm, kind, file, line: at, end, len: end - at + 1,
        args: ((m[2] || m[4] || '').split(',').map((x) => x.trim()).filter(Boolean)).length,
        cc: (cbody.match(/\b(?:if|else|case|for|while|catch)\b|&&|\|\||\?/g) || []).length,
        calls: callNames(cbody) });
    }
    const names = new Set(nodes.map(n => n.id));
    for (const n of nodes) for (const c of n.calls) if (names.has(c) && c !== n.id && c !== n.name) links.push({ s: n.id, t: c });
    const imps = [];
    while ((m = DEPS.exec(text))) { const p = m[1] || m[2] || m[3]; if (p) imps.push(p); }
    return { nodes, links, imps: [...new Set(imps)] };
  }

  function draw(cv, data, opt) {
    opt = opt || {};
    const x = cv.getContext('2d'), W = cv.width = cv.clientWidth, H = cv.height = cv.clientHeight;
    x.clearRect(0, 0, W, H); x.fillStyle = '#0f1218'; x.fillRect(0, 0, W, H);
    const N = data.nodes, byId = Object.fromEntries(N.map(n => [n.id, n]));
    const maxLen = Math.max(1, ...N.map(n => n.len)), maxCc = Math.max(1, ...N.map(n => n.cc));
    if (opt.mode === 'heat' || opt.mode === 'tree') {
      const cols = Math.ceil(Math.sqrt(N.length) || 1), cw = W / cols, ch = 90;
      N.forEach((n, i) => {
        const px = (i % cols) * cw + 8, py = Math.floor(i / cols) * ch + 8;
        const heat = opt.mode === 'heat' ? n.cc / maxCc : n.len / maxLen;
        x.fillStyle = `rgba(${Math.round(80 + 175 * heat)},${Math.round(160 - 110 * heat)},${Math.round(255 - 200 * heat)},.9)`;
        x.fillRect(px, py, cw - 16, ch - 20);
        x.fillStyle = '#fff'; x.font = '12px sans-serif'; x.fillText(n.id, px + 8, py + 20);
        x.fillStyle = '#cbd3e0'; x.font = '10px sans-serif';
        x.fillText(`${n.len}行 · 分支${n.cc} · :${n.line}`, px + 8, py + 40);
        x.fillText(n.file || '', px + 8, py + 56);
      });
      cv._hit = N.map((n, i) => ({ n, r: [(i % cols) * cw + 8, Math.floor(i / cols) * ch + 8, cw - 16, ch - 20] }));
      return;
    }
    // 力导向
    const pos = cv._pos || (cv._pos = Object.fromEntries(N.map((n, i) => [n.id, { x: W / 2 + Math.cos(i) * 120, y: H / 2 + Math.sin(i) * 120 }])));
    for (const n of N) if (!pos[n.id]) pos[n.id] = { x: W / 2, y: H / 2 };
    for (let k = 0; k < (cv._warm || (cv._warm = 0)) + 60; k++) {
      for (const n of N) { const p = pos[n.id]; p.x += (W / 2 - p.x) * .005; p.y += (H / 2 - p.y) * .005; }
      for (let i = 0; i < N.length; i++) for (let j = i + 1; j < N.length; j++) {
        const a = pos[N[i].id], b = pos[N[j].id], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = 2600 / (d * d);
        a.x -= dx * f; a.y -= dy * f; b.x += dx * f; b.y += dy * f;
      }
      for (const l of data.links) { const a = pos[l.s], b = pos[l.t]; if (!a || !b) continue; const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - 90) * .05; a.x += dx / d * f; a.y += dy / d * f; b.x -= dx / d * f; b.y -= dy / d * f; }
    }
    cv._warm = (cv._warm || 0) + 12;
    for (const l of data.links) { const a = pos[l.s], b = pos[l.t]; if (!a || !b) continue;
      x.strokeStyle = '#3a4560'; x.beginPath(); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); x.stroke(); }
    cv._hit = [];
    for (const n of N) { const p = pos[n.id], r = 10 + Math.min(14, n.cc / 2);
      x.fillStyle = COLORS[n.kind] || COLORS.fn; x.beginPath(); x.arc(p.x, p.y, r, 0, 7); x.fill();
      x.fillStyle = '#0b0e13'; x.font = 'bold 10px sans-serif'; x.textAlign = 'center'; x.fillText(n.id.slice(0, 8), p.x, p.y + 3); x.textAlign = 'left';
      cv._hit.push({ n, r: [p.x - r, p.y - r, r * 2, r * 2] }); }
  }

  function mount(host) {
    host.innerHTML = `<div class="cv-toolbar">
      <b>代码可视化</b><span class="hint">函数/类 · 调用关系 · 复杂度</span>
      <select id="cvzMode"><option value="graph">调用图</option><option value="tree">结构卡片</option><option value="heat">复杂度热力</option></select>
      <button id="cvzScan">扫描当前文件</button><button id="cvzAll">扫描项目</button><span id="cvzStat" class="hint"></span></div>
      <div style="flex:1;position:relative"><canvas id="cvzCv" style="width:100%;height:100%;display:block"></canvas>
      <div id="cvzTip" style="position:absolute;pointer-events:none;display:none;background:#1b2130;border:1px solid #2c3550;padding:6px 8px;font:11px monospace;color:#dbe3f2;max-width:260px"></div></div>`;
    const cv = host.querySelector('#cvzCv'), tip = host.querySelector('#cvzTip');
    let data = { nodes: [], links: [] };
    const redraw = () => draw(cv, data, { mode: host.querySelector('#cvzMode').value });
    host.querySelector('#cvzMode').onchange = () => { cv._pos = null; cv._warm = 0; redraw(); };
    host.querySelector('#cvzScan').onclick = async () => {
      const t = g.App && App.editor && App.editor.getValue && App.editor.getValue();
      const f = g.App && App.state && App.state.file;
      if (!t) return toast('请先打开代码文件');
      data = analyze(t, f || '当前文件'); cv._pos = null; cv._warm = 0; redraw();
      host.querySelector('#cvzStat').textContent = `${data.nodes.length} 个函数 · ${data.links.length} 条调用`;
    };
    host.querySelector('#cvzAll').onclick = async () => {
      try {
        const r = await fetch('/api/graph').then(r => r.json());
        let all;
        try {  // 后端一次聚合（与单文件同一套解析）
          const j = await fetch('/api/viz/project?limit=200').then(x => x.json());
          if (j && j.nodes) all = { nodes: j.nodes, links: j.links };
        } catch (_) {}
        if (!all) {  // 回退：逐文件拉取
          const files = (r.files || r.nodes || []).slice(0, 60);
          all = { nodes: [], links: [] };
          for (const f of files) {
            const p = f.path || f.rel || f; if (!/\.(js|ts|jsx|tsx|vue)$/.test(p)) continue;
            try { const t = await fetch('/api/file?path=' + encodeURIComponent(p)).then(x => x.json());
              const d = analyze(t.content || '', p); all.nodes.push(...d.nodes); all.links.push(...d.links); } catch (_) {}
          }
        }
        data = all; cv._pos = null; cv._warm = 0; redraw();
        host.querySelector('#cvzStat').textContent = `${all.nodes.length} 函数 · ${all.links.length} 调用`;
      } catch (e) { toast('扫描失败: ' + e.message); }
    };
    cv.onmousemove = e => {
      const b = cv.getBoundingClientRect(), mx = e.clientX - b.left, my = e.clientY - b.top;
      const h = (cv._hit || []).find(h => mx >= h.r[0] && mx <= h.r[0] + h.r[2] && my >= h.r[1] && my <= h.r[1] + h.r[3]);
      if (h) { tip.style.display = 'block'; tip.style.left = mx + 10 + 'px'; tip.style.top = my + 10 + 'px';
        tip.innerHTML = `<b>${h.n.id}</b> [${h.n.kind}]<br>${h.n.file}:${h.n.line}-${h.n.end}<br>${h.n.len}行 · 分支${h.n.cc} · 参数${h.n.args}`;
        cv.style.cursor = 'pointer'; } else { tip.style.display = 'none'; cv.style.cursor = ''; }
    };
    cv.onclick = e => { const b = cv.getBoundingClientRect();
      const h = (cv._hit || []).find(h => e.clientX - b.left >= h.r[0] && e.clientX - b.left <= h.r[0] + h.r[2] && e.clientY - b.top >= h.r[1] && e.clientY - b.top <= h.r[1] + h.r[3]);
      if (h && g.App && App.openFile) App.openFile(h.n.file, h.n.line); };
    new ResizeObserver(() => { cv._pos = null; redraw(); }).observe(cv);
    redraw();
  }
  g.CodeViz = { analyze, draw, mount };
if(typeof module!=="undefined"&&module.exports)module.exports=module.exports={analyze};;
})(typeof window!=="undefined"?window:{});
