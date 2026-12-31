# CodeVision Studio

**面向智能体编程的本地开发工作台**：原生 Windows 窗口，把项目、代码、真机画面、AI 客户端接进同一个工作面，人改和 AI 改同一份源码，改动看得见、推不出去也骗不了人。

![主界面](docs/images/screenshot-home.png)

> 现在处于 2.6.21，源码即本文档所在仓库。安装包请到 [Releases](../../releases/latest) 下载 `CodeVisionStudio-Setup-*.exe`。

---

## 它解决什么问题

写代码的时候，人和 AI 之间最大的损耗不是"生成得慢"，而是：

- AI 改完你看不出它改了哪一行，只能整段重读；
- 你想改个字号、挪个位置，得跟 AI 描述半天它才懂；
- 改了前端要重新打包、装包、推真机，一轮 10 分钟，一天只够试几次。

CodeVision Studio 把这三件事压到一处：左边文件树标出"正在编辑哪个文件"，中间代码区用色带标"正常/未保存/有错"，错误行有实底色块并能一键跳第一处；右侧是真机尺寸模拟与可视化排版，改完先在模拟里看，确认了才走编译闸门推真机。

## 三步开始

1. **打开文件夹** —— 选一个含 `package.json` 的目录（或把项目文件夹直接拖进窗口）
2. **运行** —— 工具自动挑空闲端口、起进程、抓日志
3. **体检** —— 跑不起来时先点这里，它会告诉你缺什么、怎么补

命令行也认路径，双击图标、`Win+R` 输 `codevision`、带路径启动，四条路都进同一个窗口实例：

```powershell
CodeVisionStudio.exe "D:\你的项目"
```

## 接入你自己的 AI

工具本身**不含任何模型端点**：界面不显示端口，源码里没有网关地址，本机私有接入只落在 `%LOCALAPPDATA%\CodeVision\gateway.json`。对外只暴露标准 MCP 契约（16 个工具），四种接法：

| 接法 | 做法 | 适合 |
|---|---|---|
| stdio | 客户端配置 `command=安装目录\cvs-server.exe`、`args=["--mcp","--root","<项目>"]` | Claude Desktop / Cursor / Cline / Cherry Studio |
| HTTP | `POST http://127.0.0.27:<随机端口>/api/mcp`（JSON-RPC 2.0） | 已有 HTTP 通道的自研 Agent |
| 随包客户端 | `tools\cvs_client`（Python 3.8+，零 pip 依赖，带安全沙箱四层） | 要写脚本 / 自己的 Agent |
| 面板一键 | 应用内「接入其他 AI」：复制客户端配置 / 复制一句话指令 / 自测连接 | 不想手工拼 JSON 的人 |

2.6.21 起还多一条：**工具侧一键唤醒外部客户端**。在 `%LOCALAPPDATA%\CodeVision\agent.json` 里登记目标程序，点「唤醒」＝把目标举到前台、按窗口比例点进它的输入框、把那段一句话指令粘进去（**不回车、不发送**）；粘贴前校验前台窗口 pid 必须等于目标 pid，对不上就只放剪贴板。注意：目标本身得是 MCP 客户端，唤醒只负责"把指令送到它的输入框"，不替它连上。

MCP 工具清单（`tools/list` 实取，不硬编码）：`cvs_open` `cvs_status` `cvs_lines` `cvs_health` `cvs_plan` `cvs_apply` `cvs_undo` `cvs_brief` `cvs_graph` `cvs_context` `cvs_locate` `cvs_lint` `cvs_run` `cvs_rewrite` `cvs_rewrite_apply` `cvs_exec`。

## 写盘闸门

AI 想改你的源码，必须走：**先看 diff → 你说应用 → 才落盘**。没有票、没看过 diff、票根与当前项目根不一致，一律拒绝（`DENIED_NO_GRANT` / `DENIED_NO_PLAN` / `DENIED_ROOT`），并留 `audit.jsonl`。

## 安装与签名

- 支持 Win10/11 x64，需 WebView2 Runtime（多数机器已内置）
- 静默安装：`CodeVisionStudio-Setup-2.6.21.exe /S /D=<目录> /NOLAUNCH`；卸载 `/UNINSTALL`
- 当前为**自签证书**（`CN=CodeVision Studio Self-Signed`），首次运行 Windows 会提示"未知发布者"：点「更多信息 → 仍要运行」。校验下载完整性见 Release 页的 `SHA256SUMS.txt`

## 仓库结构

```
bin/            打包入口（pkg → cvs-server.exe）
server/         Node 服务：HTTP 路由、MCP 服务端、补丁引擎、沙箱与授权
public/         前端：index 工作台、desk 编辑台、可视化排版
shell/          C# 原生外壳（WebView2、整窗拖放、单实例转发、唤醒）
installer/      向导式安装器（C# WinForms）
tools/          cvs.cmd 命令行入口 + cvs_client 随包 Python 客户端
test/           单元与端到端测试
docs/           设计记录与截图
```

## 自己构建

```powershell
# 1. 外壳
pwsh -NoProfile -File .\shell\构建外壳.ps1
# 2. 服务（pkg 打成单文件）
npx --yes pkg bin\studio.js --targets node18-win-x64 --output dist\CodeVisionStudio.exe
# 3. 组装 + 安装器（先签再压，顺序不能反）
pwsh -NoProfile -File .\make-dist.ps1 -Out "$env:TEMP\cvs-stage"
pwsh -NoProfile -File .\installer\构建安装器.ps1
```

## 许可证

仓库当前为私有，未附开源许可证；使用与分发授权请联系作者。要开源时再加 `LICENSE`。
