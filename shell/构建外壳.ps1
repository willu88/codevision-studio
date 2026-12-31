# 构建外壳.ps1 — 编出原生应用窗口 CodeVisionStudio.exe（WebView2 内嵌）
#
# 产物：<Out>\CodeVisionStudio.exe + Microsoft.Web.WebView2.Core.dll
#                                          + Microsoft.Web.WebView2.WinForms.dll
#                                          + WebView2Loader.dll
#
# 依赖：shell\vendor 里的 WebView2 net462 SDK（已随源码归档，离线可编）
# 用法：pwsh -NoProfile -ExecutionPolicy Bypass -File .\shell\构建外壳.ps1
param(
  [string]$Out = (Join-Path $PSScriptRoot 'out')
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$vendor = Join-Path $here 'vendor'
$cs = Join-Path $here 'AppShell.cs'
$ico = Join-Path $here 'app.ico'

# ---------- 1) 补齐 vendor（首次构建时从 SDK 包拷一次，之后离线可用） ----------
$need = @(
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll'
)
$missing = @()
foreach ($n in $need) { if (!(Test-Path (Join-Path $vendor $n))) { $missing += $n } }
if ($missing.Count -gt 0) {
  $sdk = Join-Path $env:TEMP 'wv2\x'
  if (!(Test-Path $sdk)) {
    $dl = Join-Path $env:TEMP 'wv2'
    if (!(Test-Path $dl)) { New-Item -ItemType Directory $dl | Out-Null }
    $ver = '1.0.4443.33'
    $zip = Join-Path $dl 'wv2.zip'
    if (!(Test-Path $zip)) {
      Invoke-WebRequest "https://globalcdn.nuget.org/packages/microsoft.web.webview2.$ver.nupkg" -OutFile $zip -TimeoutSec 120
    }
    Expand-Archive $zip $sdk -Force
  }
  if (!(Test-Path $vendor)) { New-Item -ItemType Directory $vendor | Out-Null }
  Copy-Item (Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.Core.dll') $vendor -Force
  Copy-Item (Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll') $vendor -Force
  Copy-Item (Join-Path $sdk 'runtimes\win-x64\native\WebView2Loader.dll') $vendor -Force
  Write-Host ("vendor 已补齐：" + (($need | ForEach-Object { "$_ " + [math]::Round((Get-Item (Join-Path $vendor $_)).Length/1KB,0) + "KB" }) -join ' / '))
}

# ---------- 2) 应用图标（多尺寸 ICO，PNG 负载） ----------
function New-AppIcon {
  param([string]$Path)
  Add-Type -AssemblyName System.Drawing
  $sizes = @(256, 128, 64, 48, 32, 16)
  $frames = @()
  foreach ($s in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($s, $s)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.TextRenderingHint = 'ClearTypeGridFit'
    $g.Clear([System.Drawing.Color]::Transparent)
    # 圆角底板
    $r = [math]::Max(3, [int]($s * 0.18))
    $rect = New-Object System.Drawing.Rectangle(0, 0, ($s - 1), ($s - 1))
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.Color]::FromArgb(32, 92, 176), [System.Drawing.Color]::FromArgb(12, 30, 62), 45)
    $pad = [int]($s * 0.06)
    $rr = New-Object System.Drawing.Rectangle($pad, $pad, ($s - 2 * $pad), ($s - 2 * $pad))
    $pathG = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = 2 * $r
    $pathG.AddArc($rr.X, $rr.Y, $d, $d, 180, 90)
    $pathG.AddArc($rr.Right - $d, $rr.Y, $d, $d, 270, 90)
    $pathG.AddArc($rr.Right - $d, $rr.Bottom - $d, $d, $d, 0, 90)
    $pathG.AddArc($rr.X, $rr.Bottom - $d, $d, $d, 90, 90)
    $pathG.CloseFigure()
    $g.FillPath($brush, $pathG)
    # CV 字样
    $fs = [math]::Max(7, [int]($s * 0.46))
    $font = New-Object System.Drawing.Font('Segoe UI', $fs, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = 'Center'; $sf.LineAlignment = 'Center'
    $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(235, 246, 255))
    $g.DrawString('CV', $font, $white, (New-Object System.Drawing.RectangleF(0, 0, $s, $s)), $sf)
    $g.Dispose()
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $frames += ,@($s, $ms.ToArray())
    $ms.Dispose(); $bmp.Dispose(); $font.Dispose(); $brush.Dispose(); $pathG.Dispose(); $white.Dispose(); $sf.Dispose()
  }
  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  $bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]$frames.Count)
  $offset = 6 + 16 * $frames.Count
  foreach ($f in $frames) {
    $sz = $f[0]; $data = $f[1]
    $b = [byte]($(if ($sz -ge 256) { 0 } else { $sz }))
    $bw.Write([byte]$b); $bw.Write([byte]$b)
    $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([UInt16]1); $bw.Write([UInt16]32)
    $bw.Write([UInt32]$data.Length); $bw.Write([UInt32]$offset)
    $offset += $data.Length
  }
  foreach ($f in $frames) { $bw.Write([byte[]]$f[1]) }
  $bw.Flush()
  [System.IO.File]::WriteAllBytes($Path, $ms.ToArray())
  $bw.Dispose(); $ms.Dispose()
}

if (!(Test-Path $ico) -or ((Get-Item $ico).Length -lt 1000)) {
  New-AppIcon -Path $ico
  Write-Host ("图标已生成：" + [math]::Round((Get-Item $ico).Length/1KB,1) + " KB")
}

# ---------- 3) csc 编译 ----------
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path $csc)) { $csc = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (!(Test-Path $csc)) { throw '找不到 csc.exe（需要 .NET Framework 4.x）' }

if (!(Test-Path $Out)) { New-Item -ItemType Directory $Out | Out-Null }
$exe = Join-Path $Out 'CodeVisionStudio.exe'
if (Test-Path $exe) { Remove-Item $exe -Force -ErrorAction SilentlyContinue }

$core = Join-Path $vendor 'Microsoft.Web.WebView2.Core.dll'
$wf = Join-Path $vendor 'Microsoft.Web.WebView2.WinForms.dll'

$argsList = @(
  '/nologo', '/target:winexe', '/optimize+', '/utf8output',
  "/out:$exe",
  "/win32icon:$ico",
  "/r:$core",
  "/r:$wf",
  '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll',
  '/r:System.Net.Sockets.dll',
  $cs
)
& $csc $argsList
if ($LASTEXITCODE -ne 0) { throw "编译外壳失败（exit $LASTEXITCODE）" }

Copy-Item $core $Out -Force
Copy-Item $wf $Out -Force
Copy-Item (Join-Path $vendor 'WebView2Loader.dll') $Out -Force
Write-Host ("完成：" + $exe + "（" + [math]::Round((Get-Item $exe).Length/1KB,0) + " KB）+ 3 个 WebView2 运行时文件")
