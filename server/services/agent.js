'use strict';
/**
 * AgentLoop — 日志/监控 → 模型 → 本地文件改动 → 复查 的闭环编排
 * 流程：
 *   1. 收集日志摘要(LogCenter.digest 的同构结构) + 静态检查结果作为「证据」
 *   2. 带着工具Schema调模型；模型要读文件/改代码就返回 tool_calls
 *   3. 服务端真实执行工具，把结果回灌，继续下一轮，直到模型给出最终文本或超出轮数
 *   4. 每轮 عبر SSE 推给前端：思考、工具调用、改动 diff、最终结论
 * 兼容：任何 OpenAI 兼容端点（豆包/千问/混元/DeepSeek…），工具协议用标准 function calling
 */
const { AgentTools } = require('./agenttools');
const { loadConf } = require('../routes/aiconf');
const https = require('https');
const http = require('http');

const SYSTEM = `你是 CodeVision Studio 的内置开发 Agent，运行在用户本机，能通过工具直接读写用户的项目文件。
工作准则：
1. 先取证：用 read_file / search / lint 确认问题真实存在，再动手改，禁止凭猜测改代码。
2. 改动最小化：优先 edit_file 精准替换，不要整文件重写；改完必须再 lint 一次确认错误数下降。
3. 每次改动前说明「改哪个文件、为什么、改什么」。
4. 用户给的日志是最重要线索：把日志里的报错文件与行号作为第一排查入口。
5. 不执行删除用户文件以外的危险操作；不要输出与任务无关的寒暄。
6. 结束时用中文总结：根因、已改动文件清单、验证结果、还需人工确认的点。

【如果这个接口不支持标准工具调用】
有的本地模型（汤元/ollama 本地权重）不返回 tool_calls。这种情况下，把你想要的那一次工具调用
只输出一行 JSON，不要解释、不要代码块围栏：
  {"name":"read_file","arguments":{"path":"src/app.js"}}
可用工具与参数见系统提供的工具清单。系统会真实执行它，并把结果回给你，你再继续下一步。
一次只输出一个调用。`;

function postJSON(urlStr, headers, body, timeout, retry) {
  const once = () => new Promise((resolve, reject) => {
    let u; try { u = new URL(urlStr); } catch (e) { return reject(new Error('非法 API 地址: ' + urlStr)); }
    const lib = u.protocol === 'https:' ? https : http;
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = lib.request({
      method: 'POST', hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': data.length }, headers),
      timeout: timeout || 120000,
    }, (r) => {
      let t = ''; r.setEncoding('utf8');
      r.on('data', (c) => { t += c; });
      r.on('end', () => {
        if (r.statusCode && r.statusCode >= 400) return reject(new Error('上游 ' + r.statusCode + ' ' + t.slice(0, 800)));
        try { resolve(JSON.parse(t)); } catch (e) { reject(new Error('上游返回非 JSON: ' + t.slice(0, 300))); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    req.on('error', reject);
    req.write(data); req.end();
  });

  // 本地模型一次推理 15–60s，中途被对端掐断（ECONNRESET）会白等一场。
  // 模型请求本身没有副作用（改文件的是工具，不是这一趟），所以断一次就再发一次，不要直接判死。
  const RETRYABLE = ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'socket hang up'];
  const tries = retry === false ? 1 : 2;
  return (async () => {
    let lastErr;
    for (let i = 0; i < tries; i++) {
      try { return await once(); } catch (e) {
        lastErr = e;
        const hit = RETRYABLE.some((k) => String(e.code || e.message || '').includes(k));
        if (!hit || i === tries - 1) throw e;
        await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
      }
    }
    throw lastErr;
  })();
}

class AgentLoop {
  constructor(root, opts = {}) {
    this.tools = new AgentTools(root, opts);
    this.opts = Object.assign({ maxRounds: 8, timeout: 120000 }, opts);
    this.emit = opts.emit || (() => {});
    this.aborted = false;
    this.postJSON = opts.postJSON || postJSON;
  }
  abort() { this.aborted = true; }

  /** 把日志摘要整理成给模型的证据文本 */
  static digestToEvidence(digest) {
    if (!digest) return '(无日志)';
    const lines = [`错误/警告统计: ${JSON.stringify(digest.counts || {})}`, `来源: ${(digest.sources || []).join(', ')}`, '', '最近样本:'];
    for (const s of (digest.samples || []).slice(0, 25)) {
      lines.push(`[${s.t}] ${s.level} (${s.source}) ${s.msg}`);
      if (s.stack) lines.push('  stack: ' + String(s.stack).split('\n').slice(0, 5).join(' | '));
    }
    return lines.join('\n');
  }

  /**
   * 运行
   * @param {{task:string, digest?:object, extra?:string, dryRun?:boolean}} input
   */
  async run(input) {
    // 「标准模型接入端口」：不再写死汤元。配置里的端点活着就按它跑；
    // 配置缺失或那个端点已经死了（换电脑最常见），就自动扫本机常见端口，
    // 挑第一个活着的接入点来跑——这就是"换机自动寻的"。
    const aiports = require('../features/aiports');
    const conf = await aiports.resolve();
    const base = (input.baseUrl || conf.baseUrl || '').replace(/\/+$/, '');
    if (!base) throw new Error('没找到可用的模型接入点：本机没跑模型服务，也没有可用的云端配置。'
      + '打开「🤖 AI 中枢」点"自动找"，或手填一个 OpenAI 兼容的 /v1 根地址。');
    if (conf.source === 'auto') {
      this.emit('channel', { round: 0, via: 'auto-port', name: conf.portId || '', base: conf.baseUrl });
    }
    if (input.dryRun) this.tools.opts.dryRun = true;
    const url = base + (conf.path || '/chat/completions');
    const headers = {};
    if (conf.apiKey) headers.Authorization = 'Bearer ' + conf.apiKey;

    const evidence = AgentLoop.digestToEvidence(input.digest);
    const messages = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content:
`任务：${input.task || '分析日志中的错误并修复'}

【项目根目录】${this.tools.root}
${input.extra ? '【补充】' + input.extra + '\n' : ''}
【运行时日志/监控证据】
${evidence}

请先用工具取证（read_file/search/lint），定位到具体文件与行号，再最小化修改代码，改完复检 lint。最后给出中文总结。` },
    ];

    // 这条线要不要发 tools：汤元 5000 实测不透传 tools（三个模型 tool_calls 全 0），
    // 发了只是白扛一份大 schema（请求体大、往返慢，还容易被对端掐断）。
    // 但"本机/云端"两条线要发——云端模型走标准通道靠的就是它。可用 body.withTools 覆盖。
    const LINE_NO_TOOLS = conf.line === 'tangyuan';
    const sendTools = typeof input.withTools === 'boolean' ? input.withTools : !LINE_NO_TOOLS;
    const toolsNote = sendTools ? '' : '\n（这条线不传 tools：请严格按下面的一行 JSON 协议调工具，不要写代码。）';
    if (!sendTools) {
      // 这条线不传 schema，模型只能靠这段文字知道协议长什么样。
      // 试过"把每个工具的 schema 全列出来"——反而把它带偏：它开始编 task_name 之类的字段、
      // 还夹带说明文字（实测 qwen2.5-coder:7b）。四个照抄就能用的例子比一张清单有效。
      messages[0].content += '\n\n【按这个形状输出，一次只输出一行 JSON，不要代码围栏、不要解释】\n'
        + '{"name":"read_file","arguments":{"path":"t.js"}}\n'
        + '{"name":"search","arguments":{"query":"tangyuan"}}\n'
        + '{"name":"edit_file","arguments":{"path":"t.js","old_text":"const t = \\"tangyuan\\";","new_text":"const t = \\"codevision\\";"}}\n'
        + '{"name":"run","arguments":{"cmd":"node","args":["t.js"]}}\n'
        + '参数名只能用上面这几个（path / old_text / new_text / query / cmd / args），不要造 file_path、new_content、task_name、line_number。'
        + 'old_text 必须是文件里原样的一整行（含缩进，一字不差）。';
    }
    if (!sendTools) messages[0].content += toolsNote;
    // 按活分工（配置里的 routes）：干活的轮次用"能写代码的"大模型，
    // 最后一轮（要出中文总结、不该再调工具）换成小模型——实测 7B 一轮 5–35s、0.5B 1.9s，
    // 收尾交给小的，整轮任务的总耗时能砍一半以上。没配 routes 就全用默认模型。
    const R = (conf.routes && typeof conf.routes === 'object') ? conf.routes : {};
    // 只有当轮数 ≥3 时才留一轮专门收尾。轮数被压到 2 的时候，那一轮必须用来干活——
    // 否则"2 轮"变成"只执行 1 次工具"，用户看到的是"找了但没改"，比慢更糟。
    const HAS_SUMMARY_ROUND = this.opts.maxRounds >= 3;
    const modelFor = (round) => {
      if (HAS_SUMMARY_ROUND && round >= this.opts.maxRounds - 1 && R.summarize) return R.summarize;
      return R.edit || conf.model;
    };
    const rounds = [];
    for (let round = 0; round < this.opts.maxRounds; round++) {
      if (this.aborted) { this.emit('abort', { round }); break; }
      const useModel = modelFor(round);
      this.emit('round', { round: round + 1, max: this.opts.maxRounds, model: useModel });
      // 最后一轮就到此为止：明说"别再调工具、直接用中文总结"。
      // 不说的话小模型会在收尾轮继续编工具调用，最后 done 里 summary 空、truncated=true，
      // 用户看到的是一句"已达最大轮数"，等于白跑。
      if (HAS_SUMMARY_ROUND && round === this.opts.maxRounds - 1) {
        messages.push({
          role: 'user',
          content: '这是最后一轮，不能再调用任何工具。请直接用中文说清楚：你已经改了什么（文件 + 行号），还有哪些没做完。不要输出 JSON 工具调用。',
        });
      }
      let res;
      try {
        res = await this.postJSON(url, headers, Object.assign({
          model: useModel, messages,
          temperature: 0.1, max_tokens: 4096, stream: false,
        }, sendTools ? { tools: AgentTools.SCHEMAS, tool_choice: 'auto' } : {}), this.opts.timeout);
      } catch (e) {
        this.emit('error', { message: e.message });
        throw e;
      }
      const msg = res.choices?.[0]?.message || {};
      const content = msg.content || '';
      if (content) { this.emit('text', { content, round: round + 1 }); }
      let calls = msg.tool_calls || [];
      let via = 'tool_calls';
      // 通道二：本地模型不会返回 tool_calls，但它按约定输出的那行 JSON 就是一次调用。
      // 这是「一次整合三条路」的关键：云端模型走标准通道，本地模型走 JSON 通道，执行层与闸门共用同一套。
      if (!calls.length && this.opts.jsonFallback !== false) {
        const one = AgentLoop.parseToolJson(content);
        if (one) {
          calls = [{ id: 'jsoncall-' + (round + 1), type: 'function', function: { name: one.name, arguments: JSON.stringify(one.arguments) } }];
          via = 'json';
          this.emit('channel', { round: round + 1, via, name: one.name });
        }
      }
      // 最后一轮只收尾：模型想调工具也不再执行，直接把它的"意图"写成总结交回去。
      // 实测收尾提示给了它也不听（qwen2.5:0.5b 仍在编 edit_file），所以这里硬截，
      // 否则 done 里 summary 为空、只剩一句"已达最大轮数"，用户等于白跑。
      if (HAS_SUMMARY_ROUND && round === this.opts.maxRounds - 1 && calls.length) {
        const want = calls.map((c) => { const q = this._brief(c); return `${q.name} ${JSON.stringify(q.args).slice(0, 120)}`; }).join('；');
        const sum = `最后一轮只收尾（不再执行工具）。模型还想做：${want}`;
        this.emit('text', { content: sum, round: round + 1 });
        this.emit('done', { rounds: round + 1, journal: this.tools.journal, summary: sum, truncated: true });
        return { text: sum, rounds: round + 1, journal: this.tools.journal, truncated: true };
      }
      if (!calls.length) {
        // 它输出了"像工具调用"的一行 JSON，但工具名是编的（实测 qwen2.5-coder:7b 会造 node_command）。
        // 这种情况不能当"说完了"收尾——把真实工具清单甩回去，再给一轮机会；轮数用尽才收。
        if (this.opts.jsonFallback !== false && AgentLoop.looksLikeToolCall(content) && round + 1 < this.opts.maxRounds) {
          let bad = '';
          try { bad = JSON.parse(String(content).replace(/```(?:json)?/gi, ' ').slice(String(content).indexOf('{'), String(content).lastIndexOf('}') + 1)).name || ''; } catch (_) {}
          this.emit('channel', { round: round + 1, via: 'json-invalid', name: bad });
          messages.push({ role: 'assistant', content: content });
          messages.push({ role: 'user', content: `没有叫 ${bad || '那个'} 的工具。只能用这些：${[...AgentLoop.TOOL_NAMES].join('、')}。`
            + '要跑命令请用 {"name":"run","arguments":{"cmd":"node","args":["t.js"]}}。请重新输出一行 JSON。' });
          rounds.push({ round: round + 1, calls: 0, invalidTool: bad });
          continue;
        }
        // 本地小模型偶尔会回一条完全空的内容（上下文太长/模板不认）。空回复不能当"干完了"，
        // 否则用户看到的就是"跑了两轮什么都没改"。这里推一句提醒再给一轮机会，轮数用尽才收。
        if (!content.trim() && round + 1 < this.opts.maxRounds) {
          this.emit('text', { content: '（模型返回空内容，推它一句继续）', round: round + 1 });
          messages.push({ role: 'user', content: '你上一条回复是空的。请接着上一步继续：要么只输出一行 JSON 调下一个工具，要么用中文写出总结并结束。' });
          rounds.push({ round: round + 1, calls: 0, empty: true });
          continue;
        }
        this.emit('done', { rounds: round + 1, journal: this.tools.journal, summary: content });
        return { text: content, rounds: round + 1, journal: this.tools.journal, finish_reason: res.choices?.[0]?.finish_reason || 'stop', via };
      }
      // 两条通道的"回填"方式必须不同：
      //  · 标准通道：assistant(tool_calls) + role:'tool' + tool_call_id，云端模型认这套；
      //  · JSON 通道：本地模型（ollama 类）吃不下人造的 tool_calls 结构，第 2 轮会返回空内容（实测就是空）。
      //    所以这里回填成纯文本：assistant 保留它自己那行 JSON，再用 user 消息把执行结果贴回去。
      if (via === 'json') {
        messages.push({ role: 'assistant', content: content || '' });
      } else {
        messages.push({ role: 'assistant', content: content || null, tool_calls: calls });
      }
      for (const tc of calls) {
        if (this.aborted) break;
        const brief = this._brief(tc);
        this.emit('tool', { round: round + 1, name: brief.name, args: brief.args });
        const t0 = Date.now();
        const toolMsg = await this.tools.call(tc);
        toolMsg.content = String(toolMsg.content).slice(0, sendTools ? 60000 : 8000);
        let parsed = null; try { parsed = JSON.parse(toolMsg.content); } catch (_) {}
        this.emit('toolresult', { name: brief.name, ms: Date.now() - t0, ok: parsed ? parsed.ok : false,
          summary: parsed ? (parsed.ok ? this._okSummary(brief.name, parsed.data) : parsed.error) : toolMsg.content.slice(0, 300),
          // changed 必须"真改了才算"：以前只要工具名是写类就报 true，
          // 结果参数不合法、工具根本没动手，日志里也记成"落了改动"——复审时会被这条假信号带偏。
          changed: !!(parsed && parsed.ok && (parsed.data && parsed.data.dryRun !== true)
            && (brief.name === 'write_file' || brief.name === 'edit_file' || brief.name === 'delete_file')),
          dryRun: !!(parsed && parsed.data && parsed.data.dryRun) });
        if (via === 'json') {
          messages.push({
            role: 'user',
            content: `工具 ${brief.name} 的真实执行结果：\n${toolMsg.content}\n\n`
              + '还需要下一步就继续只输出一行 JSON（{"name":"...","arguments":{...}}）；'
              + '如果任务已经完成，就用中文写总结，不要再输出 JSON。',
          });
        } else {
          messages.push(toolMsg);
        }
      }
      rounds.push({ round: round + 1, calls: calls.length });
    }
    // 轮数用尽时的收尾文案：真改了就说改了（默认 2 轮模式下这是常态），
    // 别一律甩"已达最大工具轮数，停止"——用户看到"停止"会以为没干成。
    const edits = (this.tools.journal || []).filter((x) => /^(edit|edit-lines|write|overwrite|create)$/.test(x.op || '')).length;
    const tail = edits ? `已执行完（轮数用尽，未生成总结）：改动 ${edits} 处，可在「撤销」里回退。` : '已达最大工具轮数，停止。';
    this.emit('done', { rounds: this.opts.maxRounds, journal: this.tools.journal, truncated: true, summary: tail });
    return { text: tail, rounds: this.opts.maxRounds, journal: this.tools.journal, truncated: true };
  }

  _brief(tc) {
    let args = {};
    try { args = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments) : (tc.function?.arguments || {}); } catch (_) {}
    const name = tc.function?.name || '?';
    const a = { ...args };
    if (typeof a.content === 'string') a.content = a.content.slice(0, 200) + (a.content.length > 200 ? `…(${a.content.length}B)` : '');
    if (typeof a.new_text === 'string') a.new_text = a.new_text.slice(0, 200);
    return { name, args: a };
  }

  /** 真实存在的工具名集合（防止模型随手编一个名字就把整轮判死） */
  static get TOOL_NAMES() {
    return new Set(AgentTools.SCHEMAS.map((s) => s.function.name));
  }

  /**
   * 从「模型自由文本」里抠出一次工具调用 —— 给不支持 function calling 的本地模型兜底。   * 实测（test/probe_tooljson.js，qwen2.5-coder:7b）：给了"只输出一行 JSON"的系统提示后，
   * 5/5 能解析、5/5 名称正确、5/5 参数正确；没有这句提示时它直接答"我无法执行文件操作"。
   * 因此这条兜底只在提示词已明确约定协议时启用，且解析失败就当普通文本收尾，不猜。
   */
  static parseToolJson(text) {    const s = String(text || '').replace(/```(?:json)?/gi, ' ');
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i < 0 || j <= i) return null;
    let o;
    try { o = JSON.parse(s.slice(i, j + 1)); } catch (_) { return null; }
    const name = o.name || o.tool || (o.function && o.function.name) || '';
    let args = o.arguments ?? o.args ?? (o.function && o.function.arguments) ?? o.parameters ?? {};
    if (!name || !AgentLoop.TOOL_NAMES.has(name)) return null;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { args = {}; } }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    return { name, arguments: args };
  }

  /** 文本里是否存在"像工具调用"的 JSON（工具名可能编错）。只用来触发一次纠正，不用来执行。 */
  static looksLikeToolCall(text) {
    const s = String(text || '');
    if (!/"?(name|tool|function)"?\s*:/.test(s)) return false;
    return /\{\s*"?(name|tool|function)"?\s*:/.test(s);
  }
  _okSummary(name, d) {
    if (!d || typeof d !== 'object') return 'ok';
    if (name === 'read_file') return `读取 ${d.path}（${d.shown}/${d.totalLines}行）`;
    if (name === 'write_file') return `写入 ${d.path} ${d.bytes}B${d.lintSummary ? ` lint:E${d.lintSummary.error}/W${d.lintSummary.warning}` : ''}`;
    if (name === 'edit_file') {
      if (d.by === 'lines' || d.replacedLines) {
        const rl = d.replacedLines || {};
        const tail = d.lintSummary ? ` lint:E${d.lintSummary.error}/W${d.lintSummary.warning}` : '';
        return rl.to < rl.from
          ? `在 ${d.path} 第${rl.from}行前插入 ${d.inserted} 行（文件末尾追加）${tail}`
          : `改行 ${d.path} 第${rl.from}-${rl.to}行→${d.inserted}行${tail}`;
      }
      return `替换 ${d.path} ×${d.replaced}${d.lintSummary ? ` lint:E${d.lintSummary.error}/W${d.lintSummary.warning}` : ''}`;
    }
    if (name === 'list_dir') return `列出 ${d.entries?.length || 0} 项`;
    if (name === 'search') return `命中 ${d.total} 处`;
    if (name === 'lint') return d.path ? `${d.path}: E${d.error}/W${d.warning}` : `全项目 E${d.error}/W${d.warning}`;
    if (name === 'run') return `${d.cmd} exit=${d.exitCode}`;
    if (name === 'delete_file') return `已删除 ${d.path}`;
    return 'ok';
  }
}

module.exports = { AgentLoop, SYSTEM };
