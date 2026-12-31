# make-dist.ps1 — 把源码工程组装成"双击即用"的桌面应用目录（2.6.16 起：原生窗口）
#
# 交付目录长这样（缺一个都起不来，必须整目录一起拷）：
#
#   CodeVisionStudio\
#     CodeVisionStudio.exe         ← 应用窗口（外壳，WebView2 内嵌，双击它）
#     cvs-server.exe               ← 后台服务（外壳自己拉起，用户不用管）
#     Microsoft.Web.WebView2.Core.dll
#     Microsoft.Web.WebView2.WinForms.dll
#     WebView2Loader.dll
#     version.txt
#     public\                      ← 界面（必须和 exe 同级）
#     使用说明.txt / 使用说明白皮书.md
#
# 为什么改成"外壳 + 后台服务"两个 exe：
#   只有一个 exe 时，双击它只能开浏览器标签页（用户判定"这不是 APP"）。
#   拆开之后，外壳是一个真正的 Win32 窗口（自有图标、任务栏独立），
#   WebView2 在内嵌渲染界面，浏览器外壳、地址栏、标签页全部消失；
#   后台服务的端口由外壳随机挑，界面上不出现任何地址端口。
#
# 用法： pwsh -NoProfile -ExecutionPolicy Bypass -File .\make-dist.ps1
#        pwsh ... -File .\make-dist.ps1 -Out 'D:\输出目录\CodeVisionStudio'
param(
  [string]$Out = (Join-Path (Split-Path $PSScriptRoot -Parent) 'CodeVisionStudio')
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$serverExe = Join-Path $root 'dist\CodeVisionStudio.exe'
$shellDir = Join-Path $root 'shell\out'
$shellExe = Join-Path $shellDir 'CodeVisionStudio.exe'

if (!(Test-Path $serverExe)) {
  throw "还没打包后台服务：请先运行  npx --yes pkg bin\studio.js --targets node18-win-x64 --output dist\CodeVisionStudio.exe"
}
if (!(Test-Path $shellExe)) {
  Write-Host "外壳未编译，先编：shell\构建外壳.ps1" -ForegroundColor Yellow
  & pwsh -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'shell\构建外壳.ps1')
  if ($LASTEXITCODE -ne 0 -or !(Test-Path $shellExe)) { throw '外壳编译失败' }
}

Write-Host "输出目录：$Out（就地覆盖，不先删目录）"
if (!(Test-Path $Out)) { New-Item -ItemType Directory $Out | Out-Null }

# 1) 应用窗口外壳（先写它：被占用时给出可执行的下一步）
$dstShell = Join-Path $Out 'CodeVisionStudio.exe'
try { Copy-Item $shellExe $dstShell -Force }
catch { throw "应用窗口写不进去（大概率是应用还开着）：先关掉 CodeVision Studio 窗口，再重跑。原始错误：$($_.Exception.Message)" }

# 2) 后台服务 + WebView2 运行时
$dstServer = Join-Path $Out 'cvs-server.exe'
try { Copy-Item $serverExe $dstServer -Force }
catch { throw "后台服务写不进去（有实例在跑）：先关掉所有 CodeVision 窗口再重跑。原始错误：$($_.Exception.Message)" }
foreach ($n in 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll') {
  Copy-Item (Join-Path $shellDir $n) (Join-Path $Out $n) -Force
}

# 3) public：按源镜像（覆盖同名 + 删掉源里已经没有的旧文件），绝不删目录本身
$srcPub = Join-Path $root 'public'
$dstPub = Join-Path $Out 'public'
if (!(Test-Path $dstPub)) { New-Item -ItemType Directory $dstPub | Out-Null }
$srcFiles = Get-ChildItem $srcPub -Recurse -File | ForEach-Object { $_.FullName.Substring($srcPub.Length + 1) }
foreach ($rel in $srcFiles) {
  $d = Join-Path $dstPub $rel
  $dir = Split-Path $d -Parent
  if (!(Test-Path $dir)) { New-Item -ItemType Directory $dir -Force | Out-Null }
  Copy-Item (Join-Path $srcPub $rel) $d -Force
}
$stale = Get-ChildItem $dstPub -Recurse -File | ForEach-Object { $_.FullName.Substring($dstPub.Length + 1) } |
  Where-Object { $srcFiles -notcontains $_ }
foreach ($rel in $stale) { Remove-Item (Join-Path $dstPub $rel) -Force -ErrorAction SilentlyContinue }
Write-Host "public：覆盖 $($srcFiles.Count) 个文件，清掉 $($stale.Count) 个旧文件"

# 3b) tools\cvs_client：给 Agent / 脚本用的 MCP 客户端（裸 JSON-RPC + 安全操作沙箱）
$srcTools = Join-Path $root 'tools\cvs_client'
$dstTools = Join-Path $Out 'tools\cvs_client'
if (Test-Path $srcTools) {
  if (!(Test-Path $dstTools)) { New-Item -ItemType Directory $dstTools -Force | Out-Null }
  $tFiles = Get-ChildItem $srcTools -Recurse -File |
    Where-Object { $_.FullName -notmatch '__pycache__' } |
    ForEach-Object { $_.FullName.Substring($srcTools.Length + 1) }
  foreach ($rel in $tFiles) {
    $d = Join-Path $dstTools $rel
    $dir = Split-Path $d -Parent
    if (!(Test-Path $dir)) { New-Item -ItemType Directory $dir -Force | Out-Null }
    Copy-Item (Join-Path $srcTools $rel) $d -Force
  }
  Write-Host "tools\cvs_client：$($tFiles.Count) 个文件"
} else {
  Write-Host "（tools\cvs_client 不存在，跳过）" -ForegroundColor Yellow
}

# 3c) cvs.cmd：命令行入口，装好后在安装目录里就能 cvs open / cvs agent / cvs mcp / cvs test
$srcCmd = Join-Path $root 'tools\cvs.cmd'
if (Test-Path $srcCmd) {
  Copy-Item $srcCmd (Join-Path $Out 'cvs.cmd') -Force
  Write-Host "cvs.cmd：已随包"
} else {
  Write-Host "（tools\cvs.cmd 不存在，跳过）" -ForegroundColor Yellow
}

$ver = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
Set-Content -Path (Join-Path $Out 'version.txt') -Value $ver -Encoding utf8 -Force

$readme = @"
CodeVision Studio $ver — 桌面应用（双击图标即用）

一、怎么启动（四种叫法都能开，详见第六节）
   双击 CodeVision Studio 图标，就打开它自己的应用窗口。
   · 不需要浏览器、没有地址栏、没有标签页，任务栏里是它自己的图标
   · 窗口大小/位置会记住，关掉窗口＝完全退出（后台服务一起关）
   · 也可以 Win+R 输 codevision、命令行带项目路径、或把项目文件夹拖进窗口

二、第一次用做什么
   1) 左上角「打开文件夹」→ 选你的代码目录（不要选 C:\ 根目录）
   2) 点「体检」，先看这台机器能不能把它跑起来
   3) 中间编辑器改代码 → Ctrl+S 保存
   4) 想变成能装的东西：点「编译打包」→ 选预设 → 开始构建

三、接本地大模型（可选，不接也能用全部编辑/调试能力）
   工具支持任意 OpenAI 兼容的本地网关（Ollama / LM Studio / vLLM / llama.cpp / 自建网关）。
   面板里点「自动找」会扫本机常见端口；扫到了就能直接拉模型清单、探工具通道、存成默认。
   想指定自己的网关，就在这个文件里写（只在自己机器上，不进程序目录）：
       %LOCALAPPDATA%\CodeVision\gateway.json
       { "base": "http://127.0.0.1:<你的端口>", "gateway": "", "keyFile": "", "line": "tangyuan" }
   密钥不写进程序：用环境变量 CVS_TY_API_KEY，或 keyFile 指向你自己的密钥文件。

四、你的数据放在哪
   %LOCALAPPDATA%\CodeVision —— 最近打开的项目、窗口位置、界面配置、应用日志。
   不写进程序目录，所以整个文件夹放到哪都能用。
   日志：%LOCALAPPDATA%\CodeVision\logs\app-*.log（起不来时看它）

五、给别人用 / 换电脑
   整个 CodeVisionStudio 文件夹一起拷走（窗口 exe、cvs-server.exe、public 缺一不可）。
   目标机器不需要装 Node.js；只需有 Microsoft Edge WebView2 运行时
   （Win10/11 自带；没有的话装一次 "Microsoft Edge WebView2 Runtime" 即可）。

六、从任何一端都能把应用拉起来（不用浏览器）
   应用是原生窗口，谁来"叫"它都行，四条路都指向同一个窗口实例：
   1) 桌面图标 / 开始菜单 —— 双击即开。
   2) Win+R 输入 codevision 回车 —— 等价于双击图标（安装器已登记 App Paths）。
   3) 命令行带上项目路径 —— 直接开窗并把这个项目打开：
          "C:\Users\<你>\AppData\Local\Programs\CodeVisionStudio\CodeVisionStudio.exe" "D:\work\my-app"
      或安装目录里的 cvs.cmd：
          cvs open "D:\work\my-app"
   4) 资源管理器里把项目文件夹拖进已开的窗口 —— 整窗任意位置都能接（只接文件夹，单个文件不接）。
   关键点：已经开着的时候再走 2/3/4 都**不会再开第二个窗口**，而是把项目交给已经开着的那一份打开
   （外壳把自己的 pid+端口写进 %LOCALAPPDATA%\CodeVision\run.json，第二个进程读它并调 /api/projects/open）。

七、新智能体端侧接入（三种接法，按客户端能力挑一个）
   A. stdio（最常见：客户端自己拉起 cvs-server.exe）——Claude Desktop / Cursor / Cline / Cherry Studio 等
      在客户端的 mcpServers 配置里写（Windows 路径要用双反斜杠）：
          "codevision": {
            "command": "C:\\Users\\<你>\\AppData\\Local\\Programs\\CodeVisionStudio\\cvs-server.exe",
            "args": ["--mcp", "--root", "D:\\work\\my-app"],
            "env": {}
          }
      · --root 决定这个会话的项目根；也可以不写，改用 "env": { "CVS_ROOT": "D:\\work\\my-app" }，
        或者干脆让智能体先调一次 cvs_open（入参键是 path）。
      · 客户端不会替你设 cwd 的话一定要给 --root 或 CVS_ROOT，否则它只能等 cvs_open。
   B. HTTP（客户端只支持远程 HTTP MCP，或你想用 curl/fetch 直接打）：
          地址 http://127.0.0.27:<当前实例端口>/api/mcp   （POST JSON-RPC 2.0，端口随机、界面不外显）
          真实端口在应用内「接入其他 AI」面板点「复制客户端配置 / 复制自检命令」时才带上。
      自检一条（能列出 16 个工具就是通了）：
          curl -s -X POST http://127.0.0.27:<端口>/api/mcp -H "Content-Type: application/json" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}"
   C. 随包 Python 客户端（不依赖 mcp SDK，带安全沙箱）：
          cvs test "D:\work\my-app"                      # 一行冒烟：握手 + 工具表 + status + health
          python tools\cvs_client\cvs.py -w "D:\work\my-app" call cvs_context --arg query=登录校验
      适合自动化脚本 / 自研 Agent；写盘必须人发票（grant），详见第九节。
   并发说明（实测）：应用窗口开着的同时，智能体侧再起一份 cvs-server.exe --mcp 完全可行，
   两者是独立进程，stdio 那份不占端口，不会抢窗口。两边看到的是同一份项目目录。

八、在工具侧把智能体"喊进来"
   「接入其他 AI」面板就是干这个的，三颗按钮：
   · 复制客户端配置 —— 整段 mcpServers JSON，粘到任意 MCP 客户端即可；
   · 复制一句话指令 —— 一段可直接粘进任何 AI 对话框的话（含真实命令/地址、当前项目根、
     以及"先 cvs_status / 改代码先看 diff 再确认"的红线），对方照着做就能接上；
   · 自测连接 —— 当场在应用里打一次 tools/list，看到 16 个工具说明链路是通的（不通会报原因）。
   顺序建议：先在应用里「打开文件夹」，再点「复制一句话指令」给那个智能体——它拿到的 root 就是当前项目，
   不用再教它 cvs_open。
   唤醒智能体（2.6.21）：面板下面一栏「唤醒智能体」，读 %LOCALAPPDATA%\CodeVision\agent.json 的 targets：
        { "targets": [ { "name": "元宝", "exe": "D:\\Program Files\\Tencent\\Yuanbao\\yuanbao.exe", "paste": true } ] }
   点「唤醒」＝外壳启动或举起那个程序 → 把同一段一句话指令放剪贴板 → 贴到它的输入框（paste=true 时）。
   · 不按回车、不发送：发不发由你决定；
   · 粘贴前外壳校验「前台窗口属于目标进程」，对不上就只放剪贴板不按键（防止指令打进别的窗口）；
   · 没有 targets 时点「生成 agent.json 模板」，把 exe 改成你要唤起的程序，保存后点 ⟳ 刷新。
   · 注意：目标程序本身得是 MCP 客户端才接得进来。像元宝桌面版目前没有 MCP 入口，唤醒后它能"看到指令"，
     但没法真去起 cvs-server 或 POST /api/mcp —— 那种情况请换 MCP 客户端，或用 tools\cvs_client 直接跑。

九、给脚本用（tools\cvs_client，需 Python 3.8+，无需 pip 装包）
       python cvs.py -w "<项目>" smoke                          # 只读看家（握手/工具表/状态/体检）
       python cvs.py -w "<项目>" call cvs_graph                 # 统一调用口：工具不硬编码，跟着服务端走
       python cvs.py -w "<项目>" grant --op cvs_apply --ttl 30  # 人发授权票（写盘必须人工确认由这一步执行）
       python cvs.py -w "<项目>" --allow-write call cvs_plan    # 先看 diff
       python cvs.py -w "<项目>" --allow-write call cvs_apply --arg file=src\App.vue --arg confirm=true
   沙箱四层：默认只读 / 授权票 HMAC 校验 / 票绑绝对根（换目录即拒）/ 未看 diff 不许落盘；全部进审计
   （%LOCALAPPDATA%\CodeVision\sandbox\audit.jsonl）。

十、出事怎么办
   · 窗口一闪没了：看 %LOCALAPPDATA%\CodeVision\logs\app-*.log 末尾几行
   · 白屏：public 目录没和 exe 放一起，整个文件夹重新拷一遍
   · 提示缺 WebView2：装 Microsoft Edge WebView2 Runtime 后重开
   · 命令行带路径没反应：说明已经有一份在跑但转发失败，看日志里的"转发项目失败"，关掉窗口重开一次
   · 智能体连不上：先 cvs test "<项目>"；报 --mcp 起不来就看它的 stderr（客户端一般会显示）
   · 杀毒/SmartScreen 拦截：本程序带自签名（发布者名 CodeVision），但自签不在受信任根，
     Windows 仍会显示"未知发布者"，点"仍要运行"即可；要让陌生用户零提示需商业证书。
"@

Set-Content -Path (Join-Path $Out '使用说明.txt') -Value $readme -Encoding utf8 -Force

$wiki = Join-Path $PSScriptRoot '使用说明白皮书.md'
if (Test-Path $wiki) {
  Copy-Item $wiki (Join-Path $Out '使用说明白皮书.md') -Force
  Write-Host "白皮书已随附"
} else {
  # 白皮书是内部文档（含本机路径），不随公开仓库分发；打包时没有就静默跳过
  Write-Host "白皮书未随附（内部文档，不进公开仓库）"
}

# ---------------------------------------------------------------- 2.6.22：构建戳 + 热更新包
# build.txt：给「版本号 + 构建戳」一个可核对来源（安装版也能自证是哪次构建）
$gitRev = ''
try { $gitRev = (git -C $PSScriptRoot rev-parse --short HEAD 2>$null) } catch { $gitRev = '' }
if (-not $gitRev) { $gitRev = 'nogit' }
$builtAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
Set-Content -Path (Join-Path $Out 'build.txt') -Value ($gitRev + ' ' + $builtAt) -Encoding utf8 -Force

# 热更新包 cvs-web-<版本>.zip：**只装 public/**
#   （exe 里的 server/bin 是 pkg 只读快照，换不了，那也是"逻辑升级必须整包重装"的原因）
#   manifest.json 记录逐文件 sha256，客户端按它逐个校验，对不上整包拒收
$hotDir = Join-Path $Out '_hot'
if (Test-Path $hotDir) { Remove-Item $hotDir -Recurse -Force }
New-Item -ItemType Directory -Path (Join-Path $hotDir 'public') -Force | Out-Null
Copy-Item (Join-Path $srcPub '*') (Join-Path $hotDir 'public') -Recurse -Force
$hotFiles = @()
$hotBase = (Join-Path $hotDir 'public')
foreach ($f in (Get-ChildItem $hotBase -Recurse -File)) {
  # 相对路径用 GetRelativePath 算（不能用字符串长度截断：$env:TEMP 是 ADMINI~1 短路径，
  # 而 FileInfo 报的是 Administrator 长路径，长度差 5，截出来就是 public/ublic/xxx 这种错路径）
  $sub = [System.IO.Path]::GetRelativePath($hotBase, $f.FullName).Replace('\', '/')
  $rel = 'public/' + $sub
  $hotFiles += [pscustomobject]@{
    path   = $rel
    size   = $f.Length
    sha256 = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLower()
  }
}
[pscustomobject]@{
  version = $ver
  rev     = $gitRev
  builtAt = $builtAt
  scope   = 'public/'
  files   = $hotFiles
} | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $hotDir 'manifest.json') -Encoding utf8 -Force
$hotZip = Join-Path $PSScriptRoot ('dist\cvs-web-' + $ver + '.zip')
New-Item -ItemType Directory -Path (Split-Path $hotZip -Parent) -Force | Out-Null
if (Test-Path $hotZip) { Remove-Item $hotZip -Force }
Compress-Archive -Path (Join-Path $hotDir '*') -DestinationPath $hotZip -Force
Remove-Item $hotDir -Recurse -Force
Write-Host ("热更新包：" + $hotZip + "（" + [math]::Round((Get-Item $hotZip).Length / 1KB) + " KB，" + $hotFiles.Count + " 个文件）")

$shellSize = [math]::Round((Get-Item $dstShell).Length / 1KB, 0)
$srvSize = [math]::Round((Get-Item $dstServer).Length / 1MB, 1)
$pubSize = [math]::Round(((Get-ChildItem $dstPub -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB, 1)
Write-Host "完成：窗口 ${shellSize}KB + 服务 ${srvSize}MB + public ${pubSize}MB（版本 $ver）"
Get-ChildItem $Out | Select-Object Name, Length | Format-Table -AutoSize
