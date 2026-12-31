'use strict';
/**
 * compile.spec.js — 编译工具 + 汤元保活 的契约测试
 *
 * 守两件最容易出事的东西：
 *   1. 编译：只跑白名单模板，环境不满足就说"缺什么"，不许假装构建成功；
 *      工作目录必须在项目根之内；一次只跑一个。
 *   2. 保活：只探测不发业务请求；汤元断 + 本机通 → 建议降级 local；
 *      全断 → 明确 none，不偷偷发请求；用户的显式选线不被改写。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const compile = require('../server/features/compile');
const { Keepalive } = require('../server/integrations/keepalive');
const modelroute = require('../server/services/modelroute');
const orig = { ...process.env };
function restoreEnv() {
  for (const k of Object.keys(process.env)) if (!(k in orig)) delete process.env[k];
  Object.assign(process.env, orig);
}

function tmpProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-compile-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

/* ---------------- 编译：识别 ---------------- */

test('compile: Node 工程被认出来，EXE 预设可用、APK 预设明确说缺什么', () => {
  const dir = tmpProject({ 'package.json': JSON.stringify({ name: 'x', scripts: { start: 'node .' } }), 'index.js': '' });
  const box = compile.presets(dir);
  assert.strictEqual(box.detected.kind, 'node');
  const exe = box.presets.find((p) => p.id === 'exe-node');
  assert.strictEqual(exe.ready, true);
  const apk = box.presets.find((p) => p.id === 'apk-debug');
  assert.strictEqual(apk.ready, false, '没有 android/ 就不能说能打 APK');
  assert.match(apk.need, /android/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('compile: Capacitor 工程 + android/gradlew → APK 预设就绪，命令是 gradlew assembleDebug', () => {
  const dir = tmpProject({
    'package.json': JSON.stringify({ dependencies: { '@capacitor/core': '^6' } }),
    'capacitor.config.json': '{}',
    'android/gradlew.bat': '@echo off',
  });
  const box = compile.presets(dir);
  assert.strictEqual(box.detected.capacitor, true);
  const apk = box.presets.find((p) => p.id === 'apk-debug');
  assert.strictEqual(apk.ready, true);
  assert.ok(apk.cmd[0].includes('gradlew'));
  assert.strictEqual(apk.cwd, 'android');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('compile: 不存在的预设 id 直接拒（命令只来自模板，不接用户输入）', () => {
  const dir = tmpProject({ 'package.json': '{"name":"x"}' });
  const c = new compile.Compiler();
  const r = c.run(dir, 'rm -rf /', () => {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'NO_PRESET');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('compile: 环境不足时不开跑，把"缺什么"原样告诉用户', () => {
  const dir = tmpProject({ 'package.json': '{"name":"x"}' });
  const c = new compile.Compiler();
  const r = c.run(dir, 'apk-debug', () => {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'NOT_READY');
  assert.match(r.error, /android/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('compile: 真起一个构建，状态能查到、日志有落、能停掉', async () => {
  const dir = tmpProject({ 'package.json': JSON.stringify({ name: 'x', dependencies: {} }) });
  const c = new compile.Compiler();
  const events = [];
  const r = c.run(dir, 'exe-node', (t, p) => events.push([t, p]));
  assert.strictEqual(r.ok, true, 'Node 工程应允许尝试 exe-node');
  assert.strictEqual(c.status().running, true, '起跑后 running 必须为真');
  await new Promise((res) => setTimeout(res, 1200));
  const st = c.status();
  assert.ok(st.tail.length >= 1, '至少要有一行日志');
  assert.ok(events.some(([t]) => t === 'compile:log'), '日志要广播出去');
  const again = c.run(dir, 'exe-node', () => {});
  assert.strictEqual(again.ok, false, '一次只允许跑一个构建');
  assert.strictEqual(again.code, 'BUSY');
  c.stop();
  await new Promise((res) => setTimeout(res, 800));
  assert.strictEqual(c.status().running, false, '停掉后 running 必须为假');
  // 构建进程可能还握着工作目录句柄，清不掉不算失败
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) {}
});

test('compile: 产物扫描只在已知输出位置找，且不越出项目根', () => {
  const dir = tmpProject({
    'android/app/build/outputs/apk/debug/app-debug.apk': 'x',
    'dist/app.exe': 'x',
    'node_modules/pkg/dist/evil.exe': 'x',
  });
  const list = compile.artifacts(dir);
  const paths = list.map((a) => a.path);
  assert.ok(paths.includes('dist/app.exe'));
  assert.ok(paths.includes('android/app/build/outputs/apk/debug/app-debug.apk'));
  assert.ok(!paths.some((p) => p.includes('node_modules')), '不扫 node_modules');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 保活 ---------------- */

test('keepalive: 汤元断 + 本机通 → effective=local，并说清原因', async () => {
  const ka = new Keepalive({ intervalMs: 60000 });
  const hub = require('http').createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"object":"list","data":[]}'); });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  const localBase = 'http://127.0.0.1:' + hub.address().port;
  process.env.CVS_TY_BASE = 'http://127.0.0.1:9';          // 汤元必断
  process.env.CVS_AI_LOCAL_URL = localBase;                 // 本机通
  const st = await ka.tick();
  assert.strictEqual(st.hubUp, false);
  assert.strictEqual(st.localUp, true);
  assert.strictEqual(st.effective, 'local');
  assert.match(st.reason, /降级到本机/);
  hub.close();
  restoreEnv();
});

test('keepalive: 汤元通 → effective=tangyuan；全断且云端未配 → none（不偷偷发请求）', async () => {
  const ka = new Keepalive({ intervalMs: 60000 });
  const fake = require('http').createServer((q, s) => {
    if (q.url === '/v1/version') { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end('{"api_version":"V8"}'); }
    s.writeHead(404); s.end('{}');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  process.env.CVS_TY_BASE = 'http://127.0.0.1:' + fake.address().port;
  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:9';
  const up = await ka.tick();
  assert.strictEqual(up.hubUp, true);
  assert.strictEqual(up.effective, 'tangyuan');

  process.env.CVS_TY_BASE = 'http://127.0.0.1:9';
  process.env.CVS_AI_LOCAL_URL = 'http://127.0.0.1:9';
  delete process.env.CVS_CLOUD_BASE_URL;
  const down = await ka.tick();
  assert.strictEqual(down.effective, 'none');
  assert.match(down.reason, /不会偷偷发请求/);
  fake.close();
  restoreEnv();
});

test('keepalive: 只探测不发业务请求（心跳只打 /v1/version 与本地 /models）', async () => {
  const hits = [];
  const fake = require('http').createServer((q, s) => {
    hits.push(q.url);
    if (q.url === '/v1/version') { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end('{"api_version":"V8"}'); }
    if (q.url === '/models') { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end('{"data":[]}'); }
    s.writeHead(404); s.end('{}');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + fake.address().port;
  process.env.CVS_TY_BASE = base;
  process.env.CVS_TY_GATEWAY = 'http://127.0.0.1:9';
  process.env.CVS_AI_LOCAL_URL = base;
  const ka = new Keepalive({ intervalMs: 60000 });
  await ka.tick();
  assert.ok(!hits.some((h) => h.includes('/v1/chat/completions')), '心跳绝不能触发推理');
  assert.ok(hits.includes('/v1/version'));
  fake.close();
  restoreEnv();
});

test('modelroute: auto 时保活说该降级 → 真的落到本机，并标注原因', async () => {
  const fake = require('http').createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"data":[]}'); });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + fake.address().port;
  const { keepalive } = require('../server/integrations/keepalive');
  process.env.CVS_TY_BASE = 'http://127.0.0.1:9';
  process.env.CVS_AI_LOCAL_URL = base;
  process.env.CVS_AI_LINE = 'auto';
  await keepalive.tick();
  const r = modelroute.pick({ bytes: 1000, kind: 'rewrite' });
  assert.strictEqual(r.line, 'local');
  assert.match(r.reason, /保活自动兜底/);
  fake.close();
  restoreEnv();
});

/* ============================================================
 * 汤元 Android 工具链接入（S5-5）的契约：
 *   · JAVA_HOME 必须被自动补上（这台机器系统变量是空的，不补 gradlew 直接报错）
 *   · 多模块工程任务必须写 :app:assembleDebug（写 assembleDebug 会 Task not found）
 *   · 两种 Gradle 布局的产物都要扫得到
 *   · adb 装包只认项目内的 .apk，缺 adb / 缺手机要说人话
 * ============================================================ */

test('toolchain: 探测到 JDK/SDK 时，spawnEnv 会把它们补进子进程环境（含 PATH）', () => {
  const tc = compile.toolchain();
  const env = compile.spawnEnv({ CVS_TEST_MARK: '1' });
  assert.strictEqual(env.CVS_TEST_MARK, '1', '不能吞掉传入的额外变量');
  assert.strictEqual(env.PYTHONIOENCODING, 'utf-8');
  if (tc.javaHome) {
    assert.strictEqual(env.JAVA_HOME, tc.javaHome, 'JAVA_HOME 必须指向探测到的 JDK');
    const pathKey = Object.prototype.hasOwnProperty.call(env, 'Path') && !Object.prototype.hasOwnProperty.call(env, 'PATH') ? 'Path' : 'PATH';
    assert.ok(env[pathKey].toLowerCase().includes(path.join(tc.javaHome, 'bin').toLowerCase()), 'PATH 里要能直接找到 java');
  }
  if (tc.androidSdk) assert.strictEqual(env.ANDROID_HOME, tc.androidSdk);
});

test('toolchain: 显式传入的 JAVA_HOME 优先级高于探测（用户自己指定就不覆盖）', () => {
  const env = compile.spawnEnv({ JAVA_HOME: 'D:\\my-jdk' });
  assert.strictEqual(env.JAVA_HOME, 'D:\\my-jdk');
});

test('gradleProject: 根工程 include \':app\' → 任务必须是 :app:assembleDebug', () => {
  const dir = tmpProject({
    'gradlew.bat': '@echo off',
    'settings.gradle': "rootProject.name = 'X'\ninclude ':app'\n",
    'app/build.gradle': '',
  });
  const g = compile.gradleProject(dir);
  assert.strictEqual(g.dir, '.');
  assert.strictEqual(g.multi, true);
  assert.strictEqual(g.tasks.debug, ':app:assembleDebug');
  assert.strictEqual(g.tasks.release, ':app:assembleRelease');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('gradleProject: Capacitor 的 android/ 壳 → cwd=android、任务不带 :app:', () => {
  const dir = tmpProject({
    'android/gradlew.bat': '@echo off',
    'android/settings.gradle': "include ':app'\n",
  });
  const g = compile.gradleProject(dir);
  assert.strictEqual(g.dir, 'android');
  assert.strictEqual(g.tasks.debug, ':app:assembleDebug');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('gradleProject: 单模块工程（没有 include app）→ 任务就是 assembleDebug', () => {
  const dir = tmpProject({ 'gradlew.bat': '@echo off', 'settings.gradle': "rootProject.name='Y'\n" });
  const g = compile.gradleProject(dir);
  assert.strictEqual(g.multi, false);
  assert.strictEqual(g.tasks.debug, 'assembleDebug');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('presets: APK 命令带 --console=plain，且缺 gradlew 时明确说缺什么', () => {
  const none = tmpProject({ 'package.json': '{"name":"x"}' });
  const box = compile.presets(none);
  const apk = box.presets.find((p) => p.id === 'apk-debug');
  assert.strictEqual(apk.ready, false);
  assert.match(apk.need, /gradlew/i);
  fs.rmSync(none, { recursive: true, force: true });

  const androidish = tmpProject({ 'gradlew.bat': '@echo off', 'settings.gradle': "include ':app'" });
  const box2 = compile.presets(androidish);
  const apk2 = box2.presets.find((p) => p.id === 'apk-debug');
  assert.ok(apk2.cmd.includes('--console=plain'), '必须关掉花哨进度条，否则日志全是控制字符');
  assert.strictEqual(apk2.cmd[1], ':app:assembleDebug');
  fs.rmSync(androidish, { recursive: true, force: true });
});

test('artifacts: 根工程 app/build/outputs/apk 也扫得到（旧版只扫 android/ 会漏）', () => {
  const dir = tmpProject({ 'app/build/outputs/apk/debug/app-debug.apk': 'x' });
  const list = compile.artifacts(dir);
  assert.ok(list.some((a) => a.path === 'app/build/outputs/apk/debug/app-debug.apk'));
  assert.strictEqual(compile.latestApk(dir).path, 'app/build/outputs/apk/debug/app-debug.apk');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('install: 越界路径 / 非 apk / 没打过包 都要被挡下且说人话', async () => {
  const dir = tmpProject({ 'app/build/outputs/apk/debug/app-debug.apk': 'x' });
  const a = await compile.installToDevice(dir, '../../evil.apk');
  assert.strictEqual(a.code, 'OUT_OF_ROOT');
  const b = await compile.installToDevice(dir, 'app/build/outputs/apk/debug/app-debug.txt');
  assert.strictEqual(b.code, 'NOT_APK');
  const empty = tmpProject({ 'package.json': '{}' });
  const c = await compile.installToDevice(empty, '');
  assert.strictEqual(c.code, 'NO_APK');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(empty, { recursive: true, force: true });
});

test('diagnose: 八类已知失败都要认得出，认不出就老实说认不出（绝不编原因）', () => {
  const L = (t) => [{ text: t, level: 'err' }];
  const cases = [
    ['JAVA_HOME is not set and no java command could be found', 'NO_JDK'],
    ["Task 'assembleDebug' not found in root project 'X'", 'BAD_TASK'],
    ['C/C++: D:/x/app/src/main/cpp/llama_jni.cpp:14:8: error: unknown type name llama_vocab_id', 'CPP'],
    ['Could not resolve all files for configuration :app:debugRuntimeClasspath', 'NETWORK'],
    ['SDK location not found. Define a valid SDK location with an ANDROID_HOME', 'NO_SDK'],
    ['com/x/Main.kt:12:5: error: unresolved reference: foo', 'CODE'],
    ['INSTALL_FAILED_UPDATE_INCOMPATIBLE', 'INSTALL_CONFLICT'],
    ['完全不认识的一段中文报错', 'UNKNOWN'],
  ];
  for (const [text, want] of cases) {
    assert.strictEqual(compile.diagnose(L(text), 1).kind, want, '认错类型：' + text);
  }
  const cpp = compile.diagnose(L(cases[2][0]), 1);
  assert.match(cpp.where, /llama_jni\.cpp:14$/, 'C/C++ 错误要能指出文件:行');
  assert.strictEqual(compile.diagnose([], 0).ok, true);
  const unknown = compile.diagnose(L('boom'), 2);
  assert.match(unknown.summary, /退出码 2/, '认不出来也要把退出码说清楚');
});

test('diagnose: 自家打印的环境行不能把归因带偏（真踩过的自伤 bug）', () => {
  // 本工具会打「环境：JAVA_HOME=... ANDROID_HOME=C:\Android\sdk」——这行不是报错
  const lines = [
    { text: '$ gradlew.bat :app:assembleDebug --console=plain   （工作目录 .）', level: 'cmd' },
    { text: '环境：JAVA_HOME=C:\\tools\\jdk-17 · ANDROID_HOME=C:\\Android\\sdk', level: 'cmd' },
    { text: 'C/C++: D:/p/app/src/main/cpp/llama_jni.cpp:14:8: error: unknown type name llama_vocab_id', level: 'out' },
    { text: '构建结束，退出码 1', level: 'err' },
  ];
  const d = compile.diagnose(lines, 1);
  assert.strictEqual(d.kind, 'CPP', '必须认成 C/C++ 编译错，不能认成找不到 SDK');
  assert.match(d.where, /llama_jni\.cpp:14$/);
});

test('devices: 有 adb 就解析设备列表，没 adb 就回 NO_ADB（不抛异常）', async () => {
  const r = await compile.devices();
  assert.strictEqual(typeof r.ok, 'boolean');
  assert.ok(Array.isArray(r.devices));
  if (!compile.toolchain().adb) assert.strictEqual(r.code, 'NO_ADB');
  else if (!r.ok) assert.strictEqual(r.code, 'ADB_FAIL');
});

