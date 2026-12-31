'use strict';
/**
 * compile.js — 集成编译工具（S5-3 / S5-5）：把「做的程序变成能装/能双击的东西」
 *
 * 初学者真正卡住的不是写代码，是最后一步：
 *   · 网页/前端/Kotlin → 想装在手机上（Gradle 打 APK）
 *   · Node 脚本 → 想双击就运行（pkg → EXE）
 *   · Python 脚本 → 想双击就运行（PyInstaller → EXE）
 * 这里做的事只有四件：
 *   1. 认项目（package.json / gradlew / 目录结构，判断它属于哪一类）
 *   2. 给出**能直接照抄的命令**，并说明缺什么（缺 JDK/SDK 就明确说缺，不假装能编）
 *   3. 一键跑构建：日志实时回传、产物路径自动找出来
 *   4. 打出来的 APK 直接 adb 装到手机（省掉"文件在哪、怎么装"这两步）
 *
 * 安全边界（守住"不越权"）：
 *   · 只跑白名单里登记过的命令模板（不是拿用户输入拼命令行）
 *   · 命令模板由本项目代码固定，参数只允许来自白名单键
 *   · 工作目录必须落在项目根之内；adb 装包只接受根内的 .apk
 *   · 不自动装依赖（npm i / sdkmanager 之类一律不代跑，只提示）
 *
 * 汤元生态工具链事实（D:\tangyuan\docs\APK编译.md，2026-12-15 实测，2026-12-25 复核）：
 *   JDK 17 → C:\tools\jdk-17（含 javac/jlink，但**系统环境变量 JAVA_HOME 是空的**，必须由本模块注入）
 *   Android SDK → C:\Android\sdk（platforms/android-34、build-tools 33.0.1+34.0.0、platform-tools/adb.exe）
 *   Gradle 8.2.1 wrapper 已缓存于 %USERPROFILE%\.gradle\wrapper\dists
 *   真工程 D:\tangyuan-mobile 的 settings.gradle 是 include ':app' → 任务必须写成 :app:assembleDebug
 *   首次联网构建（拉依赖 + KSP）常超过 120s → 本模块是"后台跑 + 环形日志 + 轮询"，正好对上这个坑
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const gate = require('./gate');   // 真机测试包闸门：编译/推送前必须过人同意

const MAX_LOG = 4000;      // 单个构建保留的日志行数
const HARD_TIMEOUT = 30 * 60 * 1000;   // 30 分钟硬超时（真打 APK 可能要十几分钟）
const ADB_TIMEOUT = 3 * 60 * 1000;     // adb install 给 3 分钟（大包 + 慢 USB 也够）

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}

function exists(root, rel) { try { return fs.existsSync(path.join(root, rel)); } catch (_) { return false; } }

function hasDir(root, rel) {
  try { return fs.statSync(path.join(root, rel)).isDirectory(); } catch (_) { return false; }
}

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } }

function isFile(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }

function firstExisting(list, test) {
  for (const p of list) { if (p && test(p)) return p; }
  return '';
}

/** 列某个目录下的子目录（拿不到就返回空数组，绝不抛） */
function subdirs(dir, re) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (!re || re.test(d.name)))
      .map((d) => path.join(dir, d.name));
  } catch (_) { return []; }
}

/* ============================================================
 * 一、工具链探测：JDK / Android SDK / adb
 * ============================================================ */

/**
 * 探测本机 Android 工具链。顺序：环境变量 → 汤元文档里记录的固定路径 → 常见安装位置。
 * 只读文件系统，不执行任何命令，可以在任意请求里安全调用。
 */
function toolchain() {
  const out = { javaHome: '', javaVersion: '', androidSdk: '', adb: '', platforms: [], buildTools: [], notes: [] };

  const jdkCandidates = [
    process.env.JAVA_HOME,
    'C:\\tools\\jdk-17',
    'C:\\tools\\jdk-21',
    ...subdirs('C:\\Program Files\\Java', /^jdk/i),
    ...subdirs('C:\\Program Files\\Eclipse Adoptium', /^jdk/i),
    ...subdirs('C:\\Program Files\\Microsoft', /^jdk/i),
  ];
  out.javaHome = firstExisting(jdkCandidates, (p) => isFile(path.join(p, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac')) || isFile(path.join(p, 'bin', 'java')));
  if (out.javaHome) {
    // 只读目录名当版本提示（"jdk-17" → 17），不去 spawn java -version，避免每次探测都起进程
    const m = path.basename(out.javaHome).match(/(\d+)/);
    out.javaVersion = m ? m[1] : '';
  } else {
    out.notes.push('没找到 JDK：Gradle 没有 JDK 起不来，装 JDK 17（或设 JAVA_HOME）');
  }

  const sdkCandidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    'C:\\Android\\sdk',
    path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk'),
    '/usr/lib/android-sdk',
    path.join(os.homedir(), 'Library', 'Android', 'sdk'),
  ];
  out.androidSdk = firstExisting(sdkCandidates, (p) => isDir(p));
  if (out.androidSdk) {
    out.platforms = subdirs(path.join(out.androidSdk, 'platforms'), /^android-/).map((p) => path.basename(p));
    out.buildTools = subdirs(path.join(out.androidSdk, 'build-tools')).map((p) => path.basename(p));
    const adbName = process.platform === 'win32' ? 'adb.exe' : 'adb';
    const adb = path.join(out.androidSdk, 'platform-tools', adbName);
    if (isFile(adb)) out.adb = adb;
    if (!out.platforms.length) out.notes.push('Android SDK 里没有 platforms（android-34 之类）：sdkmanager "platforms;android-34"');
  } else {
    out.notes.push('没找到 Android SDK：装 Android SDK（或设 ANDROID_HOME），工程 local.properties 里要能指向它');
  }
  return out;
}

/**
 * 给子进程拼环境变量。
 *
 * 为什么必须做：汤元这台机器 JAVA_HOME 是空的（实测），
 * gradlew 直接跑会报 "JAVA_HOME is not set and no 'java' command could be found"，
 * 初学者根本看不懂这句话。所以这里统一补上，并把 java/bin、platform-tools 塞进 PATH。
 */
function spawnEnv(extra) {
  const tc = toolchain();
  const env = Object.assign({}, process.env, extra || {});

  if (!env.JAVA_HOME && tc.javaHome) env.JAVA_HOME = tc.javaHome;
  if (!env.ANDROID_HOME && tc.androidSdk) env.ANDROID_HOME = tc.androidSdk;
  if (!env.ANDROID_SDK_ROOT && env.ANDROID_HOME) env.ANDROID_SDK_ROOT = env.ANDROID_HOME;

  const prepend = [];
  if (env.JAVA_HOME) prepend.push(path.join(env.JAVA_HOME, 'bin'));
  if (env.ANDROID_HOME) prepend.push(path.join(env.ANDROID_HOME, 'platform-tools'));

  if (prepend.length) {
    // Windows 的 PATH 键名可能是 Path / PATH —— 统一改一个，别塞两份
    const key = Object.prototype.hasOwnProperty.call(env, 'Path') && !Object.prototype.hasOwnProperty.call(env, 'PATH') ? 'Path' : 'PATH';
    const cur = env[key] || '';
    env[key] = prepend.join(path.delimiter) + (cur ? path.delimiter + cur : '');
  }
  env.PYTHONIOENCODING = 'utf-8';
  env.FORCE_COLOR = '0';
  return env;
}

/* ============================================================
 * 二、认工程
 * ============================================================ */

function detect(root) {
  const out = { root, kind: 'unknown', signals: [], notes: [] };
  if (!root) { out.notes.push('未打开项目'); return out; }
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { entries = []; }
  const pkg = readJson(path.join(root, 'package.json'));
  const deps = Object.assign({}, (pkg && pkg.dependencies) || {}, (pkg && pkg.devDependencies) || {});
  const hasDep = (n) => Object.prototype.hasOwnProperty.call(deps, n);
  const tc = toolchain();
  const g = gradleProject(root);

  const isCap = hasDep('@capacitor/core') || hasDep('@capacitor/cli') || hasDir(root, 'capacitor.config.ts') || exists(root, 'capacitor.config.json');
  const isElectron = hasDep('electron') || hasDep('electron-builder');
  const isPkg = hasDep('pkg') || hasDep('@yao-pkg/pkg') || hasDep('nexe');
  const isPy = exists(root, 'requirements.txt') || exists(root, 'pyproject.toml') || exists(root, 'setup.py') ||
    entries.some((d) => d.isFile() && d.name.endsWith('.py'));
  const android = !!g.dir;

  if (android) { out.kind = 'android'; out.signals.push(`Gradle 工程（${g.dir === '.' ? '根目录' : g.dir + '/'}${g.multi ? '，多模块 :app' : ''}）`); }
  else if (isCap) { out.kind = 'app'; out.signals.push('Capacitor 工程'); }
  else if (isElectron) { out.kind = 'desktop'; out.signals.push('Electron 工程'); }
  else if (isPy && !pkg) { out.kind = 'python'; out.signals.push('Python 工程'); }
  else if (pkg) { out.kind = 'node'; out.signals.push('Node 工程'); }

  if (isCap) out.signals.push('Capacitor 壳（打 APK 前要先 cap sync）');
  if (pkg && pkg.scripts) out.signals.push('package.json 脚本：' + Object.keys(pkg.scripts).join(', '));
  if (isPkg) out.signals.push('已装 pkg/nexe（可打 EXE）');
  if (exists(root, 'node_modules')) out.signals.push('node_modules 就绪');
  else if (pkg) out.notes.push('还没有 node_modules：先 npm install，否则构建会失败');

  // Android 这一路的"缺什么"，直接决定初学者能不能一次成功
  if (android) {
    out.signals.push(tc.javaHome ? 'JDK：' + tc.javaHome : 'JDK：缺');
    out.signals.push(tc.androidSdk ? 'SDK：' + tc.androidSdk : 'SDK：缺');
    if (tc.platforms.length) out.signals.push('platforms：' + tc.platforms.join('/'));
    if (!tc.javaHome) out.notes.push('没找到 JDK：Gradle 会直接报 "JAVA_HOME is not set"（装 JDK 17 或设 JAVA_HOME）');
    if (!tc.androidSdk) out.notes.push('没找到 Android SDK：装 SDK 或设 ANDROID_HOME / 在 local.properties 写 sdk.dir');
    const lp = path.join(path.resolve(root, g.dir), 'local.properties');
    if (!isFile(lp) && !tc.androidSdk) out.notes.push('缺 local.properties（里面写 sdk.dir=...），Gradle 找不到 SDK');
    if (!tc.adb) out.notes.push('没找到 adb：打出来的 APK 只能手动拷手机装（装 platform-tools 后可一键安装）');
  }
  if (isPy && !hasPyInstaller()) out.notes.push('没有检测到 PyInstaller：pip install pyinstaller 之后才能打 EXE');

  return Object.assign(out, {
    android, capacitor: isCap, electron: isElectron, python: isPy, node: !!pkg,
    gradle: g, javaHome: tc.javaHome, androidSdk: tc.androidSdk, adb: tc.adb,
  });
}

function hasPyInstaller() {
  const { execFileSync } = require('child_process');
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['pyinstaller'], { stdio: 'ignore' });
    return true;
  } catch (_) { /* 再试一次：有些环境只有 python -m PyInstaller */ }
  try {
    const out = execFileSync('python', ['-c', 'import PyInstaller;print(PyInstaller.__version__)'], { stdio: 'pipe' }).toString();
    return !!out.trim();
  } catch (_) { return false; }
}

/**
 * 找 Gradle 工程 & 决定任务名。
 *
 * 两种形态都要认：
 *   A. Capacitor 生成的原生壳：<root>/android/gradlew.bat        → cwd=android，任务 assembleDebug
 *   B. 独立 Android 工程（如 D:\tangyuan-mobile）：<root>/gradlew.bat → cwd=根，settings.gradle 含 include ':app'
 *      → 任务必须写 :app:assembleDebug，否则 Gradle 报 "Task 'assembleDebug' not found in root project"
 */
/** 取 `key { ... }` 里花括号配平的那一段（.gradle 和 .kts 都是花括号，够用） */
function blockAfter(text, key) {
  const i = text.indexOf(key);
  if (i < 0) return '';
  const open = text.indexOf('{', i);
  if (open < 0) return '';
  let depth = 0;
  for (let j = open; j < text.length; j += 1) {
    if (text[j] === '{') depth += 1;
    else if (text[j] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, j);
    }
  }
  return text.slice(open + 1);
}

/**
 * 从 app/build.gradle 认出所有 buildType（debug / release / diag / staging …）。
 *
 * 为什么必须认：诊断包往往不是 debug，也不是 release，而是自定义 buildType（本项目就是 diag）。
 * 只写死 debug/release 的工具，永远编不出"带诊断口的那一版"——闸门问完了却出不了包，等于白问。
 */
function buildTypesOf(root, dir) {
  const base = path.resolve(root, dir || '.');
  let text = '';
  for (const rel of ['app/build.gradle', 'app/build.gradle.kts']) {
    const p = path.join(base, rel);
    try {
      if (fs.existsSync(p)) { text = fs.readFileSync(p, 'utf8'); break; }
    } catch (_) {}
  }
  if (!text) return [];
  const body = blockAfter(text, 'buildTypes');
  if (!body) return [];
  const out = [];
  const skip = new Set(['initWith', 'signingConfig', 'matchingFallbacks', 'proguardFiles', 'manifestPlaceholders', 'buildConfigField']);
  const re = /^[ \t]{2,10}([A-Za-z_][A-Za-z0-9_]*)[ \t]*\{/gm;
  let m;
  while ((m = re.exec(body))) {
    const name = m[1];
    if (skip.has(name) || out.indexOf(name) >= 0) continue;
    out.push(name);
  }
  return out;
}

/**
 * 在项目根之下找 Gradle 工程（最多 down 层）。
 *
 * 为什么需要：本机的 AI 眼镜工程把 Android 工程放在 `源码工程\aiglasses-native`，
 * 项目根只有文档和 APK 归档。工具只认根目录的 gradlew 时，打开项目根就"什么都编不了"，
 * 用户被迫记住"要点进第二层文件夹"——这是工具该替人做的事。
 *
 * 判据用「gradlew + settings.gradle 同时存在」，比只看 gradlew 稳（避免认到示例壳）。
 * 跳过 node_modules/.git/build 等噪音目录，返回相对 root 的 posix 路径（如 源码工程/aiglasses-native）。
 */
function findNestedGradle(root, gw, down) {
  const skip = new Set(['node_modules', '.git', '.gradle', '.idea', 'build', 'dist', 'out', 'app', 'node', 'vendor']);
  const walk = (base, rel, depth) => {
    if (depth > down) return '';
    let ents = [];
    try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch (_) { return ''; }
    // 稳定顺序：先按名字排，避免两次请求挑到不同目录
    ents = ents.filter((d) => d.isDirectory() && !skip.has(d.name) && !d.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
    for (const d of ents) {
      const childRel = rel ? rel + '/' + d.name : d.name;
      const childAbs = path.join(base, d.name);
      if (isFile(path.join(childAbs, gw)) &&
        (isFile(path.join(childAbs, 'settings.gradle')) || isFile(path.join(childAbs, 'settings.gradle.kts')))) return childRel;
      const deeper = walk(childAbs, childRel, depth + 1);
      if (deeper) return deeper;
    }
    return '';
  };
  return walk(root, '', 1);
}

/** gradle 工程相对项目根的子路径前缀（含结尾 /）；工程就在根目录时为空串 */
function gradleSub(dir) {
  if (!dir || dir === '.') return '';
  return String(dir).replace(/\\/g, '/') + '/';
}

function gradleProject(root) {
  const win = process.platform === 'win32';
  const gw = win ? 'gradlew.bat' : 'gradlew';
  let dir = '';
  if (exists(root, 'android/' + gw)) dir = 'android';
  else if (exists(root, gw)) dir = '.';
  // 工程常被放在项目根的下一层（如 AIYANJING 项目的 源码工程\aiglasses-native）：
  // 只认根目录的话，用户打开项目根就编不了，还得自己猜"该打开哪一层"。
  // 这里向下找 2 层，认「有 settings.gradle + gradlew」的目录。
  if (!dir) dir = findNestedGradle(root, gw, 2);
  if (!dir) return { dir: '', multi: false, gw, tasks: { debug: 'assembleDebug', release: 'assembleRelease' } };

  const base = path.resolve(root, dir);
  let settings = '';
  for (const f of ['settings.gradle', 'settings.gradle.kts']) {
    const p = path.join(base, f);
    try { if (fs.existsSync(p)) settings += fs.readFileSync(p, 'utf8') + '\n'; } catch (_) {}
  }
  const multi = /include\b[^\n]*['"]:?app['"]/.test(settings);
  const prefix = multi ? ':app:' : '';
  return {
    dir, multi, gw,
    tasks: { debug: prefix + 'assembleDebug', release: prefix + 'assembleRelease' },
    buildTypes: buildTypesOf(root, dir),
    prefix,
  };
}

/** Android 能否开跑 + 缺什么（一句话给初学者） */
function androidReadiness(root, d) {
  if (!d.gradle || !d.gradle.dir) {
    return { ready: false, need: '没有 gradlew：Capacitor 工程先点「同步前端到 Android」或在命令行跑 npx cap add android' };
  }
  const tc = toolchain();
  if (!tc.javaHome) return { ready: false, need: '缺 JDK：装 JDK 17 或设 JAVA_HOME（Gradle 没 JDK 起不来）' };
  if (!tc.androidSdk) return { ready: false, need: '缺 Android SDK：装 SDK 或设 ANDROID_HOME（工程 local.properties 里也能写 sdk.dir）' };
  return { ready: true, need: '' };
}

/* ============================================================
 * 三、构建模板（命令写死，参数只来自白名单键）
 * ============================================================ */

/**
 * 打 EXE 的关键坑（实测踩过）：
 *   `npx pkg .` 不带 target 时，pkg@5.8.1 会默认猜 node22，然后直接报
 *   「No available node version satisfies 'node22'」以退出码 2 失败。
 *   所以这里必须显式给 --targets，并且按 engines.node 选工具：
 *     node ≤18 → pkg（原版，最后支持到 18）
 *     node ≥20 → @yao-pkg/pkg（社区维护版，有 20/22 的预编译二进制）
 */
function exeTarget(root) {
  const pkg = readJson(path.join(root, 'package.json')) || {};
  const eng = String((pkg.engines && pkg.engines.node) || '');
  const m = eng.match(/(\d+)/);
  let major = m ? Number(m[1]) : 18;
  if (![16, 18, 20, 22].includes(major)) major = major >= 20 ? 22 : 18;
  const tool = major >= 20 ? '@yao-pkg/pkg' : 'pkg';
  return { major, tool, target: `node${major}-${process.platform === 'win32' ? 'win' : 'linux'}-x64` };
}

function mainPy(root) {
  for (const f of ['main.py', 'app.py', 'run.py', 'gui.py']) if (exists(root, f)) return f;
  try {
    const py = fs.readdirSync(root).filter((f) => f.endsWith('.py'));
    return py[0] || 'main.py';
  } catch (_) { return 'main.py'; }
}

function presets(root) {
  const d = detect(root);
  const list = [];
  const g = d.gradle || { dir: '', gw: 'gradlew.bat', tasks: { debug: 'assembleDebug', release: 'assembleRelease' } };
  const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
  const rd = androidReadiness(root, d);

  list.push({
    id: 'apk-debug',
    name: '打 APK（调试包，能直接装手机）',
    kind: 'apk',
    out: gradleSub(g.dir) + 'app/build/outputs/apk/debug/*.apk',
    cwd: g.dir || 'android',
    cmd: [gradlew, g.tasks.debug, '--console=plain'],
    shell: process.platform === 'win32' ? 'cmd' : 'sh',
    ready: rd.ready,
    need: rd.need,
    minutes: '首次 5–15 分钟（下载 Gradle 依赖），之后 1–3 分钟',
  });
  list.push({
    id: 'apk-release',
    name: '打 APK（发布包，需签名）',
    kind: 'apk',
    out: gradleSub(g.dir) + 'app/build/outputs/apk/release/*.apk',
    cwd: g.dir || 'android',
    cmd: [gradlew, g.tasks.release, '--console=plain'],
    shell: process.platform === 'win32' ? 'cmd' : 'sh',
    ready: rd.ready,
    need: rd.ready ? '发布包通常要配签名（keystore），没配只能出未签名包，装不上手机' : rd.need,
    minutes: '5–15 分钟',
  });

  // 自定义 buildType（如 diag）：工程里另开了一版"只为真机调试存在"的包，
  // 工具不能只会编 debug/release，否则闸门问完了也出不了这一版。
  const extraTypes = (g.buildTypes || []).filter((t) => t !== 'debug' && t !== 'release');
  extraTypes.forEach((t) => {
    const cap = t.charAt(0).toUpperCase() + t.slice(1);
    const isDiag = /diag|staging|inspect/i.test(t);
    list.push({
      id: 'apk-' + t,
      name: '打 APK（' + t + ' 变体' + (isDiag ? '：带诊断口 / 日志环 / 监测，只给真机调试用' : '') + '）',
      kind: 'apk',
      out: gradleSub(g.dir) + 'app/build/outputs/apk/' + t + '/*.apk',
      cwd: g.dir || 'android',
      cmd: [gradlew, (g.prefix || '') + 'assemble' + cap, '--console=plain'],
      shell: process.platform === 'win32' ? 'cmd' : 'sh',
      ready: rd.ready,
      need: rd.ready ? '' : rd.need,
      minutes: '2–15 分钟（开 R8 更久）',
      diag: isDiag,
    });
  });
  list.push({
    id: 'cap-sync',
    name: '同步前端到 Android 工程（打 APK 前先跑这个）',
    kind: 'app',
    out: '',
    cwd: '.',
    cmd: ['npx', '--yes', 'cap', 'sync', 'android'],
    shell: 'direct',
    ready: d.capacitor,
    need: d.capacitor ? '' : '不是 Capacitor 工程（缺 @capacitor/core）',
    minutes: '10–60 秒',
  });
  list.push({
    id: 'exe-node',
    name: '打 EXE（Node 脚本 → 单文件 exe）',
    kind: 'exe',
    out: 'dist/*.exe',
    cwd: '.',
    cmd: ['npx', '--yes', exeTarget(root).tool, '.', '--targets', exeTarget(root).target, '--output', 'dist/app.exe'],
    shell: 'direct',
    ready: d.node,
    need: d.node ? '首次会用 npx 临时下载打包器（几十 MB）；企业内网无外网时会失败，可先 npm i -D pkg' : '需要 package.json（Node 工程）',
    minutes: '1–3 分钟',
  });
  list.push({
    id: 'exe-py',
    name: '打 EXE（Python 脚本 → 单文件 exe）',
    kind: 'exe',
    out: 'dist/*.exe',
    cwd: '.',
    cmd: ['python', '-m', 'PyInstaller', '--onefile', '--noconfirm', mainPy(root)],
    shell: 'direct',
    ready: d.python && hasPyInstaller(),
    need: d.python ? (hasPyInstaller() ? '' : '缺 PyInstaller：pip install pyinstaller') : '需要 .py 入口文件',
    minutes: '1–5 分钟',
  });
  list.push({
    id: 'electron-build',
    name: '打桌面安装包（Electron → exe/安装器）',
    kind: 'desktop',
    out: 'dist/**/*.exe',
    cwd: '.',
    cmd: ['npx', '--yes', 'electron-builder', '--win'],
    shell: 'direct',
    ready: d.electron && d.node,
    need: d.electron ? '首次会下载 Electron 二进制（网络慢会很久）' : '不是 Electron 工程',
    minutes: '3–20 分钟',
  });
  return { detected: d, presets: list };
}

/* ============================================================
 * 四、产物扫描
 * ============================================================ */

/** 扫产物：只在项目根内、只看已知输出位置（两种 Gradle 布局都覆盖） */
function artifacts(root) {
  if (!root) return [];
  // Gradle 工程可能不在项目根（如 源码工程\aiglasses-native）：产物路径要带同一条前缀，
  // 否则"编译成功"却扫不到 APK，一键装机拿不到包。
  const sub = gradleSub(gradleProject(root).dir);
  const globs = [
    [sub + 'app/build/outputs/apk', /\.apk$/i],            // 独立 Android 工程（tangyuan-mobile 这种）
    [sub + 'app/build/outputs/bundle', /\.aab$/i],
    [sub + 'android/app/build/outputs/apk', /\.apk$/i],     // Capacitor 生成的壳
    [sub + 'android/app/build/outputs/bundle', /\.aab$/i],
    [sub + 'app/build/outputs/flutter-apk', /\.apk$/i],     // Flutter 顺手也认
    ['dist', /\.(exe|msi|dmg|AppImage|apk|zip)$/i],
    ['build', /\.(exe|msi)$/i],
    ['release', /\.(exe|apk)$/i],
  ];
  const seen = new Set();
  const out = [];
  for (const [rel, re] of globs) {
    const dir = path.join(root, rel);
    walk(dir, 0, (p, st) => {
      if (!re.test(p)) return;
      const rel2 = path.relative(root, p).replace(/\\/g, '/');
      if (seen.has(rel2)) return;
      seen.add(rel2);
      out.push({ path: rel2, bytes: st.size, at: st.mtimeMs });
    });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 40);
}

function walk(dir, depth, hit) {
  if (depth > 6) return;
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const d of list) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { if (!/node_modules|\.git/.test(d.name)) walk(p, depth + 1, hit); }
    else { try { hit(p, fs.statSync(p)); } catch (_) {} }
  }
}

/** 最近打出来的 APK（给「装到手机」当默认值） */
function latestApk(root) {
  const list = artifacts(root).filter((a) => /\.apk$/i.test(a.path));
  return list.length ? list[0] : null;
}

/* ============================================================
 * 五、装到手机（adb）
 * ============================================================ */

function runAdb(adb, args, timeout) {
  return new Promise((resolve) => {
    execFile(adb, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code == null ? 1 : err.code) : 0, out: String(stdout || ''), err: String(stderr || ''), message: err ? err.message : '' });
    });
  });
}

/** 已连接的设备（adb devices 只列 state=device 的，offline/unauthorized 单独报） */
async function devices() {
  const tc = toolchain();
  if (!tc.adb) return { ok: false, code: 'NO_ADB', error: '没找到 adb：装 Android SDK platform-tools（或设 ANDROID_HOME）', devices: [] };
  const r = await runAdb(tc.adb, ['devices'], 20000);
  if (r.code !== 0) return { ok: false, code: 'ADB_FAIL', error: (r.err || r.message || 'adb devices 失败').trim(), devices: [] };
  const rows = r.out.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean);
  const list = rows.map((l) => {
    const [serial, state] = l.split(/\s+/);
    return { serial, state };
  });
  const ready = list.filter((d) => d.state === 'device');
  const blocked = list.filter((d) => d.state !== 'device');
  return {
    ok: true, devices: list, ready: ready.length,
    hint: ready.length ? '' : (blocked.length
      ? '手机显示未授权：在手机上点「允许 USB 调试」再刷新'
      : '没检测到手机：开开发者模式 + USB 调试，用数据线连上（不是充电线）'),
  };
}

/**
 * 把 APK 装到手机。只接受项目根内的 .apk（防止被当成任意文件外发）。
 */
async function installToDevice(root, apkRel) {
  if (!root) return { ok: false, code: 'NO_ROOT', error: '未打开项目' };
  const rootAbs = path.resolve(root);
  let apkAbs;
  if (apkRel) {
    apkAbs = path.resolve(rootAbs, apkRel);
    if (!apkAbs.startsWith(rootAbs)) return { ok: false, code: 'OUT_OF_ROOT', error: 'APK 路径越界（只允许项目内的文件）' };
  } else {
    const a = latestApk(rootAbs);
    if (!a) return { ok: false, code: 'NO_APK', error: '还没打过 APK：先点「开始构建」，出包后再装' };
    apkAbs = path.join(rootAbs, a.path);
  }
  if (!/\.apk$/i.test(apkAbs)) return { ok: false, code: 'NOT_APK', error: '只能装 .apk 文件' };
  if (!isFile(apkAbs)) return { ok: false, code: 'NO_FILE', error: '找不到这个 APK：' + path.relative(rootAbs, apkAbs) };

  const tc = toolchain();
  if (!tc.adb) return { ok: false, code: 'NO_ADB', error: '没找到 adb：装 Android SDK platform-tools（或设 ANDROID_HOME）' };
  const dv = await devices();
  if (!dv.ok) return dv;
  if (!dv.ready) return { ok: false, code: 'NO_DEVICE', error: dv.hint || '没有可用的手机', devices: dv.devices };

  const serial = dv.devices.find((d) => d.state === 'device').serial;
  const r = await runAdb(tc.adb, ['-s', serial, 'install', '-r', apkAbs], ADB_TIMEOUT);
  const text = (r.out + '\n' + r.err).trim();
  const ok = r.code === 0 && /Success/i.test(text);
  return {
    ok,
    code: ok ? 'OK' : 'INSTALL_FAIL',
    apk: path.relative(rootAbs, apkAbs).replace(/\\/g, '/'),
    serial,
    output: text.slice(-2000),
    error: ok ? '' : (text.split(/\r?\n/).filter(Boolean).slice(-3).join(' / ') || 'adb install 失败'),
  };
}

/* ============================================================
 * 六、构建器
 * ============================================================ */

/* ============================================================
 * 五之半、失败归因：把 Gradle 的天书翻成一句人话 + 两条怎么办
 * ============================================================ */

/**
 * 为什么要有这个：初学者打完包失败，屏幕上会是 60 行 C/C++ 报错或
 * "Task 'assembleDebug' not found in root project"，他不知道该改哪。
 * 这里只做一件事：从日志里认出**已知的失败模式**，给一句结论 + 具体动作。
 * 认不出来就老实说"没认出来"，并把最后一行错误原样贴出来——绝不编原因。
 */
function diagnose(lines, code) {
  const text = (lines || []).map((l) => l.text || '').join('\n');
  const lastErr = (lines || []).filter((l) => l.level === 'err').map((l) => l.text).slice(-1)[0] || '';
  if (code === 0) return { ok: true, summary: '构建成功', hints: [], where: '' };

  const pick = (re) => { const m = text.match(re); return m ? m[0] : ''; };

  /*
   * 判序原则（踩过坑才写的）：
   *   1. 先认「有 文件:行号 的具体代码错」——编译器自己指了位置，这是最硬的证据。
   *   2. 再认环境类，且环境类**只能用严格短语**。
   *      早先这里写了裸 `ANDROID_HOME`，结果把本工具自己打印的
   *      「环境：JAVA_HOME=... ANDROID_HOME=C:\Android\sdk」也匹配上了，
   *      一次 C/C++ 编译失败被误判成「找不到 SDK」。诊断日志绝不能拿自家人开刀。
   */
  const cpp = text.match(/([\w:/\\.-]+\.(?:cpp|cc|cxx|c|h|hpp)):(\d+):(\d+):\s*(?:fatal )?error:\s*([^\n]+)/i);
  if (cpp) {
    return {
      ok: false, kind: 'CPP', where: `${cpp[1]}:${cpp[2]}`,
      summary: `C/C++ 源码编译不过：报错在 ${path.basename(cpp[1])} 第 ${cpp[2]} 行`,
      hints: [
        `报错原文：${cpp[4].trim()}`,
        '这类错常见于「源码和依赖库版本对不上」（比如用到库里已删除的函数）——不是打包工具的问题，要改代码或对齐库版本',
      ],
    };
  }
  const codeErr = text.match(/([\w:/\\.-]+\.(?:kt|java)):(\d+):(\d+):\s*error:\s*([^\n]+)/i);
  if (codeErr) {
    return {
      ok: false, kind: 'CODE', where: `${codeErr[1]}:${codeErr[2]}`,
      summary: `代码编译不过：报错在 ${path.basename(codeErr[1])} 第 ${codeErr[2]} 行`,
      hints: [`报错原文：${codeErr[4].trim()}`, '点开这个文件到那一行改掉，再点「开始构建」'],
    };
  }

  if (/JAVA_HOME is not set|no 'java' command could be found|Unable to locate a Java Runtime/i.test(text)) {
    return {
      ok: false, kind: 'NO_JDK', where: '',
      summary: '缺 JDK：Gradle 找不到 Java，还没开始编译就停了',
      hints: ['装 JDK 17（或任意 JDK 17+），装完把 JAVA_HOME 指向它', '本工具会自动找 C:\\tools\\jdk-17；放在别处的话设环境变量 JAVA_HOME 后再试'],
    };
  }
  if (/SDK location not found|No SDK location found|sdk\.dir[^\n]*(?:not set|undefined|missing)/i.test(text)) {
    return {
      ok: false, kind: 'NO_SDK', where: '',
      summary: '找不到 Android SDK：Gradle 不知道装在哪',
      hints: ['在工程根目录的 local.properties 里加一行 sdk.dir=C:/Android/sdk（斜杠别反）', '或者设环境变量 ANDROID_HOME 指向 SDK 目录'],
    };
  }
  if (/Android SDK is not accepted|licenses? not accepted|install the missing components|accept the license/i.test(text)) {
    return {
      ok: false, kind: 'SDK_LICENSE', where: '',
      summary: 'SDK 许可或缺组件没同意：Gradle 拒绝用这个 SDK',
      hints: ['命令行跑 sdkmanager --licenses，一路输 y', '或打开 Android Studio 的 SDK Manager 点一次同意'],
    };
  }
  if (/Task '([^']+)' not found/i.test(text)) {
    return {
      ok: false, kind: 'BAD_TASK', where: pick(/Task '[^']+' not found[^\n]*/),
      summary: '任务名不对：这个工程是分模块的，得指明是哪个模块',
      hints: ['多模块工程要用 :app:assembleDebug（本工具已自动识别，重开项目再检测一次）', '如果模块不叫 app，在 settings.gradle 里看 include 的名字'],
    };
  }
  if (/Could not resolve all|Could not download|Could not GET|Connection timed out|Read timed out|UnknownHostException|Network is unreachable/i.test(text)) {
    return {
      ok: false, kind: 'NETWORK', where: pick(/Could not (?:resolve all|download|GET)[^\n]*/),
      summary: '依赖没拉下来：网络或镜像不通（不是代码的问题）',
      hints: ['确认能上外网，或给 Gradle 配国内镜像（阿里云 maven）', '依赖已经缓存过的工程，可以加 --offline 再试一次'],
    };
  }
  if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(text)) {
    return {
      ok: false, kind: 'INSTALL_CONFLICT', where: '',
      summary: '手机上已装了签名不同的同名应用',
      hints: ['先把手机上旧的那个卸掉，再点「装到手机」', '或者提高 versionCode 后重新打包'],
    };
  }
  return {
    ok: false, kind: 'UNKNOWN', where: '',
    summary: `构建失败（退出码 ${code}），没认出是哪一类问题`,
    hints: [lastErr ? '最后一行错误：' + lastErr.slice(0, 300) : '往上翻日志找第一处 error', '把这段日志发给懂行的人看，或先点「体检」排查环境'],
  };
}

/** 构建器：一次只跑一个，日志环形保存，可随时看进度 */
class Compiler {
  constructor() { this.cur = null; this.logs = []; this.seq = 0; }

  status() {
    return {
      running: !!this.cur,
      job: this.cur ? { id: this.cur.id, name: this.cur.name, startedAt: this.cur.startedAt, seq: this.seq, cwd: this.cur.cwd } : null,
      tail: this.logs.slice(-40),
      diagnosis: this.diagnosis || null,
    };
  }

  logsSince(since) {
    return { seq: this.seq, lines: this.logs.filter((l) => l.seq > (Number(since) || 0)), status: this.status() };
  }

  stop() {
    if (!this.cur) return { ok: true, message: '没有在跑的构建' };
    const pid = this.cur.child.pid;
    // Windows 上 gradlew/npx 都会开子进程，只杀父进程会留一堆 Java/Node 在后台烧 CPU
    try {
      if (process.platform === 'win32' && pid) {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        this.cur.child.kill('SIGTERM');
      }
    } catch (_) {}
    return { ok: true };
  }

  /** 跑一个预设：只接受 presets() 里存在的 id，命令来自模板而非用户输入 */
  run(root, id, emit) {
    const box = presets(root);
    const p = box.presets.find((x) => x.id === id);
    if (!p) return { ok: false, code: 'NO_PRESET', error: '没有这个构建预设：' + id };
    if (!p.ready) return { ok: false, code: 'NOT_READY', error: p.need || '环境不满足', preset: p };
    if (this.cur) return { ok: false, code: 'BUSY', error: '已有构建在跑：' + this.cur.name };

    const cwd = path.resolve(root, p.cwd);
    if (!cwd.startsWith(path.resolve(root))) return { ok: false, code: 'OUT_OF_ROOT', error: '工作目录越界' };
    if (!fs.existsSync(cwd)) return { ok: false, code: 'NO_CWD', error: '工作目录不存在：' + p.cwd };

    let file; let args;
    if (p.shell === 'cmd') { file = 'cmd.exe'; args = ['/d', '/s', '/c', p.cmd.join(' ')]; }
    else if (p.shell === 'sh') { file = p.cmd[0]; args = p.cmd.slice(1); }
    else { file = p.cmd[0]; args = p.cmd.slice(1); }
    const useShell = p.shell === 'direct' && process.platform === 'win32';

    this.logs = [];
    this.seq = 0;
    this.diagnosis = null;
    const push = (text, level) => {
      this.seq += 1;
      const line = { seq: this.seq, at: new Date().toISOString(), text: String(text).slice(0, 4000), level: level || 'out' };
      this.logs.push(line);
      if (this.logs.length > MAX_LOG) this.logs.splice(0, this.logs.length - MAX_LOG);
      if (emit) emit('compile:log', line);
    };
    const env = spawnEnv();
    push(`$ ${p.cmd.join(' ')}   （工作目录 ${p.cwd}）`, 'cmd');
    if (/gradlew/.test(p.cmd[0])) {
      // 把"我们替你补了什么"打出来，出问题时一眼能看明白
      push(`环境：JAVA_HOME=${env.JAVA_HOME || '(缺)'} · ANDROID_HOME=${env.ANDROID_HOME || '(缺)'}`, 'cmd');
    }

    let child;
    try {
      child = spawn(file, args, {
        cwd, shell: useShell, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],   // 不给 stdin：npx 之类会弹 y/n，卡住就再也回不来
        env,
      });
    } catch (e) {
      return { ok: false, code: 'SPAWN', error: '启动失败：' + e.message };
    }
    this.cur = { id, name: p.name, cwd: p.cwd, child, startedAt: Date.now() };
    if (emit) emit('compile:start', { id, name: p.name });

    const timer = setTimeout(() => { push(`超过 ${HARD_TIMEOUT / 60000} 分钟，已终止`, 'err'); try { child.kill(); } catch (_) {} }, HARD_TIMEOUT);

    const onData = (buf) => String(buf).split(/\r?\n/).forEach((t) => { if (t.trim()) push(t); });
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => push('进程错误：' + e.message, 'err'));
    child.on('close', (code) => {
      clearTimeout(timer);
      const arts = artifacts(root);
      push(`构建结束，退出码 ${code}`, code === 0 ? 'ok' : 'err');
      this.diagnosis = diagnose(this.logs, code);
      if (code === 0 && arts.length) push(`产物：${arts[0].path}（${Math.round(arts[0].bytes / 1024)}KB）`, 'ok');
      if (code !== 0) push(`结论：${this.diagnosis.summary}`, 'err');
      this.cur = null;
      if (emit) emit('compile:done', { id, code, artifacts: arts.slice(0, 10), diagnosis: this.diagnosis });
    });
    return { ok: true, id, name: p.name, follow: '/api/compile/log?since=0' };
  }
}

/* ============================================================
 * 七、路由
 * ============================================================ */

function registerCompile(router, ctx) {
  const { send } = require('../http');
  const compiler = new Compiler();
  ctx.compiler = compiler;
  const root = () => (ctx.session && ctx.session.root) || '';

  router.get('/api/compile/presets', async ({ res }) => {
    const r = root();
    if (!r) return send(res, 400, { error: '未打开项目' });
    const box = presets(r);
    const tc = toolchain();
    send(res, 200, Object.assign({ ok: true }, box, {
      status: compiler.status(),
      artifacts: artifacts(r),
      toolchain: { javaHome: tc.javaHome, javaVersion: tc.javaVersion, androidSdk: tc.androidSdk, adb: !!tc.adb, platforms: tc.platforms, buildTools: tc.buildTools, notes: tc.notes },
      latestApk: latestApk(r),
    }));
  });

  router.post('/api/compile/run', async ({ res, body }) => {
    const r = root();
    if (!r) return send(res, 400, { error: '未打开项目' });
    // 真机包闸门：编译前必须先确认包内要带哪些监控端口 / 诊断日志 / 端口 API
    const g = gate.guard(body);
    if (!g.ok) return send(res, 428, g);
    const id = (body && body.id) || '';
    const out = compiler.run(r, id, ctx.broadcast);
    if (g.soft) out.gateWarn = g.warn;
    send(res, out.ok ? 200 : 400, out);
  });

  router.get('/api/compile/log', async ({ res, query }) => {
    send(res, 200, compiler.logsSince(query && query.since));
  });

  router.post('/api/compile/stop', async ({ res }) => {
    send(res, 200, compiler.stop());
  });

  router.get('/api/compile/artifacts', async ({ res }) => {
    const r = root();
    send(res, 200, { ok: true, artifacts: artifacts(r), latestApk: latestApk(r) });
  });

  // 装到手机：打出来还得能装上去，否则"编译成功"对初学者等于没成功
  router.get('/api/compile/devices', async ({ res }) => {
    send(res, 200, await devices());
  });

  router.post('/api/compile/install', async ({ res, body }) => {
    const r = root();
    if (!r) return send(res, 400, { error: '未打开项目' });
    // 推送前同样过闸门：装上真机的那个包，必须是"人知道里面有什么"的包
    const g = gate.guard(body);
    if (!g.ok) return send(res, 428, g);
    const out = await installToDevice(r, body && body.path);
    if (g.soft) out.gateWarn = g.warn;
    send(res, out.ok ? 200 : 400, out);
  });
}

module.exports = {
  registerCompile, Compiler, presets, detect, artifacts,
  toolchain, spawnEnv, gradleProject, devices, installToDevice, latestApk, diagnose,
};
