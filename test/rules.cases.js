'use strict';
/**
 * 规则正反样例集 — 每条规则必须同时给 pass(不应报) 与 fail(应报) 代码片段
 * 目的：锁住误报/漏报回归。CI 跑 node --test test/rules.spec.js
 */
module.exports = {
  BUG_EQ_ASSIGN: {
    fail: [`if (x = 1) { return; }`, `while (a = foo()) {}`],
    pass: [`if (x === 1) { return; }`, `if (x == 1) {}`, `if (a >= b) {}`, `if (a <= b) {}`, `const y = a = 1;`],
  },
  LEAK_EMPTY_CATCH: {
    fail: [`try { f() } catch (e) {}`, `try { f() } catch (e) {}`],
    pass: [`try { f() } catch (e) { logger.error(e) }`, `try { f() } finally { clean() }`],
  },
  SEC_EVAL: {
    fail: [`eval(req.body.code)`, `new Function('return ' + s)()`, `setTimeout('tick()', 100)`],
    pass: [`JSON.parse(txt)`, `setTimeout(tick, 100)`, `const fn = () => 1;`],
  },
  SEC_HARDCODE: {
    fail: [`const API_KEY = "sk-abcdef1234567890XYZ";`],
    pass: [`const k = process.env.API_KEY`, `const KEY = 'your-key-here'`, `require('x')`],
  },
  SEC_XSS_INNERHTML: {
    fail: [`el.innerHTML = req.query.name`, `box.innerHTML = userInput + ''`, `document.write(loc.search)`],
    pass: [`el.textContent = name`, `el.innerHTML = '<b>static</b>'`, `el.innerHTML = \`<i>\${CVS.esc(u)}</i>\``],
  },
  SEC_PATH_TRAVERSAL: {
    fail: [`fs.readFile(req.params.file)`, `fs.createReadStream(ctx.query.p)`],
    pass: [`const p = path.resolve(ROOT, path.basename(req.params.f))`, `fs.readFile('fixed.txt')`],
  },
  SEC_SQL_INJECT: {
    fail: [`db.query("SELECT * FROM t WHERE id=" + req.params.id)`],
    pass: [`db.query('SELECT * FROM t WHERE id=?', [id])`],
  },
  SEC_CMD_INJECT: {
    fail: [`exec('ls ' + dir)`, `spawn(cmd, a, { shell: true })`],
    pass: [`spawn('ls', [dir])`],
  },
  BUG_FLOAT_MONEY: {
    fail: [`if (0.1 + 0.2 === 0.3) {}`],
    pass: [`if (Math.abs(a - b) < 1e-9) {}`],
  },
  LEAK_TIMER: {
    fail: [`setInterval(tick, 1000);`],
    pass: [`const t = setInterval(tick, 1000); clearInterval(t);`],
  },
  LEAK_LISTENER: {
    fail: [`window.addEventListener('resize', h);`],
    pass: [`el.addEventListener('x', h); el.removeEventListener('x', h);`],
  },
  LEAK_PROMISE_NOCATCH: {
    fail: [`p.then(a).then(b);`],
    pass: [`p.then(a).then(b).catch(e => logger.error(e))`],
  },
  BUG_ASYNC_MAP: {
    fail: [`arr.map(async (x) => { await save(x)})`],
    pass: [`Promise.all(arr.map(async (x) => { await save(x)}))`, `for (const x of arr) { await save(x); }`],
  },
  BUG_JSON_DEEP: {
    fail: [`const c = JSON.parse(JSON.stringify(o));`],
    pass: [`const c = structuredClone(o);`],
  },
  BUG_MUTATE_PROPS: {
    fail: [`props.value = 1;`],
    pass: [`this.setState({ value: 1 });`],
  },
  ARCH_CONSOLE: {
    fail: [`console.log('debug')`, `debugger;`],
    pass: [`logger.info('ok')`],
  },
  ARCH_TODO: {
    fail: [`// TODO 待优化`],
    pass: [`// 正常注释`],
  },
  ARCH_MAGIC: {
    fail: [`const a=1000,b=2000,c=3000,d=4000;`, `x(1000,2000,3000,4000)`],
    pass: [`const a = 1, b = 2;`],
  },
  ARCH_LONG_FUNC: {
    fail: [`function big(){` + `\n  let x=0;\n`.repeat(90) + `}`],
    pass: [`function small(){ return 1; }`],
  },
  ARCH_GOD_FILE: {
    fail: [`const a=1;\n`.repeat(560)],
    pass: [`const a=1;\n`.repeat(20)],
  },
  ARCH_DEEP_NEST: {
    fail: [`function f(){\nif(1){\nif(2){\nif(3){\nif(4){\nif(5){\nx();\n}\n}\n}\n}\n}\n}`],
    pass: [`function f(){ if(!ok) return; x(); }`],
  },
  BUG_TIMEZONE: {
    fail: [`new Date('2024-01-01T00:00:00')`],
    pass: [`new Date(2024, 0, 1)`],
  },
  SEC_WEAK_CRYPTO: {
    fail: [`crypto.createHash('md5').update(s)`],
    pass: [`crypto.createHash('sha256').update(s)`],
  },
  LEAK_FETCH_ABORT: {
    fail: [`function load(){ return fetch('/api/list'); }`],
    pass: [`function load(){ const c=new AbortController(); return fetch('/api/list',{signal:c.signal}); }`],
  },
  LEAK_FS_HANDLE: {
    fail: [`const fd=fs.openSync('a.txt','r'); const s=fs.createReadStream('p.txt');`],
    pass: [`const t=fs.readFileSync('a.txt','utf8');`],
  },
  BUG_MISSING_KEY: {
    fail: [`list.map(x => <li>{x.name}</li>)`],
    pass: [`list.map(x => <li key={x.id}>{x.name}</li>)`],
  },
  SEC_DEP_SRC: {
    fail: [`<script src="https://cdn.example.com/lib.js"></script>`],
    pass: [`<script src="https://cdn.example.com/lib.js" integrity="sha384-abc" crossorigin></script>`],
  },
  ARCH_CYCLE_HINT: {
    fail: [`require('./t.js')`, `const a = require('./t')`],
    pass: [`require('./utils/format')`, `require('./index.js')`],
  },
  ARCH_ANY: {
    fail: [`let x: any = 1;`],
    pass: [`let x: number = 1;`],
  },
  SEC_CORS_PROXY: {
    fail: [`res.set('Access-Control-Allow-Origin','*'); res.set('Access-Control-Allow-Credentials', true)`],
    pass: [`res.set('Access-Control-Allow-Origin', 'https://app.example.com')`],
  },
};
