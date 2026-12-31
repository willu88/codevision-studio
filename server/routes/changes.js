'use strict';
/**
 * 变更意图路由 —— 前端图形化操作的结构化载体
 *  POST /api/changes/apply   校验意图批次并交给 Agent 落到真实代码（支持 dryRun 预演）
 *  POST /api/changes/preview 只看模型会怎么改，不落盘
 *  GET  /api/changes/schema  前端展示意图协议
 *
 * 与 /api/agent/fix 的区别：这里不接自然语言，输入是前端画布/属性面板产生的
 * 结构化意图数组，服务端负责校验、压缩、转成受控 prompt 再走 AgentLoop。
 */
const { send, readBody } = require('../http');
const { AgentLoop } = require('../services/agent');
const ChangeIntents = require('../services/intents');

let running = null;

function registerChanges(router, ctx) {
  const broadcast = (t, p) => ctx.broadcast && ctx.broadcast(t, p);

  router.get('/api/changes/schema', async (_ctx, res) => {
    send(res, 200, { kinds: ChangeIntents.KINDS, protocol: ChangeIntents.PROTOCOL, running: !!running });
  });

  /** 校验 + 预演：返回会给模型的 prompt，不调模型、不落盘 */
  router.post('/api/changes/preview', async (req, res, body) => {
    const b = body || {};
    const changes = Array.isArray(b.changes) ? b.changes : [];
    const v = ChangeIntents.validate(changes);
    const prompt = ChangeIntents.toPrompt(v.valid, {
      doc: b.doc, selected: b.selected, files: b.files, target: b.target,
    });
    send(res, 200, { ok: true, received: changes.length, valid: v.valid.length, rejected: v.errors,
      summary: ChangeIntents.summarize(v.valid), prompt });
  });

  /** 真正执行：结构化意图 → Agent 工具调用 → 本地文件改动（SSE 进度） */
  router.post('/api/changes/apply', async (req, res, body) => {
    const b = body || {};
    if (!ctx.session.root) return send(res, 400, { error: '未打开项目' });
    if (running && !running.aborted) return send(res, 409, { error: '已有变更任务在执行' });
    const v = ChangeIntents.validate(Array.isArray(b.changes) ? b.changes : []);
    if (!v.valid.length) return send(res, 400, { error: '没有合法变更意图', rejected: v.errors });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.writeHead(200);
    const push = (ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {} };
    const ping = setInterval(() => push('ping', { t: Date.now() }), 15000);

    const prompt = ChangeIntents.toPrompt(v.valid, { doc: b.doc, selected: b.selected, files: b.files, target: b.target });
    push('intent', { count: v.valid.length, rejected: v.errors.length, summary: ChangeIntents.summarize(v.valid) });
    if (v.errors.length) push('rejected', { errors: v.errors.slice(0, 20) });

    const agent = new AgentLoop(ctx.session.root, {
      dryRun: !!b.dryRun, maxRounds: Math.min(Number(b.maxRounds || 8), 20),
      emit: (type, p) => { push(type, p); broadcast('changes:' + type, p); },
    });
    running = agent;
    broadcast('changes:status', { running: true, count: v.valid.length });
    try {
      const r = await agent.run({ task: prompt, extra: '输入为可视化编辑器产生的结构化变更意图（非自然语言），必须逐条在代码中找到对应实现再改。', dryRun: b.dryRun });
      push('result', { rounds: r.rounds, journal: agent.tools.journal, truncated: r.truncated, text: r.text });
    } catch (e) {
      push('fatal', { error: e.message });
    } finally {
      clearInterval(ping); running = null;
      broadcast('changes:status', { running: false });
      try { res.end(); } catch (_) {}
    }
  });

  router.post('/api/changes/abort', async (_ctx, res) => {
    if (running) { running.abort(); return send(res, 200, { ok: true }); }
    send(res, 200, { ok: true, message: '无任务' });
  });
}

module.exports = { registerChanges };
