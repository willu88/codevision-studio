'use strict';

/**
 * 测试运行器（真实执行）
 *  - 自动发现 test 文件
 *  - 在子进程里跑，捕获断言结果、耗时、堆栈
 *  - 支持 describe/it/test 风格（内置微型测试框架，无需安装 jest）
 */
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');

const HARNESS = `
'use strict';
const results = { suites: [], tests: [], passed: 0, failed: 0, skipped: 0, duration: 0 };
let curSuite = '';
const t0 = Date.now();
global.describe = (name, fn) => { const p = curSuite; curSuite = p ? p + ' > ' + name : name; try { fn(); } catch (e) { results.tests.push({ suite: curSuite, name: '(suite 初始化失败)', status: 'failed', error: e.message, stack: String(e.stack||'').split('\\n').slice(0,5) }); results.failed++; } curSuite = p; };
global.it = global.test = (name, fn) => {
  if (!fn) { results.tests.push({ suite: curSuite, name, status: 'skipped' }); results.skipped++; return; }
  const s = Date.now();
  try { const r = fn(); if (r && typeof r.then === 'function') { return r.then(()=>ok()).catch(e=>fail(e)); } ok(); }
  catch (e) { fail(e); }
  function ok(){ results.tests.push({ suite: curSuite, name, status: 'passed', duration: Date.now()-s }); results.passed++; }
  function fail(e){ results.tests.push({ suite: curSuite, name, status: 'failed', duration: Date.now()-s, error: e.message, stack: String(e.stack||'').split('\\n').slice(0,6).join('\\n') }); results.failed++; }
};
global.test.skip = (name) => { results.tests.push({ suite: curSuite, name, status: 'skipped' }); results.skipped++; };
global.beforeEach = global.afterEach = global.beforeAll = global.afterAll = (fn) => { try { typeof fn==='function' && fn.length===0 && fn(); } catch(_){} };
global.xit = global.test.skip;
class AssertionError extends Error { constructor(m){ super(m); this.name='AssertionError'; } }
function fmt(v){ try { return typeof v==='string'? JSON.stringify(v) : String(v); } catch(_) { return '[unprintable]'; } }
global.assert = {
  ok(v,m){ if(!v) throw new AssertionError(m||'期望为真，实际 '+fmt(v)); },
  equal(a,b,m){ if(a!==b) throw new AssertionError(m||('期望 '+fmt(b)+'，实际 '+fmt(a))); },
  notEqual(a,b,m){ if(a===b) throw new AssertionError(m||'期望不等于 '+fmt(b)); },
  deepEqual(a,b,m){ if(JSON.stringify(a)!==JSON.stringify(b)) throw new AssertionError(m||('深度不等：'+fmt(a)+' vs '+fmt(b))); },
  throws(fn,m){ let t=false; try{fn();}catch(_){t=true;} if(!t) throw new AssertionError(m||'期望抛出异常'); },
  rejects(p,m){ return Promise.resolve().then(()=>p).then(()=>{throw new AssertionError(m||'期望 Promise 被拒绝')},()=>{}); },
  match(s,re,m){ if(!re.test(s)) throw new AssertionError(m||(fmt(s)+' 不匹配 '+re)); },
  includes(arr,x,m){ if(!Array.isArray(arr)||!arr.includes(x)) throw new AssertionError(m||(fmt(arr)+' 不含 '+fmt(x))); },
};
process.on('uncaughtException', (e)=>{ results.tests.push({ suite:'(进程异常)', name:'uncaughtException', status:'failed', error:e.message, stack:String(e.stack||'').split('\\n').slice(0,6).join('\\n') }); results.failed++; });
process.on('unhandledRejection', (e)=>{ results.tests.push({ suite:'(进程异常)', name:'unhandledRejection', status:'failed', error:String(e&&e.message||e) }); results.failed++; });
process.on('exit', ()=>{ results.duration=Date.now()-t0; process.stdout.write('\\n__CVS_RESULT__'+JSON.stringify(results)+'\\n'); });
`;

class TestRunner extends EventEmitter {
  constructor() { super(); this.running = false; }

  /** 发现测试文件 */
  async discover(root) {
    const out = [];
    const walk = async (dir, rel, depth) => {
      if (depth > 12) return;
      let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === '.cvs' || e.name === 'dist') continue;
        const abs = path.join(dir, e.name);
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) await walk(abs, r, depth + 1);
        else if (/\.(test|spec)\.(js|mjs|cjs|jsx|ts|tsx)$/.test(e.name) || (/(^|\/)(test|tests|__tests__)\//.test(r) && /\.(js|mjs|cjs)$/.test(e.name))) {
          let size = 0; try { size = (await fsp.stat(abs)).size; } catch (_) {}
          out.push({ file: r, abs, size });
        }
      }
    };
    await walk(root, '', 0);
    return out;
  }

  /** 运行全部或部分测试 */
  async run(root, { files = null, pattern = null, timeout = 30000 } = {}) {
    if (this.running) return { ok: false, error: '测试正在运行' };
    this.running = true;
    const t0 = Date.now();
    try {
      let list = await this.discover(root);
      if (files && files.length) list = list.filter((f) => files.includes(f.file));
      if (pattern) { const re = new RegExp(pattern, 'i'); list = list.filter((f) => re.test(f.file)); }
      if (!list.length) return { ok: true, summary: { total: 0, passed: 0, failed: 0, skipped: 0, duration: 0 }, suites: [], message: '未发现测试文件（命名 *.test.js / *.spec.js 或放入 test/ 目录）' };

      const harness = path.join(root, '.cvs', '__harness__.js');
      await fsp.mkdir(path.dirname(harness), { recursive: true });
      await fsp.writeFile(harness, HARNESS, 'utf8');

      const suites = [];
      for (const f of list) {
        const r = await this._runFile(root, harness, f);
        suites.push(r);
        this.emit('event', 'test:suite', { file: f.file, passed: r.passed, failed: r.failed, skipped: r.skipped, duration: r.duration, tests: r.tests });
      }
      const summary = suites.reduce((a, s) => ({
        total: a.total + s.total, passed: a.passed + s.passed, failed: a.failed + s.failed,
        skipped: a.skipped + s.skipped, duration: a.duration + s.duration,
      }), { total: 0, passed: 0, failed: 0, skipped: 0, duration: 0 });
      summary.wallTime = Date.now() - t0;
      this.emit('event', 'test:done', { summary, suites: suites.map((s) => ({ file: s.file, passed: s.passed, failed: s.failed })) });
      return { ok: summary.failed === 0, summary, suites };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally { this.running = false; }
  }

  _runFile(root, harness, f) {
    return new Promise((resolve) => {
      const entry = `
require(${JSON.stringify(harness)});
try { require(${JSON.stringify(f.abs)}); } catch (e) {
  console.log('\\n__CVS_RESULT__' + JSON.stringify({ suites:[], tests:[{ suite:'(加载失败)', name:${JSON.stringify(f.file)}, status:'failed', error:e.message, stack:String(e.stack||'').split('\\n').slice(0,6).join('\\n') }], passed:0, failed:1, skipped:0, duration:0 }));
}
`;
      const tmp = path.join(root, '.cvs', '__run__.js');
      fs.writeFileSync(tmp, entry, 'utf8');
      const child = spawn(process.execPath, [tmp], { cwd: root, env: { ...process.env, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 30000);
      child.stdout.on('data', (b) => out += b);
      child.stderr.on('data', (b) => err += b);
      child.on('close', () => {
        clearTimeout(kill);
        try { fs.unlinkSync(tmp); } catch (_) {}
        const m = out.match(/__CVS_RESULT__(\{[\s\S]*\})\s*$/);
        if (m) {
          try {
            const r = JSON.parse(m[1]);
            return resolve({ file: f.file, total: r.tests.length, passed: r.passed, failed: r.failed, skipped: r.skipped, duration: r.duration, tests: r.tests, stderr: err.slice(0, 2000) });
          } catch (_) {}
        }
        resolve({ file: f.file, total: 1, passed: 0, failed: 1, skipped: 0, duration: 0, tests: [{ suite: '(无输出)', name: f.file, status: 'failed', error: '测试进程未输出结果', stack: err.slice(0, 1500) }], stderr: err.slice(0, 2000) });
      });
      child.on('error', (e) => { clearTimeout(kill); resolve({ file: f.file, total: 1, passed: 0, failed: 1, skipped: 0, duration: 0, tests: [{ suite: '(启动失败)', name: f.file, status: 'failed', error: e.message }] }); });
    });
  }
}

module.exports = { TestRunner };
