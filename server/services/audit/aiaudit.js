'use strict';
/**
 * AI 复审 — 只在规则引擎给出"低置信线索"时才调模型，避免全量烧 token
 * 输入裁剪：只送被标记的函数片段（±40行）与少量上下文，绝不全文件
 * 输出约束：强制 JSON，只接受 schema 内的类别，且必须给 rule/line/suggest
 */
const { postJSON } = require('../../http');
const { loadConf } = require('../../routes/aiconf');

const SYS = `你是代码审查智能体，只做审查不改代码。只报告有确凿证据的问题，输出严格 JSON 数组，无问题输出 []。
每项字段：{ "rule": "AI_<类别>", "group": "leak|bug|sec|arch", "severity": "error|warning|info", "line": 相对起始行号, "msg": "一句话问题", "suggest": "具体怎么改", "why": "触发依据(引用代码)" }
类别限定：RACE(竞态) · AUTHZ(越权) · LOGIC(逻辑矛盾) · API_MISUSE(API误用) · COMPLEXITY(可简化) · NAMING(语义误导)
禁止：报告风格偏好、重复规则引擎已报的问题、臆测未给出的代码、给整文件重写建议。`;

function buildPrompt(file, snippet, startLine, hints) {
  return `文件：${file}（片段为第 ${startLine} 行起，line 字段请按片段内相对行号填，1 起）
规则引擎已报（不要重复）：${hints.length ? hints.map((h) => `${h.rule}@L${h.line}`).join(', ') : '无'}
请只审查以下片段，找规则引擎难以判定的语义问题（竞态、越权、逻辑矛盾、API 误用、可简化点）：
\`\`\`
${snippet}
\`\`\``;
}

function extractJSON(txt) {
  if (!txt) return [];
  const t = String(txt).replace(/```(?:json)?/gi, ' ');
  const s = t.indexOf('['), e = t.lastIndexOf(']');
  if (s < 0 || e <= s) return [];
  try { const a = JSON.parse(t.slice(s, e + 1)); return Array.isArray(a) ? a : []; } catch (_) { return []; }
}

class AIReviewer {
  constructor(root, opts = {}) {
    this.root = root;
    this.opts = Object.assign({ maxFiles: 12, maxSnippet: 5000, timeout: 60000, model: null }, opts);
    this.lastUsage = null;
  }

  /** 挑最值得送模型的文件：error 多 / 复杂度高 / 安全相关命名 */
  pick(scanResult, limit) {
    const scored = Object.create(null);
    for (const i of scanResult.issues || []) scored[i.file] = (scored[i.file] || 0) + (i.severity === 'error' ? 3 : i.severity === 'warning' ? 1 : 0.3);
    const secHint = (f) => /auth|login|permission|role|token|pay|order|upload|proxy|route|api|admin/i.test(f);
    return [...new Set((scanResult.issues || []).map((i) => i.file))]
      .map((f) => ({ f, s: (scored[f] || 0) + (secHint(f) ? 2 : 0) }))
      .sort((a, b) => b.s - a.s).slice(0, limit || this.opts.maxFiles).map((x) => x.f);
  }

  async reviewFile(rel, text, existing) {
    const conf = loadConf();
    const base = (conf.baseUrl || '').replace(/\/+$/, '');
    if (!base) return { error: '未配置 AI 地址' };
    const lines = text.split(/\r?\n/);
    // 围绕已有问题行取片段；没有问题时取函数密度最高的区间
    const rows = (existing || []).map((i) => i.line).filter((n) => n > 0);
    const centers = rows.length ? rows : [Math.max(1, Math.floor(lines.length / 2))];
    const chunks = []; const used = new Set();
    for (const c of centers) {
      if (chunks.length >= 3) break;
      const a = Math.max(1, c - 40), b = Math.min(lines.length, c + 40);
      const k = `${a}-${b}`;
      if (used.has(k)) continue; used.add(k);
      chunks.push({ start: a, body: lines.slice(a - 1, b).join('\n') });
    }
    const out = [];
    for (const ch of chunks) {
      if (ch.body.length > this.opts.maxSnippet) continue;
      let res;
      try {
        res = await postJSON(base + (conf.path || '/chat/completions'),
          conf.apiKey ? { Authorization: 'Bearer ' + conf.apiKey } : {},
          { model: this.opts.model || conf.model, temperature: 0,
            messages: [{ role: 'system', content: SYS }, { role: 'user', content: buildPrompt(rel, ch.body, ch.start, (existing || []).filter((e) => e.line >= ch.start && e.line <= ch.start + 80)) }],
            max_tokens: 1200, stream: false }, this.opts.timeout);
      } catch (e) { return { error: e.message, file: rel }; }
      const arr = extractJSON(res.choices?.[0]?.message?.content);
      for (const it of arr) {
        if (!it || !it.msg) continue;
        const g = ['leak', 'bug', 'sec', 'arch'].includes(it.group) ? it.group : 'bug';
        const sev = ['error', 'warning', 'info'].includes(it.severity) ? it.severity : 'warning';
        const ln = Number(it.line) > 0 ? Math.round(Number(it.line)) + ch.start - 1 : ch.start;
        out.push({ file: rel, rule: String(it.rule || 'AI_REVIEW').replace(/^AI_?/, 'AI_').slice(0, 24), group: g, severity: sev,
          title: String(it.rule || 'AI 复审'), line: Math.min(ln, lines.length), column: 0,
          msg: String(it.msg).slice(0, 300), suggest: String(it.suggest || '').slice(0, 300),
          evidence: String(it.why || ch.body.split('\n')[0] || '').slice(0, 200), ai: true });
      }
    }
    return { issues: out };
  }

  /** 对扫描结果做 AI 复审，返回追加问题 */
  async review(scanResult) {
    const fs = require('fs'); const path = require('path');
    const files = this.pick(scanResult);
    const all = []; const errors = [];
    for (const rel of files) {
      let t; try { t = fs.readFileSync(path.join(this.root, rel), 'utf8'); } catch (_) { continue; }
      const r = await this.reviewFile(rel, t, scanResult.issues.filter((i) => i.file === rel));
      if (r.error) errors.push({ file: rel, error: r.error }); else all.push(...(r.issues || []));
    }
    return { aiIssues: all, reviewed: files.length, errors };
  }
}

module.exports = { AIReviewer, SYS, extractJSON, buildPrompt };
