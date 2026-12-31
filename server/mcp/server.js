'use strict';
/**
 * server.js — 零依赖 MCP 实现（JSON-RPC 2.0）
 *
 * 支持三种传输，同一套 dispatcher：
 *   1. stdio（Claude Desktop / Cursor / 任何 MCP 客户端）：newline-delimited JSON
 *   2. HTTP POST /api/mcp（网络里的智能体：元宝 / 千问 / Kimi / 自研网关）
 *   3. 进程内调用（本工程自己的测试与工具）
 *
 * 实现的方法（MCP 2024-11-05 基础集）：
 *   initialize / notifications/initialized / ping / tools/list / tools/call
 * 不支持的方法按规范返回 -32601，而不是装作成功。
 */
const { buildTools, callTool, toContent } = require('./tools');

const PROTOCOL = '2024-11-05';
const SERVER_INFO = { name: 'codevision-studio', version: require('../../package.json').version };

function rpcOk(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcErr(id, code, message, data) {
  const e = { code, message };
  if (data !== undefined) e.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: e };
}

function createMcpServer(ctx) {
  const tools = () => buildTools(ctx);

  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return rpcErr(null, -32600, 'Invalid Request：单个 JSON-RPC 对象');
    }
    const { id, method, params } = msg;

    // 通知（无 id）不需要回复
    if (id === undefined && typeof method === 'string' && method.startsWith('notifications/')) return null;

    if (typeof method !== 'string') return rpcErr(id, -32600, 'Invalid Request：缺少 method');

    switch (method) {
      case 'initialize':
        return rpcOk(id, {
          protocolVersion: (params && params.protocolVersion) || PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: [
            'CodeVision 是本地"护栏层"：负责看懂代码、只修 3 条、跑起来。',
            '读工具随意调；写工具必须两步——先拿提案看 diff，再 apply 并传 confirm:true。',
            '写入前会校验 sha 与语法，写入后自动 lint，变差立即回滚；随时可用 cvs_undo 撤销。',
          ].join(' '),
        });

      case 'ping':
        return rpcOk(id, {});

      case 'tools/list':
        return rpcOk(id, {
          tools: tools().map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: {
              readOnlyHint: !['cvs_apply', 'cvs_undo', 'cvs_run', 'cvs_rewrite_apply'].includes(t.name),
              destructiveHint: false,
              requiresConfirmation: ['cvs_apply', 'cvs_rewrite_apply'].includes(t.name),
            },
          })),
        });

      case 'tools/call': {
        const name = params && params.name;
        if (!name) return rpcErr(id, -32602, 'Invalid params：缺少 name');
        const out = await callTool(ctx, name, params.arguments || {});
        if (out.ok === false && out.code === 'UNKNOWN_TOOL') {
          return rpcErr(id, -32602, out.error, { available: out.available });
        }
        const content = toContent(out.ok ? out.result : {
          ok: false, code: out.code, error: out.error, detail: out.detail,
        });
        return rpcOk(id, content);
      }

      default:
        return rpcErr(id, -32601, `Method not found: ${method}`);
    }
  }

  return {
    protocol: PROTOCOL,
    serverInfo: SERVER_INFO,
    handle,
    listTools: () => tools().map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })),
    call: (name, args) => callTool(ctx, name, args),
  };
}

/** stdio 一行一帧：解析失败按规范回 -32700，不中断会话 */
async function handleLine(server, line) {
  const s = String(line || '').trim();
  if (!s) return { reply: null };
  let msg;
  try { msg = JSON.parse(s); } catch (e) {
    return { reply: rpcErr(null, -32700, 'Parse error: ' + e.message) };
  }
  if (Array.isArray(msg)) {
    const replies = [];
    for (const m of msg) { const r = await server.handle(m); if (r) replies.push(r); }
    return { reply: replies.length ? replies : null };
  }
  return { reply: await server.handle(msg) };
}

module.exports = { createMcpServer, handleLine, PROTOCOL, SERVER_INFO };
