'use strict';

/**
 * 构建服务：
 *  1) 优先调用本机 esbuild（npm i esbuild 或全局）做真实打包
 *  2) 没有 esbuild 时用内置编译器：JSX/TS 类型擦除、Vue SFC 拆分、CSS 处理、HTML 内联
 *  产物输出到 <project>/.cvs/dist，并生成可供预览的预览页
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const log = require('./logger');

function tryLoadEsbuild() {
  const candidates = ['esbuild', path.join(process.cwd(), 'node_modules', 'esbuild')];
  for (const name of candidates) {
    try { return require(name); } catch (_) {}
  }
  try {
    const r = spawnSync(process.execPath, ['-e', "console.log(require.resolve('esbuild'))"], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return require(r.stdout.trim());
  } catch (_) {}
  return null;
}

class BuildService extends EventEmitter {
  constructor() {
    super();
    this.esbuild = tryLoadEsbuild();
    this.building = false;
    this.lastResult = null;
    if (this.esbuild) log.info('检测到 esbuild，将使用真实打包');
    else log.warn('未检测到 esbuild，使用内置轻量编译器（JSX/TS/Vue SFC 基础支持）');
  }

  get engine() { return this.esbuild ? 'esbuild' : 'builtin'; }

  async build(root, options = {}) {
    if (this.building) return { ok: false, error: '正在构建中' };
    this.building = true;
    const t0 = Date.now();
    try {
      const outDir = path.join(root, '.cvs', 'dist');
      await fsp.mkdir(outDir, { recursive: true });
      let result;
      if (this.esbuild && options.engine !== 'builtin') {
        result = await this._buildWithEsbuild(root, outDir, options);
      } else {
        result = await this._buildBuiltin(root, outDir, options);
      }
      result.duration = Date.now() - t0;
      result.engine = this.engine;
      this.lastResult = result;
      this.emit('event', 'build:done', result);
      return result;
    } catch (e) {
      const r = { ok: false, error: e.message, stack: String(e.stack || '').split('\n').slice(0, 8), duration: Date.now() - t0, engine: this.engine };
      this.emit('event', 'build:error', r);
      return r;
    } finally { this.building = false; }
  }

  // ---------- esbuild 真实打包 ----------
  async _buildWithEsbuild(root, outDir, options) {
    const entry = await this._resolveEntry(root, options.entry);
    const esbuild = this.esbuild;
    const r = await esbuild.build({
      entryPoints: entry.points,
      bundle: true,
      write: true,
      outdir: outDir,
      outfile: entry.points.length === 1 && options.single ? path.join(outDir, 'bundle.js') : undefined,
      format: options.format || 'iife',
      target: options.target || 'es2020',
      sourcemap: options.sourcemap !== false,
      minify: !!options.minify,
      jsx: 'automatic',
      loader: { '.png': 'dataurl', '.jpg': 'dataurl', '.svg': 'dataurl', '.css': 'css', '.json': 'json' },
      absWorkingDir: root,
      metafile: true,
      logLevel: 'silent',
    }).catch((e) => ({ __error: e }));

    if (r.__error) {
      const err = r.__error;
      return { ok: false, error: err.message, errors: (err.errors || []).map((m) => ({
        text: m.text, file: m.location?.file, line: m.location?.line, column: m.location?.column,
      })), warnings: (err.warnings || []).length };
    }

    const outputs = Object.keys(r.metafile?.outputs || {}).map((f) => ({
      file: path.relative(outDir, f), size: r.metafile.outputs[f].bytes,
    }));
    const html = await this._emitPreviewHtml(root, outDir, entry.html, outputs);
    return {
      ok: true, engine: 'esbuild', outputs,
      entry: entry.points.map((p) => path.relative(root, p)),
      html: html ? path.relative(root, html) : null,
      errors: [], warnings: (r.warnings || []).length,
    };
  }

  // ---------- 内置编译器兜底 ----------
  async _buildBuiltin(root, outDir, options) {
    const entry = await this._resolveEntry(root, options.entry);
    const built = [];
    const diags = [];
    for (const p of entry.points) {
      const code = await fsp.readFile(p, 'utf8');
      const ext = path.extname(p).toLowerCase();
      let out = code;
      if (ext === '.jsx' || (ext === '.js' && /\b[A-Z]\w*\s*=>|\bReact\b/.test(code) && /<[A-Za-z]/.test(code))) {
        out = this._compileJSX(code, p);
      } else if (ext === '.ts') {
        out = this._stripTypes(code);
      } else if (ext === '.vue') {
        out = this._compileVueSFC(code, p).js;
      }
      const target = path.join(outDir, path.basename(p).replace(/\.(jsx|ts|vue)$/, '.js'));
      await fsp.writeFile(target, out, 'utf8');
      built.push({ file: path.relative(outDir, target), size: Buffer.byteLength(out) });
    }
    // 拷贝 css / html
    const assets = await this._copyAssets(root, outDir);
    const html = await this._emitPreviewHtml(root, outDir, entry.html, built.concat(assets));
    return {
      ok: true, engine: 'builtin', outputs: built.concat(assets),
      entry: entry.points.map((p) => path.relative(root, p)),
      html: html ? path.relative(root, html) : null,
      errors: [], warnings: diags.length, note: '内置编译器仅做基础转换，完整打包请 npm i esbuild',
    };
  }

  async _resolveEntry(root, hint) {
    const candidates = [];
    if (hint) candidates.push(hint);
    candidates.push('src/main.jsx', 'src/main.tsx', 'src/main.js', 'src/index.js', 'src/index.jsx', 'src/App.jsx',
      'main.js', 'index.js', 'app.js', 'src/App.tsx', 'App.jsx');
    let points = [];
    for (const c of candidates) {
      const abs = path.join(root, c);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) { points.push(abs); break; }
    }
    if (!points.length) {
      // 收集 html 里直接引用的 js
      const htmlFile = ['index.html', 'public/index.html'].map((f) => path.join(root, f)).find((f) => fs.existsSync(f));
      if (htmlFile) {
        const html = await fsp.readFile(htmlFile, 'utf8');
        const refs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)].map((m) => m[1])
          .filter((s) => !/^https?:/.test(s)).map((s) => path.join(root, s.replace(/^\//, '')));
        points = refs.filter((f) => fs.existsSync(f) && !/node_modules/.test(f));
      }
    }
    if (!points.length) throw new Error('未找到入口文件（可指定 entry，或确保存在 index.html / src/main.js）');
    const html = ['index.html', 'public/index.html'].map((f) => path.join(root, f)).find((f) => fs.existsSync(f));
    return { points, html: html || null };
  }

  async _emitPreviewHtml(root, outDir, htmlFile, outputs) {
    const target = path.join(outDir, 'index.html');
    if (htmlFile) {
      let html = await fsp.readFile(htmlFile, 'utf8');
      const jsFiles = outputs.filter((o) => /\.js$/.test(o.file)).map((o) => o.file);
      if (jsFiles.length && !/<script[^>]+src=/.test(html)) {
        html = html.replace('</body>', jsFiles.map((f) => `<script src="/__build__/${f}"></script>`).join('') + '</body>');
      } else {
        // 把相对资源改写为构建产物路径
        html = html.replace(/(src|href)=["']\.?\/?([^"']+)["']/g, (m, k, v) => {
          if (/^(https?:)?\/\//.test(v) || v.startsWith('#')) return m;
          const hit = outputs.find((o) => o.file === v.replace(/^\//, ''));
          return hit ? `${k}="/__build__/${hit.file}"` : m;
        });
      }
      await fsp.writeFile(target, html, 'utf8');
      return target;
    }
    const js = outputs.find((o) => /\.js$/.test(o.file));
    const css = outputs.filter((o) => /\.css$/.test(o.file));
    if (!js) return null;
    const html = `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n${css.map((c) => `<link rel="stylesheet" href="/__build__/${c.file}">`).join('')}\n</head><body><div id="root"></div><script src="/__build__/${js.file}"></script></body></html>`;
    await fsp.writeFile(target, html, 'utf8');
    return target;
  }

  async _copyAssets(root, outDir) {
    const out = [];
    const walk = async (dir, rel) => {
      let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === '.cvs') continue;
        const abs = path.join(dir, e.name);
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) await walk(abs, r);
        else if (/\.(css|json|svg|png|jpg|jpeg|gif|webp|woff2?|ttf)$/i.test(e.name)) {
          try {
            await fsp.mkdir(path.dirname(path.join(outDir, r)), { recursive: true });
            await fsp.copyFile(abs, path.join(outDir, r));
            out.push({ file: r, size: (await fsp.stat(abs)).size });
          } catch (_) {}
        }
      }
    };
    await walk(root, '');
    return out;
  }

  // ---------- 内置极简 JSX 编译器 ----------
  _compileJSX(code, file) {
    // JSX → h() 调用（React.createElement 兼容）
    let out = code;
    out = out.replace(/(\bimport\s+React\b[^\n]*\n)|(\bfrom\s+['"]react['"])/g, '');
    const FRAG_OPEN = /<>/g, FRAG_CLOSE = /<\/>/g;
    out = out.replace(FRAG_OPEN, 'h(Fragment,null,');
    out = out.replace(FRAG_CLOSE, ')');
    out = out.replace(/<([A-Za-z][\w.:-]*)\s*(\{[^}]*\}|(?:[^>]*?))?\/>/g, (m, tag, attrs) => `h(${/^[a-z]/.test(tag) ? `'${tag}'` : tag},${this._jsxAttrs(attrs)})`);
    out = out.replace(/<([A-Za-z][\w.:-]*)\s*((?:[^>{}]|\{[^}]*\})*?)>([\s\S]*?)<\/\1>/g, (m, tag, attrs, children) => {
      const ch = children.trim() ? this._jsxChildren(children) : 'null';
      return `h(${/^[a-z]/.test(tag) ? `'${tag}'` : tag},${this._jsxAttrs(attrs)},${ch})`;
    });
    const pre = `/* CVS builtin JSX runtime */\nconst Fragment=(p)=>p.children||null;\nconst h=(t,p,...c)=>({$$typeof:'cvs.element',type:t,props:Object.assign({},p||{},c.length?{children:c.flat().filter(x=>x!==null&&x!==undefined&&x!==false)}:{})});\nconst render=(el,root)=>{if(root&&el){root.innerHTML='';const n=typeof el.type==='function'?el.type(el.props):el;root.appendChild(document.createTextNode(typeof n==='object'&&n?'[CVS JSX 节点] '+String(n.type||''):String(n??'')));}};\n`;
    return pre + out;
  }
  _jsxAttrs(raw) {
    if (!raw || !raw.trim()) return 'null';
    const s = raw.trim();
    if (s.startsWith('{') && s.endsWith('}')) return s.slice(1, -1).replace(/^\s*\.\.\./, '...');
    const props = [];
    s.replace(/([:@]?[\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|\{([^}]*)\}))?/g, (m, k, q1, q2, q3) => {
      const name = /^class$/.test(k) ? 'className' : k.replace(/^on([A-Z])/, (_, c) => 'on' + c.toUpperCase()).replace(/^:/, '').replace(/^@/, 'on');
      if (q1 !== undefined) props.push(`${JSON.stringify(name)}:${JSON.stringify(q1)}`);
      else if (q2 !== undefined) props.push(`${JSON.stringify(name)}:${JSON.stringify(q2)}`);
      else if (q3 !== undefined) props.push(`${JSON.stringify(name)}:(${q3})`);
      else props.push(`${JSON.stringify(name)}:true`);
      return '';
    });
    return '{' + props.join(',') + '}';
  }
  _jsxChildren(s) {
    const parts = s.split(/(?=<[A-Za-z])|(?<=>)/).map((x) => x.trim()).filter(Boolean);
    return parts.map((p) => p.startsWith('<') ? p : JSON.stringify(p)).join(',');
  }

  _stripTypes(code) {
    return code
      .replace(/:\s*[A-Za-z_$][\w$<>\[\].,|&{}'"]*(\s*=[^,);]+)?/g, (m, hasEq) => hasEq ? m.slice(m.indexOf('=')) : '')
      .replace(/\b(public|private|protected|readonly|abstract)\s+/g, '')
      .replace(/<[A-Za-z_$][\w$]*(\s+extends[^>]*)?>/g, '')
      .replace(/\binterface\s+\w+\s*\{[^}]*\}/g, '')
      .replace(/\btype\s+\w+\s*=[^;]+;/g, '');
  }

  _compileVueSFC(code, file) {
    const pick = (re) => { const m = code.match(re); return m ? m[1] : ''; };
    const tpl = pick(/<template>([\s\S]*?)<\/template>/);
    const script = pick(/<script[^>]*>([\s\S]*?)<\/script>/);
    const style = pick(/<style[^>]*>([\s\S]*?)<\/style>/);
    const js = `${this._stripTypes(script || 'export default {}')}\n\n/* template */\nexport const __template = ${JSON.stringify(tpl)};\n/* style */\nexport const __style = ${JSON.stringify(style)};\n`;
    return { js, tpl, script, style };
  }

  dispose() { this.lastResult = null; }
}

module.exports = { BuildService };
