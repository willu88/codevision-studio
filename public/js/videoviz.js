/* VideoViz — 视频/动效可视化：时间轴、关键帧、缓动、导出 Web Animations / Lottie-like JSON */
(function (g) {
  const EASE = ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'cubic-bezier(.34,1.56,.64,1)', 'cubic-bezier(.17,.84,.44,1)'];
  const PROPS = ['x', 'y', 'scale', 'rotate', 'opacity', 'width', 'height', 'background', 'color'];
  const DEF = { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1, width: 100, height: 40, background: '#4ea1ff', color: '#fff' };
  const uid = () => 'k' + Math.random().toString(36).slice(2, 8);

  function mkTrack(name, o) { o = o || {}; return { id: uid(), name: name || '轨道', target: o.target || '', clips: [], muted: false, lock: false }; }
  function mkClip(o) { o = o || {}; return { id: uid(), name: o.name || '片段', start: o.start || 0, dur: o.dur || 1, prop: o.prop || 'x', from: o.from ?? 0, to: o.to ?? 100, ease: o.ease || 'ease-out', color: '#' + ((Math.random() * 0xffffff) | 0).toString(16).padStart(6, '0') }; }

  /** 导出为 Web Animations API 可用的关键帧描述 */
  function toWAAPI(tracks) {
    const byTarget = {};
    for (const t of tracks) { if (t.muted) continue; for (const c of t.clips) {
      const k = t.target || 'default'; (byTarget[k] = byTarget[k] || []).push(c);
    } }
    return Object.entries(byTarget).map(([sel, cs]) => {
      const groups = {};
      for (const c of cs) (groups[c.prop] = groups[c.prop] || []).push(c);
      const frames = [];
      for (const [prop, list] of Object.entries(groups)) {
        list.sort((a, b) => a.start - b.start);
        list.forEach((c, i) => {
          frames.push({ offset: Math.min(1, c.start), [prop]: c.from, easing: c.ease });
          frames.push({ offset: Math.min(1, c.start + c.dur), [prop]: c.to, easing: 'linear' });
        });
      }
      const sorted = frames.sort((a, b) => a.offset - b.offset);
      const dur = Math.max(0.001, ...cs.map(c => c.start + c.dur));
      return { selector: sel === 'default' ? undefined : sel, duration: Math.round(dur * 1000), frames: sorted.map(f => { const { offset, ...r } = f; return r; }), offsets: sorted.map(f => f.offset) };
    });
  }

  /** 导出 Lottie 风格 JSON（精简，供预览/交付） */
  function toLottie(tracks, w, h, fps) {
    w = w || 390; h = h || 844; fps = fps || 60;
    const layers = tracks.filter(t => !t.muted).map((t, i) => {
      const ks = {};
      for (const p of ['x', 'y', 'scale', 'rotate', 'opacity']) {
        const cs = t.clips.filter(c => c.prop === p).sort((a, b) => a.start - b.start);
        if (!cs.length) continue;
        ks[p === 'x' || p === 'y' ? 'p' : p === 'scale' ? 's' : p === 'rotate' ? 'r' : 'o'] = { k: cs.flatMap(c => [
          { t: Math.round(c.start * fps), s: [c.from], i: { x: .4, y: 1 }, o: { x: .6, y: 0 } },
          { t: Math.round((c.start + c.dur) * fps), s: [c.to] }]) };
      }
      return { ddd: 0, ind: i + 1, ty: 4, nm: t.name, ks, ip: 0, op: Math.round(Math.max(1, ...t.clips.map(c => c.start + c.dur)) * fps) };
    });
    return { v: '5.7.0', fr: fps, ip: 0, op: Math.max(1, ...tracks.flatMap(t => t.clips.map(c => c.start + c.dur))) * fps, w, h, layers };
  }

  function mount(host) {
    host.innerHTML = `<div class="vv">
      <div class="vv-bar">
        <b>🎬 动效/视频时间轴</b>
        <button id="vvPlay">▶</button><button id="vvStop">⏹</button>
        <span>时间 <input id="vvT" type="number" step="0.05" min="0" value="0" style="width:64px">s</span>
        <span id="vvCur" class="hint">0.00 / 3.00</span>
        <span class="sep"></span><button id="vvAddT">＋轨道</button><button id="vvAddC">＋片段</button>
        <button id="vvFromCv">从画布导入</button>
        <span class="sep"></span><button id="vvExpW">导出WAAPI</button><button id="vvExpL">导出Lottie</button><button id="vvExpH">导出HTML</button>
        <select id="vvSnap"><option value="0">不吸附</option><option value="0.1">0.1s</option><option value="0.25" selected>0.25s</option><option value="0.5">0.5s</option></select>
      </div>
      <div class="vv-main">
        <div class="vv-stage" id="vvStage"><div class="vv-box" id="vvBox">预览元素</div></div>
        <div class="vv-tl">
          <div class="vv-ruler" id="vvRuler"></div>
          <div class="vv-tracks" id="vvTracks"></div>
          <div class="vv-playhead" id="vvHead"></div>
        </div>
      </div>
      <div class="vv-insp" id="vvInsp"></div>
    </div>`;
    const $ = s => host.querySelector(s);
    const PX = 80; // 每秒像素
    const st = { tracks: [Object.assign(mkTrack('轨道1'), { clips: [mkClip({ name: '滑入', prop: 'x', from: -120, to: 0, dur: .6 }), mkClip({ name: '淡入', prop: 'opacity', from: 0, to: 1, dur: .5 })] })],
      t: 0, dur: 3, playing: false, sel: null, raf: 0, last: 0 };
    g.__vv = st;
    // 拖动状态必须放在这里（render 外层）：document.onmousemove 只挂一次，
    // 若写在 forEach 回调里，全局 mousemove 取不到 drag，一动鼠标就 ReferenceError
    let drag = null;

    function dur() { return Math.max(.5, ...st.tracks.flatMap(t => t.clips.map(c => c.start + c.dur))); }
    function snap(v) { const s = parseFloat($('#vvSnap').value); return s ? Math.round(v / s) * s : Math.round(v * 100) / 100; }

    function render() {
      st.dur = dur();
      const tr = $('#vvTracks'); tr.innerHTML = '';
      st.tracks.forEach(t => {
        const row = document.createElement('div'); row.className = 'vv-row' + (t.lock ? ' lock' : '');
        row.innerHTML = `<div class="vv-h"><input value="${t.name}" title="轨道名"><input value="${t.target}" placeholder="选择器" title="CSS选择器">
          <button title="静音">${t.muted ? '🔇' : '🔊'}</button><button title="锁定">${t.lock ? '🔒' : '🔓'}</button><button title="删除">🗑</button></div>
          <div class="vv-clips"></div>`;
        const hs = row.querySelectorAll('.vv-h input');
        hs[0].onchange = () => { t.name = hs[0].value; render(); };
        hs[1].onchange = () => { t.target = hs[1].value; render(); };
        const bs = row.querySelectorAll('.vv-h button');
        bs[0].onclick = () => { t.muted = !t.muted; render(); };
        bs[1].onclick = () => { t.lock = !t.lock; render(); };
        bs[2].onclick = () => { st.tracks = st.tracks.filter(x => x !== t); st.sel = null; render(); };
        const cw = row.querySelector('.vv-clips');
        cw.style.width = Math.max(st.dur, 3) * PX + 'px';
        t.clips.forEach(c => {
          const el = document.createElement('div'); el.className = 'vv-clip' + (st.sel === c.id ? ' sel' : '');
          el.style.cssText = `left:${c.start * PX}px;width:${Math.max(.1, c.dur) * PX}px;background:${c.color}`;
          el.innerHTML = `<b>${c.name}</b><small>${c.prop}: ${c.from}→${c.to}</small><i class="vv-rz"></i>`;
          el.onmousedown = e => {
            if (e.target.classList.contains('vv-rz')) return;
            st.sel = c.id; insp(); render();
            drag = { x: e.clientX, s: c.start }; e.preventDefault(); e.stopPropagation();
          };
          el.querySelector('.vv-rz').onmousedown = e => { drag = { x: e.clientX, s: c.dur, rz: 1 }; e.preventDefault(); e.stopPropagation(); };
          el.ondblclick = () => { c.ease = EASE[(EASE.indexOf(c.ease) + 1) % EASE.length]; render(); insp(); };
          cw.appendChild(el);
        });
        cw.onmousedown = e => { if (e.target === cw && !t.lock) { const r = cw.getBoundingClientRect(); const c = mkClip({ start: snap((e.clientX - r.left) / PX), prop: PROPS[st.tracks.flatMap(x => x.clips).length % PROPS.length] }); t.clips.push(c); st.sel = c.id; render(); insp(); } };
        tr.appendChild(row);
      });
      const ruler = $('#vvRuler'); ruler.style.width = Math.max(st.dur, 3) * PX + 'px'; ruler.innerHTML = '';
      for (let i = 0; i <= Math.ceil(st.dur) + 1; i++) { const d = document.createElement('span'); d.style.left = i * PX + 'px'; d.textContent = i + 's'; ruler.appendChild(d); }
      $('#vvCur').textContent = st.t.toFixed(2) + ' / ' + st.dur.toFixed(2);
      $('#vvT').value = st.t.toFixed(2);
      $('#vvHead').style.left = 'calc(140px + ' + st.t * PX + 'px)';
      document.onmousemove = e => { if (!drag) return;
        const t = st.tracks.flatMap(x => x.clips).find(c => c.id === st.sel); if (!t) return;
        const dx = (e.clientX - drag.x) / PX;
        if (drag.rz) t.dur = Math.max(.05, snap(drag.s + dx)); else t.start = Math.max(0, snap(drag.s + dx));
        render(); insp(); };
      document.onmouseup = () => { drag = null; document.onmousemove = null; };
      apply();
    }

    function apply() {
      const box = $('#vvBox'); if (!box) return;
      const v = Object.assign({}, DEF);
      for (const t of st.tracks) { if (t.muted) continue; for (const c of t.clips) {
        const p = Math.max(0, Math.min(1, (st.t - c.start) / Math.max(.001, c.dur)));
        const e = p <= 0 ? c.from : p >= 1 ? c.to : (typeof c.from === 'number' ? c.from + (c.to - c.from) * p : p < .5 ? c.from : c.to);
        if (c.prop in v) v[c.prop] = e;
      } }
      box.style.cssText = `transform:translate(${v.x}px,${v.y}px) scale(${v.scale}) rotate(${v.rotate}deg);opacity:${v.opacity};width:${v.width}px;height:${v.height}px;background:${v.background};color:${v.color};display:flex;align-items:center;justify-content:center;border-radius:8px;font:12px sans-serif`;
    }

    function insp() {
      const c = st.tracks.flatMap(t => t.clips).find(x => x.id === st.sel); const p = $('#vvInsp');
      if (!c) { p.innerHTML = '<span class="hint">选中片段后在此编辑属性；双击片段切换缓动</span>'; return; }
      p.innerHTML = `片段 <input id="iName" value="${c.name}"> 属性<select id="iProp">${PROPS.map(k => `<option${k === c.prop ? ' selected' : ''}>${k}</option>`).join('')}</select>
        开始<input id="iS" type="number" step="0.05" value="${c.start}"> 时长<input id="iD" type="number" step="0.05" value="${c.dur}">
        从<input id="iF" value="${c.from}"> 到<input id="iT" value="${c.to}"> 缓动<select id="iE">${EASE.map(k => `<option${k === c.ease ? ' selected' : ''}>${k}</option>`).join('')}</select>
        <button id="iDel">删除片段</button>`;
      const set = (k, v) => { c[k] = v; render(); insp(); };
      p.querySelector('#iName').oninput = e => set('name', e.target.value);
      p.querySelector('#iProp').onchange = e => set('prop', e.target.value);
      p.querySelector('#iS').onchange = e => set('start', parseFloat(e.target.value) || 0);
      p.querySelector('#iD').onchange = e => set('dur', parseFloat(e.target.value) || .1);
      p.querySelector('#iF').onchange = e => set('from', isNaN(parseFloat(e.target.value)) ? e.target.value : parseFloat(e.target.value));
      p.querySelector('#iT').onchange = e => set('to', isNaN(parseFloat(e.target.value)) ? e.target.value : parseFloat(e.target.value));
      p.querySelector('#iE').onchange = e => set('ease', e.target.value);
      p.querySelector('#iDel').onclick = () => { st.tracks.forEach(t => t.clips = t.clips.filter(x => x !== c)); st.sel = null; render(); insp(); };
    }

    function tick(ts) {
      if (!st.playing) return;
      st.t += (ts - (st.last || ts)) / 1000; st.last = ts;
      if (st.t > st.dur) st.t = 0;
      render(); st.raf = requestAnimationFrame(tick);
    }
    const dl = s => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([s], { type: 'application/json' })); a.download = 'animation.json'; a.click(); };
    $('#vvPlay').onclick = () => { st.playing = !st.playing; st.last = 0; $('#vvPlay').textContent = st.playing ? '⏸' : '▶'; if (st.playing) st.raf = requestAnimationFrame(tick); };
    $('#vvStop').onclick = () => { st.playing = false; st.t = 0; $('#vvPlay').textContent = '▶'; render(); };
    $('#vvT').onchange = e => { st.t = parseFloat(e.target.value) || 0; render(); };
    $('#vvAddT').onclick = () => { st.tracks.push(mkTrack('轨道' + (st.tracks.length + 1))); render(); };
    $('#vvAddC').onclick = () => { const t = st.tracks[0]; if (!t) return; const c = mkClip({ start: st.t }); t.clips.push(c); st.sel = c.id; render(); insp(); };
    $('#vvFromCv').onclick = () => {
      const cv = g.App && App.canvas; if (!cv || !cv.state) return toast('请先打开画布');
      const t = mkTrack('画布节点'); t.target = '[data-cvs-id]';
      (cv.state.nodes || []).slice(0, 12).forEach((n, i) => {
        t.clips.push(mkClip({ name: (n.label || n.type) + ' 入场', prop: 'opacity', from: 0, to: 1, start: i * .2, dur: .4 }));
        t.clips.push(mkClip({ name: (n.label || n.type) + ' 位移', prop: 'y', from: -30, to: 0, start: i * .2, dur: .5 }));
      });
      st.tracks.push(t); render(); toast('已从画布导入 ' + Math.min(12, (cv.state.nodes || []).length) + ' 个节点动效');
    };
    $('#vvExpW').onclick = () => dl(JSON.stringify(toWAAPI(st.tracks), null, 2));
    $('#vvExpL').onclick = () => dl(JSON.stringify(toLottie(st.tracks), null, 2));
    $('#vvExpH').onclick = () => {
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;display:flex;justify-content:center;background:#111;padding:20px}
#box{width:120px;height:50px;display:flex;align-items:center;justify-content:center;border-radius:8px;background:#4ea1ff;color:#fff;font:14px sans-serif}</style></head>
<body><div id="box">预览</div><script>
const anims=${JSON.stringify(toWAAPI(st.tracks))};
anims.forEach(a=>{const el=a.selector?document.querySelector(a.selector):document.getElementById('box');if(el)el.animate(a.frames,{duration:a.duration,fill:'both',iterations:Infinity});});
<${''}/script></body></html>`;
      const w = window.open('', '_blank'); if (w) { w.document.open(); w.document.write(html); w.document.close(); }
    };
    render(); insp();
  }
  g.VideoViz = { mount, toWAAPI, toLottie, mkTrack, mkClip };
if(typeof module!=="undefined"&&module.exports)module.exports=module.exports={toWAAPI,toLottie,mkTrack,mkClip};;
})(typeof window!=="undefined"?window:{});
