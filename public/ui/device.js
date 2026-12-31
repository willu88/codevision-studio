/* device.js — 右侧栏「真机画面」面板
 *
 * 解决什么：HUD / APK 里的 WebView 页面在电脑上根本没有源文件，视口预览（preview.html）
 * 看的是"假想尺寸"。想知道手机上到底长什么样，只能把真机画面拉回来。
 *
 * 为什么用链式 setTimeout 而不是 setInterval：
 *   一张截图在 Mate40 Pro 上约 1.1~1.3 秒（2376×1152 PNG）。setInterval(1s) 会在上一张
 *   还没回来时又发一张，请求堆积、越跑越卡。这里等 onload 之后再排下一次，天然限速。
 *
 * 为什么默认不开实时：右侧栏是常驻区域，一直轮询会持续占用 adb 与 USB 带宽，
 * 调试原生 app 时反而拖慢。要看动效再点「实时」。
 */

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const s = {
    serial: '',
    info: null,
    live: false,
    timer: null,
    fails: 0,
    shotAt: 0,
    shotMs: 0,
  };

  function badge(text) {
    const el = $('dvState');
    if (el) el.textContent = text;
  }
  function hint(text) {
    const el = $('dvHint');
    if (el) el.textContent = text || '';
  }
  function meta(html) {
    const el = $('dvMeta');
    if (el) el.innerHTML = html;
  }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function buttons() {
    const ready = !!s.info;
    ['dvLive', 'dvOnce', 'dvOpen'].forEach((id) => {
      const b = $(id);
      if (b) b.disabled = !ready;
    });
  }

  /** 连：拿设备事实，把型号/视口/前台包显示出来 */
  async function connect() {
    badge('探测中');
    hint('');
    try {
      const r = await fetch('/api/device/info' + (s.serial ? '?serial=' + encodeURIComponent(s.serial) : ''), {
        headers: { Accept: 'application/json' },
      }).then((x) => x.json());

      if (!r.ok) {
        s.info = null;
        buttons();
        dbgButs();
        badge(r.code === 'NO_DEVICE' ? '没连手机' : '不可用');
        $('dvStage') && ($('dvStage').style.display = 'none');
        meta('<span class="err">' + esc(r.error || r.code) + '</span>');
        if (r.devices && r.devices.length) {
          hint('看到 ' + r.devices.length + ' 个设备：' + r.devices.map((d) => d.serial + '(' + d.state + ')').join(', '));
        }
        return false;
      }

      s.info = r;
      s.serial = r.serial;
      buttons();
      dbgButs();
      badge('已连接');
      $('dvStage') && ($('dvStage').style.display = 'flex');
      $('dvStage').className = 'dv-stage ' + (r.orientation === 'portrait' ? 'portrait' : '');

      const vp = r.viewport || {};
      meta(
        '<b>' + esc(r.model || r.serial) + '</b> · Android ' + esc(r.android) +
        ' · ' + esc(r.orientation === 'landscape' ? '横屏' : '竖屏') +
        '<br>视口 <b>' + esc(vp.w) + '×' + esc(vp.h) + ' dp</b>' +
        ' · 密度 ' + esc(r.density) + ' (' + esc(r.scale) + 'x)' +
        '<br>前台 <span class="mono">' + esc(r.front && r.front.focus ? r.front.focus.split('/')[0] : '—') + '</span>' +
        (r.webview && r.webview.cdpReady ? '<br><span class="ok">可 CDP 调试（' + esc((r.webview.debugSockets[0] || {}).socket || '') + '）</span>' : '')
      );

      if (!s.shotAt) await once();
      return true;
    } catch (e) {
      badge('探测失败');
      meta('<span class="err">' + esc(e.message || e) + '</span>');
      return false;
    }
  }

  function url() {
    return '/api/device/shot?t=' + Date.now() + (s.serial ? '&serial=' + encodeURIComponent(s.serial) : '');
  }

  /** 抓一帧：返回 Promise，onload/onerror 都结算 */
  function once() {
    return new Promise((resolve) => {
      const img = $('dvShot');
      if (!img) return resolve(false);
      const t0 = Date.now();
      img.onload = () => {
        s.shotAt = Date.now();
        s.shotMs = s.shotAt - t0;
        s.fails = 0;
        hint('上一帧 ' + s.shotMs + 'ms · ' + new Date(s.shotAt).toLocaleTimeString('zh-CN', { hour12: false }));
        resolve(true);
      };
      img.onerror = () => {
        s.fails += 1;
        resolve(false);
      };
      img.src = url();
    });
  }

  /** 实时：链式，等上一张回来再排下一张 */
  async function tick() {
    if (!s.live) return;
    const ok = await once();
    if (!s.live) return;
    if (!ok) {
      if (s.fails >= 4) {
        stopLive('连续 4 次抓不到画面，已停实时（手机锁屏？USB 断？）');
        return;
      }
      s.timer = setTimeout(tick, 900);
      return;
    }
    // 目标节奏 1.2s：扣掉本次耗时，避免越跑越慢
    const gap = Math.max(250, 1200 - s.shotMs);
    s.timer = setTimeout(tick, gap);
  }

  function startLive() {
    if (!s.info) return;
    s.live = true;
    s.fails = 0;
    badge('实时中');
    const b = $('dvLive');
    if (b) { b.textContent = '停'; b.classList.add('on'); }
    const dot = $('dvDot');
    if (dot) dot.classList.add('on');
    tick();
  }

  function stopLive(why) {
    s.live = false;
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    badge(s.info ? '已连接' : '未连接');
    const b = $('dvLive');
    if (b) { b.textContent = '实时'; b.classList.remove('on'); }
    if (why) hint(why);
  }

  /** 大窗：把真机画面放到独立预览台，按真机 dp 尺寸显示 */
  function openBig() {
    const q = '/preview.html?device=real' + (s.serial ? '&serial=' + encodeURIComponent(s.serial) : '');
    const w = window.open(q, 'cvs-preview-real', 'width=1100,height=760,menubar=no,toolbar=no,location=no,status=no');
    if (!w) hint('浏览器拦了新窗口，请允许弹窗，或直接访问 ' + location.origin + q);
    else { try { w.focus(); } catch (_) {} }
  }

  /* ==================== 真机调试（CDP + 应用内诊断口） ====================
   *
   * 截图只能看"画面长什么样"，看不到"为什么长这样"。所以这里接两条真值通道：
   *   1) CDP：在真机 WebView 里跑 JS，等于把 DevTools 控制台搬到右栏
   *   2) 应用内诊断口：有些端侧 app 自带 /info、/state（BLE 连接态、模型是否就绪等）
   *
   * 只读优先：默认的「读真值」「看状态」都不改手机状态；自由输入框是给明确知道
   * 自己在写什么的时候用的，执行结果原样回显，不加工。
   */

  const D = { lines: [], busy: false };

  function out(s2) {
    const el = $('dvDbgOut');
    if (!el) return;
    D.lines.push(String(s2 == null ? '' : s2));
    if (D.lines.length > 80) D.lines = D.lines.slice(-80);
    el.textContent = D.lines.join('\n');
    el.scrollTop = el.scrollHeight;
  }

  function dbgButs() {
    const on = !!s.info;
    ['dvDbgFacts', 'dvDbgSnap', 'dvDbgRun'].forEach((id) => {
      const b = $(id);
      if (b) b.disabled = !on || D.busy;
    });
    const i = $('dvDbgExpr');
    if (i) i.disabled = !on;
    const st = $('dvDbgState');
    if (st) st.textContent = on ? '可用' : '关';
  }

  async function postJson(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let j;
    try { j = await r.json(); } catch (_) { j = { ok: false, error: 'HTTP ' + r.status + ' 非 JSON' }; }
    return j;
  }

  /** CDP 里执行一段 JS */
  async function evalJs(expr) {
    return postJson('/api/device/cdp/eval', { expr, serial: s.serial });
  }

  /** 透传 app 自带诊断口（只 GET） */
  async function diagGet(path) {
    const r = await fetch('/api/device/diag?path=' + encodeURIComponent(path) +
      (s.serial ? '&serial=' + encodeURIComponent(s.serial) : ''), { headers: { Accept: 'application/json' } });
    try { return await r.json(); } catch (_) { return { ok: false, error: 'HTTP ' + r.status }; }
  }

  function pretty(v) {
    if (v == null) return 'null';
    if (typeof v === 'string') {
      // 后端对 returnByValue 的结果原样回，字符串里如果是 JSON 就展开一层，看着更顺
      try { return JSON.stringify(JSON.parse(v), null, 1); } catch (_) { return v; }
    }
    try { return JSON.stringify(v, null, 1); } catch (_) { return String(v); }
  }

  /** 一次读齐：WebView 基础事实 + app 自身状态 + 端侧模型/配置
   *
   * 注意两个口子职责不同，别只读一个就下结论：
   *   /state → StateStore 运行态（bleConnected、battery、diag 里的视觉/语音计数器）
   *   /info  → 服务端装配态（mt_model_ready、tts_ready、cam_on、map_key_set 等）
   * 只读 /state 会把"翻译模型没下下来"判成"没缺口"——字段根本不在那个口子里。
   */
  async function facts() {
    if (!s.info || D.busy) return;
    D.busy = true; dbgButs();
    out('—— 读真值 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' ——');

    const page = await evalJs(
      'JSON.stringify({' +
      'title:document.title,' +
      'viewport:[innerWidth,innerHeight],' +
      'dpr:devicePixelRatio,' +
      'nodes:document.querySelectorAll("*").length,' +
      'bridge:(window.Android?Object.keys(window.Android):(window.JSBridge?["JSBridge"]:null)),' +
      'diagState:(document.getElementById("diagState")||{}).textContent||""' +
      '})'
    );
    if (page.ok) out('WebView：' + pretty(page.value));
    else out('WebView：✗ ' + (page.code || '') + ' ' + (page.error || ''));

    const st = await diagGet('/state');
    const inf = await diagGet('/info');

    const d = st.ok && st.data ? st.data : null;
    const i = inf.ok && inf.data ? inf.data : null;

    if (d) {
      const v = d.voice && typeof d.voice === 'object' ? d.voice : null;
      out(
        '运行态：BLE ' + (d.bleConnected ? '已连接' : '未连接') +
        ' · 电量 ' + (d.battery == null ? '—' : d.battery + '%') +
        (v && (v.raw || v.tts) ? ' · 语音「' + String(v.raw || '').slice(0, 12) + '」→ ' + String(v.tts || '').slice(0, 20) : '')
      );
    } else {
      out('运行态：✗ ' + (st.code || '') + ' ' + (st.error || '(此 app 未内建 /state)'));
    }

    // 端侧模型与配置：这才是"端侧离线"这类文案的真因所在
    if (i) {
      const seg = [];
      seg.push('翻译模型 ' + (i.mt_model_ready ? '✓ 就绪' : '✗ 未就绪'));
      if (!i.mt_model_ready && i.mt_model_err) {
        seg.push('原因 ' + String(i.mt_model_err).slice(0, 60) + (i.mt_model_attempts ? '（试了 ' + i.mt_model_attempts + ' 次）' : ''));
      }
      if (i.tts_ready === false) seg.push('TTS ✗');
      if (i.cam_on === false) seg.push('相机未开');
      if (i.map_key_set === false) seg.push('地图 key 未配');
      out('端侧/配置：' + seg.join(' · '));

      // diag 计数器（/state 里的那套）
      const g = d && d.diag;
      if (g) {
        const notes = [];
        if (g.vision_loaded === false) notes.push('视觉模型未加载');
        else if (g.vision_frames > 0 && g.vision_dets === 0) notes.push('视觉有帧但零检出');
        if (g.perm_mic === false) notes.push('无麦克风权限');
        if (g.perm_camera === false) notes.push('无相机权限');
        if (g.vosk_model_loaded === false && g.vosk_frames > 0) notes.push('Vosk 有帧但模型未加载');
        if (g.audio_silent_ms > 3000) notes.push('音频已静音 ' + Math.round(g.audio_silent_ms / 1000) + 's');
        if (notes.length) out('⚠ ' + notes.join('；'));
      }
    } else {
      out('端侧/配置：✗ ' + (inf.code || '') + ' ' + (inf.error || '(此 app 未内建 /info)'));
    }

    D.busy = false; dbgButs();
  }

  /** 看 app 完整状态快照（原样 JSON，自己看） */
  async function snap() {
    if (!s.info || D.busy) return;
    D.busy = true; dbgButs();
    out('—— /state 全量 ——');
    const r = await diagGet('/state');
    if (r.ok) out(pretty(r.data).slice(0, 8000));
    else out('✗ ' + (r.code || '') + ' ' + (r.error || ''));
    D.busy = false; dbgButs();
  }

  /** 自由执行 */
  async function run() {
    const i = $('dvDbgExpr');
    const expr = i ? i.value.trim() : '';
    if (!expr || D.busy) return;
    D.busy = true; dbgButs();
    out('> ' + expr);
    const r = await evalJs(expr);
    if (r.ok) out(pretty(r.value));
    else out('✗ ' + (r.code || '') + ' ' + (r.error || ''));
    D.busy = false; dbgButs();
  }

  function bindDbg() {
    const f = $('dvDbgFacts');
    if (f) f.addEventListener('click', facts);
    const sn = $('dvDbgSnap');
    if (sn) sn.addEventListener('click', snap);
    const c = $('dvDbgClear');
    if (c) c.addEventListener('click', () => { D.lines = []; out('（已清屏）'); });
    const runB = $('dvDbgRun');
    if (runB) runB.addEventListener('click', run);
    const inp = $('dvDbgExpr');
    if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    dbgButs();
  }

  function bind() {
    const c = $('dvConnect');
    if (c) c.addEventListener('click', async () => {
      stopLive();
      await connect();
    });

    const l = $('dvLive');
    if (l) l.addEventListener('click', () => {
      if (s.live) stopLive();
      else startLive();
    });

    const o = $('dvOnce');
    if (o) o.addEventListener('click', () => { if (s.info) once(); });

    const big = $('dvOpen');
    if (big) big.addEventListener('click', openBig);

    // 缩略图在 240px 宽的右栏里最多只能显示 238×115（横屏长图的几何极限），
    // 所以让图片本身也能点开大窗——这是从缩略图看到细节的唯一顺手的路。
    const img = $('dvShot');
    if (img) {
      img.style.cursor = 'zoom-in';
      img.title = '点一下在大窗里看原尺寸；细节在右栏里看不清是正常的';
      img.addEventListener('click', () => { if (s.info) openBig(); });
    }

    buttons();
    bindDbg();

    // 打开工具就把手机接上：调试时不该还要手动点一次「连」。
    // 延迟 1.5 秒，避免和首屏加载抢带宽；失败只把状态写成「没连手机」，不打扰。
    setTimeout(() => { if (!s.info) connect(); }, 1500);
  }

  window.DevicePanel = { load: connect, once, startLive, stopLive, openBig, facts, snap, run, state: s, debug: D };

  document.addEventListener('DOMContentLoaded', bind);
  if (document.readyState !== 'loading') bind();
})();
