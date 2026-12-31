'use strict';
/**
 * dialog.js — 系统「选择文件夹」对话框
 *
 * 为什么需要它：初学者第一步就卡在「项目绝对路径」输入框。
 * 实现取舍：本工具是本地桌面工具，Node 侧调用 Windows 自带 PowerShell(5.1) 的 WinForms 对话框，
 *          零第三方依赖、无需 Electron。非 Windows / 无 GUI 环境自动降级为「手输路径」。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const { send } = require('../http');

const PS_SCRIPT = (initial) => {
  const seed = String(initial || '').replace(/'/g, "''");
  return [
    'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dlg.Description = '选择项目文件夹（含 package.json 的那一层）'",
    '$dlg.ShowNewFolderButton = $true',
    seed ? `if (Test-Path -LiteralPath '${seed}') { $dlg.SelectedPath = '${seed}' }` : '',
    'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }',
  ].filter(Boolean).join('\n');
};

function pickFolder(initial, timeoutMs = 180000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', PS_SCRIPT(initial)], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return resolve({ ok: false, cancelled: true, error: e.message });
    }
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve({ ok: false, cancelled: true, error: '对话框超时' }); }, timeoutMs);
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, cancelled: true, error: e.message }); });
    child.on('exit', () => {
      clearTimeout(timer);
      const p = out.trim();
      if (!p) return resolve({ ok: false, cancelled: true, error: err.trim().slice(0, 300) || '已取消' });
      if (!fs.existsSync(p)) return resolve({ ok: false, cancelled: true, error: '目录不存在：' + p });
      resolve({ ok: true, path: p });
    });
  });
}

function registerDialog(router) {
  router.post('/api/dialog/pick-folder', async ({ res, body }) => {
    if (process.platform !== 'win32') {
      return send(res, 200, { ok: false, cancelled: true, unsupported: true, error: '当前系统不支持系统对话框，请在输入框粘贴路径' });
    }
    const r = await pickFolder((body && body.initial) || '');
    send(res, 200, r);
  });
}

module.exports = { registerDialog, pickFolder };
