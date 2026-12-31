'use strict';
/**
 * routes/mcp.js — 把 MCP 挂到 HTTP 上，本机单端口闭环
 *
 *   POST /api/mcp        JSON-RPC 2.0（单条或批量），任何智能体都能用 curl / fetch 直连
 *   GET  /api/mcp/info   工具清单 + 三种接入方式的可复制配置（初学者照抄即可）
 *
 * 为什么不用 SSE：初学者面对"长连接 + 会话 ID"只会更懵；
 * 请求-应答式 JSON 已经能覆盖"列工具 / 调工具"，且任何语言三行代码就能接。
 */
const path = require('path');
const { send } = require('../http');
const { createMcpServer, handleLine, PROTOCOL, SERVER_INFO } = require('../mcp/server');

function registerMcp(router, ctx) {
  const server = createMcpServer(ctx);

  router.post('/api/mcp', async ({ req, res, body }) => {
    // body 已由 Router 解析好；这里再兜底一次"原始文本"，兼容批量数组与非法 JSON
    const msg = body;
    if (!msg || (typeof msg !== 'object')) {
      return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error：请求体必须是 JSON-RPC 对象' } });
    }
    try {
      if (Array.isArray(msg)) {
        const replies = [];
        for (const m of msg) { const r = await server.handle(m); if (r) replies.push(r); }
        return replies.length ? send(res, 200, replies) : send(res, 202, '');
      }
      const r = await server.handle(msg);
      if (!r) return send(res, 202, '');        // 通知：202 无体
      return send(res, 200, r);
    } catch (e) {
      return send(res, 500, { jsonrpc: '2.0', id: msg.id === undefined ? null : msg.id, error: { code: -32603, message: e.message } });
    }
  });

  router.get('/api/mcp/info', async ({ res }) => {
    const port = Number(process.env.CVS_PORT || 5178);
    const host = process.env.CVS_HOST || '127.0.0.27';
    const root = (ctx.session && ctx.session.root) || '';
    // 打包成 exe 后 node 不一定在 PATH、stdio.js 也在只读快照里，
    // 所以独立应用下让客户端直接拉起 "CodeVisionStudio.exe --mcp"
    const packed = require('../paths').isPacked();
    const stdioCmd = packed ? process.execPath : 'node';
    const stdioArgs = packed ? ['--mcp'] : [path.resolve(__dirname, '..', 'mcp', 'stdio.js')];
    send(res, 200, {
      ok: true,
      protocol: PROTOCOL,
      server: SERVER_INFO,
      root,
      http: { url: `http://${host}:${port}/api/mcp`, method: 'POST', contentType: 'application/json' },
      tools: server.listTools(),
      guide: {
        rule: '读工具随便调；写工具两步走：先提案看 diff，再 apply 且传 confirm:true（可用 cvs_undo 随时撤销）',
        quickCheck: `curl -s -X POST http://${host}:${port}/api/mcp -H "Content-Type: application/json" -d "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"tools/list\\"}"`,
      },
      snippets: {
        stdio: {
          mcpServers: {
            codevision: {
              command: stdioCmd,
              args: stdioArgs,
              env: root ? { CVS_ROOT: root } : {},
            },
          },
        },
        http: {
          note: '支持 HTTP 的客户端直接填这个地址；也可用任何语言 POST JSON-RPC',
          url: `http://${host}:${port}/api/mcp`,
        },
      },
    });
  });
}

module.exports = { registerMcp };
