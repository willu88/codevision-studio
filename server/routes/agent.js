'use strict';
/**
 * Agent 路由：把「日志监控 → 模型 → 本地文件改动」串成可观测的 SSE 任务
 *  - POST /api/agent/fix     启动修复任务（SSE 流式推送每轮思考/工具调用/改动）
 *  - POST /api/agent/abort   中止当前任务
 *  - GET  /api/agent/tools   查看工具清单（前端展示"模型能干什么"）
 *  - GET  /api/agent/journal 查看本次会话改动记录；POST /api/agent/undo 从备份回滚
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { send, readBody } = require('../http');
const { AgentLoop } = require('../services/agent');
const { AgentTools } = require('../services/agenttools');

let current = null;   // 当前运行的 AgentLoop（单任务，避免并发改文件冲突）

/* ================= 唤醒外部智能体（2.6.21）=================
 * 为什么由外壳做而不是这里做：node 进程没有窗口焦点/剪贴板能力，
 * 真正"启动或举起那个应用、把指令贴进输入框"必须由 C# 外壳（Win32 + WebView2 宿主）执行。
 * 这里只负责：读 targets、拼一句话指令、把请求写进 wake.json、把外壳回写的结果读出来。
 * 协议（纯文件、行式、不开新端口、可审计；不用 JSON 是为了让 C# 外壳不必解析转义）：
 *   请求 %LOCALAPPDATA%\CodeVision\wake.txt         id=.. / target=.. / exe=.. / paste=1|0
 *   指令 %LOCALAPPDATA%\CodeVision\wake.prompt.txt   原始文本（外壳整段读出来放剪贴板）
 *   结果 %LOCALAPPDATA%\CodeVision\wake.result.txt   id=.. / ok=1|0 / why=..
 */
const os = require('os');
const paths = require('../paths');

function agentFile() { return path.join(paths.ensureDir(paths.dataDir()), 'agent.json'); }
function wakeFile() { return path.join(paths.dataDir(), 'wake.txt'); }
function wakePromptFile() { return path.join(paths.dataDir(), 'wake.prompt.txt'); }
function wakeResultFile() { return path.join(paths.dataDir(), 'wake.result.txt'); }

function readResult() {
  const kv = {};
  try {
    const txt = fs.readFileSync(wakeResultFile(), 'utf8');
    for (const line of txt.split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
    }
    return { id: Number(kv.id || 0), ok: kv.ok === '1', why: kv.why || '', at: Number(kv.at || 0) };
  } catch (_) { return null; }
}

const AGENT_TEMPLATE = {
  note: '这里列的是"可以被工具唤起的智能体"。exe 填程序路径；paste=true 表示唤起后直接把一句话指令贴进它的输入框（不自动发送）。改完保存，回到应用点刷新。',
  targets: [
    { name: '示例：某个 MCP 客户端', exe: 'D:\\路径\\到\\客户端.exe', paste: true },
  ],
};

function readTargets() {
  try {
    const j = JSON.parse(fs.readFileSync(agentFile(), 'utf8'));
    const list = Array.isArray(j) ? j : (j.targets || []);
    return list.filter((t) => t && t.name && t.exe).map((t) => {
      const c = Array.isArray(t.click) && t.click.length === 2 ? t.click.map(Number) : [0.55, 0.86];
      return {
        name: String(t.name),
        exe: String(t.exe),
        paste: t.paste !== false,
        click: [c[0] > 0 && c[0] < 1 ? c[0] : 0.55, c[1] > 0 && c[1] < 1 ? c[1] : 0.86],
        exists: fs.existsSync(String(t.exe)),
      };
    });
  } catch (_) { return null; }   // null = 还没配置
}

/* 一段能直接粘给任何 AI 对话框的话：真实命令、地址、当前项目根、写盘红线都在里面 */
function buildPrompt(ctx) {
  const port = Number(process.env.CVS_PORT || 5178);
  const host = process.env.CVS_HOST || '127.0.0.27';
  const root = (ctx.session && ctx.session.root) || '';
  const packed = paths.isPacked();
  const cmd = packed ? process.execPath : 'node';
  const args = packed ? ['--mcp'] : [path.resolve(__dirname, '..', 'mcp', 'stdio.js')];
  let tools = 0;
  try { tools = require('../mcp/server').createMcpServer(ctx).listTools().length; } catch (_) {}
  const lines = [
    '我在用本地开发工具 CodeVision Studio（这台机器上已装好，应用窗口开着）。请按 MCP 接入它，两种接法挑一种：',
    'A) stdio：启动命令 ' + cmd + ' ' + args.join(' ') + (root ? ' --root "' + root + '"' : ''),
    'B) HTTP：POST http://' + host + ':' + port + '/api/mcp（JSON-RPC 2.0，单条即可，无需 SSE）',
    root ? '当前项目根：' + root + '（已打开，不必再调 cvs_open）' : '还没有打开项目：先调 cvs_open，参数 {"path":"D:\\\\你的项目"}。',
    '开工顺序：cvs_status → cvs_health。要改代码先 cvs_plan 或 cvs_rewrite 看 diff，等我确认后再 cvs_apply（confirm:true）；可用 cvs_undo 撤销。',
    '红线：不要跳过 diff 写盘，不要换项目根，工具清单自己 tools/list 取（共 ' + tools + ' 个），不要凭记忆编工具名。',
  ];
  return lines.join('\r\n');
}

let wakeSeq = 0;

function registerAgent(router, ctx) {
  const broadcast = (t, p) => ctx.broadcast && ctx.broadcast(t, p);

  /* 唤醒相关的三个小接口 */
  router.get('/api/agent/targets', async ({ res }) => {
    const targets = readTargets();
    send(res, 200, {
      ok: true,
      configured: targets !== null,
      file: agentFile(),
      targets: targets || [],
      template: AGENT_TEMPLATE,
    });
  });

  router.post('/api/agent/targets/template', async ({ res }) => {
    try {
      if (fs.existsSync(agentFile())) {
        return send(res, 200, { ok: true, file: agentFile(), existed: true, targets: readTargets() || [] });
      }
      fs.writeFileSync(agentFile(), JSON.stringify(AGENT_TEMPLATE, null, 2), 'utf8');
      return send(res, 200, { ok: true, file: agentFile(), existed: false, targets: readTargets() || [] });
    } catch (e) { return send(res, 500, { ok: false, error: e.message }); }
  });

  router.post('/api/agent/wake', async ({ res, body }) => {
    const b = body || {};
    const targets = readTargets();
    if (!targets || !targets.length) {
      return send(res, 400, { ok: false, error: '还没配置可唤起的智能体：先在 agent.json 里写 targets', file: agentFile() });
    }
    const t = targets.find((x) => x.name === b.target) || null;
    if (!t) return send(res, 400, { ok: false, error: '没有这个目标：' + b.target });
    if (!t.exists) return send(res, 400, { ok: false, error: '程序不存在：' + t.exe });
    const id = Date.now() * 1000 + (wakeSeq++ % 1000);
    try {
      fs.writeFileSync(wakePromptFile(), buildPrompt(ctx), 'utf8');
      const lines = ['id=' + id, 'target=' + t.name, 'exe=' + t.exe, 'paste=' + (t.paste ? 1 : 0),
        'clickx=' + t.click[0], 'clicky=' + t.click[1], 'at=' + Date.now()];
      fs.writeFileSync(wakeFile(), lines.join('\n'), 'utf8');
      try { fs.unlinkSync(wakeResultFile()); } catch (_) {}
      broadcast('agent:wake', { id, target: t.name });
      return send(res, 200, { ok: true, id, target: t.name, paste: !!t.paste, file: wakeFile() });
    } catch (e) { return send(res, 500, { ok: false, error: e.message }); }
  });

  router.get('/api/agent/wake/result', async ({ res, query }) => {
    const want = Number((query && query.id) || 0);
    const r = readResult();
    if (!r) return send(res, 200, { ok: false, pending: true });
    if (want && Number(r.id) !== want) return send(res, 200, { ok: false, pending: true });
    return send(res, 200, { ok: true, pending: false, result: r });
  });

  router.get('/api/agent/tools', async (_ctx, res) => {
    send(res, 200, {
      tools: AgentTools.SCHEMAS.map((s) => ({ name: s.function.name, description: s.function.description, params: Object.keys(s.function.parameters.properties || {}) })),
      running: !!current,
      note: '模型通过这些工具直接读写本机项目文件；写/删前自动备份到 .cvs/backup',
    });
  });

  router.post('/api/agent/fix', async (req, res, body) => {
    const b = body || {};
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    if (current && !current.aborted) return send(res, 409, { error: '已有任务在运行，请先中止' });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.writeHead(200);
    const push = (ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {} };
    const ping = setInterval(() => push('ping', { t: Date.now() }), 15000);

    const agent = new AgentLoop(ctx.session.root, {
      dryRun: !!b.dryRun,
      maxRounds: Math.min(Number(b.maxRounds || 8), 20),
      emit: (type, p) => { push(type, p); broadcast('agent:' + type, p); },
    });
    current = agent;
    broadcast('agent:status', { running: true, task: b.task || '' });
    try {
      const r = await agent.run({ task: b.task, digest: b.digest, extra: b.extra, dryRun: b.dryRun });
      push('result', r);
    } catch (e) {
      push('fatal', { error: e.message });
    } finally {
      clearInterval(ping);
      current = null;
      broadcast('agent:status', { running: false });
      try { res.end(); } catch (_) {}
    }
  });

  router.post('/api/agent/abort', async (_ctx, res) => {
    if (current) { current.abort(); return send(res, 200, { ok: true, message: '已请求中止' }); }
    send(res, 200, { ok: true, message: '没有运行中的任务' });
  });

  router.get('/api/agent/journal', async (_ctx, res) => {
    send(res, 200, { journal: current ? current.tools.journal : [], backupDir: ctx.session.root ? '.cvs/backup' : null });
  });

  /** 回滚：把某次备份覆盖回原路径 */
  router.post('/api/agent/undo', async ({ res, body }) => {
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    const b = body || {};
    const backupDir = path.join(ctx.session.root, '.cvs', 'backup');
    if (b.all) {
      let n = 0;
      try {
        const files = await fsp.readdir(backupDir);
        for (const f of files.sort().reverse()) {           // 倒序，先恢复最近的
          const m = f.match(/^\d+_(.+)$/);
          if (!m) continue;
          const target = path.join(ctx.session.root, m[1].replace(/__/g, path.sep));
          if (!target.startsWith(ctx.session.root)) continue;
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await fsp.copyFile(path.join(backupDir, f), target); n++;
        }
        return send(res, 200, { ok: true, restored: n });
      } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (!b.backup) return send(res, 400, { error: '需指定 backup 文件名或 all=true' });
    const src = path.join(backupDir, path.basename(b.backup));
    const m = path.basename(src).match(/^\d+_(.+)$/);
    if (!m) return send(res, 400, { error: '备份名非法' });
    const target = path.join(ctx.session.root, m[1].replace(/__/g, path.sep));
    if (!target.startsWith(ctx.session.root)) return send(res, 403, { error: '路径越界' });
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.copyFile(src, target);
      send(res, 200, { ok: true, restored: m[1] });
    } catch (e) { send(res, 500, { error: e.message }); }
  });
}

module.exports = { registerAgent };
