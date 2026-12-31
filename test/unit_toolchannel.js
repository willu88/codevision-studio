'use strict';
const { AgentLoop } = require('../server/services/agent');
const fake = '```json\n{"name":"node_command","arguments":{"command":"node t.js"}}\n```';
console.log('编造工具名 → looksLikeToolCall =', AgentLoop.looksLikeToolCall(fake), ' parse =', JSON.stringify(AgentLoop.parseToolJson(fake)));
console.log('普通总结文字 →', AgentLoop.looksLikeToolCall('文件已改好，跑出来 hi from node'));
console.log('正规调用 →', JSON.stringify(AgentLoop.parseToolJson('{"name":"run","arguments":{"cmd":"node","args":["t.js"]}}')));
console.log('工具清单 →', [...AgentLoop.TOOL_NAMES].join(','));
