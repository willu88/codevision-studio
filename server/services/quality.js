'use strict';
/** 代码评测：真实统计（行数/复杂度/重复/注释率/大小），100 分制 */
const fsp = require('fs').promises;
const path = require('path');
const graph = require('./graph');
const { lintFile } = require('./linter');

const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.html', '.htm', '.css', '.json']);

function complexity(text) {
  // 圈复杂度近似：判定点 +1
  let c = 1;
  const l = text;
  c += (l.match(/\bif\s*\(/g) || []).length;
  c += (l.match(/\belse\s+if\s*\(/g) || []).length;
  c += (l.match(/\bfor\s*\(/g) || []).length;
  c += (l.match(/\bwhile\s*\(/g) || []).length;
  c += (l.match(/\bcase\s+/g) || []).length;
  c += (l.match(/\bcatch\s*\(/g) || []).length;
  c += (l.match(/\?\s*[^:]+\s*:/g) || []).length;
  c += (l.match(/&&|\|\|/g) || []).length;
  return c;
}

async function analyzeQuality(root) {
  const files = await graph.scanFiles(root);
  const codeFiles = files.filter((f) => CODE_EXT.has(f.ext));
  let totalLines = 0, codeLines = 0, commentLines = 0, blankLines = 0;
  let todos = 0, consoleLeft = 0, anyType = 0, maxComplexity = 0, bigFiles = [];
  let error = 0, warning = 0, info = 0;
  const issues = [];
  const hashMap = new Map(); // 重复行检测
  const perFile = [];

  for (const f of codeFiles) {
    let t = ''; try { t = await fsp.readFile(f.abs, 'utf8'); } catch (_) { continue; }
    const lines = t.split(/\r?\n/);
    let cf = 0, cmf = 0, bf = 0;
    let inBlock = false;
    for (const raw of lines) {
      const s = raw.trim();
      if (!s) { bf++; blankLines++; continue; }
      if (inBlock) { cmf++; commentLines++; if (/\*\//.test(s)) inBlock = false; continue; }
      if (s.startsWith('/*')) { cmf++; commentLines++; if (!/\*\//.test(s)) inBlock = true; continue; }
      if (s.startsWith('//') || s.startsWith('*')) { cmf++; commentLines++; continue; }
      cf++; codeLines++;
      if (/\b(TODO|FIXME|XXX|HACK)\b/.test(s)) todos++;
      if (/console\.(log|debug)\s*\(/.test(s)) consoleLeft++;
      if (/: any\b|as any\b/.test(s)) anyType++;
    }
    const cx = complexity(t);
    // 修复：cf/cmf/bf 在循环里已累加进 codeLines/commentLines/blankLines，这里再 += cf 会重复计数
    //       （旧版实测 codeLines 15294 > totalLines 8749，注释率与重复率随之失真）
    totalLines += lines.length;
    if (cx > maxComplexity) maxComplexity = cx;
    if (lines.length > 500) bigFiles.push({ file: f.rel, lines: lines.length });
    // 重复块（5 行滑窗）
    for (let i = 0; i + 5 <= lines.length; i++) {
      const chunk = lines.slice(i, i + 5).map((x) => x.trim()).filter(Boolean).join('\n');
      if (chunk.length < 60) continue;
      const h = require('crypto').createHash('md5').update(chunk).digest('hex');
      if (!hashMap.has(h)) hashMap.set(h, []);
      hashMap.get(h).push({ file: f.rel, line: i + 1 });
    }
    const d = lintFile(f.rel, t);
    error += d.filter((x) => x.severity === 'error').length;
    warning += d.filter((x) => x.severity === 'warning').length;
    info += d.filter((x) => x.severity === 'info').length;
    perFile.push({ file: f.rel, lines: lines.length, code: cf, comment: cmf, blank: bf, complexity: cx, issues: d.length });
  }

  const duplicates = [];
  for (const [h, arr] of hashMap) if (arr.length > 1 && arr.length <= 50) duplicates.push({ hash: h, locations: arr, count: arr.length });
  const dupLines = duplicates.reduce((a, d) => a + (d.count - 1) * 5, 0);

  // ---- 评分 ----
  let score = 100;
  const deduct = (n, reason) => { score -= n; if (n > 0) issues.push({ deduct: n, reason }); };
  deduct(Math.min(30, error * 3), `发现 ${error} 个错误（-${Math.min(30, error * 3)}）`);
  deduct(Math.min(15, warning * 1), `发现 ${warning} 个警告（-${Math.min(15, warning * 1)}）`);
  const dupRate = codeLines ? dupLines / codeLines : 0;
  deduct(Math.min(15, Math.round(dupRate * 100)), `重复代码率 ${(dupRate * 100).toFixed(1)}%`);
  deduct(Math.min(10, Math.max(0, maxComplexity - 20)), `最高圈复杂度 ${maxComplexity}（>20 扣分）`);
  deduct(Math.min(8, bigFiles.length * 2), `${bigFiles.length} 个文件超过 500 行`);
  const commentRate = codeLines ? commentLines / (codeLines + commentLines) : 0;
  if (commentRate < 0.1 && codeLines > 200) deduct(5, `注释率偏低 ${(commentRate * 100).toFixed(1)}%`);
  deduct(Math.min(5, consoleLeft * 1), `遗留 ${consoleLeft} 处 console.log`);
  deduct(Math.min(5, todos * 1), `${todos} 处 TODO/FIXME`);
  deduct(Math.min(5, anyType * 2), `${anyType} 处 TS any 类型`);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'E';

  // 依赖
  let dep = { nodes: 0, edges: 0, external: 0, cycles: 0, missing: 0 };
  try { const g = await graph.analyze(root); dep = { nodes: g.nodes.length, edges: g.edges.length, external: g.edges.filter((e) => e.external).length, cycles: g.cycles.length, missing: g.problems.filter((p) => p.severity === 'error').length }; deduct(Math.min(10, g.cycles.length * 3), `${g.cycles.length} 个循环依赖`); score = Math.max(0, score); } catch (_) {}

  return {
    score, grade,
    summary: {
      files: codeFiles.length, totalLines, codeLines, commentLines, blankLines,
      commentRate: Number((commentRate * 100).toFixed(1)),
      error, warning, info, todos, consoleLeft, maxComplexity, duplicateLines: dupLines,
      duplicateRate: Number((dupRate * 100).toFixed(1)),
      avgComplexity: perFile.length ? Number((perFile.reduce((a, f) => a + f.complexity, 0) / perFile.length).toFixed(1)) : 0,
      dependencies: dep,
    },
    issues: issues.sort((a, b) => b.deduct - a.deduct),
    bigFiles: bigFiles.sort((a, b) => b.lines - a.lines).slice(0, 20),
    duplicates: duplicates.sort((a, b) => b.count - a.count).slice(0, 30),
    perFile: perFile.sort((a, b) => b.issues - a.issues).slice(0, 100),
  };
}
module.exports = { analyzeQuality };
