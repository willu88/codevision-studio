# 构建安装器.ps1 — 把 installer\Installer.cs 编成真正的向导式 Setup.exe（内嵌 payload.zip）
#
# 为什么用 csc 而不是再套一层 Node：
#   系统自带 .NET Framework 的 csc 就能出 windows 原生窗口程序，产物只有「代码 + 15MB payload」，
#   没有 Node 运行时那 37MB，也不用装任何打包工具。
#
# 用法（pwsh）：
#   pwsh -File installer\构建安装器.ps1                 # 版本号取自 package.json
#   pwsh -File installer\构建安装器.ps1 -Version 2.6.16
#
# 前提：installer\assets\app.zip 已由 封装Setup.ps1 生成（内含 exe + public + 说明）。

param(
  [string]$Version,
  [string]$Out
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = Split-Path $here -Parent
$csc  = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path $csc)) { $csc = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (!(Test-Path $csc)) { throw "本机没有 csc（.NET Framework 编译器），无法生成安装程序。" }

if (-not $Version) { $Version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version }

$payload = Join-Path $here 'assets\app.zip'
if (!(Test-Path $payload)) { throw "缺 $payload —— 先跑 封装Setup.ps1 生成 payload。" }

# 版本号文件（安装器里读它来显示版本，避免每次改源码字符串）
[IO.File]::WriteAllText((Join-Path $here 'version.txt'), $Version, (New-Object System.Text.UTF8Encoding($false)))

# 关键：Installer.cs 里的中文必须让 csc 按 UTF-8 读 —— 源文件必须带 BOM，否则 csc 按 ANSI 解码变乱码
$cs = Join-Path $here 'Installer.cs'
$txt = [IO.File]::ReadAllText($cs, [Text.Encoding]::UTF8)
[IO.File]::WriteAllText($cs, $txt, (New-Object System.Text.UTF8Encoding($true)))

if (Test-Path (Join-Path $here 'version.txt')) {
  $vtxt = [IO.File]::ReadAllText((Join-Path $here 'version.txt'), [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText((Join-Path $here 'version.txt'), $vtxt, (New-Object System.Text.UTF8Encoding($true)))
}

if (-not $Out) { $Out = Join-Path $root "dist\CodeVisionStudio-Setup-$Version.exe" }
$outDir = Split-Path $Out -Parent
if (!(Test-Path $outDir)) { New-Item -ItemType Directory $outDir | Out-Null }

Write-Host "编译 $Out …"
# 注意：csc 的参数不能塞内联 $( )，PowerShell 会把它当字面量传给 csc（报 CS2001 找不到文件）。先落成变量。
$verFile = Join-Path $here 'version.txt'
$resPayload = '/resource:' + $payload + ',payload.zip'
$resVer     = '/resource:' + $verFile + ',version.txt'
& $csc /nologo /target:winexe /optimize+ /out:$Out `
  $resPayload `
  $resVer `
  /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll `
  /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll `
  $cs
if ($LASTEXITCODE -ne 0) { throw "csc 编译失败（exit $LASTEXITCODE）" }

# 自检：内嵌包必须是合法 zip
& $Out /CHECK
$chk = $LASTEXITCODE
Write-Host ("产物 " + [math]::Round((Get-Item $Out).Length/1MB,1) + " MB；/CHECK=" + $chk)
if ($chk -ne 0) { throw "安装包自检不通过（内嵌 payload 不是合法 zip）" }
