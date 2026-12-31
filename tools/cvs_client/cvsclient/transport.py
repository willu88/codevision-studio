"""传输层：只做起进程、按行收发、按 id 配对、排水、超时。
工具语义一个字都不管——工具清单从 tools/list 拿，调用只走 call()。
"""

import json
import os
import subprocess
import threading
import time

from .errors import CvsError, RPC_ERROR, PROTOCOL, TIMEOUT, DEAD


class _Slot:
    __slots__ = ("ev", "msg")

    def __init__(self):
        self.ev = threading.Event()
        self.msg = None


class McpTransport:
    def __init__(self, exe, cwd, log_path, client_name="cvs-sandbox", protocol="2025-06-18",
                 default_timeout=20.0):
        self.exe = exe
        self.cwd = cwd
        self.log_path = log_path
        self.client_name = client_name
        self.protocol = protocol
        self.default_timeout = default_timeout
        self._p = None
        self._lock = threading.Lock()
        self._pending = {}
        self._id = 0
        self._dead = False
        self.tools = []
        self.server_info = {}
        self.protocol_returned = None
        self._logf = None
        self._loglock = threading.Lock()

    # ---------- 日志 ----------
    def log(self, text):
        try:
            os.makedirs(os.path.dirname(self.log_path), exist_ok=True)
            with self._loglock:
                with open(self.log_path, "a", encoding="utf-8") as f:
                    f.write(time.strftime("%H:%M:%S") + "  " + text + "\n")
        except Exception:
            pass

    # ---------- 生命周期 ----------
    def start(self):
        if self._p is not None:
            return self
        flags = 0
        if os.name == "nt":
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self._p = subprocess.Popen(
            [self.exe, "--mcp"],
            cwd=self.cwd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
            creationflags=flags,
        )
        self.log(f"起进程 pid={self._p.pid} cwd={self.cwd}")
        threading.Thread(target=self._read_stdout, daemon=True).start()
        # 必须有线程持续读 stderr：不读则管道缓冲写满会把双方一起卡死
        threading.Thread(target=self._drain_stderr, daemon=True).start()
        self._initialize()
        self._load_tools()
        return self

    def close(self):
        if self._p is None:
            return
        try:
            if self._p.stdin:
                self._p.stdin.close()
        except Exception:
            pass
        try:
            self._p.wait(timeout=3)
        except Exception:
            try:
                self._p.terminate()
                self._p.wait(timeout=3)
            except Exception:
                try:
                    self._p.kill()
                except Exception:
                    pass
        self._dead = True
        self.log("进程已退出")

    def __enter__(self):
        return self.start()

    def __exit__(self, *a):
        self.close()

    # ---------- 收发 ----------
    def _send(self, obj):
        if self._p is None or self._p.stdin is None:
            raise CvsError(DEAD, "进程未启动")
        data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
        try:
            self._p.stdin.write(data)
            self._p.stdin.flush()
        except Exception as ex:
            self._dead = True
            raise CvsError(DEAD, f"写入失败：{ex}")

    def _read_stdout(self):
        try:
            for raw in self._p.stdout:
                line = raw.decode("utf-8", "replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    self.log("非 JSON 帧（丢弃）：" + line[:200])
                    continue
                rid = msg.get("id")
                if rid is None:
                    # 通知帧（日志/进度/list_changed）：按 id 配对模型下直接丢弃并留痕
                    self.log("通知帧（丢弃）：" + line[:160])
                    continue
                with self._lock:
                    slot = self._pending.pop(rid, None)
                if slot is not None:
                    slot.msg = msg
                    slot.ev.set()
                else:
                    self.log("孤儿响应（丢弃）：" + line[:160])
        finally:
            self._dead = True
            with self._lock:
                slots = list(self._pending.values())
                self._pending.clear()
            for s in slots:
                s.ev.set()

    def _drain_stderr(self):
        try:
            for raw in self._p.stderr:
                txt = raw.decode("utf-8", "replace").rstrip()
                if txt:
                    self.log("[stderr] " + txt)
        except Exception:
            pass

    def request(self, method, params=None, timeout=None):
        if self._dead:
            raise CvsError(DEAD, f"进程已退出，无法调用 {method}")
        timeout = timeout or self.default_timeout
        with self._lock:
            self._id += 1
            rid = self._id
            slot = _Slot()
            self._pending[rid] = slot
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}})
        if not slot.ev.wait(timeout):
            with self._lock:
                self._pending.pop(rid, None)
            raise CvsError(TIMEOUT, f"{method} 超时 {timeout}s")
        if slot.msg is None:
            raise CvsError(DEAD, f"{method} 未收到响应（进程退出）")
        if "error" in slot.msg:
            err = slot.msg["error"] or {}
            raise CvsError(RPC_ERROR, str(err.get("message") or err), err.get("data"))
        return slot.msg.get("result") or {}

    def notify(self, method, params=None):
        self._send({"jsonrpc": "2.0", "method": method, "params": params or {}})

    # ---------- 协议 ----------
    def _initialize(self):
        res = self.request("initialize", {
            "protocolVersion": self.protocol,
            "capabilities": {},
            "clientInfo": {"name": self.client_name, "version": "1.0.0"},
        }, 40)
        self.server_info = res.get("serverInfo") or {}
        self.protocol_returned = res.get("protocolVersion")
        # 服务端是"照抄客户端"实现：回显一致只说明握手通，不说明它支持该版本
        if self.protocol_returned != self.protocol:
            self.log(f"协议回显不一致：请求 {self.protocol} → 返回 {self.protocol_returned}")
        try:
            self.notify("notifications/initialized", {})
        except Exception:
            pass

    def _load_tools(self):
        res = self.request("tools/list", {}, 30)
        self.tools = [t.get("name") for t in (res.get("tools") or [])]
        self.log(f"工具数={len(self.tools)}")

    # ---------- 工具调用 ----------
    def call(self, name, args=None, timeout=None):
        if name not in self.tools:
            raise CvsError(PROTOCOL, f"工具不存在：{name}（本机服务端现报 {len(self.tools)} 个）")
        res = self.request("tools/call", {"name": name, "arguments": args or {}}, timeout)
        if res.get("isError"):
            raise CvsError(RPC_ERROR, "工具执行报错", res)
        texts = []
        for c in (res.get("content") or []):
            if c.get("type") == "text":
                texts.append(c.get("text") or "")
        raw = "\n".join(texts).strip()
        if not raw:
            return {}
        try:
            payload = json.loads(raw)
        except Exception:
            return {"_text": raw}
        if isinstance(payload, dict) and payload.get("ok") is False:
            code = str(payload.get("error") or payload.get("code") or "TOOL_ERROR")
            raise CvsError(code, str(payload.get("message") or payload.get("reason") or raw)[:400], payload)
        return payload
