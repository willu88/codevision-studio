'use strict';
/**
 * AuditAgent — 常驻「代码审计智能体」
 * 与 AgentLoop(改动执行) 职责分离：本类只读审查，不擅自改盘；自动修走 AgentLoop
 * 能力：
 *   - 防抖调度：文件保存/图形改动后 N 秒合并触发，避免每次按键全量扫
 *   - 增量优先：有变更文件只扫变更 + 其依赖方
 *   - 分级动作：error→可自动开修复任务(需开关) · warning→进待办 · info→仅记录
 *   - 架构守门：文件/函数体量超阈值、重复代码块增长 → 给出拆分建议（防屎山）
 *   - 基线：首次运行建立基线，之后只报新增，历史债不刷屏
 */
const EventEmitter = require('events');
const path = require('path');
const fsp = require('fs').promises;
const { AuditScanner } = require('./scanner');
const { AIReviewer } = require('./aiaudit');

const DEBOUNCE = 2500;
const AUTO_FIX_COOLDOWN = 60000;

class AuditAgent extends EventEmitter {
  constructor(root, opts = {}) {
    super();
    this.root = root;
    this.opts = Object.assign({
      debounce: DEBOUNCE, ai: true, aiMaxFiles: 8, autoFix: false,
      autoFixSeverity: 'error', maxAutoFixPerHour: 3, useBaseline: true,
    }, opts);
    this.scanner = new AuditScanner(root, { useBaseline: opts.useBaseline !== false });
    this.reviewer = new AIReviewer(root, { maxFiles: this.opts.aiMaxFiles });
    this.dirty = new Set();
    this.timer = null;
    this.running = false;
    this.lastReport = null;
    this.autoFixCount = 0;
    this.autoFixWindow = Date.now();
    this.lastAutoFixAt = 0;
    this.history = [];       // 趋势采样
  }

  /** 外部事件入口：保存文件 / 图形改动 / git 变更 */
  notify(files, reason) {
    const list = Array.isArray(files) ? files : (files ? [files] : []);
    list.forEach((f) => this.dirty.add(String(f).replace(/\\/g, '/')));
    this.emit('dirty', { pending: this.dirty.size, reason: reason || 'change' });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.run(reason || 'change').catch((e) => this.emit('error', e)); }, this.opts.debounce);
  }

  async run(reason) {
    if (this.running) return this.lastReport;
    this.running = true;
    const t0 = Date.now();
    try {
      const targets = this.dirty.size ? [...this.dirty] : null;
      this.dirty.clear();
      const scan = await this.scanner.scan(targets);
      scan.reason = reason || 'manual';
      let ai = { aiIssues: [], reviewed: 0, errors: [] };
      if (this.opts.ai && !targets) {                 // 增量小扫不做 AI，避免误报噪声
        try { ai = await this.reviewer.review(scan); } catch (e) { ai.errors = [{ error: e.message }]; }
      }
      const issues = scan.issues.concat(ai.aiIssues || []);
      const report = {
        at: Date.now(), ms: Date.now() - t0, reason: scan.reason,
        summary: Object.assign({}, scan.summary, {
          ai: (ai.aiIssues || []).length, aiReviewed: ai.reviewed || 0,
          total: issues.length, newCount: issues.filter((i) => !i.known).length,
        }),
        issues, duplicates: scan.duplicates, trends: await safeTrends(this.scanner),
        errors: ai.errors || [],
      };
      report.verdict = verdict(report.summary);
      this.lastReport = report;
      this.history.push({ at: report.at, health: report.summary.health, total: report.summary.total, errors: report.summary.bySeverity.error });
      if (this.history.length > 200) this.history.shift();
      this.emit('report', report);
      await maybeAutoFix(this, report);
      return report;
    } finally { this.running = false; }
  }

  /** 供改动 Agent 提交前调用：本次将要改的文件是否有高危问题 */
  gate(files) {
    if (!this.lastReport) return { pass: true, note: '尚无审计报告' };
    const set = new Set((files || []).map((f) => String(f).replace(/\\/g, '/')));
    const block = this.lastReport.issues.filter((i) => i.severity === 'error' && set.has(i.file) && !i.known);
    return { pass: block.length === 0, issues: block, note: block.length ? `${block.length} 个新增高危问题未处理` : 'ok' };
  }

  async acceptBaseline() { return this.scanner.saveBaseline(this.lastReport ? this.lastReport.issues : []); }
}

async function safeTrends(scanner) { try { return await scanner.trends(); } catch (_) { return null; } }

function verdict(s) {
  if (s.bySeverity.error > 0) return { level: 'block', text: `${s.bySeverity.error} 个高危问题需先处理` };
  if (s.duplicates > 0 || s.byGroup.arch > 6) return { level: 'warn', text: '存在重复代码或结构腐化迹象，建议重构' };
  if (s.newCount > 0) return { level: 'warn', text: `新增 ${s.newCount} 个问题` };
  return { level: 'pass', text: '无新增问题' };
}

async function maybeAutoFix(agent, report) {
  if (!agent.opts.autoFix) return;
  const errs = report.issues.filter((i) => i.severity === 'error' && !i.known && i.group !== 'sec');
  if (!errs.length) return;
  if (Date.now() - agent.autoFixWindow > 3600000) { agent.autoFixCount = 0; agent.autoFixWindow = Date.now(); }
  if (agent.autoFixCount >= agent.opts.maxAutoFixPerHour) return;
  if (Date.now() - agent.lastAutoFixAt < AUTO_FIX_COOLDOWN) return;
  agent.autoFixCount++; agent.lastAutoFixAt = Date.now();
  const top = errs.slice(0, 3);
  agent.emit('autofix', { issues: top, task:
    `审计智能体发现以下高危问题，请逐个确认后最小化修复，改完对每个文件复检 lint：\n` +
    top.map((i) => `- ${i.file}:${i.line} [${i.rule}] ${i.msg}｜建议：${i.suggest}`).join('\n') });
}

module.exports = { AuditAgent, verdict };
