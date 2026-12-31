const path = require('path');
'use strict';

/**
 * 静态检查引擎（真实可用，不依赖第三方）
 * 支持：JS/TS、HTML、CSS、JSON
 * 输出：{ line, column, severity, code, message, suggestion, rule }
 */

// ---------- JS / TS 规则 ----------
const JS_RULES = [
  {
    id: 'no-eval', severity: 'error', code: 'SEC001', message: '禁止使用 eval()，存在代码注入风险',
    suggestion: '用 JSON.parse 或函数直接调用替代', test: (s) => /(^|[^.\w])eval\s*\(/.test(s),
  },
  {
    id: 'no-immediate-invoke-of-function', severity: 'warning', code: 'SEC002', message: '检测到 new Function()，等价于 eval',
    suggestion: '改用普通函数或 JSON 解析', test: (s) => /new\s+Function\s*\(/.test(s),
  },
  {
    id: 'no-document-write', severity: 'warning', code: 'SEC003', message: 'document.write 会覆盖文档并可能被注入',
    suggestion: '使用 document.createElement + appendChild', test: (s) => /document\.write\s*\(/.test(s),
  },
  {
    id: 'no-eqeq', severity: 'warning', code: 'LOG001', message: '使用了 == 而非 ===，可能触发隐式类型转换',
    suggestion: '改为 ===；仅在与 null 比较时可用 ==', test: (s) => /[^=!<>]==[^=]/.test(s) && !/===/ .test(s),
  },
  {
    id: 'no-console', severity: 'info', code: 'LOG002', message: '遗留 console 输出，生产环境应移除',
    suggestion: '删除或用统一 logger 封装', test: (s) => /console\.(log|debug|info)\s*\(/.test(s),
  },
  {
    id: 'no-debugger', severity: 'error', code: 'LOG003', message: '遗留 debugger 语句，会中断生产运行',
    suggestion: '上线前删除 debugger', test: (s) => /(^|[^.\w])debugger\b/.test(s),
  },
  {
    id: 'no-empty-catch', severity: 'warning', code: 'LOG004', message: '空的 catch 块会吞掉异常',
    suggestion: '至少记录错误或重新抛出', test: (s) => /catch\s*\([^)]*\)\s*\{\s*\}/.test(s),
  },
  {
    id: 'no-var', severity: 'warning', code: 'STY001', message: '使用 var 存在变量提升与函数作用域问题',
    suggestion: '改用 const（默认）或 let', test: (s) => /(^|[\s;{(])(var|let)\s+[A-Za-z_$][\w$]*\s*=/.test(s) && /\bvar\s/.test(s),
  },
  {
    id: 'no-implicit-global', severity: 'error', code: 'LOG005', message: '疑似隐式全局变量（未声明直接赋值）',
    suggestion: '在赋值前用 const/let 声明', test: (s) => /(^|[\s;{}])([A-Za-z_$][\w$]*)\s*=(?!=)/.test(s) && !/(const|let|var|function|return|typeof|case|in|of|new|throw)\s/.test(s),
  },
  {
    id: 'no-alert', severity: 'warning', code: 'UX001', message: 'alert/confirm 阻塞线程且体验差',
    suggestion: '使用页面内提示组件', test: (s) => /(^|[^.\w])(alert|confirm)\s*\(/.test(s),
  },
  {
    id: 'no-innerhtml', severity: 'warning', code: 'SEC004', message: 'innerHTML 赋值存在 XSS 风险',
    suggestion: '优先 textContent；确需 HTML 时先做转义', test: (s) => /\.innerHTML\s*=/.test(s),
  },
  {
    id: 'no-todo', severity: 'info', code: 'MNT001', message: '存在 TODO/FIXME 未处理',
    suggestion: '完成或登记为任务', test: (s) => /\b(TODO|FIXME|XXX|HACK)\b/.test(s),
  },
  {
    id: 'no-long-line', severity: 'info', code: 'STY002', message: '单行超过 120 字符，可读性差',
    suggestion: '适当换行拆分', test: (s) => s.length > 120,
  },
  {
    id: 'no-nested-ternary', severity: 'warning', code: 'STY003', message: '嵌套三元表达式难以阅读',
    suggestion: '改为 if/else 或提取函数', test: (s) => /\?[^:]*\?[^:]*:/.test(s),
  },
  {
    id: 'no-dom-in-loop', severity: 'warning', code: 'PERF001', message: '循环内疑似直接操作 DOM，会导致多次重排',
    suggestion: '先拼字符串/用 DocumentFragment，再一次性插入', test: (s) => /\b(for|while)\s*\([\s\S]{0,200}?document\.(createElement|querySelector|getElementById)/.test(s),
  },
  {
    id: 'no-magic-number', severity: 'info', code: 'STY004', message: '疑似魔法数字',
    suggestion: '提取为有名常量', test: (s) => /[=(,[>\s]-?\d{3,}[^\w.]/.test(s),
  },
  {
    id: 'no-empty-fn', severity: 'info', code: 'LOG006', message: '空函数体，可能是未实现的占位',
    suggestion: '补充实现或删除', test: (s) => /(=>\s*\{\s*\}|function\s*\([^)]*\)\s*\{\s*\})/.test(s),
  },
  {
    id: 'no-promiselike-without-catch', severity: 'warning', code: 'LOG007', message: 'Promise 链缺少 catch 处理',
    suggestion: '追加 .catch() 或用 try/catch + await', test: (s) => /\.then\s*\(/.test(s) && !/\.catch\s*\(/.test(s),
  },
];

/** 括号/引号配平检查（真实定位） */
function checkBalance(lines) {
  const diags = [];
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const STR = new Set(['"', "'", '`']);
  let inBlock = false, inLine = false, quote = null, esc = false, inTplExpr = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c], next = line[c + 1];
      if (inLine) continue;
      if (inBlock) { if (ch === '*' && next === '/') { inBlock = false; c++; } continue; }
      if (quote) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === quote) { quote = null; }
        continue;
      }
      if (ch === '/' && next === '/') { inLine = true; continue; }
      if (ch === '/' && next === '*') { inBlock = true; c++; continue; }
      if (STR.has(ch)) { quote = ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') stack.push({ ch, line: i + 1, col: c + 1 });
      else if (pairs[ch]) {
        const top = stack.pop();
        if (!top || top.ch !== pairs[ch]) {
          diags.push({
            line: i + 1, column: c + 1, severity: 'error', code: 'SYN001', rule: 'bracket-mismatch',
            message: top ? `括号不匹配：期望 ${top.ch} 实际 ${ch}` : `多余的 ${ch}`,
            suggestion: '检查括号配对',
          });
        }
      }
    }
    inLine = false;
  }
  for (const un of stack) {
    diags.push({
      line: un.line, column: un.col, severity: 'error', code: 'SYN002', rule: 'bracket-unclosed',
      message: `${un.ch} 未闭合`, suggestion: '补充闭合括号',
    });
  }
  return diags;
}

/** 简易 JS 语法预检（真实可定位常见错误） */
function checkJSSyntax(lines) {
  const diags = [];
  const src = lines.join('\n');
  // 常见错误模式
  const patterns = [
    { re: /\b(const|let)\s+[A-Za-z_$][\w$]*\s*$/m, msg: '变量声明缺少初始化或分号', code: 'SYN010' },
    { re: /\bfunction\s*\(/, msg: '函数声明缺少名称（或应为函数表达式）', code: 'SYN011' },
    { re: /\bif\s*\([^)]*\)\s*$/m, msg: 'if 语句缺少语句体', code: 'SYN012' },
    { re: /\breturn\s*[\r\n]+\s*[;}\])]/, msg: 'return 后换行会触发 ASI，返回 undefined', code: 'SYN013' },
    { re: /\}\s*catch\s*\{/, msg: 'catch 缺少参数', code: 'SYN014' },
    { re: /\belse\s+if\s*\([^)]*\)\s*;/, msg: 'else if 后多了分号，逻辑中断', code: 'SYN015' },
    { re: /=\s*>\s*\{[^}]*$/m, msg: '箭头函数体未闭合', code: 'SYN016' },
    { re: /\bawait\s+[^;=\n]*[^;]\s*\n\s*(?!catch|finally|\)|\}|,)/, msg: 'await 疑似未包裹在 async 函数中', code: 'SYN017', soft: true },
  ];
  for (const p of patterns) {
    const m = src.match(p.re);
    if (m) {
      const idx = m.index || 0;
      const line = src.slice(0, idx).split('\n').length;
      diags.push({
        line, column: 1, severity: p.soft ? 'warning' : 'error', code: p.code, rule: 'js-syntax',
        message: p.msg, suggestion: '修正语法后再运行',
      });
    }
  }
  return diags;
}

function lintJS(text) {
  const lines = text.split(/\r?\n/);
  const diags = [...checkBalance(lines), ...checkJSSyntax(lines)];
  // 逐行规则
  let inBlock = false;
  lines.forEach((raw, i) => {
    const lineNo = i + 1;
    const line = raw;
    if (inBlock) { if (/\*\//.test(line)) inBlock = false; return; }
    if (/^\s*\/\*/.test(line) && !/\*\//.test(line)) { inBlock = true; return; }
    const trimmed = line.trim();
    if (/^(\/\/|\*|│)/.test(trimmed) || !trimmed) return;
    for (const r of JS_RULES) {
      try {
        if (r.test(line)) {
          diags.push({
            line: lineNo, column: (line.match(/\S/)?.index ?? 0) + 1,
            severity: r.severity, code: r.code, rule: r.id, message: r.message, suggestion: r.suggestion,
          });
        }
      } catch (_) {}
    }
  });
  return dedupe(diags);
}

// ---------- HTML ----------
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
// 这些元素的内容是纯文本：里面的 `<` 不是标签。不跳过就会把 JS 里的 `a < b` 认成标签，
// 真实工程上一条 script 能连锁炸出几十条 html-unclosed —— 结论错比不报更害人。
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);
function lintHTML(text) {
  const diags = [];
  const lines = text.split(/\r?\n/);
  const stack = [];
  // 属性段要能正确跨过引号里的 `>`：`<div data-x="a>b">` 不能被截断
  const re = /<\/?([A-Za-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  let skipTo = -1;
  while ((m = re.exec(text))) {
    if (m.index < skipTo) continue;                 // 落在 raw 文本区里，不是标签
    const [, tag, attrs] = m;
    const low = tag.toLowerCase();
    const line = text.slice(0, m.index).split('\n').length;
    const isClose = m[0][1] === '/';
    const isSelfClose = /\/>$/.test(m[0]) || VOID_TAGS.has(low);

    if (isClose) {
      if (!stack.length) {
        diags.push({ line, column: 1, severity: 'error', code: 'HTML001', rule: 'html-unexpected-close', message: `多余的闭合标签 </${low}>`, suggestion: '删除或检查嵌套' });
      } else if (stack[stack.length - 1].tag === low) {
        stack.pop();
      } else {
        // 浏览器容错：往上找最近的同名标签。找到就只报一次错并弹到那里，
        // 找不到才算多余 —— 不这样处理，一处错位会连锁报几十条
        let k = -1;
        for (let i = stack.length - 1; i >= 0; i--) { if (stack[i].tag === low) { k = i; break; } }
        if (k >= 0) {
          diags.push({ line, column: 1, severity: 'error', code: 'HTML002', rule: 'html-mismatch', message: `标签不匹配：<${stack[stack.length - 1].tag}> 与 </${low}>`, suggestion: '修正嵌套顺序' });
          // 被这次错位盖住的标签，直接说清楚"谁没闭合"，比只说"不匹配"好定位
          for (let i = stack.length - 1; i > k; i--) {
            diags.push({ line: stack[i].line, column: 1, severity: 'error', code: 'HTML003', rule: 'html-unclosed', message: `<${stack[i].tag}> 未闭合`, suggestion: '补充闭合标签' });
          }
          stack.length = k;
        } else {
          diags.push({ line, column: 1, severity: 'error', code: 'HTML001', rule: 'html-unexpected-close', message: `多余的闭合标签 </${low}>`, suggestion: '删除或检查嵌套' });
        }
      }
    } else if (!isSelfClose) {
      stack.push({ tag: low, line });
      // raw text：跳到闭合标签之后，里面的内容一律不当标签解析
      if (RAW_TEXT_TAGS.has(low)) {
        const closeRe = new RegExp('</' + low + '\\s*>', 'i');
        const rest = text.slice(re.lastIndex);
        const k = rest.search(closeRe);
        if (k >= 0) {
          const cm = closeRe.exec(rest.slice(k));
          skipTo = re.lastIndex + k + (cm ? cm[0].length : 0);
          // 内容被跳过，闭合标签也不会再被 re 认到 —— 这里自己把栈弹掉，避免假 unclosed
          stack.pop();
        } else {
          skipTo = text.length;
          stack.pop();
        }
      }
    }

    // 属性检查
    if (!/^\s*$/.test(attrs)) {
      if (/(\bon\w+)\s*=\s*"[^"]*[a-zA-Z_$][\w$]*\s*\(/.test(attrs) && /(onclick|onload|onerror|onchange)\s*=/i.test(attrs)) {
        diags.push({ line, column: 1, severity: 'warning', code: 'HTML010', rule: 'html-inline-handler', message: '内联事件处理器不利于维护与 CSP', suggestion: '改用 addEventListener' });
      }
      if (/\sid\s*=\s*"[^"]*\s/.test(attrs)) diags.push({ line, column: 1, severity: 'error', code: 'HTML011', rule: 'html-id-space', message: 'id 属性含空格', suggestion: 'id 不可含空格' });
      if (/<img\b[^>]*>/.test(m[0]) && !/\salt\s*=/.test(attrs)) diags.push({ line, column: 1, severity: 'warning', code: 'HTML012', rule: 'html-img-alt', message: 'img 缺少 alt 属性', suggestion: '补充 alt 提升可访问性' });
      if (/<a\s[^>]*href\s*=\s*["']#?["']/.test(m[0])) diags.push({ line, column: 1, severity: 'warning', code: 'HTML013', rule: 'html-empty-href', message: 'a 标签 href 为空', suggestion: '填写有效地址或用 button' });
      if (/target\s*=\s*["']_blank["']/.test(attrs) && !/rel\s*=/.test(attrs)) diags.push({ line, column: 1, severity: 'warning', code: 'HTML014', rule: 'html-blank-rel', message: 'target=_blank 缺少 rel=noopener', suggestion: '加 rel="noopener noreferrer"' });
    }
  }
  for (const un of stack) diags.push({ line: un.line, column: 1, severity: 'error', code: 'HTML003', rule: 'html-unclosed', message: `<${un.tag}> 未闭合`, suggestion: '补充闭合标签' });

  // 结构检查
  if (!/<html[\s>]/i.test(text)) diags.push({ line: 1, column: 1, severity: 'info', code: 'HTML020', rule: 'html-no-doctype', message: '缺少 <html> 根元素', suggestion: '补充标准 HTML 结构' });
  if (!/<meta[^>]+charset/i.test(text)) diags.push({ line: 1, column: 1, severity: 'warning', code: 'HTML021', rule: 'html-no-charset', message: '未声明 charset，可能出现乱码', suggestion: '<meta charset="utf-8">' });
  if (!/<meta[^>]+viewport/i.test(text)) diags.push({ line: 1, column: 1, severity: 'info', code: 'HTML022', rule: 'html-no-viewport', message: '缺少 viewport，手机视图无法自适应', suggestion: '加 <meta name="viewport" content="width=device-width,initial-scale=1">' });
  // 带 src 的 script 不是空脚本：老正则 [^>]* 会把 src="/x.js" 一起吃掉，误报
  if (/<script(?![^>]*\bsrc\s*=)[^>]*>\s*<\/script>/i.test(text)) diags.push({ line: 1, column: 1, severity: 'info', code: 'HTML023', rule: 'html-empty-script', message: '存在空 script 标签', suggestion: '删除或补充内容' });
  if (lines.length > 2000) diags.push({ line: 1, column: 1, severity: 'warning', code: 'HTML024', rule: 'html-too-long', message: '单文件超过 2000 行，建议拆分组件', suggestion: '拆分为多个模板/组件' });
  return dedupe(diags);
}

// ---------- CSS ----------
function lintCSS(text) {
  const diags = [];
  const lines = text.split(/\r?\n/);
  let brace = 0, paren = 0;
  lines.forEach((raw, i) => {
    const no = i + 1;
    const l = raw.replace(/\/\*.*?\*\//g, '').replace(/^\s*\/\/.*/, '');
    for (const ch of l) { if (ch === '{') brace++; if (ch === '}') brace--; if (ch === '(') paren++; if (ch === ')') paren--; }
    if (/!important/.test(l)) diags.push({ line: no, column: l.indexOf('!important') + 1, severity: 'warning', code: 'CSS001', rule: 'css-important', message: '!important 破坏优先级层叠', suggestion: '提高选择器优先级替代' });
    if (/@import/.test(l)) diags.push({ line: no, column: 1, severity: 'warning', code: 'CSS002', rule: 'css-import', message: '@import 阻塞加载', suggestion: '改用 <link> 或构建期合并' });
    if (/px/.test(l) && /font-size/.test(l)) diags.push({ line: no, column: 1, severity: 'info', code: 'CSS003', rule: 'css-font-px', message: '字体使用 px，不利于移动端缩放', suggestion: '移动端可用 rem/vw' });
    if (/\{\s*\}/.test(l)) diags.push({ line: no, column: 1, severity: 'info', code: 'CSS004', rule: 'css-empty-rule', message: '空规则集', suggestion: '删除无用规则' });
    if (/overflow\s*:\s*scroll/.test(l)) diags.push({ line: no, column: 1, severity: 'info', code: 'CSS005', rule: 'css-overflow-scroll', message: 'overflow:scroll 在 iOS 滚动体验差', suggestion: '用 overflow:auto' });
    if (/url\([^)]*\)/.test(l) && !/url\(['"]?[^'")]+\.(png|jpe?g|gif|svg|webp|woff2?)['"]?\)/i.test(l)) diags.push({ line: no, column: 1, severity: 'warning', code: 'CSS006', rule: 'css-url', message: 'url() 资源路径可疑', suggestion: '检查路径与后缀' });
    if (/fixed/.test(l) && /position\s*:\s*fixed/.test(l)) diags.push({ line: no, column: 1, severity: 'info', code: 'CSS007', rule: 'css-fixed', message: 'position:fixed 在部分移动浏览器有兼容问题', suggestion: '测试 iOS Safari 表现' });
  });
  if (brace !== 0) diags.push({ line: lines.length, column: 1, severity: 'error', code: 'CSS010', rule: 'css-brace', message: brace > 0 ? `{ 未闭合（多 ${brace}）` : `} 多余（多 ${-brace}）`, suggestion: '检查规则块括号' });
  if (paren !== 0) diags.push({ line: lines.length, column: 1, severity: 'error', code: 'CSS011', rule: 'css-paren', message: '括号 () 不配对', suggestion: '检查函数参数括号' });
  return dedupe(diags);
}

function lintJSON(text) {
  const diags = [];
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) {
      diags.push({ line: 1, column: 1, severity: 'info', code: 'JSON002', rule: 'json-empty', message: 'JSON 内容为空对象', suggestion: '确认是否需要内容' });
    }
    const walk = (o, pathStr) => {
      if (Array.isArray(o)) o.forEach((x, i) => walk(x, `${pathStr}[${i}]`));
      else if (o && typeof o === 'object') {
        for (const [k, val] of Object.entries(o)) {
          if (/[\s-]/.test(k)) diags.push({ line: 1, column: 1, severity: 'warning', code: 'JSON003', rule: 'json-key-format', message: `键名 "${k}" 含空格或短横线（${pathStr}）`, suggestion: '改用驼峰命名' });
          walk(val, pathStr ? `${pathStr}.${k}` : k);
        }
      }
    };
    walk(v, '');
  } catch (e) {
    const m = (e.message || '').match(/position\s+(\d+)/);
    let line = 1, column = 1;
    if (m) {
      const pos = Number(m[1]);
      const before = text.slice(0, pos);
      line = before.split('\n').length;
      column = pos - (before.lastIndexOf('\n') + 1) + 1;
    }
    diags.push({ line, column, severity: 'error', code: 'JSON001', rule: 'json-parse', message: 'JSON 解析失败：' + e.message.replace(/^JSON\.parse:\s*/, ''), suggestion: '检查逗号、引号与括号' });
  }
  return diags;
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((d) => {
    const k = `${d.line}|${d.code}|${d.rule}|${d.message}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).sort((a, b) => a.line - b.line || a.column - b.column);
}

function lintFile(relPath, text) {
  const ext = path.extname(relPath).toLowerCase();
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue'].includes(ext)) return lintJS(text);
  if (ext === '.html' || ext === '.htm') return lintHTML(text);
  if (ext === '.css' || ext === '.scss' || ext === '.less') return lintCSS(text);
  if (ext === '.json') return lintJSON(text);
  return [];
}

module.exports = { lintFile, lintJS, lintHTML, lintCSS, lintJSON, JS_RULES };
