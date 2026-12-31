'use strict';
/**
 * sign.js — 签名与上架准备（Android keystore / Windows Authenticode）
 *
 * 为什么单独立一块：
 *   "能打出 APK" 和 "能上架" 是两件事。debug 包能装但上不了架；
 *   商店要的是 release 签名、v2/v3 方案、对齐、可验证的证书指纹。
 *   初学者最常死在这里：不知道要 keystore、不知道口令丢了就再也盖不了同一个应用、
 *   不知道 debug 签名不能上架。
 *
 * 本模块只做四件事，且每件都能单独验证：
 *   1. env()      —— 本机到底有哪些签名工具（keytool / apksigner / zipalign / signtool）
 *   2. keystore() —— 生成密钥库（默认放数据目录，口令只回显一次）
 *   3. inspect()  —— 看一个 APK/EXE 现在到底有没有签名、什么方案、什么指纹
 *   4. sign()     —— 用 apksigner / signtool 真签（输出新文件，绝不覆盖原产物）
 *
 * 安全铁律：
 *   · 口令不写日志、不进项目目录、不出现在返回体的日志字段里
 *   · 一律 spawn(cmd, args[]) 传参，不拼命令行字符串（避免引号与注入问题）
 *   · 签名产物写到原文件旁边的新文件（*.signed.apk），原件不动
 */
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const paths = require('../paths');
const compile = require('./compile');
const { send } = require('../http');

/* ---------------- 基础工具 ---------------- */

const isWin = process.platform === 'win32';
const exeName = (n) => (isWin ? n + '.exe' : n);

function isFile(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } }

/**
 * 一个通用的"跑命令"封装：带超时、带输出上限、带 env 注入（复刻 compile 的做法）。
 *
 * 坑（第一性原理）：Node 20+ 出于安全修复（CVE-2024-27980）不再允许直接 spawn 一个 .bat/.cmd，
 * 会得到 spawn EINVAL。而 Android SDK 的 apksigner 正是 .bat。所以这里必须经 cmd.exe 转发，
 * 且参数要按 cmd 的规则逐个加引号——否则会出现"命令失败，但看起来像文件没签名"的静默误判。
 */
function buildInvocation(cmd, args) {
  if (isWin && /\.(bat|cmd)$/i.test(cmd)) {
    const q = (a) => {
      const s = String(a);
      return /[\s"&|<>^()]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', [q(cmd)].concat(args.map(q)).join(' ')],
    };
  }
  return { cmd, args };
}

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let out = '', err = '';
    let p;
    const inv = buildInvocation(cmd, args);
    try {
      p = spawn(inv.cmd, inv.args, {
        cwd: opts.cwd || process.cwd(),
        env: compile.spawnEnv(opts.env),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return resolve({ code: -1, out: '', err: String(e && e.message) });
    }
    const timer = setTimeout(() => {
      try { p.kill(); } catch (_) {}
      finish({ code: -1, out, err: err + `\n[超时 ${opts.timeout || 60000}ms]` });
    }, opts.timeout || 60000);
    p.stdout.on('data', (d) => { out += d; if (out.length > 300000) out = out.slice(-150000); });
    p.stderr.on('data', (d) => { err += d; if (err.length > 300000) err = err.slice(-150000); });
    p.on('error', (e) => finish({ code: -1, out, err: err + String(e && e.message) }));
    p.on('close', (code) => finish({ code, out, err }));
  });
}

/**
 * 跑 apksigner：优先用 `java -jar lib/apksigner.jar`（参数数组直传，不经 shell，最干净）；
 * 找不到 jar 才回退到 .bat（runCmd 里会经 cmd.exe 转发）。
 */
function apkSignerRun(e, args, timeout) {
  const jar = e.android.apksignerJar;
  const java = e.java.exe;
  if (jar && java) return runCmd(java, ['-jar', jar].concat(args), { timeout: timeout || 180000, env: UTF8_JAVA_ENV });
  return runCmd(e.android.apksigner, args, { timeout: timeout || 180000 });
}

/** 把可能含口令的文本洗掉，保证口令不出现在任何返回体里 */
function scrub(text, secrets) {
  let t = String(text || '');
  for (const s of secrets) if (s && s.length >= 4) t = t.split(s).join('***');
  return t;
}

/* ---------------- 1. 环境探测 ---------------- */

function env() {
  const tc = compile.toolchain();
  const out = {
    ok: true,
    java: { home: tc.javaHome, version: tc.javaVersion, keytool: '', jarsigner: '', exe: '' },
    android: { sdk: tc.androidSdk, buildTools: tc.buildTools || [], apksigner: '', apksignerJar: '', zipalign: '', aapt2: '' },
    windows: { signtool: '', makeappx: '' },
    keysDir: keysDir(),
    notes: [],
  };

  if (tc.javaHome) {
    for (const [k, f] of [['keytool', 'keytool'], ['jarsigner', 'jarsigner'], ['exe', 'java']]) {
      const p = path.join(tc.javaHome, 'bin', exeName(f));
      if (isFile(p)) out.java[k] = p;
    }
  }
  if (!out.java.keytool) out.notes.push('没找到 keytool：装 JDK 17 并设 JAVA_HOME，才能生成密钥库');

  // build-tools 取版本号最大的那个（34.0.0 > 33.0.1）
  const btRoot = tc.androidSdk ? path.join(tc.androidSdk, 'build-tools') : '';
  const btSort = (out.android.buildTools || []).slice().sort((a, b) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pb[i] || 0) - (pa[i] || 0);
      if (d) return d;
    }
    return 0;
  });
  if (btRoot && btSort.length) {
    const dir = path.join(btRoot, btSort[0]);
    const apkSigner = path.join(dir, isWin ? 'apksigner.bat' : 'apksigner');
    const zipAlign = path.join(dir, exeName('zipalign'));
    const aapt2 = path.join(dir, exeName('aapt2'));
    if (isFile(apkSigner)) out.android.apksigner = apkSigner;
    const apkSignerJar = path.join(dir, 'lib', 'apksigner.jar');
    if (isFile(apkSignerJar)) out.android.apksignerJar = apkSignerJar;
    if (isFile(zipAlign)) out.android.zipalign = zipAlign;
    if (isFile(aapt2)) out.android.aapt2 = aapt2;
  }
  if (!out.android.apksigner) out.notes.push('没找到 apksigner：装 Android SDK build-tools（sdkmanager "build-tools;34.0.0"）');

  // Windows SDK 的 signtool：Program Files (x86)\Windows Kits\10\bin\<ver>\x64\signtool.exe
  if (isWin) {
    const kits = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
    if (isDir(kits)) {
      const vers = fs.readdirSync(kits).filter((d) => /^\d+\./.test(d)).sort().reverse();
      for (const v of vers) {
        for (const arch of ['x64', 'x86', 'arm64']) {
          const p = path.join(kits, v, arch, 'signtool.exe');
          if (!out.windows.signtool && isFile(p)) out.windows.signtool = p;
          const m = path.join(kits, v, arch, 'makeappx.exe');
          if (!out.windows.makeappx && isFile(m)) out.windows.makeappx = m;
        }
        if (out.windows.signtool) break;
      }
    }
    if (!out.windows.signtool) out.notes.push('没找到 signtool：装 Windows SDK（或只做 Android 上架，不用管它）');
  }

  out.ready = {
    androidSign: !!(out.java.keytool && out.android.apksigner),
    androidGenKey: !!out.java.keytool,
    windowsSign: !!out.windows.signtool,
  };
  return out;
}

/* ---------------- 密钥库目录与口令 ---------------- */

function keysDir() {
  // 注意：keytool 不会自建父目录，目录不存在会抛异常（输出还是 GBK 乱码，很难看出来）
  return paths.ensureDir(path.join(paths.ensureDir(paths.dataDir()), 'keys'));
}

/** keytool / java 在非 UTF-8 控制台上会把中文报错打成乱码，强制 UTF-8 输出 */
const UTF8_JAVA_ENV = { JAVA_TOOL_OPTIONS: '-Dfile.encoding=UTF-8' };

function randomPassword(len = 24) {
  // 去掉容易看错的字符，避免用户手抄错
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const buf = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += abc[buf[i] % abc.length];
  return s;
}

/** 口令落盘在数据目录（不在项目里），并在文件里写清这是干什么的 */
async function saveSecret(name, secret) {
  const dir = paths.ensureDir(keysDir());
  const file = path.join(dir, name + '.口令.txt');
  const body = [
    `密钥库：${name}`,
    `口令：${secret}`,
    '',
    '这是本机生成的签名口令，丢了就再也无法给同一个应用签出可覆盖安装的新版本。',
    '请立刻复制一份到你的密码管理器/离线记录，然后删掉这个文件。',
    `生成时间：${new Date().toISOString()}`,
  ].join('\n');
  await fsp.writeFile(file, body, 'utf8');
  return file;
}

/* ---------------- 2. 生成密钥库 ---------------- */

/**
 * 生成 Android 上架用的 keystore（PKCS12）。
 * @param {object} o { name, alias, dname, password, validityDays, keySize }
 */
async function makeKeystore(o = {}) {
  const e = env();
  if (!e.java.keytool) return { ok: false, code: 'NO_KEYTOOL', error: '没找到 keytool（需要 JDK）' };

  const name = String(o.name || 'release').replace(/[^\w.-]/g, '_');
  const alias = String(o.alias || name).replace(/[^\w.-]/g, '_');
  const ksPath = path.join(keysDir(), name + '.keystore');
  if (isFile(ksPath) && !o.overwrite) {
    return { ok: false, code: 'EXISTS', error: `已存在同名密钥库：${ksPath}（换一个名字，或确认覆盖）`, path: ksPath };
  }
  const password = String(o.password || '').trim() || randomPassword();
  const generated = !String(o.password || '').trim();
  const dname = String(o.dname || '').trim() || 'CN=CodeVision User, OU=Dev, O=CodeVision, L=Guangzhou, ST=Guangdong, C=CN';
  const validity = Number(o.validityDays || 10000); // ≈27 年：商店要求密钥有效期长于应用生命周期
  const keySize = Number(o.keySize || 4096);

  const args = [
    '-J-Duser.language=en', '-J-Duser.country=US',
    '-genkeypair', '-v',
    '-keystore', ksPath,
    '-alias', alias,
    '-keyalg', 'RSA',
    '-keysize', String(keySize),
    '-validity', String(validity),
    '-storetype', 'PKCS12',
    '-storepass', password,
    '-keypass', password,
    '-dname', dname,
  ];
  const r = await runCmd(e.java.keytool, args, { timeout: 120000, env: UTF8_JAVA_ENV });
  const cleanOut = scrub(r.out + r.err, [password]);
  if (r.code !== 0 || !isFile(ksPath)) {
    return { ok: false, code: 'KEYTOOL_FAIL', error: '生成密钥库失败', output: cleanOut.slice(-2000) };
  }

  // 立刻读回证书指纹，让用户能马上核对
  const cert = await readCert(e, ksPath, alias, password);
  let secretFile = '';
  if (generated) secretFile = await saveSecret(name, password);

  return {
    ok: true,
    path: ksPath,
    alias,
    storeType: 'PKCS12',
    keySize,
    validityDays: validity,
    passwordGenerated: generated,
    // 只有本次随机生成时才回显一次；用户自定的口令不回显（他自己知道）
    password: generated ? password : undefined,
    secretFile,
    cert,
    next: [
      '把 .keystore 和口令放进密码管理器，并另存一份离线备份',
      '在 app/build.gradle 的 signingConfigs 里引用它（或用本工具的「写 Gradle 签名配置」）',
      '用 release 预设重新打包，再用「检查签名」确认 v2/v3 都在',
    ],
  };
}

/** 读证书指纹（keytool -list -v 的输出里挑 SHA1/SHA256）
 *  坑：keytool 按系统 locale 出中文标签（"所有者:"），英文正则会全抓空。
 *  根治是把 JVM locale 锁成英文（-J 直接传给 JVM），正则再留中文兜底。 */
async function readCert(e, ksPath, alias, password) {
  const r = await runCmd(e.java.keytool, [
    '-J-Duser.language=en', '-J-Duser.country=US',
    '-list', '-v', '-keystore', ksPath, '-alias', alias, '-storepass', password,
  ], { timeout: 60000, env: UTF8_JAVA_ENV });
  const text = scrub(r.out + r.err, [password]);
  const grab = (label) => {
    const m = text.match(new RegExp(label + '\\s*:\\s*([0-9A-F:]{20,})', 'i'));
    return m ? m[1].trim() : '';
  };
  const pick = (en, zh) => {
    const m = text.match(new RegExp('(?:' + en + '|' + zh + ')\\s*:\\s*(.+)', 'i'));
    return m ? m[1].trim() : '';
  };
  return {
    sha1: grab('SHA1'),
    sha256: grab('SHA256'),
    owner: pick('Owner', '所有者'),
    validFrom: pick('Valid from', '有效期'),
    algorithm: pick('Signature algorithm name', '签名算法名称'),
  };
}

/* ---------------- 3. 检查已有签名 ---------------- */

async function inspectApk(apkPath) {
  const e = env();
  if (!e.android.apksigner && !e.android.apksignerJar) return { ok: false, code: 'NO_APKSIGNER', error: '没找到 apksigner（装 Android SDK build-tools）' };
  if (!isFile(apkPath)) return { ok: false, code: 'NO_FILE', error: '文件不存在：' + apkPath };
  const r = await apkSignerRun(e, ['verify', '--verbose', '--print-certs', apkPath], 180000);
  const text = r.out + r.err;
  // 匹配形如 "Verified using v2 scheme (APK Signature Scheme v2): true"
  // 注意必须带上 scheme 词，否则 \( 前位置对不上，会静默全判 false（踩过）
  const scheme = (name) => new RegExp('Verified using ' + name + ' scheme \\([^)]*\\):\\s*true', 'i').test(text);
  const v1 = scheme('v1'), v2 = scheme('v2'), v3 = scheme('v3');
  const certs = [...text.matchAll(/Signer #\d+ certificate (?:DN|SHA-256 digest):\s*(.+)/gi)].map((m) => m[1].trim());
  const sha256 = (text.match(/certificate SHA-256 digest:\s*([0-9a-f:]+)/i) || [])[1] || '';
  const debug = /CN=Android Debug/i.test(text);
  const aligned = e.android.zipalign ? await checkAligned(e.android.zipalign, apkPath) : null;

  const problems = [];
  if (r.code !== 0) problems.push('这个包没有有效签名（或签名已损坏）：商店会直接拒收');
  if (r.code === 0 && debug) problems.push('这是 debug 签名，只能自己装，不能上架');
  if (r.code === 0 && !v2 && !v3) problems.push('只有 v1 签名：Android 11+ 会警告，商店通常要求 v2 或 v3');
  if (aligned === false) problems.push('没有 4 字节对齐：上架前要跑 zipalign -c 4 确认');

  return {
    ok: true,
    path: apkPath,
    sizeBytes: (() => { try { return fs.statSync(apkPath).size; } catch (_) { return 0; } })(),
    signed: r.code === 0,
    schemes: { v1, v2, v3 },
    debugSigned: debug,
    certs: certs.slice(0, 3),
    sha256,
    aligned,
    problems,
    raw: text.slice(0, 4000),
  };
}

async function checkAligned(zipalign, apkPath) {
  const r = await runCmd(zipalign, ['-c', '-v', '4', apkPath], { timeout: 60000 });
  return r.code === 0;
}

async function inspectExe(exePath) {
  const e = env();
  if (!isFile(exePath)) return { ok: false, code: 'NO_FILE', error: '文件不存在：' + exePath };
  if (!e.windows.signtool) return { ok: false, code: 'NO_SIGNTOOL', error: '没找到 signtool（装 Windows SDK）' };
  const r = await runCmd(e.windows.signtool, ['verify', '/pa', '/v', exePath], { timeout: 60000 });
  const text = r.out + r.err;
  return {
    ok: true,
    path: exePath,
    signed: r.code === 0,
    problems: r.code === 0
      ? []
      : ['没有 Authenticode 签名：Windows 会弹 SmartScreen「未知发布者」，Microsoft Store 也不收'],
    raw: text.slice(0, 3000),
  };
}

/* ---------------- 4. 真签名 ---------------- */

async function signApk(o = {}) {
  const e = env();
  if (!e.android.apksigner && !e.android.apksignerJar) return { ok: false, code: 'NO_APKSIGNER', error: '没找到 apksigner' };
  const apk = String(o.apk || '');
  if (!isFile(apk)) return { ok: false, code: 'NO_FILE', error: 'APK 不存在：' + apk };
  const ks = String(o.keystore || '');
  if (!isFile(ks)) return { ok: false, code: 'NO_KEYSTORE', error: '密钥库不存在：' + ks };
  const alias = String(o.alias || '').trim();
  if (!alias) return { ok: false, code: 'NO_ALIAS', error: '缺少 alias（密钥库里的条目名）' };
  const password = String(o.password || '');
  if (!password) return { ok: false, code: 'NO_PASSWORD', error: '缺少密钥库口令' };

  const out = o.out && String(o.out).trim() ? String(o.out) : apk.replace(/\.apk$/i, '') + '.signed.apk';
  if (path.resolve(out) === path.resolve(apk)) {
    return { ok: false, code: 'SAME_PATH', error: '输出文件不能和原文件同名（绝不覆盖原产物）' };
  }

  // 官方顺序：先对齐，再签名（v2+ 会把对齐信息一起签名，顺序错了商店校验不过）
  let aligned = null;
  let input = apk;
  if (e.android.zipalign && o.align !== false) {
    const tmp = out.replace(/\.apk$/i, '') + '.aligned.apk';
    const z = await runCmd(e.android.zipalign, ['-f', '4', apk, tmp], { timeout: 180000 });
    aligned = z.code === 0;
    if (aligned) input = tmp;
  }

  const args = [
    'sign',
    '--ks', ks,
    '--ks-key-alias', alias,
    '--ks-pass', 'pass:' + password,
    '--key-pass', 'pass:' + password,
    '--out', out,
    input,
  ];
  const r = await apkSignerRun(e, args, 300000);
  const cleanOut = scrub(r.out + r.err, [password]);
  // 中间的对齐副本不管成不成功都要清掉：617MB 的包留一份垃圾，用户磁盘会莫名少一个 G
  const tmpAligned = input !== apk ? input : '';
  if (tmpAligned && !o.keepAligned) {
    try {
      fs.unlinkSync(tmpAligned);
      const idsig = tmpAligned + '.idsig';
      if (fs.existsSync(idsig)) fs.unlinkSync(idsig);
    } catch (_) {}
  }
  if (r.code !== 0 || !isFile(out)) {
    return { ok: false, code: 'SIGN_FAIL', error: '签名失败', output: cleanOut.slice(-3000) };
  }
  const verify = await inspectApk(out);
  return {
    ok: true,
    out,
    aligned,
    input,
    verify: { signed: verify.signed, schemes: verify.schemes, sha256: verify.sha256, problems: verify.problems },
    output: cleanOut.slice(-1500),
  };
}

async function signExe(o = {}) {
  const e = env();
  if (!e.windows.signtool) return { ok: false, code: 'NO_SIGNTOOL', error: '没找到 signtool（装 Windows SDK）' };
  const exe = String(o.exe || '');
  if (!isFile(exe)) return { ok: false, code: 'NO_FILE', error: '文件不存在：' + exe };
  const pfx = String(o.pfx || '');
  const password = String(o.password || '');
  if (!isFile(pfx)) return { ok: false, code: 'NO_PFX', error: '证书文件不存在：' + pfx };
  if (!password) return { ok: false, code: 'NO_PASSWORD', error: '缺少证书口令' };

  const args = ['sign', '/fd', 'SHA256', '/f', pfx, '/p', password];
  if (o.timestamp !== false) args.push('/tr', String(o.timestampUrl || 'http://timestamp.digicert.com'), '/td', 'SHA256');
  args.push(exe);

  const r = await runCmd(e.windows.signtool, args, { timeout: 180000 });
  const cleanOut = scrub(r.out + r.err, [password]);
  if (r.code !== 0) {
    return {
      ok: false,
      code: 'SIGN_FAIL',
      error: '签名失败',
      output: cleanOut.slice(-3000),
      hint: /timestamp|网络|network|0x80072/i.test(cleanOut)
        ? '看起来卡在打时间戳：先加 timestamp=false 重试一次，确认证书本身没问题再查网络'
        : '',
    };
  }
  const verify = await inspectExe(exe);
  return { ok: true, out: exe, verify: { signed: verify.signed, problems: verify.problems }, output: cleanOut.slice(-1500) };
}

/** 生成一张自签名证书（仅用于本机测试/Authenticode 试签，不能用于商店上架） */
async function makeSelfCert(o = {}) {
  if (!isWin) return { ok: false, code: 'NOT_WIN', error: '只有 Windows 能用这条路' };
  const name = String(o.name || 'CodeVision Self Test');
  const pfx = path.join(keysDir(), 'selfsigned-test.pfx');
  const password = String(o.password || '').trim() || randomPassword(20);
  const ps = [
    `$p = ConvertTo-SecureString -String '${password}' -Force -AsPlainText`,
    `$c = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=${name.replace(/'/g, "''")}' -KeyUsage DigitalSignature -FriendlyName '${name.replace(/'/g, "''")}' -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddYears(3)`,
    `Export-PfxCertificate -Cert $c -FilePath '${pfx}' -Password $p | Out-Null`,
    `Write-Output ("thumbprint=" + $c.Thumbprint)`,
  ].join('; ');
  const r = await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 120000 });
  const cleanOut = scrub(r.out + r.err, [password]);
  if (r.code !== 0 || !isFile(pfx)) {
    return { ok: false, code: 'CERT_FAIL', error: '生成自签名证书失败', output: cleanOut.slice(-2000) };
  }
  const thumb = (cleanOut.match(/thumbprint=([0-9A-F]+)/i) || [])[1] || '';
  return {
    ok: true, pfx, password, thumbprint: thumb,
    warning: '自签名证书只适合本机测试；商店/正式分发要买代码签名证书（OV/EV）',
  };
}

/* ---------------- 5. 上架检查清单 ---------------- */

/**
 * 把"上架要什么"变成一张能看到当前状态的清单。
 * 初学者真正需要的不是文档，是"我现在缺哪一项"。
 */
/**
 * 把路径解析成绝对路径。
 * 必须做：compile.artifacts() 返回的是相对项目根的路径（app/build/outputs/apk/...），
 * 直接丢给 apksigner 会 NO_FILE——服务进程的 cwd 不是项目根。
 */
function absOf(root, p) {
  const s = String(p || '').trim();
  if (!s) return '';
  return path.isAbsolute(s) ? s : path.resolve(root || process.cwd(), s);
}

async function checklist(root) {
  const e = env();
  const items = [];
  const add = (area, id, title, status, detail, how) => items.push({ area, id, title, status, detail: detail || '', how: how || '' });

  // --- Android ---
  add('android', 'keytool', '有 keytool（能生成密钥库）', e.java.keytool ? 'ok' : 'missing', e.java.keytool || '', '装 JDK 17 并设 JAVA_HOME');
  add('android', 'apksigner', '有 apksigner（能签名与验签）', e.android.apksigner ? 'ok' : 'missing', e.android.apksigner || '', 'sdkmanager "build-tools;34.0.0"');

  const found = findKeystores(root);
  add('android', 'keystore', '有上架用密钥库（.jks/.keystore）', found.length ? 'ok' : 'missing',
    found.slice(0, 3).join('\n'), '用本工具「生成密钥库」生成一个，并立刻备份口令');

  const gradleSigning = findGradleSigning(root);
  add('android', 'gradle-signing', 'Gradle 里配了 release 签名', gradleSigning ? 'ok' : 'warn',
    gradleSigning || '', '在 app/build.gradle 的 signingConfigs.release 里引用密钥库');

  const latest = root ? compile.latestApk(root) : null;
  const latestPath = latest ? absOf(root, latest.path) : '';
  if (latestPath) {
    const ins = await inspectApk(latestPath);
    const sc = ins.schemes || {};
    const okSign = ins.signed && !ins.debugSigned && (sc.v2 || sc.v3);
    add('android', 'apk-sign', `最新产物签名合格（${path.basename(latestPath)}）`, okSign ? 'ok' : 'warn',
      `v1=${!!sc.v1} v2=${!!sc.v2} v3=${!!sc.v3} · debug=${ins.debugSigned}\n${(ins.problems || []).join('；')}`,
      '用 release 预设重新打包，再跑「检查签名」');
    add('android', 'aligned', 'APK 已 4 字节对齐', ins.aligned === null || ins.aligned === undefined ? 'unknown' : (ins.aligned ? 'ok' : 'warn'),
      '', 'zipalign -f 4 in.apk out.apk（或在「签名 APK」里自动做）');
  } else {
    add('android', 'apk-sign', '还没打出 APK', 'unknown', '', '先到「编译打包」选 APK 预设跑一次');
  }

  // --- Windows ---
  add('windows', 'signtool', '有 signtool（能签 EXE）', e.windows.signtool ? 'ok' : 'missing', e.windows.signtool || '', '装 Windows SDK');
  const pfx = findPfx();
  add('windows', 'cert', '有代码签名证书（.pfx）', pfx.length ? 'ok' : 'missing', pfx.slice(0, 3).join('\n'),
    '正式分发要买 OV/EV 代码签名证书；本机测试可用「生成自签名证书（仅测试）」');
  add('windows', 'msix', '要上 Microsoft Store 需 MSIX 打包', e.windows.makeappx ? 'ok' : 'warn',
    e.windows.makeappx || '', 'makeappx pack /d <目录> /p <包名.msix>，再用证书签');

  // --- 通用 ---
  add('common', 'version', '版本号已定（不能和已上架的重复）', 'unknown', '看 package.json / build.gradle 的 versionName', '每次上架都要 +1');
  add('common', 'privacy', '隐私政策与权限说明', 'unknown', '商店必填：应用收集什么数据、要哪些权限为什么', '国内商店还需软著/备案，按平台要求准备');

  const score = { ok: 0, warn: 0, missing: 0, unknown: 0 };
  for (const i of items) score[i.status] = (score[i.status] || 0) + 1;
  return {
    ok: true, env: e, keysDir: keysDir(), items, score,
    latestApk: latestPath,
    keystores: found,
    pfx,
  };
}

function findKeystores(root) {
  const out = [];
  const visit = (dir, depth) => {
    if (depth > 4 || out.length > 20) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (out.length > 20) return;
      if (e.isDirectory()) {
        if (['node_modules', '.git', 'build', '.gradle', 'dist'].includes(e.name)) continue;
        visit(path.join(dir, e.name), depth + 1);
      } else if (/\.(jks|keystore)$/i.test(e.name)) {
        out.push(path.join(dir, e.name));
      }
    }
  };
  if (root && isDir(root)) visit(root, 0);
  // 数据目录里的也算
  if (isDir(keysDir())) for (const f of fs.readdirSync(keysDir())) if (/\.(jks|keystore)$/i.test(f)) out.push(path.join(keysDir(), f));
  return [...new Set(out)];
}

function findGradleSigning(root) {
  if (!root || !isDir(root)) return '';
  const cands = ['app/build.gradle', 'app/build.gradle.kts', 'build.gradle', 'build.gradle.kts'];
  for (const c of cands) {
    const p = path.join(root, c);
    if (!isFile(p)) continue;
    const t = fs.readFileSync(p, 'utf8');
    if (/signingConfigs/.test(t) && /storeFile|signingConfig\s+signingConfigs/.test(t)) {
      const m = t.match(/storeFile[^\n]*/);
      return `${c}: ${m ? m[0].trim() : '已配置 signingConfigs'}`;
    }
  }
  return '';
}

function findPfx() {
  const out = [];
  if (isDir(keysDir())) for (const f of fs.readdirSync(keysDir())) if (/\.pfx$/i.test(f)) out.push(path.join(keysDir(), f));
  return out;
}

/* ---------------- 路由 ---------------- */

function registerSign(router, ctx) {
  const root = () => (ctx.session && ctx.session.root) || '';

  router.get('/api/sign/env', async ({ res }) => send(res, 200, env()));

  router.get('/api/sign/checklist', async ({ res }) => {
    try { send(res, 200, await checklist(root())); }
    catch (e) { send(res, 500, { ok: false, error: e.message }); }
  });

  router.get('/api/sign/keys', async ({ res }) => {
    const dir = keysDir();
    let list = [];
    try {
      list = fs.readdirSync(dir).filter((f) => !f.endsWith('.口令.txt')).map((f) => {
        const p = path.join(dir, f);
        let size = 0; try { size = fs.statSync(p).size; } catch (_) {}
        return { name: f, path: p, bytes: size, secretFile: isFile(path.join(dir, f.replace(/\.(keystore|jks|pfx)$/i, '') + '.口令.txt')) };
      });
    } catch (_) {}
    send(res, 200, { ok: true, dir, keys: list });
  });

  router.post('/api/sign/keystore', async ({ res, body }) => {
    try { send(res, 200, await makeKeystore(body || {})); }
    catch (e) { send(res, 500, { ok: false, error: e.message }); }
  });

  router.post('/api/sign/inspect', async ({ res, body }) => {
    const b = body || {};
    const p = absOf(root(), b.apk || b.exe || b.file || '');
    if (!p) return send(res, 400, { ok: false, error: '缺少 apk/exe 路径' });
    try {
      if (/\.exe$/i.test(p)) return send(res, 200, await inspectExe(p));
      send(res, 200, await inspectApk(p));
    } catch (e) { send(res, 500, { ok: false, error: e.message }); }
  });

  router.post('/api/sign/apk', async ({ res, body }) => {
    const b = body || {};
    try { send(res, 200, await signApk({ ...b, apk: absOf(root(), b.apk), keystore: absOf(root(), b.keystore) })); }
    catch (e) { send(res, 500, { ok: false, error: e.message }); }
  });

  router.post('/api/sign/exe', async ({ res, body }) => {
    try { send(res, 200, await signExe(body || {})); }
    catch (e) { send(res, 500, { ok: false, error: e.message }); }
  });

  router.post('/api/sign/selfcert', async ({ res, body }) => {
    try { send(res, 200, await makeSelfCert(body || {})); }
    catch (e) { send(res, 500, { ok: false, error: e.message }); }
  });

  // 上架前最后一步：把 checklist 变成一句话
  router.get('/api/sign/verdict', async ({ res }) => {
    try {
      const c = await checklist(root());
      const blocking = c.items.filter((i) => i.status === 'missing');
      send(res, 200, {
        ok: true,
        canPublish: blocking.length === 0,
        summary: blocking.length === 0
          ? '签名相关项都齐了，可以去商店提交'
          : `还差 ${blocking.length} 项才能上架：${blocking.map((b) => b.title).join('、')}`,
        blocking,
        score: c.score,
      });
    } catch (e) { send(res, 500, { ok: false, error: e.message }); }
  });
}

module.exports = {
  registerSign, env, makeKeystore, inspectApk, inspectExe, signApk, signExe, makeSelfCert,
  checklist, keysDir, randomPassword,
};

