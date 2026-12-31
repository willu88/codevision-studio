'use strict';

/**
 * update.js —— 版本号 + 远程热更新（2.6.22 新增，零第三方依赖）
 *
 * 为什么要有这个模块（第一性原理）：
 *   CodeVision 是「界面在 public/、逻辑在 exe 内的快照里」这种两段结构（见 paths.js）：
 *     · public/ 是磁盘上的真实文件 → **可以在线换掉**，换完刷新界面即生效；
 *     · server/ 与 bin/ 被 pkg 打进 exe 的快照，只读 → **只能整包重装**。
 *   所以"远程热更新"只能也只需要做在 public/ 这一层；逻辑升级走 Setup 全量包。
 *   把两层分清楚，就不必去做"下载 exe 再替换正在运行的 exe"这种必然失败的方案
 *   （Windows 会锁住运行中的 exe）。
 *
 * 更新源：GitHub Releases（仓库公开后不需要 token）
 *   latest  → https://api.github.com/repos/<owner>/<repo>/releases/latest
 *   资产   → cvs-web-<版本>.zip   热更新包（public/ + manifest.json）
 *            CodeVisionStudio-Setup-<版本>.exe  全量安装包
 *
 * 版本号唯一真源：package.json 的 version。
 *   exe 里跑时，make-dist 会把同样的版本写进 exe 同级的 version.txt，
 *   本模块优先读 version.txt（用户就地热更新/重装后版本以磁盘为准），没有才回退 package.json。
 *
 * 安全边界（诚实写清楚，不吹）
 *   · 传输：HTTPS；热更新包还要求 GitHub 资产 digest（sha256）与实下载内容一致，不一致立即丢弃；
 *   · 内容：manifest.json 里逐文件 sha256 校验；只允许落在 public/ 之下，禁止 ../ 与绝对路径；
 *   · 回滚：覆盖前把旧 public/ 整目录备份到数据目录，随时可一键回退；
 *   · 挡不住：仓库/Release 被账号主人自己发错包（签名与内容审计在发布侧，不在本模块）。
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const paths = require('../paths');
const pkg = require('../../package.json');

/** 更新源仓库（可用环境变量覆盖，换 fork 或内网镜像都用这个口） */
const UPDATE_REPO = process.env.CVS_UPDATE_REPO
  || (pkg.repository && /github\.com[/:]([^/]+\/[^/.]+)/i.exec(String(pkg.repository.url || pkg.repository)) || [])[1]
  || 'willu88/codevision-studio';
const UA = 'CodeVisionStudio-Updater/' + pkg.version;

// ---------------------------------------------------------------- 版本号

/** 当前版本：version.txt（安装目录，构建时写入）优先，其次 package.json */
function currentVersion() {
  try {
    const f = path.join(paths.appRoot(), 'version.txt');
    if (fs.existsSync(f)) {
      const v = fs.readFileSync(f, 'utf8').trim().split(/\s+/)[0];
      if (/^\d+\.\d+\.\d+/.test(v)) return v;
    }
  } catch (_) {}
  return String(pkg.version || '0.0.0');
}

/** 构建信息（make-dist 写入 build.txt：<短哈希> <ISO 时间>），源码运行时现算 */
function buildInfo() {
  try {
    const f = path.join(paths.appRoot(), 'build.txt');
    if (fs.existsSync(f)) {
      const t = fs.readFileSync(f, 'utf8').trim();
      const m = t.match(/^(\S+)\s+(\S+)/);
      if (m) return { rev: m[1], time: m[2] };
    }
  } catch (_) {}
  return { rev: '', time: '' };
}

/** 语义化比较：a>b 返回 1，相等 0，a<b 返回 -1（只认 x.y.z，预发布尾巴一律当低位） */
function cmpVer(a, b) {
  const norm = (v) => String(v || '').replace(/^v/i, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0);
  const A = norm(a); const B = norm(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (A[i] || 0) - (B[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

// ---------------------------------------------------------------- 网络（只读 GET，带超时）

function getJson(urlStr, timeout = 12000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('非法地址: ' + urlStr)); }
    const req = https.request({
      method: 'GET',
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
      timeout,
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; if (t.length > 2 * 1024 * 1024) req.destroy(new Error('响应过大')); });
      res.on('end', () => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          if (res.headers.location) return resolve(getJson(res.headers.location, timeout));
        }
        if (res.statusCode === 404) return reject(new Error('NOT_FOUND'));
        if (res.statusCode >= 400) return reject(new Error('上游 ' + res.statusCode + '：' + t.slice(0, 200)));
        try { resolve(JSON.parse(t)); } catch (e) { reject(new Error('上游返回非 JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('连接超时（' + Math.round(timeout / 1000) + 's）')));
    req.on('error', reject);
    req.end();
  });
}

/** 下载到文件，边下边算 sha256；返回 {file, bytes, sha256}，校验不符抛错并删临时文件 */
function download(urlStr, destFile, expectSha, timeout = 180000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('非法地址')); }
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    const tmp = destFile + '.part';
    const out = fs.createWriteStream(tmp);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const fail = (err) => {
      try { out.destroy(); } catch (_) {}
      try { fs.unlinkSync(tmp); } catch (_) {}
      reject(err);
    };
    const req = https.request({
      method: 'GET',
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      headers: { 'User-Agent': UA, Accept: 'application/octet-stream' },
      timeout,
    }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        res.resume();
        if (res.headers.location) return resolve(download(res.headers.location, destFile, expectSha, timeout));
      }
      if (res.statusCode >= 400) { res.resume(); return fail(new Error('下载失败 HTTP ' + res.statusCode)); }
      res.on('data', (c) => { bytes += c.length; hash.update(c); });
      res.on('end', () => {
        out.end(() => {
          const sha = hash.digest('hex');
          if (expectSha && sha.toLowerCase() !== String(expectSha).toLowerCase()) {
            try { fs.unlinkSync(tmp); } catch (_) {}
            return reject(new Error('sha256 不符（期望 ' + expectSha.slice(0, 12) + '… 实得 ' + sha.slice(0, 12) + '…），已丢弃'));
          }
          try { fs.renameSync(tmp, destFile); } catch (e) { return reject(e); }
          resolve({ file: destFile, bytes, sha256: sha });
        });
      });
      res.on('error', fail);
      res.pipe(out);
    });
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', fail);
    req.end();
  });
}

// ---------------------------------------------------------------- 极简 ZIP 读取（stored + deflate）

function findEocd(buf) {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/**
 * 解出 zip 内所有文件：返回 [{name, data:Buffer}]
 * 只支持单卷、无 zip64、无加密（Release 资产就是这种，够用；超出范围直接抛错，不猜）
 */
function unzip(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 zip（找不到 EOCD）');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const out = [];
  let p = cdOffset;
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('中央目录结构异常');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (compSize === 0xffffffff || localOff === 0xffffffff) throw new Error('不支持 ZIP64');
    if (!name || name.endsWith('/')) continue;              // 目录条目跳过
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('本地头结构异常: ' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(start, start + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('不支持的压缩算法 ' + method + ': ' + name);
    if (uncompSize && data.length !== uncompSize) throw new Error('解压长度不符: ' + name);
    out.push({ name, data });
  }
  return out;
}

// ---------------------------------------------------------------- 热更新（public/ 层）

function dataRoot() { return paths.ensureDir(path.join(paths.dataDir(), 'update')); }

function stateFile() { return path.join(dataRoot(), 'state.json'); }

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch (_) { return null; }
}

function writeState(s) {
  try { fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2), 'utf8'); } catch (_) {}
}

/** 安全检查：只允许 public/ 下的文件，禁止穿越与绝对路径 */
function safeRel(name) {
  const n = String(name).replace(/\\/g, '/');
  if (n.startsWith('/') || /^[A-Za-z]:/.test(n)) return null;
  if (n.split('/').some((seg) => seg === '..' || seg === '')) return null;
  return n;
}

/** 备份当前界面目录 */
function backupWeb(tag) {
  const web = paths.webDir();
  const dest = path.join(dataRoot(), 'backup', 'web-' + tag + '-' + Date.now());
  fs.cpSync(web, dest, { recursive: true });
  return dest;
}

/** 复制替换界面文件（逐文件，失败可重试，不整目录删） */
function replaceFiles(pairs) {
  let n = 0;
  for (const { dst, data } of pairs) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, data);
    n += 1;
  }
  return n;
}

// ---------------------------------------------------------------- 对外动作

async function check() {
  const current = currentVersion();
  const base = { current, repo: UPDATE_REPO, build: buildInfo() };
  if (!UPDATE_REPO || !UPDATE_REPO.includes('/')) {
    return Object.assign(base, { ok: false, reason: '未配置更新源（CVS_UPDATE_REPO）' });
  }
  let rel;
  try {
    rel = await getJson('https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest');
  } catch (e) {
    const reason = e.message === 'NOT_FOUND' ? '更新源仓库不可访问或还没有 Release' : ('连不上更新源：' + e.message);
    return Object.assign(base, { ok: false, reason });
  }
  const latest = String(rel.tag_name || '').replace(/^v/i, '') || String(rel.name || '');
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const pick = (re) => {
    const a = assets.find((x) => re.test(String(x.name || '')));
    if (!a) return null;
    return {
      name: a.name,
      size: a.size,
      url: a.browser_download_url,
      digest: String(a.digest || '').replace(/^sha256:/i, '') || '',
    };
  };
  const web = pick(/^cvs-web-.*\.zip$/i);
  const setup = pick(/Setup-.*\.exe$/i);
  const newer = cmpVer(latest, current) > 0;
  return Object.assign(base, {
    ok: true,
    latest,
    hasUpdate: newer,
    level: !newer ? 'none' : (web ? 'hot' : (setup ? 'full' : 'none')),
    notes: String(rel.body || '').slice(0, 4000),
    publishedAt: rel.published_at || '',
    assets: { web, setup },
  });
}

async function applyHot() {
  // 源码运行时不碰工作区：那里是 git 仓库，热更新会把改动混进工作树，破坏"提交即真源"
  if (!paths.isPacked() && process.env.CVS_ALLOW_HOT_IN_SOURCE !== '1') {
    return { ok: false, error: '源码运行模式不执行热更新（界面就在 git 工作区里）。请在安装版里用，或设 CVS_ALLOW_HOT_IN_SOURCE=1 做测试。' };
  }
  const chk = await check();
  if (!chk.ok) return { ok: false, error: chk.reason };
  if (!chk.hasUpdate) return { ok: false, error: '已是最新版本（' + chk.current + '）' };
  if (!chk.assets.web) return { ok: false, error: '这个版本没有热更新包（cvs-web-*.zip），请用全量安装包', level: 'full', setup: chk.assets.setup };

  const ver = chk.latest;
  const dir = path.join(dataRoot(), 'pkg', ver);
  const zipPath = path.join(dir, 'cvs-web.zip');
  const got = await download(chk.assets.web.url, zipPath, chk.assets.web.digest || '');

  const entries = unzip(fs.readFileSync(zipPath));
  const man = entries.find((e) => e.name === 'manifest.json');
  if (!man) return { ok: false, error: '热更新包缺 manifest.json，已拒绝应用' };
  let meta;
  try { meta = JSON.parse(man.data.toString('utf8')); } catch (e) { return { ok: false, error: 'manifest.json 解析失败' }; }
  if (String(meta.version || '') !== ver) return { ok: false, error: '包内版本（' + meta.version + '）与 Release（' + ver + '）不一致，已拒绝' };

  const listed = new Map((meta.files || []).map((f) => [safeRel(f.path), f]));
  const web = paths.webDir();
  const pairs = [];
  for (const e of entries) {
    const rel = safeRel(e.name);
    if (!rel || rel === 'manifest.json') continue;
    if (!rel.startsWith('public/')) return { ok: false, error: '包内出现 public/ 之外的文件，已拒绝：' + rel };
    const want = listed.get(rel);
    if (!want) return { ok: false, error: 'manifest 未登记该文件，已拒绝：' + rel };
    const sha = crypto.createHash('sha256').update(e.data).digest('hex');
    if (String(want.sha256).toLowerCase() !== sha) return { ok: false, error: '文件校验失败：' + rel };
    pairs.push({ dst: path.join(web, rel.slice('public/'.length)), data: e.data });
  }
  if (!pairs.length) return { ok: false, error: '热更新包里没有可应用的界面文件' };

  const backup = backupWeb(chk.current);
  const n = replaceFiles(pairs);
  // 版本戳同步：version.txt 是"磁盘上的真版本"，热更新后必须跟着改，
  // 否则下次检查更新会一直认为自己还是老版本（假阳性升级提示）。
  try { fs.writeFileSync(path.join(paths.appRoot(), 'version.txt'), ver + '\n', 'utf8'); } catch (_) {}
  writeState({
    version: ver,
    appliedAt: new Date().toISOString(),
    from: 'github:' + UPDATE_REPO,
    backup,
    files: n,
    sha256: got.sha256,
  });
  return { ok: true, applied: ver, from: chk.current, files: n, backup, needRestart: true, hint: '关掉窗口重开（或按 F5 刷新）即用新界面' };
}

function rollback() {
  const st = readState();
  if (!st || !st.backup || !fs.existsSync(st.backup)) return { ok: false, error: '没有可回滚的备份' };
  const web = paths.webDir();
  fs.cpSync(st.backup, web, { recursive: true });
  writeState(Object.assign({}, st, { rolledBackAt: new Date().toISOString(), version: st.from || currentVersion() }));
  return { ok: true, restored: st.backup, version: st.from || currentVersion(), needRestart: true };
}

function status() {
  return {
    version: currentVersion(),
    build: buildInfo(),
    packed: paths.isPacked(),
    appRoot: paths.appRoot(),
    webDir: paths.webDir(),
    dataDir: paths.dataDir(),
    repo: UPDATE_REPO,
    last: readState(),
  };
}

function registerUpdate(router) {
  router.get('/api/version', () => ({
    ok: true,
    version: currentVersion(),
    build: buildInfo(),
    packed: paths.isPacked(),
    repo: UPDATE_REPO,
  }));
  router.get('/api/update/status', () => status());
  router.get('/api/update/check', () => check());
  router.post('/api/update/apply', () => applyHot());
  router.post('/api/update/rollback', () => rollback());
}

module.exports = { registerUpdate, check, applyHot, rollback, status, currentVersion, cmpVer, unzip, download, UPDATE_REPO };
