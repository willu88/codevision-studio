'use strict';
/**
 * aihub.js — 「AI 中枢」：把汤元 / 本机 Ollama / 云端预留这三条线，收成工具里的一个配置面板
 *
 * 为什么要有这一层（起因是 Owner 的两句话）：
 *   ①「可作成汤元配置功能之一」——配置不该靠环境变量和手改 json，应该在工具里点；
 *   ②「这个 APP 要适配当前本地多模型调用，比如千问、元宝、豆包、DS 等等端侧模型」——
 *     汤元 5000 后面挂的就是一批本地权重（qwen2.5-coder / deepseek-r1 / yi / llama3.2 / gemma2 / phi3…），
 *     工具必须能"列出它们、选一个、探出它走哪条工具通道"，否则换模型就得改代码。
 *
 * 四个能力，都只做实测、不猜：
 *   GET  /api/ai/hub     三条线的真实状态（复用 integrations/lines.js 的探测）+ 当前生效配置 + 配置文件路径
 *   GET  /api/ai/models  拉某条线的模型清单（汤元 5000 /v1/models、本机 Ollama /v1/models）
 *   POST /api/ai/probe   探测某个模型"怎么调工具"：标准 tool_calls / 只能走文本 JSON / 不可用
 *   POST /api/ai/save    把这些写进 cvs.ai.json（落盘位置由 paths.dataDir() 决定，exe 也能存住）
 *
 * 安全：key 只在本进程内存与配置文件里，回前端一律只给 hasKey 布尔；日志不打印 key。
 */
const fs = require('fs');
const path = require('path');
const { send } = require('../http');
const paths = require('../paths');
const lines = require('../integrations/lines');
const { PROVIDERS, loadConf } = require('../routes/aiconf');
const { AgentLoop } = require('../services/agent');
const { AgentTools } = require('../services/agenttools');
const aiports = require('./aiports');

const LINES = ['tangyuan', 'local', 'cloud'];

/** 配置文件放哪：与 paths 的规则一致（源码运行＝工程根；exe＝%LOCALAPPDATA%\CodeVision） */
function confPath() {
  const dir = paths.ensureDir(paths.dataDir());
  return path.join(dir, 'cvs.ai.json');
}

/** 读回配置文件原文（不含环境变量覆盖），面板要显示"你存了什么" */
function readFileConf() {
  try { return JSON.parse(fs.readFileSync(confPath(), 'utf8')); } catch (_) { return {}; }
}

/**
 * 某条线的真实入口：base / 模型清单地址 / 对话地址 / key。
 * 传了 base 或 key 就用传的（面板上试别的地址），否则用线路默认（汤元会去读它自己的 api_keys.json）。
 */
function endpoint(line, opt = {}) {
  const id = LINES.includes(line) ? line : (lines.activeLine() === 'auto' ? 'tangyuan' : lines.activeLine());
  const r = lines.resolve(id);
  const base = String(opt.baseUrl || r.base || '').replace(/\/+$/, '');
  const key = String(opt.apiKey || r.apiKey || '');
  const modelsUrl = id === 'tangyuan' ? base + '/v1/models' : base + '/models';
  const chatUrl = id === 'tangyuan'
    ? base + (process.env.CVS_TY_CHAT_PATH || '/v1/chat/completions')
    : base + '/chat/completions';
  return { id, base, key, modelsUrl, chatUrl, model: opt.model || r.model || '', hasKey: !!key };
}

function authHeaders(key) { return key ? { Authorization: 'Bearer ' + key } : {}; }

function registerAihub(router, ctx) {
  /* ---------- 1. 三条线的现状 + 我存了什么 ---------- */
  router.get('/api/ai/hub', async ({ res }) => {
    let status = null;
    try { status = await lines.status(1200); } catch (e) { status = { error: e.message }; }
    const file = readFileConf();
    const eff = loadConf();
    const c = confPath();
    send(res, 200, {
      ok: true,
      file: c,
      fileExists: fs.existsSync(c),
      fileConf: {
        line: file.line || '', provider: file.provider || '', baseUrl: file.baseUrl || '',
        model: file.model || '', path: file.path || '',
        // hasKey 要按"能不能真拿到 key"来判：keyRef（网关引用）/ apiKeyEnc（本机加密）/ 旧版明文 三种都要认。
        // 以前只判 file.apiKey，改成引用式之后这里就会一直显示 false，看着像没配好。
        hasKey: !!(file.keyRef || file.apiKeyEnc || file.apiKey),
        keyStored: file.keyRef ? 'gateway-ref' : (file.apiKeyEnc ? 'encrypted' : (file.apiKey ? 'plaintext-legacy' : 'none')),
        routes: (file.routes && typeof file.routes === 'object') ? file.routes : {},
        favorites: Array.isArray(file.favorites) ? file.favorites : [],
        updatedAt: file.updatedAt || 0,
      },
      effective: { provider: eff.provider || '', baseUrl: eff.baseUrl || '', model: eff.model || '', hasKey: !!eff.apiKey, path: eff.path || '' },
      lines: status,
      presets: Object.entries(PROVIDERS).map(([id, p]) => ({ id, baseUrl: p.baseUrl || '', model: p.model || '', path: p.path || '', note: p.note || '' })),
      note: '配置优先级：环境变量 CVS_AI_* > 这个 cvs.ai.json；网关密钥只从 CVS_TY_API_KEY / CVS_TY_KEY_FILE 读，不写进本文件',
    });
  });

  /* ---------- 2. 自动寻的：扫本机常见端口 + 已配 key 的云端 ---------- */
  // 这是"标准模型接入端口"的核心：换一台电脑，不用改代码、不用问人，
  // 点一下就知道这台机器上现在有哪些 OpenAI 兼容端点活着、各有多少模型。
  router.get('/api/ai/detect', async ({ res, query }) => {
    const q = query || {};
    const timeoutMs = Math.max(500, Math.min(8000, Number(q.timeout || 1500)));
    const d = await aiports.detect({ timeoutMs });
    send(res, 200, Object.assign({}, d, {
      candidates: { local: aiports.LOCAL_CANDIDATES.map((p) => ({ id: p.id, name: p.name, base: p.base, note: p.note })) },
      protocol: '只认 OpenAI 兼容 /v1（对话 POST {base}/chat/completions，清单 GET {base}/models）；Ollama 另认 /api/tags',
    }));
  });

  /* ---------- 2. 拉模型清单（本地多模型就在这一步"看见"） ---------- */
  router.get('/api/ai/models', async ({ res, query }) => {
    const q = query || {};
    const e = endpoint(q.line, { baseUrl: q.base, apiKey: q.key });
    if (!e.base) return send(res, 400, { ok: false, error: '这条线还没配地址：' + e.id });
    const r = await lines.httpJson(e.modelsUrl, { headers: authHeaders(e.key), timeoutMs: 8000 });
    if (!r.ok || !r.json) {
      return send(res, 200, {
        ok: false, line: e.id, base: e.base, url: e.modelsUrl, status: r.status, ms: r.ms,
        error: r.error || `拉不到模型清单（状态 ${r.status || 0}）`,
        hint: '确认地址是 OpenAI 兼容的 /v1 根路径，且网关已启动、密钥正确',
      });
    }
    const raw = Array.isArray(r.json.data) ? r.json.data : (Array.isArray(r.json.models) ? r.json.models : []);
    const models = raw.map((m) => (typeof m === 'string' ? { id: m } : { id: m.id || m.name || '', size: m.size || 0, owned: m.owned_by || '' }))
      .filter((m) => m.id);
    send(res, 200, {
      ok: true, line: e.id, base: e.base, url: e.modelsUrl, ms: r.ms, count: models.length,
      models, fromFile: Array.isArray(readFileConf().favorites) ? readFileConf().favorites : [],
      note: models.length ? `从 ${e.base} 拉到 ${models.length} 个模型` : '接口通了但清单是空的',
    });
  });

  /* ---------- 3. 探"怎么调工具"：标准通道 / 只能走 JSON / 不可用 ---------- */
  router.post('/api/ai/probe', async ({ res, body }) => {
    const b = body || {};
    const e = endpoint(b.line, { baseUrl: b.baseUrl, apiKey: b.apiKey, model: b.model });
    if (!e.base) return send(res, 400, { ok: false, error: '这条线还没配地址' });
    const model = String(b.model || e.model || '');
    if (!model || model === '__auto__') return send(res, 400, { ok: false, error: '先选一个具体模型再探测（__auto__ 是路由占位）' });
    const t0 = Date.now();
    const SYS = AgentLoop.SYSTEM;
    // 两次请求用的用户话术不同，这是被实测逼出来的：
    //   · 带 tools 那一次，若只说"读一下 package.json"，qwen2.5-coder:7b 会**写一段 python 代码**（实测 sample 就是 python），
    //     它把"调工具"理解成"写脚本"，所以必须明确"直接调用工具，不要写代码"；
    //   · 不带 tools 那一次，必须复述 JSON 协议并给出确切形状，否则它同样会去写代码。
    const askNative = '请直接调用工具 read_file 读取 package.json 的第一行。只调用工具，不要解释，不要写任何代码。';
    const askJson = '只输出一行 JSON 表示这次工具调用，形如 {"name":"read_file","arguments":{"path":"package.json"}}。'
      + '不要解释，不要写代码，不要在 JSON 之外加任何文字。';
    const payload = {
      model,
      messages: [{ role: 'system', content: SYS }, { role: 'user', content: askNative }],
      tools: AgentTools.SCHEMAS, tool_choice: 'auto', temperature: 0, max_tokens: 256, stream: false,
    };
    const r = await lines.httpJson(e.chatUrl, { method: 'POST', body: payload, headers: authHeaders(e.key), timeoutMs: 120000 });
    const ms = Date.now() - t0;
    if (!r.ok || !r.json) {
      return send(res, 200, {
        ok: false, model, line: e.id, ms, status: r.status,
        error: r.error || `上游 ${r.status}：${String(r.text || '').slice(0, 300)}`,
      });
    }
    const msg = r.json.choices?.[0]?.message || {};
    const calls = msg.tool_calls || [];
    let via = calls.length ? 'tool_calls' : (AgentLoop.parseToolJson(msg.content || '') ? 'json' : 'none');
    let sample = String(msg.content || '');
    let second = null;

    // 实测：一批本地权重（qwen2.5-coder 等）一旦看到请求里带 tools，就返回空内容——
    // 它其实"能按我们的 JSON 协议干活"，只是不接受标准工具结构。所以不能一次判定为"不行"，
    // 要再来一次"不带 tools、只靠系统提示里的 JSON 协议"的请求，才分得清是哪种通道。
    if (via === 'none') {
      const p2 = {
        model,
        messages: [{ role: 'system', content: SYS }, { role: 'user', content: askJson }],
        temperature: 0, max_tokens: 256, stream: false,
      };
      const r2 = await lines.httpJson(e.chatUrl, { method: 'POST', body: p2, headers: authHeaders(e.key), timeoutMs: 120000 });
      const m2 = (r2.json && r2.json.choices?.[0]?.message) || {};
      const c2 = String(m2.content || '');
      const one = AgentLoop.parseToolJson(c2);
      // 还有一种常见情况：它确实吐了一行"像工具调用"的 JSON，但工具名是自己编的（实测 list_files）。
      // 这不代表它不会走 JSON 通道——AgentLoop 里已经有"编错名就纠正一轮"的机制，所以这里算能走，
      // 并在结论里写明"会编名字"，让人知道要给它纠正轮。
      const looks = AgentLoop.looksLikeToolCall(c2);
      second = { ok: !!r2.ok, ms: r2.ms, hasJson: !!one, looksJson: looks, tools: one ? one.name : '', empty: !c2.trim(), snippet: c2.replace(/\s+/g, ' ').slice(0, 160) };
      if (one || looks) { via = 'json'; sample = c2; }
    }

    send(res, 200, {
      ok: true, model, line: e.id, ms: Date.now() - t0, via,
      toolCalls: calls.map((c) => c.function?.name || ''),
      sample: sample.replace(/\s+/g, ' ').slice(0, 200),
      attempts: { withTools: { ms, toolCalls: calls.length, empty: !String(msg.content || '').trim() }, withoutTools: second },
      verdict: via === 'tool_calls' ? '标准工具通道可用：AgentLoop 直接走 tool_calls'
        : via === 'json' ? (second && second.hasJson
          ? '只能走文本 JSON 通道（带 tools 的请求不会返回 tool_calls）：AgentLoop 的"通道二"能接，SYSTEM 里的协议段必须保留'
          : '能走文本 JSON 通道，但工具名会编错（实测会写 list_files 之类）：靠 AgentLoop 的"编错名纠正一轮"修复')
          : '两种通道都不成立：这个模型只会聊天，别用它改代码',
      usage: r.json.usage || null,
    });
  });

  /* ---------- 4. 存成默认（写 cvs.ai.json，立刻就生效，不用重启） ---------- */
  router.post('/api/ai/save', async ({ res, body }) => {
    const b = body || {};
    const id = LINES.includes(b.line) ? b.line : (b.provider || 'tangyuan');
    const e = endpoint(id, { baseUrl: b.baseUrl, apiKey: b.apiKey, model: b.model });
    const file = confPath();
    const prev = readFileConf();
    const model = String(b.model || e.model || '').trim();
    const provider = b.provider || (id === 'tangyuan' ? 'tangyuan' : id === 'local' ? 'ollama' : 'custom');

    // 密钥处理（这一条是安全修复，不是优化）：
    //   · 本机网关（汤元）——**不把它的 key 抄进配置文件**，只存一个引用 `keyRef`，
    //     用的时候现读它自己的 config/api_keys.json。以前那次是把 36 字符的 key 明文落了盘。
    //   · 云端/自定义——用户手填的 key 用本机绑定密钥加密后存 `apiKeyEnc`，文件里看不到明文。
    //   · 旧文件里的明文 apiKey 字段一律不再写出（写出时自然被丢弃）。
    let keyRef = prev.keyRef || '';
    let apiKeyEnc = prev.apiKeyEnc || '';
    if (provider === 'tangyuan' && !b.apiKey) { keyRef = 'gateway:tangyuan'; apiKeyEnc = ''; }
    else if (b.apiKey) { keyRef = ''; apiKeyEnc = require('../services/secretbox').encrypt(b.apiKey); }

    const routes = (b.routes && typeof b.routes === 'object')
      ? { edit: String(b.routes.edit || ''), summarize: String(b.routes.summarize || '') }
      : (prev.routes || {});

    const out = {
      _说明: 'CodeVision AI 配置（AI 中枢面板生成，也可以手改）。baseUrl 是 OpenAI 兼容的 /v1 根，path 是对话路径。'
        + '密钥不存明文：网关只存 keyRef（运行时从环境变量/密钥文件读取），云端存 apiKeyEnc（本机绑定加密，换机器解不开）。别把这个文件外传。',
      line: id, provider, baseUrl: e.base,
      path: e.path && e.path.indexOf('/') === 0 ? e.path : (id === 'tangyuan' ? '/v1/chat/completions' : '/chat/completions'),
      model,
      // routes = 按活分工：改代码用大的、收尾总结用小的（实测 7B 一轮 5–35s，0.5B 1.9s）
      routes,
      keyRef, apiKeyEnc,
      favorites: Array.isArray(b.favorites) ? b.favorites : (Array.isArray(prev.favorites) ? prev.favorites : []),
      updatedAt: Date.now(),
    };
    if (!out.baseUrl) return send(res, 400, { ok: false, error: '地址为空：先选预置或填一个 /v1 根路径' });
    if (!out.model) return send(res, 400, { ok: false, error: '模型为空：先在「拉模型」里选一个' });
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
    } catch (err) { return send(res, 500, { ok: false, error: '写不进配置文件：' + err.message }); }
    const eff = loadConf();
    if (ctx.broadcast) ctx.broadcast('logcenter:push', { level: 'info', source: 'aihub', msg: `AI 配置已保存：${file}（${out.line} / ${out.model}）` });
    send(res, 200, {
      ok: true, file, line: out.line, provider: out.provider, model: out.model,
      baseUrl: out.baseUrl, path: out.path, hasKey: !!eff.apiKey, keyStored: keyRef ? 'gateway-ref' : (apiKeyEnc ? 'encrypted' : 'none'),
      routes: out.routes,
      effective: { baseUrl: eff.baseUrl, model: eff.model, hasKey: !!eff.apiKey },
      note: '已落盘，下一次请求就用这份（不用重启服务）',
    });
  });
}

module.exports = { registerAihub, confPath, endpoint };
