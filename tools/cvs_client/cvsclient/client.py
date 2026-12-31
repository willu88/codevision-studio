"""CvsClient：传输层 + 沙箱，对外只暴露 tools() 与 call()。"""

import os

from .errors import CvsError, TOOL_ERROR
from .sandbox import Sandbox, PLAN_TOOLS, WRITE_TOOLS
from .transport import McpTransport

# 仓库根（本文件 → cvsclient → cvs_client → tools → 仓库根）；装进 site-packages 时无意义，仅作候选
_REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

DEFAULT_EXE_CANDIDATES = [
    os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "CodeVisionStudio", "cvs-server.exe"),
    os.path.join(_REPO, "dist", "CodeVisionStudio.exe"),
    os.path.join(_REPO, "shell", "out", "CodeVisionStudio.exe"),
]


def _find_exe(exe=None):
    if exe:
        return exe
    env = os.environ.get("CVS_EXE")
    if env:
        return env
    for p in DEFAULT_EXE_CANDIDATES:
        if os.path.exists(p):
            return p
    raise CvsError(TOOL_ERROR, "找不到 cvs-server.exe，请用 exe= 或环境变量 CVS_EXE 指定")


class CvsClient:
    def __init__(self, workspace, exe=None, allow_write=False, protocol="2025-06-18",
                 log_path=None, timeout=20.0):
        self.workspace = os.path.realpath(os.path.abspath(workspace))
        self.exe = _find_exe(exe)
        home = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                            "CodeVision", "sandbox")
        os.makedirs(home, exist_ok=True)
        self.log_path = log_path or os.path.join(home, "client.log")
        self.timeout = timeout
        self.sandbox = Sandbox(self.workspace, allow_write=allow_write)
        self.tr = McpTransport(self.exe, self.workspace, self.log_path,
                               protocol=protocol, default_timeout=timeout)

    # ---------- 生命周期 ----------
    def start(self):
        self.tr.start()
        self.sandbox.audit({"event": "session_start", "exe": self.exe, "root": self.workspace,
                            "allow_write": self.sandbox.allow_write,
                            "tools": len(self.tr.tools)})
        return self

    def close(self):
        try:
            self.tr.close()
        finally:
            self.sandbox.audit({"event": "session_end"})

    def __enter__(self):
        return self.start()

    def __exit__(self, *a):
        self.close()

    # ---------- 只读视图 ----------
    @property
    def tools(self):
        return list(self.tr.tools)

    @property
    def server_info(self):
        return dict(self.tr.server_info)

    @property
    def protocol(self):
        return self.tr.protocol_returned

    # ---------- 唯一调用口 ----------
    def call(self, name, args=None, timeout=None):
        args = dict(args or {})
        try:
            self.sandbox.precheck(name, args)
        except CvsError as e:
            self.sandbox.audit({"event": "denied", "tool": name, "code": e.code, "why": e.message})
            raise
        res = self.tr.call(name, args, timeout)
        if name in PLAN_TOOLS:
            self.sandbox.note_plan()
        if name == "cvs_open" and isinstance(args.get("path"), str):
            new_root = os.path.realpath(os.path.abspath(args["path"]))
            if new_root != self.workspace:
                self.workspace = new_root
                self.sandbox.root = new_root
                self.sandbox.plan_seen = False
                self.sandbox.audit({"event": "root_changed", "root": new_root})
        self.sandbox.audit({"event": "call", "tool": name,
                            "write": name in WRITE_TOOLS,
                            "ok": res.get("ok", True)})
        return res

    # ---------- 便于人读的短写 ----------
    def status(self):
        return self.call("cvs_status")

    def health(self):
        return self.call("cvs_health")

    def brief(self, **kw):
        return self.call("cvs_brief", kw)

    def plan(self, **kw):
        return self.call("cvs_plan", kw)
