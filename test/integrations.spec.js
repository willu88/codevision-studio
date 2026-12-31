'use strict';
/**
 * integrations.spec.js — 线路层（汤元 5000 入口 + 5053 角色网关 + 云端预留位）契约测试
 *
 * S4-7 修正：上一版按"5053 上有注册接口 / 是 MCP 端点"猜，猜错了。核对 `D:\tangyuan` 源码后：
 *   5053 = Ruflo 角色网关，只有 /health、/status；
 *   5000 = 汤元 V8 后端：/v1/chat/completions（OpenAI 兼容，Bearer）、/api/chain/ruflo、/api/agent/inbox。
 *
 * 守的规矩：
 *   1. 两个端口分开报，谁没起就说谁没起（不把 5000 通说成"汤元全好"，也不把 5053 当 chat 口）
 *   2. chat 真的发出 OpenAI 兼容请求并带上 Bearer
 *   3. chain 原样透出 策划/复核/执行 三段
 *   4. ask 走信箱：投递 → 长轮询 → 只认 reply_to 匹配的那条回交
 *   5. 云端：未配置一个请求都不发
 *   6. 选线：CVS_AI_LINE=tangyuan → 走 5000 入口，不通就明确 none
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const lines = require('../server/integrations/lines');
const tangyuan = require('../server/integrations/tangyuan');
const cloud = require('../server/integrations/cloud');
const modelroute = require('../server/services/modelroute');
const { createMcpServer } = require('../server/mcp/server');

/** 起一个可编排的假服务：handler(req, body, url) → {status, json} */
function fakeServer(handler) {
  return new Promise((resolve) => {
    const hits = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch (_) {}
        hits.push({ method: req.method, url: req.url, body: parsed, headers: req.headers });
        const r = await handler(req, parsed, req.url) || { status: 404, json: { error: 'not found' } };
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r.json === undefined ? {} : r.json));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, hits, port: srv.address().port, base: 'http://127.0.0.1:' + srv.address().port }));
  });
}

const orig = { ...process.env };
function restoreEnv() {
  for (const k of Object.keys(process.env)) if (!(k in orig)) delete process.env[k];
  Object.assign(process.env, orig);
}

/* ---------------- 1. 探测：两个端口分开报 ---------------- */

test('lines: 5000 与 5053 都不通 → reachable:false，并说清"两个都没起"', async () => {
  process.env.CVS_TY_BASE = 'http://127.0.0.1:9';
  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:9';
  const p = await lines.probeTangyuan(500);
  assert.strictEqual(p.reachable, false);
  assert.strictEqual(p.hubUp, false);
  assert.strictEqual(p.gatewayUp, false);
  assert.match(p.note, /5000 与 5053 都不通/);
  restoreEnv();
});

test('lines: 只有 5053 通（角色网关）不算汤元可用——推理入口在 5000', async () => {
  const gw = await fakeServer((req, body, url) => (url === '/health' ? { status: 200, json: { ok: true, port: 5053 } } : null));
  process.env.CVS_TY_BASE = 'http://127.0.0.1:9';
  process.env.CVS_TY_GATEWAY = gw.base;
  const p = await lines.probeTangyuan(600);
  assert.strictEqual(p.gatewayUp, true);
  assert.strictEqual(p.hubUp, false);
  assert.strictEqual(p.reachable, false, '5053 通不等于能推理');
  assert.match(p.note, /5000 后端不通/);
  gw.srv.close();
  restoreEnv();
});

test('lines: 只有 5000 通 → 能推理、但如实提示"角色网关没起"', async () => {
  const hub = await fakeServer((req, body, url) => {
    if (url === '/v1/version') return { status: 200, json: { product: 'tangyuan', api_version: 'V8' } };
    if (url === '/api/chain/ruflo/status') return { status: 200, json: { gateway_up: false, channels: ['ruflo:planner'] } };
    return null;
  });
  process.env.CVS_TY_BASE = hub.base;
  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:9';
  const p = await lines.probeTangyuan(800);
  assert.strictEqual(p.hubUp, true);
  assert.strictEqual(p.gatewayUp, false);
  assert.strictEqual(p.reachable, true);
  assert.strictEqual(p.version, 'V8');
  assert.match(p.note, /gateway_5053\.py/);
  hub.srv.close();
  restoreEnv();
});

test('lines: 5053 /status 能读到三角色在岗情况；探不到就返回 null 不编', async () => {
  const gw = await fakeServer((req, body, url) => {
    if (url === '/status') {
      return {
        status: 200, json: {
          ok: true, port: 5053,
          roles: {
            planner: { status: 'online', model: 'qwen2-1.5b:latest', handled: 3, last_error: null },
            reviewer: { status: 'idle', model: 'gemma2:2b', handled: 1 },
            executor: { status: 'error', model: '', handled: 0, last_error: '推理为空' },
          },
        },
      };
    }
    return null;
  });
  process.env.CVS_TY_GATEWAY = gw.base;
  const r = await lines.roles(800);
  assert.strictEqual(r.planner.status, 'online');
  assert.strictEqual(r.planner.handled, 3);
  assert.strictEqual(r.executor.lastError, '推理为空');
  gw.srv.close();

  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:9';
  assert.strictEqual(await lines.roles(400), null);
  restoreEnv();
});

/* ---------------- 2. chat：OpenAI 兼容 + Bearer ---------------- */

test('汤元 chat: 真发 /v1/chat/completions，带 Bearer，取 choices[0].message.content', async () => {
  const hub = await fakeServer((req, body, url) => {
    if (url === '/v1/chat/completions') {
      return { status: 200, json: { model: 'qwen2.5:0.5b', route: 'tangyuan', choices: [{ message: { content: 'PONG' } }] } };
    }
    return null;
  });
  process.env.CVS_TY_BASE = hub.base;
  process.env.CVS_TY_API_KEY = 'sk-test';
  const r = await tangyuan.chat([{ role: 'user', content: 'ping' }], { maxTokens: 8 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.text, 'PONG');
  assert.strictEqual(r.model, 'qwen2.5:0.5b');
  const hit = hub.hits.find((h) => h.url === '/v1/chat/completions');
  assert.ok(hit, '必须真的发出请求');
  assert.strictEqual(hit.headers.authorization, 'Bearer sk-test');
  assert.strictEqual(hit.body.model, '__auto__', '默认模型是汤元的 __auto__');
  hub.srv.close();
  restoreEnv();
});

test('汤元 chat: 401 时报 NEED_KEY，而不是把上游错误吞掉', async () => {
  const hub = await fakeServer((req, body, url) => {
    if (url === '/v1/chat/completions') {
      return { status: 401, json: { error: { message: 'invalid or missing API key', type: 'authentication_error' } } };
    }
    return null;
  });
  process.env.CVS_TY_BASE = hub.base;
  process.env.CVS_TY_API_KEY = 'wrong';
  const r = await tangyuan.chat([{ role: 'user', content: 'ping' }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'NEED_KEY');
  assert.match(r.error, /API key/);
  hub.srv.close();
  restoreEnv();
});

test('汤元 key: 不设环境变量时自动读汤元自己的 api_keys.json（且不回显）', async () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-key-'));
  const file = path.join(dir, 'api_keys.json');
  fs.writeFileSync(file, JSON.stringify({ keys: [{ key: 'k-from-file', label: 'cli' }] }), 'utf8');
  delete process.env.CVS_TY_API_KEY;
  process.env.CVS_TY_KEY_FILE = file;
  const r = lines.resolve('tangyuan');
  assert.strictEqual(r.hasKey, true);
  assert.strictEqual(r.apiKey, 'k-from-file');
  const st = await tangyuan.status({ timeoutMs: 400 });
  assert.ok(!JSON.stringify(st).includes('k-from-file'), '状态接口里绝不能带出明文 key');
  fs.rmSync(dir, { recursive: true, force: true });
  restoreEnv();
});

/* ---------------- 3. chain：三段结构化产物 ---------------- */

test('汤元 chain: 原样透出 策划/复核/执行 与角色来源', async () => {
  const hub = await fakeServer((req, body, url) => {
    if (url === '/api/chain/ruflo') {
      return {
        status: 200, json: {
          ok: true, plan: 'P', review: '通过', execution: 'E', result: 'R',
          sources: { planner: 'local:qwen2-1.5b:latest', reviewer: 'local:gemma2:2b', executor: 'local:qwen2-1.5b:latest' },
          total_chars: 12, doc_file: '',
        },
      };
    }
    return null;
  });
  process.env.CVS_TY_BASE = hub.base;
  const r = await tangyuan.chain('拆成三步');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.plan, 'P');
  assert.strictEqual(r.review, '通过');
  assert.strictEqual(r.execution, 'E');
  assert.ok(r.sources.executor.includes('qwen'));
  const hit = hub.hits.find((h) => h.url === '/api/chain/ruflo');
  assert.strictEqual(hit.body.question, '拆成三步');
  hub.srv.close();
  restoreEnv();
});

test('汤元 chain: 空问题直接拒，不打扰上游', async () => {
  const hub = await fakeServer(() => ({ status: 200, json: { ok: true } }));
  process.env.CVS_TY_BASE = hub.base;
  const r = await tangyuan.chain('   ');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'NO_QUESTION');
  assert.strictEqual(hub.hits.length, 0);
  hub.srv.close();
  restoreEnv();
});

/* ---------------- 4. ask：信箱点对点 ---------------- */

test('汤元 ask: 投递 ruflo:executor → 长轮询回交 → 只认 reply_to 匹配的那条', async () => {
  let executorMsg = null;
  const hub = await fakeServer((req, body, url) => {
    if (req.method === 'POST' && url === '/api/agent/inbox') {
      executorMsg = body;
      return { status: 200, json: { ok: true, seq: 100, id: body.id } };
    }
    if (req.method === 'GET' && decodeURIComponent(url).startsWith('/api/agent/inbox/cvs:reply:')) {
      if (!executorMsg) return { status: 200, json: { ok: true, messages: [], last_seq: 100 } };
      // 先给一条别人的回交（必须被忽略），再给正确的那条
      return {
        status: 200, json: {
          ok: true, last_seq: 102,
          messages: [
            { seq: 101, reply_to: 'someone-else', text: '不该被采用' },
            { seq: 102, reply_to: executorMsg.id, text: '可执行的产物', from: 'gateway:executor' },
          ],
        },
      };
    }
    return null;
  });
  process.env.CVS_TY_BASE = hub.base;
  const r = await tangyuan.ask('executor', '写一个 hello 页面', { timeoutMs: 5000 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.text, '可执行的产物');
  assert.strictEqual(executorMsg.to, 'ruflo:executor');
  assert.strictEqual(executorMsg.from, 'codevision');
  assert.ok(executorMsg.reply_channel.startsWith('cvs:reply:'));
  hub.srv.close();
  restoreEnv();
});

test('汤元 ask: 角色非法直接拒；等不到回交时给"起网关"的具体提示', async () => {
  const hub = await fakeServer((req, body, url) => {
    if (req.method === 'POST' && url === '/api/agent/inbox') return { status: 200, json: { ok: true, seq: 1, id: body.id } };
    if (req.method === 'GET') return { status: 200, json: { ok: true, messages: [], last_seq: 1 } };
    return null;
  });
  process.env.CVS_TY_BASE = hub.base;
  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:9';

  const bad = await tangyuan.ask('boss', 'x');
  assert.strictEqual(bad.code, 'BAD_ROLE');

  const r = await tangyuan.ask('executor', 'x', { timeoutMs: 1200 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'TIMEOUT');
  assert.match(r.hint, /gateway_5053\.py/);
  hub.srv.close();
  restoreEnv();
});

/* ---------------- 5. status：三个接入面 + 分层信息 ---------------- */

test('汤元 status: 报出三个接入面与两个端口状态，且不含任何密钥', async () => {
  const hub = await fakeServer((req, body, url) => {
    if (url === '/v1/version') return { status: 200, json: { api_version: 'V8' } };
    if (url === '/api/chain/ruflo/status') return { status: 200, json: { gateway_up: false, channels: ['ruflo:executor'], review_max_rounds: 3, default_model: '__auto__' } };
    return null;
  });
  process.env.CVS_TY_BASE = hub.base;
  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:9';
  process.env.CVS_TY_API_KEY = 'sk-secret-should-not-leak';
  const s = await tangyuan.status({ timeoutMs: 800 });
  assert.strictEqual(s.hubUp, true);
  assert.strictEqual(s.gatewayUp, false);
  assert.strictEqual(s.faces.length, 3);
  const ids = s.faces.map((f) => f.id);
  assert.deepStrictEqual(ids, ['chat', 'chain', 'ask']);
  assert.ok(s.faces[0].url.endsWith('/v1/chat/completions'));
  assert.ok(s.howto.some((h) => h.includes('CVS_TY_GATEWAY')));
  assert.ok(!JSON.stringify(s).includes('sk-secret-should-not-leak'), '状态里绝不能带出密钥');
  hub.srv.close();
  restoreEnv();
});

/* ---------------- 6. 云端预留位 ---------------- */

test('云端: 未配置时 configured=false 且一个请求都不发', async () => {
  delete process.env.CVS_CLOUD_BASE_URL;
  delete process.env.CVS_CLOUD_MODEL;
  delete process.env.CVS_CLOUD_API_KEY;
  const s = cloud.status();
  assert.strictEqual(s.configured, false);
  assert.strictEqual(s.reserved, true);
  await assert.rejects(() => cloud.chat([{ role: 'user', content: 'hi' }]), (e) => e.code === 'NOT_CONFIGURED');
  const t = await cloud.test();
  assert.strictEqual(t.ok, false);
  assert.strictEqual(t.code, 'NOT_CONFIGURED');
  restoreEnv();
});

test('云端: 只给一半配置（缺 model）仍视为未配置', async () => {
  process.env.CVS_CLOUD_BASE_URL = 'https://example.invalid/v1';
  delete process.env.CVS_CLOUD_MODEL;
  assert.strictEqual(cloud.status().configured, false);
  restoreEnv();
});

test('云端: 配置齐全 → chat 与 test 走通（假 OpenAI 兼容端点）', async () => {
  const fake = await fakeServer((req, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') return { status: 200, json: { data: [{ id: 'm1' }] } };
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      return { status: 200, json: { choices: [{ message: { content: 'PONG' } }], model: body.model } };
    }
    return null;
  });
  process.env.CVS_CLOUD_BASE_URL = fake.base + '/v1';
  process.env.CVS_CLOUD_MODEL = 'm1';
  process.env.CVS_CLOUD_API_KEY = 'sk-test';

  assert.strictEqual(cloud.status().configured, true);
  const t = await cloud.test();
  assert.strictEqual(t.ok, true);
  assert.strictEqual(t.via, '/models');

  const r = await cloud.chat([{ role: 'user', content: 'ping' }]);
  assert.strictEqual(r.text, 'PONG');
  assert.ok(cloud.status().recent.length >= 2, '调用要留痕');
  fake.srv.close();
  restoreEnv();
});

/* ---------------- 7. 选线与 MCP ---------------- */

test('选线: CVS_AI_LINE=tangyuan → 走 5000 入口（不是 5053），并标注 line', async () => {
  process.env.CVS_AI_LINE = 'tangyuan';
  process.env.CVS_TY_BASE = 'http://127.0.0.1:5000';
  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:5053';
  const r = modelroute.pick({ bytes: 1000, kind: 'rewrite' });
  assert.strictEqual(r.line, 'tangyuan');
  assert.strictEqual(r.mode, 'tangyuan');
  assert.ok(r.url.startsWith('http://127.0.0.1:5000'), '必须是 5000 的 OpenAI 兼容口');
  assert.ok(r.url.endsWith('/v1/chat/completions'));
  assert.ok(r.reason.includes('汤元'));
  restoreEnv();
});

test('选线: CVS_AI_LINE=cloud 但云端未配置 → 明确 none，不偷偷改走别处', async () => {
  process.env.CVS_AI_LINE = 'cloud';
  delete process.env.CVS_CLOUD_BASE_URL;
  const r = modelroute.pick({ bytes: 1000, kind: 'rewrite' });
  assert.strictEqual(r.mode, 'none');
  assert.strictEqual(r.line, 'cloud');
  restoreEnv();
});

test('选线: 显式 line 参数优先于环境变量', async () => {
  process.env.CVS_AI_LINE = 'tangyuan';
  process.env.CVS_AI_LOCAL_URL = 'http://127.0.0.1:11434/v1';
  const r = modelroute.pick({ bytes: 10, kind: 'summary', line: 'local' });
  assert.strictEqual(r.line, 'local');
  assert.strictEqual(r.mode, 'local');
  restoreEnv();
});

test('mcp: cvs_lines 列出三条线，汤元那条带 hubUp/gatewayUp 两字段', async () => {
  const ctx = { session: { root: '', pushRecent() {} }, runManager: null, broadcast: () => {} };
  const server = createMcpServer(ctx);
  const list = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.result.tools.map((t) => t.name).includes('cvs_lines'));

  const r = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cvs_lines', arguments: {} } });
  const data = JSON.parse(r.result.content[0].text);
  assert.strictEqual(data.ok, true);
  assert.deepStrictEqual(data.lines.map((l) => l.id), ['local', 'tangyuan', 'cloud']);
  const ty = data.lines.find((l) => l.id === 'tangyuan');
  assert.ok('hubUp' in ty && 'gatewayUp' in ty, '汤元必须分开报两个端口');
  assert.ok(data.howto.some((h) => h.includes('CVS_AI_LINE')));
});
