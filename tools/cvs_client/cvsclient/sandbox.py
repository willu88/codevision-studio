"""安全操作沙箱：策略 + 授权票 + 根绑定 + 先看 diff 再落盘 + 审计。

诚实边界（必须写清）：
  这是"客户端沙箱"，能挡住误操作、越权调用、写错目录、跳过 diff 直接落盘；
  挡不住"有人直接改这个 py 文件或绕过它调服务端"。真正的硬边界要在 cvs-server 侧
  校验票（那一层属核心代码，需 Owner 授权后再动）。所以本层的定位是
  "把规矩做成代码，并且每次都留痕"，不是密码学意义上的隔离。
"""

import hashlib
import hmac
import json
import os
import time

from .errors import (CvsError, DENIED_NO_GRANT, DENIED_OP, DENIED_ROOT,
                     DENIED_NO_PLAN, DENIED_POLICY)

# 只读工具：可以随便调，不产生磁盘改动
READ_ONLY = {
    "cvs_status", "cvs_lines", "cvs_health", "cvs_graph", "cvs_context",
    "cvs_locate", "cvs_lint", "cvs_brief", "cvs_plan",
}
# 会改变会话根的工具：允许调，但会清掉"已看过 diff"的标记
STATE_TOOLS = {"cvs_open"}
# 需要授权票的写盘类工具
WRITE_TOOLS = {
    "cvs_apply", "cvs_rewrite", "cvs_rewrite_apply", "cvs_exec", "cvs_undo",
}
PLAN_TOOLS = {"cvs_plan", "cvs_brief"}


def _home():
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
        return os.path.join(base, "CodeVision", "sandbox")
    return os.path.expanduser("~/.codevision/sandbox")


class Sandbox:
    def __init__(self, root, allow_write=False):
        self.dir = _home()
        self.root = self._real(root)
        self.allow_write = allow_write
        self.plan_seen = False
        self.log_path = os.path.join(self.dir, "audit.jsonl")
        os.makedirs(self.dir, exist_ok=True)

    # ---------- 基础 ----------
    @staticmethod
    def _real(p):
        try:
            return os.path.realpath(os.path.abspath(p))
        except Exception:
            return p

    def _secret(self):
        p = os.path.join(self.dir, "secret.key")
        if not os.path.exists(p):
            with open(p, "w", encoding="utf-8") as f:
                f.write(hashlib.sha256(os.urandom(32)).hexdigest())
            try:
                os.chmod(p, 0o600)
            except Exception:
                pass
        with open(p, "r", encoding="utf-8") as f:
            return f.read().strip()

    def _grant_path(self):
        return os.path.join(self.dir, "grant.json")

    def _sig(self, body):
        return hmac.new(self._secret().encode(), json.dumps(body, sort_keys=True,
                        ensure_ascii=False).encode(), hashlib.sha256).hexdigest()

    # ---------- 发票（人来做） ----------
    def mint_grant(self, ops, ttl_minutes=60, root=None):
        root = self._real(root or self.root)
        body = {
            "v": 1,
            "root": root,
            "ops": sorted(ops),
            "created": int(time.time()),
            "expires": int(time.time()) + int(ttl_minutes) * 60,
        }
        grant = dict(body)
        grant["sig"] = self._sig(body)
        with open(self._grant_path(), "w", encoding="utf-8") as f:
            json.dump(grant, f, ensure_ascii=False, indent=2)
        self.audit({"event": "grant_minted", "root": root, "ops": sorted(ops),
                    "ttl_min": ttl_minutes})
        return grant

    def revoke(self):
        p = self._grant_path()
        if os.path.exists(p):
            os.remove(p)
        self.audit({"event": "grant_revoked"})

    def read_grant(self):
        p = self._grant_path()
        if not os.path.exists(p):
            return None
        try:
            with open(p, "r", encoding="utf-8") as f:
                g = json.load(f)
        except Exception:
            return None
        body = {k: v for k, v in g.items() if k != "sig"}
        if not hmac.compare_digest(str(g.get("sig") or ""), self._sig(body)):
            return None
        return g

    # ---------- 判定 ----------
    def precheck(self, tool, args=None):
        if tool in PLAN_TOOLS:
            return  # 只读且是 diff 前置
        if tool in STATE_TOOLS:
            self.plan_seen = False
            return
        if tool in READ_ONLY and tool not in WRITE_TOOLS:
            return
        # 其余（写盘类 + 未知工具）一律 fail-closed，按写盘处理
        if not self.allow_write:
            raise CvsError(DENIED_POLICY, f"策略为只读，拒绝 {tool}（如需写入请先人发授权票）")
        g = self.read_grant()
        if not g:
            raise CvsError(DENIED_NO_GRANT, "没有有效授权票：请人在工具里点「允许写入」或跑 cvs.py grant")
        if int(g.get("expires") or 0) <= int(time.time()):
            raise CvsError(DENIED_NO_GRANT, "授权票已过期")
        if self._real(g.get("root") or "") != self.root:
            raise CvsError(DENIED_ROOT, f"票的根是 {g.get('root')}，当前根是 {self.root}")
        if tool not in (g.get("ops") or []):
            raise CvsError(DENIED_OP, f"票未授权该操作：{tool}（已授权 {g.get('ops')}）")
        if tool not in PLAN_TOOLS and not self.plan_seen:
            raise CvsError(DENIED_NO_PLAN, f"未先看 diff 就要落盘：先调 cvs_plan/cvs_brief 再 {tool}")

    def note_plan(self):
        self.plan_seen = True

    # ---------- 审计 ----------
    def audit(self, event):
        try:
            event = dict(event)
            event.setdefault("ts", time.strftime("%Y-%m-%d %H:%M:%S"))
            with open(self.log_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(event, ensure_ascii=False) + "\n")
        except Exception:
            pass
