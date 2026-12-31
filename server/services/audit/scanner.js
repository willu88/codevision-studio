'use strict';
/**
 * 审计扫描器 — 规则引擎执行 + 去重 + 抑制 + 基线
 * 容量：单文件可分析上限 512KB；超大会降级为只跑轻量规则
 * 抑制：行内 // cvs-ignore:<RULE_ID>  或文件级 // cvs-ignore-file:<RULE_ID>
 * 基线：.cvs/audit-baseline.json 记录已知问题，新的才报警（防"历史债淹没新债"）
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { RULES, GROUPS } = require('./rules');
const { scanFiles, IGNORE_DIRS } = require('../graph');

const MAX_BYTES = 512 * 1024;
const ANALYZABLE = /\.(js|mjs|cjs|jsx|ts|tsx|vue|html|htm|css|json)$/i;
const LIGHT_ONLY = /\.(min\.(js|css)|map|svg|png|jpg|jpeg|gif|woff2?|ttf|eot|ico|pdf|zip|gz)$/i;

function parseIgnores(text) {
  const fileLevel = new Set();
  const fm = text.match(/cvs-ignore-file:([\w,\s]+)/i);
  if (fm) fm[1].split(/[,\s]+/).filter(Boolean).forEach((k) => fileLevel.add(k.toUpperCase()));
  const lineLevel = new Map(); // ruleId -> Set(line)
  const commentLines = new Set();
  const re = /(?:cvs-ignore|eslint-disable-next-line|nosec)\s*:?\s*([\w,]*)/gi;
  let m;
  while ((m = re.exec(text))) {
    const ln0 = text.slice(0, m.index).split('\n').length;
    if (/^\s*\/\//.test(text.slice(0, m.index).split('\n').pop() || '')) commentLines.add(ln0);
    const ln = text.slice(0, m.index).split('\n').length;
    commentLines.add(ln);
    const ids = (m[1] || '').split(/[,\s]+/).filter(Boolean);
    const arr = ids.length ? ids : ['*'];
    for (const id of arr) {
      const k = id.toUpperCase();
      if (!lineLevel.has(k)) lineLevel.set(k, new Set());
      lineLevel.get(k).add(ln);           // 本行
      lineLevel.get(k).add(ln + 1);       // 下一行（disable-next-line 语义）
    }
  }
  return { fileLevel, lineLevel, commentLines };
}

function analyzeFile(rel, text) {
  const lines = text.split(/\r?\n/);
  const ext = path.extname(rel);
  const ctx = { rel, text, lines, ext };
  const ig = parseIgnores(text);
  const commentLines = ig.commentLines;
  const out = [];
  for (const r of RULES) {
    if (ig.fileLevel.has(r.id) || ig.fileLevel.has('*')) continue;
    let hits = [];
    try { hits = r.check(ctx) || []; } catch (e) { hits = [{ line: 1, msg: '规则执行异常: ' + e.message, suggest: '上报该规则' }]; }
    const ll = ig.lineLevel.get(r.id) || new Set();
    const all = ig.lineLevel.get('*') || new Set();
    for (const h of hits) {
      if (ll.has(h.line) || all.has(h.line) || commentLines.has(h.line)) continue;
      out.push({ rule: r.id, group: r.group, severity: h.severity || r.severity, title: r.title,
        line: h.line, column: h.column || 0, msg: h.msg, suggest: h.suggest, evidence: h.evidence || '' });
    }
  }
  return out;
}

/** 重复代码块检测（简化：滑动窗口归一化后哈希），用于识别"复制粘贴屎山" */
function detectDuplicates(files, minLines = 8) {
  const seen = new Map(); const dups = [];
  const norm = (s) => s.replace(/\s+/g, ' ').replace(/\b\d+\b/g, 'N').replace(/['"`][^'"`]*['"`]/g, 'S').trim();
  for (const f of files) {
    if (!ANALYZABLE.test(f.rel) || f.size > MAX_BYTES) continue;
    let arr; try { arr = fs.readFileSync(f.abs, 'utf8').split(/\r?\n/); } catch (_) { continue; }
    for (let i = 0; i + minLines <= arr.length; i++) {
      const key = arr.slice(i, i + minLines).map(norm).join('|');
      if (key.length < 60) continue;
      if (seen.has(key)) {
        const prev = seen.get(key);
        if (prev.file !== f.rel || i - prev.line > minLines) {
          dups.push({ lines: minLines, a: `${prev.file}:${prev.line}`, b: `${f.rel}:${i + 1}`, sample: arr.slice(i, i + 2).join(' ').slice(0, 120) });
        }
      } else seen.set(key, { file: f.rel, line: i + 1 });
    }
  }
  // 合并重叠报告，最多留 10 条
  return dups.slice(0, 10);
}

class AuditScanner {
  constructor(root, opts = {}) {
    this.root = path.resolve(root);
    this.opts = Object.assign({ useBaseline: true, duplicates: true, maxFiles: 3000 }, opts);
    this.baselineFile = path.join(this.root, '.cvs', 'audit-baseline.json');
  }

  async loadBaseline() {
    if (!this.opts.useBaseline) return null;
    try { return JSON.parse(await fsp.readFile(this.baselineFile, 'utf8')); } catch (_) { return null; }
  }
  async saveBaseline(issues) {
    const byFile = {};
    for (const i of issues) { (byFile[i.file] = byFile[i.file] || []).push(`${i.rule}@${i.line}`); }
    await fsp.mkdir(path.dirname(this.baselineFile), { recursive: true });
    await fsp.writeFile(this.baselineFile, JSON.stringify({ updatedAt: Date.now(), byFile }, null, 2), 'utf8');
    return this.baselineFile;
  }

  static fp(i) { return `${i.file}::${i.rule}::${i.line}`; }

  /** 全量/增量扫描。files 传入则只扫这些（相对路径） */
  async scan(targetFiles) {
    const t0 = Date.now();
    const all = await scanFiles(this.root);
    let targets = all;
    if (targetFiles && targetFiles.length) {
      const set = new Set(targetFiles.map((p) => String(p).replace(/\\/g, '/')));
      targets = all.filter((f) => set.has(f.rel));
    }
    targets = targets.filter((f) => ANALYZABLE.test(f.rel) && !LIGHT_ONLY.test(f.rel) && !IGNORE_DIRS.has(f.rel.split('/')[0])).slice(0, this.opts.maxFiles);

    const issues = []; const scanned = []; let bytes = 0;
    for (const f of targets) {
      let text;
      try { const st = await fsp.stat(f.abs); if (st.size > MAX_BYTES) continue; text = await fsp.readFile(f.abs, 'utf8'); }
      catch (_) { continue; }
      bytes += Buffer.byteLength(text); scanned.push(f.rel);
      for (const it of analyzeFile(f.rel, text)) issues.push(Object.assign({ file: f.rel }, it));
    }
    let duplicates = [];
    if (this.opts.duplicates && (!targetFiles || !targetFiles.length)) { try { duplicates = detectDuplicates(targets); } catch (_) {} }

    const base = await this.loadBaseline();
    const baseSet = new Set();
    if (base && base.byFile) for (const [file, list] of Object.entries(base.byFile)) for (const k of list) baseSet.add(`${file}::${k}`);
    for (const i of issues) i.known = baseSet.has(AuditScanner.fp(i));

    const summary = { files: scanned.length, bytes, ms: Date.now() - t0,
      total: issues.length, newCount: issues.filter((i) => !i.known).length, known: issues.filter((i) => i.known).length,
      byGroup: GROUPS.reduce((a, g) => (a[g] = issues.filter((i) => i.group === g).length, a), {}),
      bySeverity: ['error', 'warning', 'info'].reduce((a, s) => (a[s] = issues.filter((i) => i.severity === s).length, a), {}),
      duplicates: duplicates.length };
    // 健康分：error 重罚，warning 轻罚，重复代码罚；下限 0
    let score = 100 - summary.bySeverity.error * 4 - summary.bySeverity.warning * 1.2 - summary.bySeverity.info * 0.2 - duplicates.length * 2;
    summary.health = Math.max(0, Math.min(100, Math.round(score)));
    summary.grade = summary.health >= 90 ? 'A' : summary.health >= 75 ? 'B' : summary.health >= 60 ? 'C' : summary.health >= 40 ? 'D' : 'E';
    return { summary, issues, duplicates, scanned };
  }

  /** 复杂度/体量趋势：判断"是否在堆屎山" */
  async trends() {
    const all = await scanFiles(this.root);
    const rows = [];
    for (const f of all.filter((x) => ANALYZABLE.test(x.rel)).slice(0, 1500)) {
      let t; try { t = await fsp.readFile(f.abs, 'utf8'); } catch (_) { continue; }
      const lines = t.split(/\r?\n/).length;
      const fn = (t.match(/function\s+\w+|=>\s*\{/g) || []).length;
      rows.push({ file: f.rel, lines, fns: fn, avg: fn ? Math.round(lines / fn) : lines, deps: (t.match(/require\(|from\s+['"]/g) || []).length });
    }
    rows.sort((a, b) => b.lines - a.lines);
    const hot = rows.slice(0, 8);
    const total = rows.reduce((a, r) => a + r.lines, 0);
    return { files: rows.length, totalLines: total, avgLines: rows.length ? Math.round(total / rows.length) : 0,
      biggest: hot, godFiles: rows.filter((r) => r.lines > 500).length,
      dense: rows.filter((r) => r.avg > 100).length };
  }
}

module.exports = { AuditScanner, analyzeFile, detectDuplicates, MAX_BYTES };
