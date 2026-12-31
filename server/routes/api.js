'use strict';
const path = require('path');
const fsp = require('fs').promises;
const { send, readBody } = require('../http');
const { lintFile } = require('../services/linter');
const graph = require('../services/graph');
const { TestRunner } = require('../services/testrunner');
const { analyzeQuality } = require('../services/quality');
const dommap = require('../services/dommap');

function registerApi(router, ctx) {
  const { session } = ctx;
  const needRoot = (res) => { if (!session.root) { send(res, 400, { error: '未打开项目' }); return false; } return true; };

  // 单文件检查
  router.post('/api/lint', async ({ res, body }) => {
    const b = body || {};
    const diags = lintFile(b.path || '', b.content || '');
    send(res, 200, { path: b.path, diagnostics: diags, error: diags.filter(d=>d.severity==='error').length, warning: diags.filter(d=>d.severity==='warning').length });
  });

  // 全项目检查
  router.post('/api/lint/all', async (req, res) => {
    if (!needRoot(res)) return;
    const files = await graph.scanFiles(session.root);
    const report = {}; let error = 0, warning = 0;
    for (const f of files) {
      if (['.js','.mjs','.cjs','.jsx','.ts','.tsx','.vue','.html','.htm','.css','.json'].includes(f.ext)) {
        let t = ''; try { t = await require('fs').promises.readFile(f.abs, 'utf8'); } catch (_) { continue; }
        const d = lintFile(f.rel, t);
        if (d.length) { report[f.rel] = d; error += d.filter(x=>x.severity==='error').length; warning += d.filter(x=>x.severity==='warning').length; }
      }
    }
    send(res, 200, { files: Object.keys(report).length, error, warning, report });
  });

  // 拾取器写回源码：只算补丁，绝不落盘
  // 落盘仍走 PUT /api/file —— 保留 expectMtime 并发锁与"人点保存"这道门，不给第二条写盘通道
  router.post('/api/patch/style', async ({ res, body }) => {
    if (!needRoot(res)) return;
    const b = body || {};
    let abs = '';
    try { abs = session.resolve(b.path || ''); } catch (_) { return send(res, 400, { ok: false, error: 'BAD_PATH' }); }
    const ext = path.extname(abs).toLowerCase();
    if (['.html', '.htm', '.vue', '.svg', '.php', '.jsp'].indexOf(ext) < 0) {
      return send(res, 200, { ok: false, error: 'NOT_MARKUP', message: '只支持 HTML/Vue/SVG 这类标记文件：' + ext });
    }
    let src = '';
    try { src = await fsp.readFile(abs, 'utf8'); } catch (e) { return send(res, 404, { ok: false, error: 'READ_FAIL', message: String(e.message || e) }); }
    const r = dommap.patchStyle(src, b.cssPath || '', b.style || {});
    send(res, 200, Object.assign({ path: b.path, cssPath: b.cssPath }, r));
  });

  /**
   * 可视化排版的批量补丁：样式 + 内部 HTML（改文字 / 插入元素 / 删元素）。
   * 与 /api/patch/style 一样只算不落盘 —— 落盘仍然只有 PUT /api/file 一条路，
   * 保留 expectMtime 并发锁和「人点保存」这道门。
   * op = { op:'style'|'html'|'text'|'remove', domPath, style?, html?, text? }
   */
  router.post('/api/patch/ops', async ({ res, body }) => {
    if (!needRoot(res)) return;
    const b = body || {};
    let abs = '';
    try { abs = session.resolve(b.path || ''); } catch (_) { return send(res, 400, { ok: false, error: 'BAD_PATH' }); }
    const ext = path.extname(abs).toLowerCase();
    if (['.html', '.htm', '.vue', '.svg', '.php', '.jsp'].indexOf(ext) < 0) {
      return send(res, 200, { ok: false, error: 'NOT_MARKUP', message: '只支持 HTML/Vue/SVG 这类标记文件：' + ext });
    }
    let src = '';
    // base：前端把「编辑器里那份（= 上一次排版写进去的）」发过来当计算底稿。
    // 排版是「调一点、看一眼、再调一点」，中间不落盘，若每次都从磁盘读，
    // 第二次就会把第一次的改动覆盖掉。base 只参与计算，结果仍只回给编辑器，不落盘。
    if (typeof b.base === 'string' && b.base.length) src = b.base;
    else {
      try { src = await fsp.readFile(abs, 'utf8'); } catch (e) { return send(res, 404, { ok: false, error: 'READ_FAIL', message: String(e.message || e) }); }
    }
    const ops = Array.isArray(b.ops) ? b.ops : [];
    if (!ops.length) return send(res, 200, { ok: false, error: 'NO_OPS', message: '没有要写回的改动' });
    const r = dommap.applyOps(src, ops);
    send(res, 200, Object.assign({ path: b.path }, r));
  });

  // 依赖图
  router.get('/api/graph', async (req, res) => {
    if (!needRoot(res)) return;
    send(res, 200, await graph.analyze(session.root));
  });

  // 评测
  router.get('/api/analyze', async (req, res) => {
    if (!needRoot(res)) return;
    send(res, 200, await analyzeQuality(session.root));
  });

  // 测试
  const runner = new TestRunner();
  runner.on('event', (t, d) => ctx.broadcast && ctx.broadcast(t, d));
  ctx.testRunner = runner;
  router.post('/api/test/run', async ({ res, body }) => {
    if (!needRoot(res)) return;
    send(res, 200, await runner.run(session.root, body || {}));
  });
  router.get('/api/test/files', async (req, res) => {
    if (!needRoot(res)) return;
    send(res, 200, { files: (await runner.discover(session.root)).map(f=>f.file) });
  });
}
module.exports = { registerApi };
