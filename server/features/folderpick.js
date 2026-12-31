/**
 * folderpick.js — 在用户桌面上弹出 Windows 原生「选择文件夹」对话框
 *
 * 为什么必须服务端做：
 *   浏览器的 <input type="file" webkitdirectory> 只能拿到 File 对象和
 *   webkitRelativePath，出于隐私限制**拿不到真实绝对路径**，所以没法用它
 *   告诉服务端"打开 D:\某某项目"。要"主动弹出电脑上的文件夹选择框"，
 *   只能由服务端在用户桌面弹一个原生对话框，再把绝对路径回传给前端。
 *
 * 实现选择（都是被环境逼出来的）：
 *   1. 走 Windows PowerShell 5.1 而不是 pwsh 7：5.1 默认 STA，WinForms 的
 *      FolderBrowserDialog 必须在 STA 线程上跑；而且 5.1 一定装了 .NET
 *      Framework 的 System.Windows.Forms，不需要额外依赖。
 *   2. 脚本用 -EncodedCommand 传 UTF-16LE base64：彻底避开命令行引号与
 *      中文路径的编码问题（这台机器路径里全是中文）。
 *   3. 结果写临时文件再读，不走 stdout：Windows PowerShell 的 stdout 编码
 *      随代码页变化，中文路径会被转坏。
 *   4. 用一个不可见、TopMost 的 Form 当 owner：否则对话框可能被主窗口挡住，
 *      用户会以为"点了没反应"。
 *
 * 边界：
 *   - 只有服务进程和用户在同一台机器、同一个交互式会话时对话框才可见。
 *     以 Session 0 服务方式运行时弹不出来（这是 Windows 的限制，不是 bug）。
 *   - 同一时刻只允许一个对话框（busy 锁），避免连点弹出多个互抢焦点。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TIMEOUT_MS = 240000; // 4 分钟。用户可能要去翻盘找目录，别太急
let busy = false;

/** PowerShell 单引号字符串里的转义：' → ''；反斜杠是字面量，不用处理 */
function psLit(s) {
  return String(s == null ? '' : s).replace(/'/g, "''");
}

function buildScript(outFile, startPath) {
  const start = psLit(startPath || '');
  const out = psLit(outFile);
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
    'Add-Type -AssemblyName System.Drawing | Out-Null',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dlg.Description = '选择开发项目文件夹 —— 点确定后代码结构会显示在左侧列表'",
    '$dlg.ShowNewFolderButton = $true',
    // 起始目录：直接判"传进来的路径存不存在"，不能拿 $dlg.SelectedPath 做判断——
    // 它在 ShowDialog 之前是空串，加那层判断会让起始目录永远失效（实测退回桌面）。
    start
      ? `if (Test-Path -LiteralPath '${start}') { $dlg.SelectedPath = '${start}' }`
      : '',
    // 不可见 TopMost owner，保证对话框在最前面
    '$owner = New-Object System.Windows.Forms.Form',
    "$owner.Text = 'CodeVision'",
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$owner.Size = New-Object System.Drawing.Size(1, 1)',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.Opacity = 0',
    '$owner.Show() | Out-Null',
    '$owner.Activate() | Out-Null',
    '$res = $dlg.ShowDialog($owner)',
    '$owner.Close()',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { $text = "OK|" + $dlg.SelectedPath } else { $text = "CANCEL|" }',
    `[IO.File]::WriteAllText('${out}', $text, (New-Object System.Text.UTF8Encoding($false)))`,
  ].filter(Boolean).join('\r\n');
}

/**
 * 弹对话框，等用户选。
 * @returns {Promise<{ok:boolean, path?:string, cancelled?:boolean, code?:string, error?:string}>}
 */
function pickFolder(startPath) {
  return new Promise((resolve) => {
    if (busy) {
      return resolve({ ok: false, code: 'BUSY', error: '已经有一个选择框在等着了，先去把它点掉' });
    }
    if (process.platform !== 'win32') {
      return resolve({ ok: false, code: 'NOT_WINDOWS', error: '原生文件夹对话框只在 Windows 上可用' });
    }

    busy = true;
    const outFile = path.join(os.tmpdir(), 'cvs-pick-' + process.pid + '-' + Date.now() + '.txt');
    const enc = Buffer.from(buildScript(outFile, startPath), 'utf16le').toString('base64');

    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', enc], {
        windowsHide: true,
      });
    } catch (e) {
      busy = false;
      return resolve({ ok: false, code: 'SPAWN_FAIL', error: e.message });
    }

    let stderr = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      busy = false;
      try { fs.unlinkSync(outFile); } catch (_) {}
      resolve(r);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish({ ok: false, code: 'TIMEOUT', error: '等了 4 分钟没有选择，已取消' });
    }, TIMEOUT_MS);

    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, code: 'SPAWN_FAIL', error: e.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      let text = '';
      try { text = fs.readFileSync(outFile, 'utf8'); } catch (_) {}
      if (!text) {
        // 没有结果文件 = 进程被外部关掉 / 崩溃。按"没选"处理，别拿 CLIXML 吓用户。
        const clean = stderr.replace(/#< CLIXML/g, '').replace(/<Objs[\s\S]*$/, '').trim();
        return finish({
          ok: false,
          cancelled: true,
          code: 'NO_RESULT',
          error: clean ? clean.slice(0, 300) : '对话框已关闭，没有选择目录',
        });
      }
      const i = text.indexOf('|');
      const tag = text.slice(0, i);
      const picked = text.slice(i + 1).trim();
      if (tag === 'OK' && picked) {
        try {
          if (!fs.statSync(picked).isDirectory()) {
            return finish({ ok: false, code: 'NOT_DIR', error: '选中的不是文件夹' });
          }
        } catch (_) {
          return finish({ ok: false, code: 'NOT_FOUND', error: '选中的目录不存在或没权限' });
        }
        return finish({ ok: true, path: picked });
      }
      finish({ ok: false, cancelled: true, error: '已取消' });
    });
  });
}

function isBusy() {
  return busy;
}

module.exports = { pickFolder, isBusy, TIMEOUT_MS };
