'use strict';
/**
 * 审查规则库 — 确定性静态分析，不依赖模型
 * 分组：leak(补漏) · bug(纠错) · sec(防黑) · arch(防屎山)
 * 每条规则: { id, group, severity, title, check(ctx) -> hits[] }
 *   ctx = { rel, text, lines[], ext, ast? }
 *   hit = { line, column, msg, suggest, evidence? }
 * 设计：宁可漏报不可滥报；所有规则必须给出可操作的 suggest
 */
const R = [];
const rule = (r) => { R.push(r); return r; };

/* ============ 补漏 leak：资源未释放 / 异常处理缺失 / 边界遗漏 ============ */
rule({
  id: 'LEAK_LISTENER', group: 'leak', severity: 'warning', title: '事件监听未移除',
  check: ({ text }) => {
    const hits = [];
    const add = text.match(/addEventListener\s*\(/g);
    const rm = text.match(/removeEventListener\s*\(/g);
    const on = text.match(/\.on\s*\(/g);
    const off = text.match(/\.off\s*\(|\.removeListener\s*\(/g);
    if (add && add.length > (rm || []).length) hits.push({ line: 1, msg: `addEventListener ${add.length} 处，removeEventListener 仅 ${(rm || []).length} 处，SPA 路由切换会累积泄漏`, suggest: '在组件卸载/销毁钩子里成对移除，或用 AbortController 的 signal 统一注销' });
    if (on && on.length > (off || []).length + 2) hits.push({ line: 1, msg: `EventEmitter .on() ${on.length} 处，未见的 .off()/removeListener 仅 ${(off || []).length} 处`, suggest: '长生命周期 emitter 上订阅需在销毁时 off，或用 once()' });
    return hits;
  },
});
rule({
  id: 'LEAK_TIMER', group: 'leak', severity: 'warning', title: '定时器未清理',
  check: ({ text }) => {
    const hits = [];
    const set = (text.match(/setInterval\s*\(/g) || []).length;
    const clr = (text.match(/clearInterval\s*\(/g) || []).length;
    if (set > clr) hits.push({ line: 1, msg: `setInterval ${set} 处 / clearInterval ${clr} 处`, suggest: '保存句柄并在卸载时 clearInterval；轮询优先改 setTimeout 递归或 AbortController 可中断' });
    return hits;
  },
});
rule({
  id: 'LEAK_FETCH_ABORT', group: 'leak', severity: 'info', title: '异步请求无超时/中断',
  check: ({ text }) => {
    if (!/fetch\s*\(|axios[.(]/.test(text)) return [];
    if (/AbortController|signal|timeout\s*:/.test(text)) return [];
    return [{ line: 1, msg: '存在网络请求但未使用 AbortController 或超时', suggest: '加 signal + 超时，避免页面跳转后 setState / 回调悬空' }];
  },
});
rule({
  id: 'LEAK_EMPTY_CATCH', group: 'leak', severity: 'error', title: '空 catch 吞异常',
  check: ({ lines }) => {
    const hits = [];
    lines.forEach((l, i) => {
      if (/catch\s*\(/.test(l) && /\{\s*\}|\{\s*_\s*\}|\/\/\s*(忽略|ignore|noop)/i.test(l + (lines[i + 1] || ''))) hits.push({ line: i + 1, msg: 'catch 块为空，异常被静默吞掉', suggest: '至少记录日志并区分可恢复/不可恢复；真要忽略请写明原因' });
    });
    return hits;
  },
});
rule({
  id: 'LEAK_PROMISE_NOCATCH', group: 'leak', severity: 'warning', title: 'Promise 无 catch',
  check: ({ text }) => {
    // 修复：旧版按全文计数 then/catch，`p.then(a).then(b).catch(...)` 会被误报（2 then vs 1 catch）。
    // 改为按语句（; 与换行分句）判断：同一条链上出现 .then( 却没有任何 .catch(/.finally( 才算漏。
    const t = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const segs = t.split(/;|,\s*\n|\n\s*\}/);
    const hits = [];
    let line = 0;
    for (const s of segs) {
      line += (s.match(/\n/g) || []).length;
      if (!/\.then\s*\(/.test(s)) continue;
      if (/\.catch\s*\(|\.finally\s*\(/.test(s)) continue;
      hits.push({ line: Math.max(1, line), msg: '.then() 链没有 .catch()', suggest: '链尾补 .catch，或改用 async/await + try/catch' });
      if (hits.length >= 3) break;
    }
    return hits;
  },
});
rule({
  id: 'LEAK_FS_HANDLE', group: 'leak', severity: 'warning', title: '文件句柄未关闭',
  check: ({ text }) => {
    if (/fs\.promises|require\('fs\/promises'\)|from\s+'node:fs\/promises'/.test(text)) return [];
    const open = (text.match(/fs\.(open|openSync|createReadStream|createWriteStream)\s*\(/g) || []).length;
    const close = (text.match(/\.(close|closeSync|destroy)\s*\(/g) || []).length;
    if (open > close) return [{ line: 1, msg: `fs 打开 ${open} 处 / 关闭 ${close} 处`, suggest: '用 fs.promises 的 readFile/writeFile，或用 try/finally 保证 close' }];
    return [];
  },
});

/* ============ 纠错 bug：真实逻辑错误 ============ */
rule({
  id: 'BUG_EQ_ASSIGN', group: 'bug', severity: 'error', title: '条件中误用赋值',
  check: ({ lines }) => {
    const hits = [];
    const P = String.fromCharCode(40), Q = String.fromCharCode(41);
    lines.forEach((l, i) => {
      const s = l.replace(/\{[\s\S]*$/, '').replace(/;[ \t]*$/, '').trim();
      const m = s.match(/^(?:if|while)\s*\([\s\S]*$/);
      if (m) {
        const body = s.slice(s.indexOf('(') + 1);
        let d = 0, end = -1;
        for (let k = 0; k < body.length; k++) { const c = body[k]; if (c === '(') d++; else if (c === ')') { d--; if (d < 0) { end = k; break; } } }
        const cond = end >= 0 ? body.slice(0, end).trim() : '';
        // 找第一个 =，若它前后都不是 =/!<>，说明是赋值而非比较
        const idx = cond.indexOf('=');
        if (idx > 0) {
          const before = cond.slice(0, idx).trim();
          const after = cond[idx + 1] || '';
          if (before && !/[=!<>]$/.test(before) && !/[=]/.test(after)) hits.push({ line: i + 1, msg: '条件里疑似赋值而非比较', suggest: '改成 ===；若确需赋值请提到条件外', evidence: s.slice(0, 120) });
        }
      }
    });
    return hits;
  },
});
rule({
  id: 'BUG_FLOAT_MONEY', group: 'bug', severity: 'warning', title: '浮点直接比较或金额计算',
  check: ({ text }) => {
    const hits = [];
    if (/[¥$￥]|price|amount|money|balance|总价|金额/i.test(text) && /float|parseFloat|Number\(|\*\s*0\.\d+/.test(text)) hits.push({ line: 1, msg: '疑似用浮点数处理金额', suggest: '用整数分或 decimal 库，避免 0.1+0.2 误差' });
    if (/===?\s*0?\.\d+|\btoFixed\s*\(\s*\d+\s*\)\s*===/.test(text)) hits.push({ line: 1, msg: '浮点数直接相等比较', suggest: '改用 Math.abs(a-b) < 1e-9' });
    return hits;
  },
});
rule({
  id: 'BUG_ASYNC_MAP', group: 'bug', severity: 'warning', title: '数组中 await 串行或漏 await',
  check: ({ text }) => {
    if (!/\.map\s*\(/.test(text) || !/async/.test(text)) return [];
    const hits = [];
    if (/await\s+[^)]*\)?\s*\}\s*\)/.test(text) && /\.map\s*\(\s*async/.test(text) && !/Promise\.all/.test(text)) hits.push({ line: 1, msg: '.map(async …) 返回 Promise 数组，若当数组用会拿到 Promise', suggest: '外层包 Promise.all；若要串行请用 for...of' });
    return hits;
  },
});
rule({
  id: 'BUG_JSON_DEEP', group: 'bug', severity: 'warning', title: '深拷贝用 JSON 往返',
  check: ({ text }) => {
    if (!/JSON\.parse\s*\(\s*JSON\.stringify/.test(text)) return [];
    return [{ line: 1, msg: 'JSON.parse(JSON.stringify()) 深拷贝：丢 Date/Map/Set/正则/函数，循环引用直接抛错', suggest: '用 structuredClone 或项目统一 clone 工具' }];
  },
});
rule({
  id: 'BUG_MUTATE_PROPS', group: 'bug', severity: 'error', title: '直接修改入参/属性',
  check: ({ text }) => {
    const hits = [];
    const re = /\b(props|this\.props|\$props)\.(\w+)\s*=[^=]/g; let m;
    while ((m = re.exec(text))) hits.push({ line: text.slice(0, m.index).split('\n').length, msg: `直接给 ${m[1]}.${m[2]} 赋值`, suggest: 'props 只读：改为状态提升或 emit 事件' });
    return hits.slice(0, 5);
  },
});
rule({
  id: 'BUG_MISSING_KEY', group: 'bug', severity: 'warning', title: '列表渲染缺稳定 key',
  check: ({ text }) => {
    if (!/\.map\s*\(/.test(text) || !/<\w/.test(text)) return [];
    if (/key\s*=/.test(text)) return [];
    return [{ line: 1, msg: 'JSX/模板列表渲染未见 key', suggest: '用稳定业务 id 作 key，禁用数组下标（增删会错乱复用）' }];
  },
});
rule({
  id: 'BUG_TIMEZONE', group: 'bug', severity: 'warning', title: '时区/时间解析隐患',
  check: ({ text }) => {
    const hits = [];
    if (/new\s+Date\s*\(\s*['"`]\d{4}-\d{2}-\d{2}[T ]/.test(text)) hits.push({ line: 1, msg: 'new Date("YYYY-MM-DD…") 各引擎时区解析不一致', suggest: '明确带 Z/时区，或用 dayjs 解析' });
    if (/\bgetMonth\s*\(\s*\)\s*\+\s*1\s*[)}\]]/.test(text) === false && /new\s+Date\s*\([^)]*\)\s*\.\s*getMonth\s*\(\s*\)/.test(text)) hits.push({ line: 1, msg: 'getMonth() 返回 0-11，直接展示会差一个月', suggest: '展示时 +1' });
    return hits;
  },
});

/* ============ 防黑 sec：注入 / 越权 / 泄露 ============ */
rule({
  id: 'SEC_XSS_INNERHTML', group: 'sec', severity: 'error', title: 'innerHTML 注入风险',
  check: ({ text, lines }) => {
    const hits = [];
    lines.forEach((l, i) => {
      const code = l.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, 'STR');
      if (/innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/.test(code) && !/CVS\.esc|escapeHTML|sanitize|DOMPurify|textContent/.test(code)) {
        const rhs = code.split(/=/).slice(1).join('=');
        const staticOnly = /^\s*(STR|['"`][^'"`]*['"`]|`[^`$]*`)\s*;?\s*$/.test(rhs);
        if (staticOnly) return;
        hits.push({ line: i + 1, msg: '未转义写入 HTML，用户输入可触发 XSS', suggest: '改用 textContent，或经统一转义/消毒函数', evidence: code.trim().slice(0, 120) });
      }
      if (/\bv-html\b|dangerouslySetInnerHTML\b/.test(l)) hits.push({ line: i + 1, msg: '使用 v-html / dangerouslySetInnerHTML', suggest: '必须先消毒；能不用就不用' });
    });
    return hits.slice(0, 8);
  },
});
rule({
  id: 'SEC_EVAL', group: 'sec', severity: 'error', title: '动态代码执行',
  check: ({ text, lines }) => {
    const hits = [];
    lines.forEach((l, i) => {
      const code = l.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, 'STR');
      if (/(^|[^.\w])(eval|Function)\s*\(/.test(code) || /set(Interval|Timeout)\s*\(\s*['"`]/.test(l)) hits.push({ line: i + 1, msg: 'eval / new Function / 字符串定时器', suggest: '改用无 eval 的查表或 JSON 解析；确需表达式用受限沙箱', evidence: code.trim().slice(0, 120) });
    });
    return hits.slice(0, 5);
  },
});
rule({
  id: 'SEC_SQL_INJECT', group: 'sec', severity: 'error', title: 'SQL 拼接注入',
  check: ({ text, lines }) => {
    const hits = [];
    lines.forEach((l, i) => {
      const code = l.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, 'STR');
      const isApi = /\b(db|conn|connection|pool|client|query|sql|exec|prepare|execute)\s*[.(]/.test(code);
      const tainted = /\+\s*[\w'"`(]/.test(code) || /\$\{/.test(l);
      // 用原始行 l 判 SQL 关键字：剥离会把引号内的 SELECT 也换成 STR
      if (/(SELECT|INSERT|UPDATE|DELETE|WHERE|FROM)\b/i.test(l) && isApi && tainted && /\b(req|params|query|body|input|argv)\b/.test(l)) hits.push({ line: i + 1, msg: 'SQL 字符串拼接', suggest: '改参数化占位符（? / $1 / named）', evidence: code.trim().slice(0, 140) });
    });
    return hits.slice(0, 5);
  },
});
rule({
  id: 'SEC_PATH_TRAVERSAL', group: 'sec', severity: 'error', title: '路径穿越',
  check: ({ text, lines }) => {
    const hits = [];
    lines.forEach((l, i) => {
      if (/readFile|writeFile|unlink|rmdir|createReadStream|statSync?\s*\(|path\.join/.test(l) && /\b(req|ctx|params|query|body|input)\b/.test(l) && !/resolve|startsWith|basename|\.\./.test(l)) hits.push({ line: i + 1, msg: '用外部输入拼文件路径且未见根目录校验', suggest: 'path.resolve 后断言以根目录开头，并 path.basename 过滤', evidence: l.trim().slice(0, 140) });
    });
    return hits.slice(0, 5);
  },
});
rule({
  id: 'SEC_CMD_INJECT', group: 'sec', severity: 'error', title: '命令注入',
  check: ({ text, lines }) => {
    const hits = [];
    lines.forEach((l, i) => {
      if (/(exec|execSync|spawn|spawnSync)\s*\(/.test(l) && /(\$\{|\+\s*\w+|shell\s*:\s*true)/.test(l)) hits.push({ line: i + 1, msg: 'shell 命令拼接外部输入', suggest: '用 spawn(cmd, argsArray) 且 shell:false，并对参数白名单校验', evidence: l.trim().slice(0, 140) });
    });
    return hits;
  },
});
rule({
  id: 'SEC_HARDCODE', group: 'sec', severity: 'error', title: '硬编码密钥/口令',
  check: ({ text, lines }) => {
    const hits = [];
    const pats = [/(api[_-]?key|secret|token|password|passwd|private[_-]?key|accessKey)\s*[:=]\s*['"`][A-Za-z0-9_\-]{8,}/i, /sk-[A-Za-z0-9]{16,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN\s+(RSA|EC|OPENSSH)?\s*PRIVATE KEY-----/];
    lines.forEach((l, i) => {
      if (/require\(|import\s|process\.env|getenv|example|placeholder|xxx+|your[_-]?key|dummy|test/i.test(l)) return;
      if (pats.some((p) => p.test(l))) hits.push({ line: i + 1, msg: '疑似硬编码凭据', suggest: '移到环境变量/密钥管理，并轮换已泄露的凭据；加入 .gitignore', evidence: l.trim().slice(0, 100) });
    });
    return hits.slice(0, 5);
  },
});
rule({
  id: 'SEC_WEAK_CRYPTO', group: 'sec', severity: 'warning', title: '弱哈希/弱随机',
  check: ({ text }) => {
    const hits = [];
    if (/createHash\s*\(\s*['"`](md5|sha1)['"`]\)|hashlib\.(md5|sha1)\(/.test(text)) hits.push({ line: 1, msg: 'MD5/SHA1 用于安全场景已不安全', suggest: '换 SHA-256+ 或 argon2/bcrypt（口令）' });
    if (/Math\.random\s*\(/.test(text) && /(token|nonce|secret|password|otp|captcha)/i.test(text)) hits.push({ line: 1, msg: '用 Math.random 生成安全敏感值', suggest: '改 crypto.getRandomValues / crypto.randomBytes' });
    return hits;
  },
});
rule({
  id: 'SEC_CORS_PROXY', group: 'sec', severity: 'error', title: '危险的服务端配置',
  check: ({ text }) => {
    const hits = [];
    const t = text.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, 'STR');
    if (/Access-Control-Allow-Origin/i.test(text) && /\*/.test(text) && /credentials\s*['",:]*\s*true/i.test(text)) hits.push({ line: 1, msg: 'CORS 通配符 * 与 credentials:true 同用', suggest: '改成具体来源白名单' });
    if (/verify\s*:\s*false|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]0/.test(text)) hits.push({ line: 1, msg: '关闭 TLS 证书校验', suggest: '仅本地调试可开，生产必须校验；用自签 CA 加入信任链' });
    if (/jwt\.verify|jsonwebtoken/.test(text) && /algorithm[s]?\s*:\s*\[?\s*['"`]none/.test(text)) hits.push({ line: 1, msg: 'JWT 允许 none 算法', suggest: '显式指定 algorithms: ["HS256"]' });
    return hits;
  },
});
rule({
  id: 'SEC_DEP_SRC', group: 'sec', severity: 'warning', title: '外部资源无完整性校验',
  check: ({ text, lines }) => {
    const hits = [];
    lines.forEach((l, i) => {
      if (/<script[^>]+src\s*=\s*['"`]https?:/i.test(l) && !/integrity=/i.test(l)) hits.push({ line: i + 1, msg: 'CDN 脚本缺 integrity（SRI）', suggest: '加 integrity + crossorigin，或改为本地依赖', evidence: l.trim().slice(0, 120) });
    });
    return hits.slice(0, 4);
  },
});

/* ============ 防屎山 arch：复杂度 / 重复 / 圈复杂度 / 结构腐化 ============ */
rule({
  id: 'ARCH_GOD_FILE', group: 'arch', severity: 'warning', title: '超大文件（职责过载）',
  check: ({ lines, rel }) => {
    const n = lines.length;
    if (n > 800) return [{ line: 1, msg: `单文件 ${n} 行，改动风险与认知成本高`, suggest: '按职责拆分：<模块>.<能力>.js，入口只做编排' }];
    if (n > 500) return [{ line: 1, msg: `文件 ${n} 行，接近过载`, suggest: '把纯函数/常量/工具拆到同级模块' }];
    return [];
  },
});
rule({
  id: 'ARCH_LONG_FUNC', group: 'arch', severity: 'warning', title: '超长函数/圈复杂度过高',
  check: ({ text }) => {
    const hits = [];
    const clean = text.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\/\/.*$|\/\*[\s\S]*?\*\/|^\s*#.*$/gm, ' ');
    const cl = clean.split(/\r?\n/);
    const head = /^\s*(?:async\s+)?(?:function\s*[_$A-Za-z\w]*|[_$A-Za-z\w][\w$.]*\s*=\s*(?:async\s*)?(?:function\s*\w*|\([^)]*\)\s*=>)|(?:const|let|var)\s+[_$A-Za-z\w]+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>)/;
    let start = -1, name = '匿名', depth = 0, opened = false;
    cl.forEach((l, i) => {
      if (start < 0 && head.test(l) && /\{\s*$/.test(l)) {
        start = i; depth = 0; opened = false;
        name = (l.match(/function\s+([_$A-Za-z\w]+)/) || l.match(/(?:const|let|var)\s+([_$A-Za-z\w]+)/) || [, '匿名'])[1];
      }
      if (start >= 0) {
        for (const ch of l) { if (ch === '{') { depth++; opened = true; } else if (ch === '}') depth--; }
        if (opened && depth <= 0) {
          const len = i - start + 1;
          const body = cl.slice(start, i + 1).join('\n');
          const branch = (body.match(/\b(?:if|else|case|for|while|catch)\b|&&|\|\||\?/g) || []).length;
          if (len > 120 || branch > 12) hits.push({ line: start + 1, msg: `函数 ${name} 约 ${len} 行、分支点 ${branch} 个`, suggest: '按业务步骤拆小函数，分支用守卫子句提前 return；复杂条件抽成谓词函数' });
          else if (len > 80 || branch > 8) hits.push({ line: start + 1, severity: 'info', msg: `函数 ${name} 约 ${len} 行、分支 ${branch} 个，偏长`, suggest: '可抽取内聚代码块' });
          start = -1; opened = false; depth = 0;
        }
      }
    });
    return hits.slice(0, 6);
  },
});
rule({
  id: 'ARCH_DEEP_NEST', group: 'arch', severity: 'warning', title: '深层嵌套',
  check: ({ text, lines }) => {
    const hits = []; let worst = 0, worstAt = 0;
    lines.forEach((l, i) => {
      if (!l.trim()) return;
      const ind = l.match(/^\s*/)[0].replace(/\t/g, '  ').length / 2;
      if (ind > worst) { worst = ind; worstAt = i + 1; }
    });
    if (worst >= 5) hits.push({ line: worstAt, msg: `缩进深度 ${worst} 层`, suggest: '用守卫子句提前 return、抽取内层为函数，降低圈复杂度' });
    const nest = text.replace(/\$\{[^}]*\}/g, '{}').replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\/\/.*$|\/\*[\s\S]*?\*\//gm, ' ');
    let d = 0, mx = 0, mxAt = 0;
    nest.split(/\r?\n/).forEach((l, i) => { for (const ch of l) { if (ch === '{') d++; else if (ch === '}') d--; } if (d > mx) { mx = d; mxAt = i + 1; } });
    if (mx >= 5) hits.push({ line: mxAt, severity: 'info', msg: `代码块嵌套 ${mx} 层`, suggest: '抽取内层为独立函数，或用早退/查表法替代嵌套分支' });
    return hits;
  },
});
rule({
  id: 'ARCH_CONSOLE', group: 'arch', severity: 'info', title: '遗留调试输出',
  check: ({ lines }) => {
    const hits = [];
    lines.forEach((l, i) => { if (/(^|[^.\w])(console\.(log|debug)|debugger|print\s*\(|var_dump)\b/.test(l) && !/logger|winston|pino/i.test(l)) hits.push({ line: i + 1, msg: '遗留 console/debugger', suggest: '接入分级 logger，生产关掉 debug' }); });
    return hits.slice(0, 8);
  },
});
rule({
  id: 'ARCH_TODO', group: 'arch', severity: 'info', title: '技术债标记',
  check: ({ lines }) => {
    const hits = [];
    lines.forEach((l, i) => { if (/\b(TODO|FIXME|HACK|XXX|临时|先这样|待优化)\b/.test(l)) hits.push({ line: i + 1, msg: '技术债标记未清', suggest: '补上 issue 编号与处理期限，或现在就修' }); });
    return hits.slice(0, 8);
  },
});
rule({
  id: 'ARCH_ANY', group: 'arch', severity: 'warning', title: '类型逃逸',
  check: ({ text, lines, ext }) => {
    if (!/\.(ts|tsx|vue)$/i.test(ext) && !/: any\b|as any\b/.test(text)) return [];
    const hits = [];
    lines.forEach((l, i) => { if (/:\s*any\b|as\s+any\b|@ts-ignore|@ts-expect-error/.test(l)) hits.push({ line: i + 1, msg: 'any / ts-ignore 削弱类型约束', suggest: '补具体类型或泛型；第三方库缺失类型就补 d.ts' }); });
    return hits.slice(0, 6);
  },
});
rule({
  id: 'ARCH_MAGIC', group: 'arch', severity: 'info', title: '魔法数字/字符串',
  check: ({ text }) => {
    const m = text.match(/(?<=[=(,\[]\s*)\d{3,}(?=\s*[,);\]])/g);
    if (!m || m.length < 4) return [];
    return [{ line: 1, msg: `出现 ${m.length} 处裸字面量大数（如 ${[...new Set(m)].slice(0, 4).join('/')}）`, suggest: '提成命名常量，语义化并集中管理' }];
  },
});
rule({
  id: 'ARCH_CYCLE_HINT', group: 'arch', severity: 'info', title: '可疑循环依赖',
  check: ({ rel, text }) => {
    // 修复：旧版 rel.endsWith(im + '.js')，当 import 自带 .js 时拼成 "x.js.js" 永不命中，
    // 实际只在 require('./本文件名') 不带扩展名时才可能报 → 规则近乎失效。改为双向归一化比较。
    const self = String(rel || '').replace(/\\/g, '/').replace(/\.(js|mjs|cjs|jsx|ts|tsx)$/i, '');
    const hits = [];
    const imps = [...text.matchAll(/(?:require\(['"]([^'"]+)|from\s+['"]([^'"]+))/g)].map((m) => m[1] || m[2]).filter(Boolean);
    for (const im of imps) {
      if (!im.startsWith('.') || /\/index(\.\w+)?$/.test(im)) continue;
      const norm = im.replace(/^\.\//, '').replace(/\.(js|mjs|cjs|jsx|ts|tsx)$/i, '');
      if (norm && self && self.endsWith(norm)) hits.push({ line: 1, msg: `引用了可能反向依赖的模块 ${im}`, suggest: '把公共部分下沉到第三模块，打破循环' });
    }
    return hits.slice(0, 3);
  },
});

module.exports = { RULES: R, GROUPS: ['leak', 'bug', 'sec', 'arch'] };
