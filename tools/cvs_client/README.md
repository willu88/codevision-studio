# cvs_client —— 裸 JSON-RPC 客户端 + 安全操作沙箱

取元宝那版 `cvslib` 的长处，补掉它缺的那几处"只在运行时才炸"的地方，再把写盘这件事交给沙箱管。

## 元宝版 → 本版对照

| 维度 | 元宝版 | 本版做法 | 为什么 |
|---|---|---|---|
| 工具清单 | 硬编码 16 个快捷方法 | `tools()` 从 `tools/list` 动态拿；调用只有 `call(name, **args)` | 工具集已从 15 变到 16，写死方法每次升级都要改；方法只有 2 个，永不膨胀 |
| 协议号 | 打印 `protocol` 当校验 | 只在日志里记"请求 vs 回显"，不一致留痕 | 服务端是照抄客户端实现，回显必然相等，拿它判兼容是假信号 |
| 非响应帧 | 未处理 | 按 `id` 配对，无 `id` 的通知帧丢弃并留痕 | 服务端会推 `notifications/*`，混当结果会串包 |
| stderr | 未处理 | 独立线程持续排水到 `sandbox/client.log` | 不排水，管道缓冲写满会把服务端和你自己一起卡死 |
| 进程寿命 | `with` 正常退出 | `stdin close → wait 3s → terminate → kill` | Windows 上不收拾会留 `cvs-server.exe` 僵尸 |
| 失败语义 | 一律 `CvsError` | 8 类 `code`（NEED_GRANT / GATE_REQUIRED / DENIED_* / TIMEOUT / DEAD / PROTOCOL / RPC_ERROR / TOOL_ERROR） | Agent 要能分辨"该去申请授权"还是"该改参数" |
| 写盘闸门 | 客户端 `confirm=True` 默认 | 见下面四层沙箱 | `confirm` 是调用方自己填的，不防"Agent 自己决定写" |
| 编码 | 未明确 | 全程 UTF-8（stdin/out 二进制读写，日志 utf-8） | 本机实测服务端日志在管道里是乱码，不显式指定就会收垃圾 |

## 沙箱四层

1. **策略（默认只读）**：`READ_ONLY` 九件只读工具随调；其余一律 fail-closed 按写盘处理，`--allow-write` 没开就直接 `DENIED_POLICY`。
2. **授权票（人发票）**：`python cvs.py grant --op cvs_apply --ttl 30 --root <项目>`，票用本机 secret 做 HMAC，落在 `%LOCALAPPDATA%\CodeVision\sandbox\grant.json`；过期/被改/根不符全部失效。
3. **根绑定 + 先看 diff**：票绑绝对根，写盘前比对当前根（换目录即 `DENIED_ROOT`）；没先调 `cvs_plan`/`cvs_brief` 就写 → `DENIED_NO_PLAN`；`cvs_open` 换根会清掉已看 diff 的标记。
4. **审计**：每次 session / 调用 / 拒绝 / 发票 / 收票都进 `audit.jsonl`，带时间、根、工具、拒绝原因。

## 诚实边界

这是**客户端沙箱**：能挡误操作、越权、写错目录、跳过 diff 直接落盘，并留全痕迹；
挡不住"有人直接改这个 py 或绕过它直连服务端"。真正的硬边界要在 `cvs-server` 侧校验票，
那一层属核心代码，需 Owner 授权后再动。**所以它现在的定位是"规矩写成代码 + 每步留痕"，不是密码学隔离。**

## 用法

```bash
# 只读
python cvs.py -w "D:\电脑注入手机\demo-todo" smoke
python cvs.py -w "<项目>" call cvs_graph

# 人发票（这一步就是"人确认"，写盘必须人工确认这条规矩由这里执行）
python cvs.py -w "<项目>" grant --op cvs_apply --op cvs_rewrite_apply --ttl 30

# 带写入的会话，必须先看 diff
python cvs.py -w "<项目>" --allow-write call cvs_plan --arg limit=3
python cvs.py -w "<项目>" --allow-write call cvs_apply --arg file=src\App.vue --arg confirm=true

# 收回 / 查审计
python cvs.py -w "<项目>" revoke
python cvs.py audit -n 20
```

## 已验证（2026-12-30）

- `smoke`：`server=codevision-studio 2.6.18`、`tools=16`、`status_ok=true`、`health_ok=true`。
- 拒绝链四条全部按预期：`DENIED_POLICY`（只读会话落盘）、`DENIED_NO_GRANT`（无票）、`DENIED_NO_PLAN`（有票没看 diff）、`DENIED_ROOT`（换根）。
- 全流程未产生任何磁盘写入。
