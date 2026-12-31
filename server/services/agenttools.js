'use strict';
/**
 * AgentTools — 给模型用的「本地文件读写 / 诊断」工具集
 * 这是让豆包、千问、混元等 OpenAI 兼容模型真正改动本地项目的执行层：
 *   模型返回 tool_calls → 本层在服务端真实执行 → 结果回灌模型 → 继续，直到模型收尾
 * 安全：所有路径被限制在项目根目录内；写/删会先备份到 .cvs/backup；可开 dryRun 只预览不改盘
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { lintFile } = require('./linter');

const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', '.cvs', '.DS_Store', 'coverage']);
const MAX_READ = 200 * 1024;      // 单次读取上限
const MAX_FILES = 2000;           // 列目录上限

function ok(data) { return { ok: true, data }; }
function fail(msg, extra) { return { ok: false, error: msg, ...(extra || {}) }; }

class AgentTools {
  constructor(root, opts = {}) {
    this.root = path.resolve(root);
    this.opts = Object.assign({ dryRun: false, backup: true, maxDepth: 12, timeout: 60000 }, opts);
    this.backupDir = path.join(this.root, '.cvs', 'backup');
    this.journal = [];            // 本次会话所有改动，供 UI 展示与撤销
  }

  /** 路径安全：只允许项目根内 */
  resolve(p) {
    const abs = path.resolve(this.root, String(p || '').replace(/^\/+/, ''));
    if (!abs.startsWith(this.root + path.sep) && abs !== this.root) {
      const err = new Error('路径越界，只允许访问项目目录内：' + p); err.code = 'EPATH'; throw err;
    }
    return abs;
  }
  rel(abs) { return path.relative(this.root, abs).replace(/\\/g, '/'); }

  async backup(abs) {
    if (!this.opts.backup) return;
    try {
      const st = await fsp.stat(abs);
      if (!st.isFile()) return;
      const rel = this.rel(abs);
      const dest = path.join(this.backupDir, Date.now() + '_' + rel.replace(/[\\/]/g, '__'));
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(abs, dest);
      this.journal.push({ t: Date.now(), op: 'backup', path: rel, backup: path.relative(this.root, dest) });
    } catch (_) {}
  }

  // ================= 工具实现 =================
  async readFile(p, opts = {}) {
    const abs = this.resolve(p);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) return fail('文件不存在：' + p);
    if (st.isDirectory()) return this.listDir(p, opts);
    if (st.size > MAX_READ) return fail(`文件过大(${st.size}B > ${MAX_READ}B)，请用 offset/limit 分段读`, { size: st.size });
    const txt = await fsp.readFile(abs, 'utf8');
    const lines = txt.split(/\r?\n/);
    const off = Math.max(0, (opts.offset || 1) - 1);
    const lim = Math.min(opts.limit || 2000, 2000);
    const slice = lines.slice(off, off + lim);
    return ok({
      path: this.rel(abs), totalLines: lines.length, shown: `${off + 1}-${off + slice.length}`,
      content: slice.map((l, i) => `${off + i + 1}\t${l}`).join('\n'),
      truncated: lines.length > off + slice.length,
    });
  }

  async writeFile(p, content, opts = {}) {
    const abs = this.resolve(p);
    const existed = await fsp.stat(abs).then((s) => s.isFile()).catch(() => false);
    if (this.opts.dryRun) {
      this.journal.push({ t: Date.now(), op: 'write(dryRun)', path: this.rel(abs), bytes: Buffer.byteLength(content) });
      return ok({ path: this.rel(abs), dryRun: true, bytes: Buffer.byteLength(content), message: 'dryRun 模式，未真正写入' });
    }
    await this.backup(abs);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf8');
    this.journal.push({ t: Date.now(), op: existed ? 'overwrite' : 'create', path: this.rel(abs), bytes: Buffer.byteLength(content) });
    const d = lintFile(this.rel(abs), content);
    return ok({ path: this.rel(abs), bytes: Buffer.byteLength(content), created: !existed, lint: d.slice(0, 20), lintSummary: { error: d.filter((x) => x.severity === 'error').length, warning: d.filter((x) => x.severity === 'warning').length } });
  }

  /** 精准改代码：按原文替换，避免模型重写整个文件；也接受"按行插入/替换"（本地小模型更常这么写） */
  async editFile(p, oldText, newText, opts = {}) {
    // 实测本地模型会漏掉 path 只给 old_text/new_text，结果报"文件不存在：undefined"，
    // 用户看到的是莫名其妙的失败。这里把它变成一句指得清楚的错误。
    if (!p || !String(p).trim()) {
      return fail('缺少 path：要改哪个文件？请给相对项目根的路径，例 {"path":"src/app.js","old_text":"...","new_text":"..."}',
        { hint: '先用 search 找到文件，再带 path 调 edit_file' });
    }
    const abs = this.resolve(p);
    let txt = await fsp.readFile(abs, 'utf8').catch(() => null);
    if (txt == null) return fail('文件不存在：' + p);

    // 第二条路：按行改（模型实测更爱用 lineStart/lineEnd/insertText 或 line_number/text）。
    // 语义：把第 lineStart..lineEnd 行整段换成 insertText（可多行）；lineEnd 省略＝替换第 lineStart 一行；
    // lineStart = 行数+1 或 lineEnd = 0 时表示"追加到末尾"。行号 1 起。
    if ((oldText == null || oldText === '') && opts.lineStart != null) {
      const lines = txt.split(/\r?\n/);
      const n = lines.length;
      let a = Math.max(1, Math.min(Number(opts.lineStart) || n + 1, n + 1));
      let b = opts.lineEnd != null && Number(opts.lineEnd) > 0 ? Math.min(Number(opts.lineEnd), n) : (a > n ? n : a);
      if (Number(opts.lineStart) > n) { a = n + 1; b = n; }        // 追加
      const block = String(opts.insertText == null ? newText == null ? '' : newText : opts.insertText).split(/\r?\n/);
      const nextLines = lines.slice(0, a - 1).concat(block, lines.slice(b));
      const next = nextLines.join('\n');
      if (this.opts.dryRun) return ok({ path: this.rel(abs), dryRun: true, lineStart: a, lineEnd: b });
      await this.backup(abs);
      await fsp.writeFile(abs, next, 'utf8');
      this.journal.push({ t: Date.now(), op: 'edit-lines', path: this.rel(abs), from: a, to: b });
      const d = lintFile(this.rel(abs), next);
      return ok({ path: this.rel(abs), by: 'lines', replacedLines: { from: a, to: b }, inserted: block.length,
        lintSummary: { error: d.filter((x) => x.severity === 'error').length, warning: d.filter((x) => x.severity === 'warning').length }, lint: d.slice(0, 20) });
    }

    const cnt = txt.split(oldText).length - 1;
    if (cnt === 0) return fail('未找到要替换的原文（注意缩进与换行需完全一致）', { hint: '可先用 read_file 确认内容' });
    if (cnt > 1 && !opts.replaceAll) return fail(`原文出现 ${cnt} 次，请给更唯一的上下文或设 replaceAll=true`);
    const next = opts.replaceAll ? txt.split(oldText).join(newText) : txt.replace(oldText, newText);
    if (this.opts.dryRun) return ok({ path: this.rel(abs), dryRun: true, replaced: cnt });
    await this.backup(abs);
    await fsp.writeFile(abs, next, 'utf8');
    this.journal.push({ t: Date.now(), op: 'edit', path: this.rel(abs), replaced: cnt });
    const d = lintFile(this.rel(abs), next);
    return ok({ path: this.rel(abs), replaced: cnt, lintSummary: { error: d.filter((x) => x.severity === 'error').length, warning: d.filter((x) => x.severity === 'warning').length }, lint: d.slice(0, 20) });
  }

  async listDir(p = '', opts = {}) {
    const abs = this.resolve(p);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || !st.isDirectory()) return fail('不是目录：' + p);
    const depth = opts.depth != null ? opts.depth : 2;
    const out = [];
    const walk = async (dir, base, d) => {
      if (out.length >= MAX_FILES || d < 0) return;
      let ents = [];
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))) {
        if (out.length >= MAX_FILES) break;
        if (IGNORE.has(e.name) || (e.name.startsWith('.') && e.name !== '.env')) continue;
        const relp = base ? base + '/' + e.name : e.name;
        if (e.isDirectory()) { out.push({ type: 'dir', path: relp }); await walk(path.join(dir, e.name), relp, d - 1); }
        else out.push({ type: 'file', path: relp, size: (await fsp.stat(path.join(dir, e.name)).catch(() => ({ size: 0 }))).size });
      }
    };
    await walk(abs, '', depth);
    return ok({ path: p || '.', entries: out, truncated: out.length >= MAX_FILES });
  }

  async search(query, opts = {}) {
    const abs = this.resolve(opts.path || '.');
    const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const hits = [];
    const walk = async (dir) => {
      if (hits.length >= 100) return;
      let ents = [];
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        if (hits.length >= 100) break;
        if (IGNORE.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { await walk(full); continue; }
        if (!/\.(js|ts|jsx|tsx|vue|html|css|json|md|txt|mjs|cjs)$/i.test(e.name)) continue;
        const txt = await fsp.readFile(full, 'utf8').catch(() => '');
        const lines = txt.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            hits.push({ path: this.rel(full), line: i + 1, text: lines[i].slice(0, 300) });
            if (hits.length >= 100) break;
          }
        }
      }
    };
    await walk(abs);
    return ok({ query, hits, total: hits.length });
  }

  async lint(p) {
    if (p) {
      const abs = this.resolve(p);
      const txt = await fsp.readFile(abs, 'utf8').catch(() => null);
      if (txt == null) return fail('文件不存在：' + p);
      const d = lintFile(this.rel(abs), txt);
      return ok({ path: this.rel(abs), diagnostics: d, error: d.filter((x) => x.severity === 'error').length, warning: d.filter((x) => x.severity === 'warning').length });
    }
    const { scanFiles } = require('./graph');
    const files = await scanFiles(this.root);
    let error = 0, warning = 0; const report = {};
    for (const f of files) {
      if (!/\.(js|mjs|cjs|jsx|ts|tsx|vue|html|htm|css|json)$/i.test(f.ext)) continue;
      const txt = await fsp.readFile(f.abs, 'utf8').catch(() => '');
      const d = lintFile(f.rel, txt);
      if (d.length) { report[f.rel] = d.slice(0, 30); error += d.filter((x) => x.severity === 'error').length; warning += d.filter((x) => x.severity === 'warning').length; }
    }
    return ok({ files: Object.keys(report).length, error, warning, report });
  }

  async run(cmd, args = []) {
    // 白名单：原有开发命令 + 执行台目录（python/gradle/adb…）。
    // 高风险的"解释器类"（pwsh/powershell/cmd）不能仅凭白名单就跑：必须在执行台里被 Owner 显式授权过，
    // 否则模型一句 `pwsh -Command ...` 就等于拿到任意脚本执行权 —— 这条闸门与执行台共用同一份授权文件。
    const base = ['npm', 'node', 'npx', 'pnpm', 'yarn', 'git', 'tsc', 'eslint'];
    const { CATALOG, loadGrants } = require('../features/exec');
    const allow = new Set(base.concat(CATALOG.filter((c) => c.risk !== 'high').map((c) => c.cmd)));
    const high = new Set(CATALOG.filter((c) => c.risk === 'high').map((c) => c.cmd));
    if (!allow.has(cmd) && !high.has(cmd)) {
      return fail('命令不在白名单：' + cmd, { allow: [...allow] });
    }
    if (high.has(cmd)) {
      const grants = await loadGrants(this.root).catch(() => []);
      if (!grants.some((g) => g.cmd === cmd)) {
        return fail(`解释器命令 ${cmd} 需要先在本机「执行台」面板授权（外部智能体不能自行授权）`, { needGrant: cmd });
      }
    }
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: this.root, shell: process.platform === 'win32', env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
      let out = '', err = '';
      const t = setTimeout(() => { try { child.kill('SIGTERM'); } catch (_) {} }, this.opts.timeout);
      child.stdout.on('data', (c) => { out += c; if (out.length > 60000) out = out.slice(-60000); });
      child.stderr.on('data', (c) => { err += c; if (err.length > 20000) err = err.slice(-20000); });
      child.on('error', (e) => { clearTimeout(t); resolve(fail('执行失败：' + e.message)); });
      child.on('close', (code) => {
        clearTimeout(t);
        this.journal.push({ t: Date.now(), op: 'run', cmd: cmd + ' ' + args.join(' '), exit: code });
        // 智能体跑的命令也要进 .cvs/exec.log：复盘时"这条命令是谁按的"必须能查到，
        // by:'agent' 与面板的 by 缺省区分开，审计才是一条完整的线。
        try {
          const logf = path.join(this.root, '.cvs', 'exec.log');
          fsp.mkdir(path.dirname(logf), { recursive: true }).then(() => fsp.appendFile(logf,
            JSON.stringify({ t: Date.now(), kind: 'run', by: 'agent', cmd, args, cwd: '.', exit: code,
              outBytes: out.length, errBytes: err.length, first: out.slice(0, 200) }) + '\n', 'utf8')).catch(() => {});
        } catch (_) {}
        resolve(ok({ cmd: `${cmd} ${args.join(' ')}`, exitCode: code, stdout: out.slice(-20000), stderr: err.slice(-8000) }));
      });
    });
  }

  async deleteFile(p) {
    const abs = this.resolve(p);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) return fail('不存在：' + p);
    if (this.opts.dryRun) return ok({ path: p, dryRun: true });
    await this.backup(abs);
    if (st.isDirectory()) await fsp.rm(abs, { recursive: true, force: true });
    else await fsp.unlink(abs);
    this.journal.push({ t: Date.now(), op: 'delete', path: p });
    return ok({ path: p, deleted: true });
  }

  // ================= OpenAI 工具协议 =================
  static get SCHEMAS() {
    return [
      { type: 'function', function: {
        name: 'read_file', description: '读取项目内文本文件，带行号，可 offset/limit 分段',
        parameters: { type: 'object', properties: {
          path: { type: 'string' }, offset: { type: 'number', description: '起始行(从1)' }, limit: { type: 'number' },
        }, required: ['path'] },
      } },
      { type: 'function', function: {
        name: 'write_file', description: '创建或整体覆盖写入文件（会先自动备份到 .cvs/backup）',
        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      } },
      { type: 'function', function: {
        name: 'edit_file', description: '改文件。两种写法任选：①按原文替换（path+old_text+new_text，推荐）；②按行插/换（path+lineStart[+lineEnd]+insertText，行号1起，lineStart=行数+1 等于追加到末尾）',
        parameters: { type: 'object', properties: {
          path: { type: 'string' }, old_text: { type: 'string', description: '要替换的原文，须与文件完全一致含缩进' },
          new_text: { type: 'string' }, replace_all: { type: 'boolean' },
          lineStart: { type: 'number', description: '按行改时：起始行(1起)' },
          lineEnd: { type: 'number', description: '按行改时：结束行，省略=整行替换 lineStart' },
          insertText: { type: 'string', description: '按行改时：换成的新内容，可多行' },
        }, required: ['path'] },
      } },
      { type: 'function', function: {
        name: 'list_dir', description: '列出目录树',
        parameters: { type: 'object', properties: { path: { type: 'string' }, depth: { type: 'number' } }, required: ['path'] },
      } },
      { type: 'function', function: {
        name: 'search', description: '在项目内按文本/正则搜索代码',
        parameters: { type: 'object', properties: { query: { type: 'string' }, path: { type: 'string' } }, required: ['query'] },
      } },
      { type: 'function', function: {
        name: 'lint', description: '对文件或整个项目做静态检查，返回错误与警告',
        parameters: { type: 'object', properties: { path: { type: 'string', description: '留空则检查整个项目' } }, required: [] },
      } },
      { type: 'function', function: {
        name: 'run', description: '运行白名单命令(npm/node/npx/git/tsc/eslint)，用于跑测试与构建',
        parameters: { type: 'object', properties: { cmd: { type: 'string' }, args: { type: 'array', items: { type: 'string' } } }, required: ['cmd'] },
      } },
      { type: 'function', function: {
        name: 'delete_file', description: '删除文件或目录（会先备份）',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      } },
    ];
  }

  /** 执行模型返回的一个 tool_call */
  async call(tc) {
    const name = tc?.function?.name || '';
    let args = {};
    try { args = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments || '{}') : (tc.function?.arguments || {}); }
    catch (e) { return { role: 'tool', tool_call_id: tc.id, name, content: JSON.stringify(fail('参数 JSON 解析失败：' + e.message)) }; }
    // 本地小模型常把参数名写成 file_path / old_string / insertions 之类（OpenAI 官方工具文档里的叫法），
    // 直接按 path 取值就是 undefined，报出来的错却是"文件不存在：undefined"，看起来像工具坏了。
    // 所以这里先做一层别名归一，再做一次"缺必填"体检，并把正确参数原样回给模型，让它自己改对。
    args = AgentTools.normArgs(name, args);
    const miss = AgentTools.missingRequired(name, args);
    if (miss.length) {
      const ex = AgentTools.EXAMPLE[name] || {};
      const alt = name === 'edit_file' ? '；或按行改：{"path":"a.js","lineStart":3,"insertText":"新的一行"}' : '';
      return { role: 'tool', tool_call_id: tc.id, name, content: JSON.stringify(fail(
        `${name} 缺少参数：${miss.join('、')}。请按这个形状重新调用：${JSON.stringify(ex)}${alt}`, { missing: miss, example: ex })) };
    }
    let r;
    try {
      switch (name) {
        case 'read_file': r = await this.readFile(args.path, args); break;
        case 'write_file': r = await this.writeFile(args.path, args.content || '', args); break;
        case 'edit_file': r = await this.editFile(args.path, args.old_text, args.new_text, args); break;
        case 'list_dir': r = await this.listDir(args.path || '', args); break;
        case 'search': r = await this.search(args.query, args); break;
        case 'lint': r = await this.lint(args.path); break;
        case 'run': r = await this.run(args.cmd, Array.isArray(args.args) ? args.args : []); break;
        case 'delete_file': r = await this.deleteFile(args.path); break;
        default: r = fail('未知工具：' + name);
      }
    } catch (e) { r = fail(e.message, { code: e.code }); }
    return { role: 'tool', tool_call_id: tc.id, name, content: JSON.stringify(r).slice(0, 60000) };
  }

  /** 参数别名归一：把模型习惯用的写法映射到本工具的真实参数名 */
  static normArgs(name, args) {
    const a = Object.assign({}, args);
    const pick = (...keys) => { for (const k of keys) if (a[k] != null && a[k] !== '') return a[k]; return undefined; };
    const path = pick('path', 'file_path', 'file', 'filename', 'filepath', 'target_file', 'target');
    if (path != null && a.path == null) a.path = path;
    if (a.content == null) { const c = pick('contents', 'text', 'data', 'body'); if (c != null) a.content = c; }
    if (name === 'edit_file') {
      if (a.old_text == null) {
        const o = pick('old_string', 'old_str', 'old', 'search', 'find', 'target_text');
        if (o != null) a.old_text = o;
      }
      if (a.new_text == null) {
        const n = pick('new_string', 'new_str', 'new', 'replace', 'replacement', 'replace_with');
        if (n != null) a.new_text = n;
      }
      // 按行改的写法：lineStart/lineEnd/insertText、line_number/text、insertions[] 的第一条
      if (a.lineStart == null) { const v = pick('line_start', 'start_line', 'line', 'lineNumber', 'line_number', 'from_line'); if (v != null) a.lineStart = v; }
      if (a.lineEnd == null) { const v = pick('line_end', 'end_line', 'to_line'); if (v != null) a.lineEnd = v; }
      if (a.insertText == null) { const v = pick('insert_text', 'text', 'content', 'new_lines'); if (v != null) a.insertText = v; }
      if (a.lineStart == null && Array.isArray(a.insertions) && a.insertions.length) {
        const it0 = a.insertions[0] || {};
        a.lineStart = it0.line_number || it0.line || it0.lineStart;
        a.insertText = it0.text != null ? it0.text : it0.insertText;
        if (a.lineEnd == null) a.lineEnd = a.lineStart;
      }
    }
    if (a.query == null) { const q = pick('q', 'keyword', 'pattern', 'text_query'); if (q != null) a.query = q; }
    if (a.cmd == null) { const c = pick('command', 'program', 'bin'); if (c != null) a.cmd = c; }
    if (a.args == null) { const g = pick('argv', 'parameters', 'params_list'); if (Array.isArray(g)) a.args = g; }
    for (const k of ['offset', 'limit', 'depth', 'timeout']) {
      if (typeof a[k] === 'string' && a[k].trim() && !isNaN(Number(a[k]))) a[k] = Number(a[k]);
    }
    return a;
  }

  /** 缺必填体检（顺序与 SCHEMAS 一致），空数组＝齐了 */
  static missingRequired(name, args) {
    if (name === 'edit_file') {
      const byText = args.old_text != null && String(args.old_text).trim() && args.new_text != null;
      const byLine = args.lineStart != null && args.insertText != null;
      return byText || byLine ? [] : ['old_text+new_text 或 lineStart+insertText'];
    }
    const need = { read_file: ['path'], write_file: ['path', 'content'], list_dir: [], search: ['query'], lint: [], run: ['cmd'], delete_file: ['path'] }[name] || [];
    return need.filter((k) => args[k] == null || (typeof args[k] === 'string' && !args[k].trim()));
  }

  static get EXAMPLE() {
    return {
      read_file: { path: 'src/app.js' },
      write_file: { path: 'src/app.js', content: '...' },
      edit_file: { path: 'src/app.js', old_text: '原样的一整行', new_text: '改后的那一行' },
      list_dir: { path: 'src' },
      search: { query: 'console.log' },
      lint: { path: 'src/app.js' },
      run: { cmd: 'npm', args: ['test'] },
      delete_file: { path: 'tmp/x.js' },
    };
  }
}

module.exports = { AgentTools, IGNORE };
