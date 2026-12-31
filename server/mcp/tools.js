'use strict';
/**
 * tools.js — 暴露给外部智能体（Claude / Cursor / 元宝 / 千问 / Kimi）的 MCP 工具集
 *
 * 设计原则（对应 v2 的定位：做"护栏层"，不做编辑器）：
 *   1. 读工具随便调：status / health / plan / brief / graph / locate / lint
 *   2. 写工具一律 diff-first：先出提案（不改盘），再 cvs_apply / cvs_rewrite_apply 且必须 confirm:true
 *   3. 写工具都要带 before 或 beforeSha，文件变了就拒绝，绝不用过期 diff 覆盖
 *   4. 不提供任意 shell：只能按 package.json 里的脚本名启动
 *   5. 所有返回带 mode/route 等可解释字段，不让外部智能体猜
 */
const fs = require('fs');
const path = require('path');
const { lintFile } = require('../services/linter');
const { analyzeFile } = require('../services/audit/scanner');
const { collect: collectHealth } = require('../features/health');
const { buildPlan, applyStep, undoChange } = require('../features/plan');
const { propose: proposeRewrite, applyProposal } = require('../features/rewrite');
const { fileBrief, repoMap, selectContext, locateStack } = require('../features/guide');
const modelroute = require('../services/modelroute');
const lines = require('../integrations/lines');

const MAX_TEXT = 20000;

const schema = (props = {}, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const S = (description, extra = {}) => Object.assign({ type: 'string', description }, extra);
const B = (description) => ({ type: 'boolean', description });
const N = (description) => ({ type: 'number', description });

class ToolError extends Error {
  constructor(message, code) { super(message); this.code = code || 'TOOL_ERROR'; }
}

const needRoot = (ctx) => {
  const root = ctx.session && ctx.session.root;
  if (!root) throw new ToolError('还没打开项目：先调 cvs_open 或用界面打开一个文件夹', 'NO_PROJECT');
  return root;
};

function relOf(root, p) {
  if (!p) return '';
  const abs = path.resolve(root, String(p));
  const base = path.resolve(root);
  if (abs === base) return '';
  if (abs.startsWith(base + path.sep)) return path.relative(base, abs).replace(/\\/g, '/');
  return String(p).replace(/\\/g, '/').replace(/^\/+/, '');
}

function buildTools(ctx) {
  const rootOf = () => ctx.session && ctx.session.root;

  return [
    {
      name: 'cvs_open',
      title: '打开项目',
      description: '把一个本地文件夹设为当前项目（含 package.json 的那一层）。后续所有工具都以它为根。',
      inputSchema: schema({ path: S('项目绝对路径，例如 D:\\work\\my-app') }, ['path']),
      async handler(args) {
        const p = path.resolve(String(args.path || ''));
        if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new ToolError('目录不存在：' + p, 'BAD_PATH');
        ctx.session.root = p;
        if (typeof ctx.session.pushRecent === 'function') ctx.session.pushRecent(p);
        return { ok: true, root: p, name: path.basename(p) };
      },
    },
    {
      name: 'cvs_status',
      title: '环境与项目状态',
      description: '一次看清：当前项目、Node 版本、模型路由（本地/云端）、运行状态。外部智能体开工前建议先调一次。',
      inputSchema: schema({}),
      async handler() {
        const root = rootOf() || null;
        const st = ctx.runManager ? ctx.runManager.status() : { running: false };
        return {
          ok: true, root, node: process.version,
          model: modelroute.describe(),
          route: modelroute.pick({ bytes: 0, kind: 'summary' }).mode,
          run: { running: !!st.running, url: st.url || null, script: st.script || null },
          guard: '写操作必须两步：先提案（cvs_plan / cvs_rewrite）→ 再 apply 且传 confirm:true',
        };
      },
    },
    {
      name: 'cvs_lines',
      title: '算力线路状态（只读）',
      description: '三条线的真实探测结果：本机模型（Ollama/LM Studio）、本地网关（OpenAI 兼容入口 + 角色网关）、外部云端（预留位）。只探测连通性，不发业务请求、不改配置。',
      inputSchema: schema({}),
      async handler() {
        const st = await lines.status(700);
        return Object.assign({ ok: true }, st, {
          howto: [
            '显式选线：环境变量 CVS_AI_LINE=local|tangyuan|cloud（一次只走一条）',
            '汤元入口：CVS_TY_BASE=http://127.0.0.1:5000（OpenAI 兼容 + 编排链 + 信箱）；角色网关 CVS_TY_GATEWAY=http://127.0.0.1:5053',
            '外部云端（预留）：CVS_CLOUD_BASE_URL + CVS_CLOUD_MODEL + CVS_CLOUD_API_KEY',
          ],
        });
      },
    },
    {
      name: 'cvs_health',
      title: '体检（只读）',
      description: '检查 8 类"跑不起来"的常见原因：Node 版本、package.json、依赖、端口、脚本、env、入口文件等。只读，不改任何文件。',
      inputSchema: schema({}),
      async handler() {
        needRoot(ctx);
        const r = await collectHealth(ctx);
        return r;
      },
    },
    {
      name: 'cvs_plan',
      title: '修复提案（只读）',
      description: '返回最多 3 条「确定性修复」建议，每条带 file:line、before/after。只读：不会改你的代码。要落地请调 cvs_apply。',
      inputSchema: schema({ limit: N('最多几条，默认 3，上限 3') }),
      async handler(args) {
        const root = needRoot(ctx);
        const r = await buildPlan(root, { limit: args.limit });
        return {
          ok: r.ok, root: r.root, pool: r.pool,
          steps: (r.steps || []).map((s) => ({
            id: s.id, kind: s.kind, severity: s.severity, rule: s.rule, title: s.title, why: s.why,
            file: s.file, line: s.line, before: s.before, after: s.after, diff: s.diff || [],
            canApply: s.canApply, action: s.action || null,
          })),
          hint: '把 id 与 before 一起传给 cvs_apply，并传 confirm:true；before 用于确认你看到的 diff 没过期。',
        };
      },
    },
    {
      name: 'cvs_apply',
      title: '应用一条修复（写盘，需确认）',
      description: '应用 cvs_plan 里的某一条。必须传 confirm:true；建议同时回传 before，若文件已变则拒绝写入（防覆盖）。落盘后自动 lint，变差立即回滚。',
      inputSchema: schema({
        id: S('cvs_plan 返回的 step.id'),
        before: S('你在 diff 里看到的那一行原文（防过期）'),
        confirm: B('必须为 true，表示你已核对 diff'),
      }, ['id', 'confirm']),
      async handler(args) {
        const root = needRoot(ctx);
        if (args.confirm !== true) throw new ToolError('写操作必须显式确认：confirm:true（先看 diff 再确认）', 'NEED_CONFIRM');
        const r = await applyStep(root, String(args.id), { expectBefore: args.before });
        if (!r.ok) throw new ToolError(r.error || '应用失败', r.code || 'APPLY_FAILED');
        if (ctx.broadcast) ctx.broadcast('plan:applied', { changeId: r.changeId, file: r.file });
        return { ok: true, changeId: r.changeId, file: r.file, lint: r.lint, undoWith: 'cvs_undo' };
      },
    },
    {
      name: 'cvs_undo',
      title: '撤销一次改动',
      description: '按 changeId 把文件逐字节还原（确定性补丁与 AI 改写共用同一套 journal）。',
      inputSchema: schema({ changeId: S('apply 返回的 changeId') }, ['changeId']),
      async handler(args) {
        const root = needRoot(ctx);
        const r = await undoChange(root, String(args.changeId));
        if (!r.ok) throw new ToolError(r.error || '撤销失败', 'UNDO_FAILED');
        return r;
      },
    },
    {
      name: 'cvs_brief',
      title: '文件导读（零 token）',
      description: '给一个文件，返回：它是什么角色、导出什么、谁在用它、关键函数与风险提示。纯本地模板，不调模型。',
      inputSchema: schema({ path: S('相对项目根的路径，如 src/app.js') }, ['path']),
      async handler(args) {
        const root = needRoot(ctx);
        const r = await fileBrief(root, relOf(root, args.path));
        if (!r.ok) throw new ToolError(r.error || '导读失败', 'BRIEF_FAILED');
        return r;
      },
    },
    {
      name: 'cvs_graph',
      title: '仓库地图（零 token）',
      description: '按「被引用次数」返回最重要的文件、导出符号、依赖边与循环依赖数。用来决定"该把哪几个文件喂给模型"。',
      inputSchema: schema({ maxFiles: N('最多返回几个文件，默认 20') }),
      async handler(args) {
        const root = needRoot(ctx);
        const r = await repoMap(root, { maxFiles: args.maxFiles || 20 });
        if (!r.ok) throw new ToolError(r.error || '地图失败', 'GRAPH_FAILED');
        return r;
      },
    },
    {
      name: 'cvs_context',
      title: '挑上下文（省 token）',
      description: '按一句话需求，从仓库里挑出最相关的 5–8 个符号（带 file:line），直接作为上下文，不必塞整仓。',
      inputSchema: schema({ query: S('你想问/想改什么'), k: N('最多几个，默认 8') }, ['query']),
      async handler(args) {
        const root = needRoot(ctx);
        const r = await selectContext(root, { query: args.query, k: args.k });
        if (!r.ok) throw new ToolError(r.error || '挑选失败', 'CONTEXT_FAILED');
        return r;
      },
    },
    {
      name: 'cvs_locate',
      title: '报错定位（零 token）',
      description: '粘贴一段报错栈，返回属于本项目的帧、出错那一行源码、以及两层调用者。',
      inputSchema: schema({ stack: S('整段报错（含 at fn (file:line:col)）') }, ['stack']),
      async handler(args) {
        const root = needRoot(ctx);
        const r = await locateStack(root, { stack: args.stack });
        if (!r.ok) throw new ToolError(r.error || '没定位到', 'LOCATE_FAILED');
        return r;
      },
    },
    {
      name: 'cvs_lint',
      title: '单文件诊断（只读）',
      description: '对单个文件跑两套规则：语法/风格检查 + 项目审计规则（bug/sec/leak/arch），返回错误与警告清单（含行号、规则名、修改建议）。',
      inputSchema: schema({ path: S('相对路径') }, ['path']),
      async handler(args) {
        const root = needRoot(ctx);
        const rel = relOf(root, args.path);
        const abs = path.join(root, rel);
        if (!fs.existsSync(abs)) throw new ToolError('文件不存在：' + rel, 'BAD_PATH');
        const text = fs.readFileSync(abs, 'utf8');
        // 两套规则合成一份清单：语法/风格（linter）+ 缺陷/安全（audit，和"只修 3 条"同源）
        const style = lintFile(rel, text).map((d) => ({
          line: d.line, column: d.column || 0, severity: d.severity,
          code: d.code, rule: d.rule, message: d.message, suggestion: d.suggestion || '',
        }));
        const audit = (rel.match(/\.(js|mjs|cjs|jsx|ts|tsx|vue)$/i) ? analyzeFile(rel, text) : []).map((d) => ({
          line: d.line, column: d.column || 0, severity: d.severity,
          code: d.rule, rule: d.rule, message: d.msg, suggestion: d.suggest || '',
          group: d.group, fixable: !!d.rule, // 能进"只修 3 条"的规则
        }));
        const diag = [...audit, ...style].sort((a, b) => a.line - b.line || a.column - b.column);
        return {
          ok: true, file: rel,
          errors: diag.filter((d) => d.severity === 'error').length,
          warnings: diag.filter((d) => d.severity !== 'error').length,
          diagnostics: diag.slice(0, 100),
          note: 'errors 里 group 为 bug/sec 的条目通常可由 cvs_plan 一键修（仅确定性补丁）',
        };
      },
    },
    {
      name: 'cvs_run',
      title: '运行项目（动作）',
      description: '动作型：action=detect|start|stop|status|logs。只能跑 package.json 里已有的脚本名，不执行任意命令；端口被占用会自动顺延。',
      inputSchema: schema({
        action: S('detect / start / stop / status / logs', { enum: ['detect', 'start', 'stop', 'status', 'logs'] }),
        script: S('脚本名，如 dev / start（start 时可省略，用建议值）'),
        port: N('期望端口，省略则自动'),
        since: N('logs 用：从哪个序号开始取'),
      }, ['action']),
      async handler(args) {
        needRoot(ctx);
        const rm = ctx.runManager;
        if (!rm) throw new ToolError('运行能力未装配', 'NO_RUNNER');
        const a = String(args.action || 'status');
        if (a === 'detect') return rm.detect();
        if (a === 'start') {
          const r = await rm.start({ script: args.script, port: args.port });
          if (!r.ok) throw new ToolError(r.error || '启动失败', 'RUN_FAILED');
          return r;
        }
        if (a === 'stop') return rm.stop();
        if (a === 'logs') return { ok: true, logs: rm.logsSince(Number(args.since) || 0, 200) };
        return rm.status();
      },
    },
    {
      name: 'cvs_rewrite',
      title: 'AI 改写提案（只读，不写盘）',
      description: '让模型按指令改写一个文件，返回 diff 与提案 id —— 此时**还没有任何文件被改**。确认后调 cvs_rewrite_apply。模型走本地/云端双模路由，返回 routeReason 说明为什么走这条路。',
      inputSchema: schema({
        file: S('相对路径，如 src/app.js'),
        goal: S('想让它做什么（越具体越好）'),
        extra: S('补充约束（可选）'),
        mode: S('local 或 cloud（可选，强制指定走哪条路）', { enum: ['local', 'cloud'] }),
      }, ['file', 'goal']),
      async handler(args) {
        const root = needRoot(ctx);
        const r = await proposeRewrite(root, {
          file: relOf(root, args.file), goal: args.goal, extra: args.extra, mode: args.mode,
        });
        if (!r.ok) {
          const e = new ToolError(r.error || '提案失败', r.code || 'REWRITE_FAILED');
          e.detail = { howto: r.howto, detail: r.detail };
          throw e;
        }
        return r.proposal;
      },
    },
    {
      name: 'cvs_rewrite_apply',
      title: '执行 AI 改写（写盘，需确认）',
      description: '把 cvs_rewrite 的提案写入文件。必须 confirm:true；带 beforeSha 更安全。写入前校验语法与 sha，写入后 lint，变差自动回滚，可用 cvs_undo 撤销。',
      inputSchema: schema({
        proposalId: S('cvs_rewrite 返回的 proposal.id'),
        beforeSha: S('提案里的 beforeSha（推荐）'),
        confirm: B('必须为 true'),
      }, ['proposalId', 'confirm']),
      async handler(args) {
        const root = needRoot(ctx);
        if (args.confirm !== true) throw new ToolError('写操作必须显式确认：confirm:true', 'NEED_CONFIRM');
        const r = await applyProposal(root, String(args.proposalId), { confirm: true, beforeSha: args.beforeSha });
        if (!r.ok) throw new ToolError(r.error || '写入失败', r.code || 'APPLY_FAILED');
        return r;
      },
    },
    {
      name: 'cvs_exec',
      title: '执行台（真跑本机命令，需项目内已授权）',
      description: '动作型：在项目根目录真实执行一条命令（不经 shell，参数是数组）。**命令必须在目录里、并且这个项目已授权它**，否则返回 NEED_GRANT；授权只能由人在这台机器的「执行台」面板里点。每次执行（含被拒）都写 .cvs/exec.log。目录：node/npm/npx/pnpm/yarn/git/python/py/gradle/javac/java/adb/tsc/eslint/pwsh/powershell/cmd。',
      inputSchema: schema({
        cmd: S('命令，必须属于执行台目录，如 node / python / gradle / adb'),
        args: S('参数数组（不要拼成一条字符串），如 ["-v"] 或 ["run","build"]'),
        cwd: S('相对项目根的子目录（可选）'),
        timeout: N('超时毫秒，默认 60000，上限 300000'),
      }, ['cmd']),
      async handler(args) {
        const root = needRoot(ctx);
        const exec = require('../features/exec');
        const cmd = String(args.cmd || '').trim();
        if (!exec.CMDS.has(cmd)) {
          throw new ToolError('命令不在执行台目录里：' + cmd, 'NOT_IN_CATALOG');
        }
        const grants = await exec.loadGrants(root);
        if (!grants.some((g) => g.cmd === cmd)) {
          throw new ToolError(`这个项目还没授权 ${cmd}：请在本机「执行台」面板点一次授权（外部智能体不能自行授权）`, 'NEED_GRANT');
        }
        const cwdArg = String(args.cwd || '');
        const cwd = cwdArg ? require('path').resolve(root, cwdArg.replace(/^[\\/]+/, '')) : root;
        if (cwd !== root && !cwd.startsWith(root + require('path').sep)) {
          throw new ToolError('工作目录越界，只允许项目目录内：' + cwdArg, 'CWD_OUTSIDE');
        }
        const argv = Array.isArray(args.args) ? args.args.map(String) : [];
        const timeout = Math.min(Math.max(Number(args.timeout) || 60000, 1000), 300000);
        const out = await exec.runOnce({ cmd, args: argv, cwd, timeout });
        return Object.assign({ cmd, args: argv, cwd: cwd === root ? '.' : cwdArg }, out);
      },
    },
  ];
}

/** 统一执行入口：异常转成结构化错误，不把堆栈丢给外部智能体 */
async function callTool(ctx, name, args) {
  const tools = buildTools(ctx);
  const t = tools.find((x) => x.name === name);
  if (!t) {
    return { ok: false, code: 'UNKNOWN_TOOL', error: `未知工具：${name}`, available: tools.map((x) => x.name) };
  }
  try {
    const out = await t.handler(args || {});
    return { ok: true, result: out };
  } catch (e) {
    return {
      ok: false,
      code: e.code || 'TOOL_ERROR',
      error: e.message,
      detail: e.detail || null,
    };
  }
}

/** 把结果压成 MCP 的 content 数组；超长截断但明确标注 */
function toContent(out) {
  let text;
  try { text = JSON.stringify(out, null, 2); } catch (_) { text = String(out); }
  let truncated = false;
  if (text.length > MAX_TEXT) { text = text.slice(0, MAX_TEXT) + '\n…（已截断，需要更细的结果请缩小范围）'; truncated = true; }
  return {
    content: [{ type: 'text', text }],
    structuredContent: truncated ? { truncated: true } : undefined,
    isError: out && out.ok === false ? true : undefined,
  };
}

module.exports = { buildTools, callTool, toContent, ToolError, MAX_TEXT };
