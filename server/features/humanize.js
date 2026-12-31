'use strict';
/**
 * humanize.js — 把机器报错翻译成「人话 + 一步动作」
 *
 * 设计目标（面向初学者）：
 *   1. 任何一条 stderr 都尽量给出「是什么 / 为什么 / 我现在该点哪里」
 *   2. 命中不了也不能装作命中——返回空 matches，前端显示原文
 *   3. 只做纯函数映射，不依赖网络、不依赖项目状态
 *
 * 调用方：features/run.js（子进程 stderr 实时翻译）、features/health.js（体检建议）
 */

const RULES = [
  {
    id: 'port-in-use',
    re: /EADDRINUSE|address already in use|Port \d+ is (?:already )?in use/i,
    title: '端口被占用',
    why: '这个端口已被其他程序（很可能是你上次没关掉的同一个项目）占用。',
    do: '点「换个端口启动」，工具会自动找一个空闲端口重新起。',
  },
  {
    id: 'missing-module',
    re: /Cannot find module ['"]([^'"]+)['"]|MODULE_NOT_FOUND/i,
    title: '缺少依赖模块',
    why: '代码要用的包没有安装，或者 node_modules 不完整。',
    do: '先点「安装依赖」（npm install），再重新运行。',
  },
  {
    id: 'missing-script',
    re: /Missing script:\s*["']?([\w:.-]+)|npm ERR! Missing script/i,
    title: 'package.json 里没有这个脚本',
    why: '你点的运行命令在这个项目里不存在，或名字写错了。',
    do: '在「运行」面板的下拉里选一个真实存在的脚本（如 dev / start）。',
  },
  {
    id: 'npm-not-found',
    re: /'npm' is not recognized|npm 不是内部或外部命令|ENOENT.*npm(?:\.cmd)?/i,
    title: '找不到 npm',
    why: '当前机器没有安装 Node.js，或 PATH 里没有 npm。',
    do: '安装 Node.js LTS（含 npm），装完重启本工具。',
  },
  {
    id: 'no-package',
    re: /ENOENT.*package\.json|Could not read package\.json/i,
    title: '缺 package.json',
    why: '当前目录不是 Node 项目根目录，或文件被删了。',
    do: '确认打开的是项目根目录（能看到 package.json 的那一层）。',
  },
  {
    id: 'resolve-conflict',
    re: /ERESOLVE|peer dep|Conflicting peer dependency/i,
    title: '依赖版本冲突',
    why: '两个包要求的同一个依赖版本不一致，npm 拒绝安装。',
    do: '先用 npm install --legacy-peer-deps 试一次；仍失败就逐个升级冲突的包。',
  },
  {
    id: 'syntax-error',
    re: /SyntaxError:\s*(Unexpected token|Invalid or unexpected token|missing \) )/i,
    title: '语法错误',
    why: '某个文件里有写错的符号（括号、逗号、引号最常见）。',
    do: '看下面报错里第一个「文件:行号」，点开该文件对应行。',
  },
  {
    id: 'permission',
    re: /EACCES|EPERM|Permission denied/i,
    title: '没有文件权限',
    why: '目标文件/目录被占用或被系统保护。',
    do: '关掉正在占用它的程序；不要放在 C:\\Program Files 这类受保护目录。',
  },
  {
    id: 'engine',
    re: /Unsupported engine|engine "node" is incompatible|requires Node/i,
    title: 'Node 版本不匹配',
    why: '项目要求的 Node 版本和你本机装的不一样。',
    do: '升级到 Node LTS（18/20/22），或用 nvm 切到项目要求的版本。',
  },
  {
    id: 'elifecycle',
    re: /ELIFECYCLE|npm ERR! code 1/i,
    title: '脚本执行失败',
    why: 'npm 成功启动了你点的脚本，但脚本内部报错退出了。',
    do: '看日志里第一条真正的错误（通常在 ELIFECYCLE 之上一两行）。',
  },
  {
    id: 'not-a-project',
    re: /no such file or directory.*(?:src|index\.html)|ENOENT: no such file/i,
    title: '找不到入口文件',
    why: '启动命令指向的入口文件不存在，可能目录结构变了。',
    do: '核对 package.json 的 scripts 里写的入口路径。',
  },
];

/**
 * @param {string} text 原始报错文本（可多行）
 * @param {{limit?:number}} [opts]
 * @returns {{matches:Array, first:Object|null}}
 */
function humanize(text, opts = {}) {
  const limit = Math.max(1, Math.min(5, opts.limit || 3));
  const src = String(text || '');
  if (!src.trim()) return { matches: [], first: null };
  const matches = [];
  const seen = new Set();
  for (const r of RULES) {
    if (seen.has(r.id)) continue;
    const m = src.match(r.re);
    if (!m) continue;
    seen.add(r.id);
    matches.push({
      id: r.id,
      title: r.title,
      why: r.why,
      do: r.do,
      // 命中的原文片段（最多 200 字），便于用户对照
      snippet: (m[0] || '').slice(0, 200),
      group: m[1] || '',
    });
    if (matches.length >= limit) break;
  }
  return { matches, first: matches[0] || null };
}

module.exports = { humanize, RULES };
