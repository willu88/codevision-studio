# 发布到 GitHub —— CodeVision Studio
# 用法（在仓库根目录执行）：
#   pwsh -NoProfile -File .\发布到GitHub.ps1 -Tag v2.6.21 -Publish
#   -Tag      版本标签，不给则只做 commit，不发 Release
#   -Publish  调 gh 发 Release，把安装包与 SHA256SUMS.txt 挂上去（需先装 gh 并 gh auth login）
#   -Message  提交信息，不给则自动按版本生成
param(
    [string]$Remote = 'https://github.com/willu88/codevision-studio.git',
    [string]$Message = '',
    [string]$Tag = '',
    [string]$Setup = '',
    [string]$Sums = '',
    [switch]$Publish
)

$ErrorActionPreference = 'Stop'
$root = (Get-Location).Path
$ver = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
if (-not $Message) { $Message = "CodeVision Studio $ver" }

Write-Host "== 仓库：$root 版本：$ver"

# 0. 身份（仅本仓库，避免污染全局配置）
if (-not (git config --local user.name)) { git config --local user.name 'willu88' }
if (-not (git config --local user.email)) { git config --local user.email 'willu88@users.noreply.github.com' }

# 1. 首次初始化
if (-not (Test-Path -LiteralPath (Join-Path $root '.git'))) {
    git init -b main | Out-Null
    Write-Host "== 已 git init（main）"
}

# 2. 大文件预检：任何 >20MB 且未被忽略的文件都拦下来，不让它进历史
#    逐个用 git check-ignore 判定（路径要相对仓库根，且用正斜杠），避免误判
$hits = @()
foreach ($f in (Get-ChildItem -LiteralPath $root -Recurse -File -Force | Where-Object { $_.Length -gt 20MB })) {
    $rel = $f.FullName.Substring($root.Length).TrimStart('\', '/').Replace('\', '/')
    git -C $root check-ignore -q -- $rel
    if ($LASTEXITCODE -ne 0) { $hits += $rel }
}
if ($hits) {
    Write-Host "!! 下列文件超过 20MB 且未被 .gitignore 忽略，先处理再发布：" -ForegroundColor Red
    $hits | ForEach-Object { Write-Host "   $_" }
    throw '大文件未忽略，已中止（安装包请走 Release 附件，不要进 git 历史）'
}

# 3. 远端
$hasOrigin = (git remote) -contains 'origin'
if (-not $hasOrigin) { git remote add origin $Remote; Write-Host "== 已设置 origin = $Remote" }
else {
    $cur = git remote get-url origin
    if ($cur -ne $Remote) { git remote set-url origin $Remote; Write-Host "== origin 改为 $Remote" }
}

# 4. 提交
git add -A
$staged = (git diff --cached --name-only)
if ($staged) {
    git commit -m $Message | Out-Null
    Write-Host ("== 已提交 {0} 个文件：{1}" -f ($staged -split "`n").Count, $Message)
} else {
    Write-Host '== 没有改动，跳过提交'
}

# 5. 推送（首次会弹浏览器/终端让你授权）
git push -u origin main
if ($LASTEXITCODE -ne 0) { throw 'push 失败：检查授权或远端地址' }
Write-Host '== 已推送 main'

# 6. Release（可选）
if ($Tag -and $Publish) {
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw '未安装 gh：winget install GitHub.cli，然后 gh auth login' }
    if (-not $Setup) { throw '请用 -Setup 指定安装包路径（例：-Setup .\dist\CodeVisionStudio-Setup-x.y.z.exe）' }
    if (-not (Test-Path -LiteralPath $Setup)) { throw "找不到安装包：$Setup" }
    if (-not $Sums) { $Sums = Join-Path (Split-Path $Setup -Parent) 'SHA256SUMS.txt' }
    if (-not (Test-Path -LiteralPath $Sums)) {
        $sha = (Get-FileHash -LiteralPath $Setup -Algorithm SHA256).Hash
        "$sha  $(Split-Path $Setup -Leaf)" | Set-Content -LiteralPath $Sums -Encoding utf8
    }
    gh release create $Tag $Setup $Sums --title "CodeVision Studio $ver" `
        --notes "原生 Win32 窗口 + WebView2 内嵌；整窗拖放项目文件夹；MCP 16 工具接入；工具侧一键唤醒外部客户端；界面不暴露任何模型端口。"
    Write-Host "== 已发 Release $Tag"
}

Write-Host '== 完成'
