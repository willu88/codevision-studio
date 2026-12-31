"""错误分类：所有失败都带 code，Agent 能据此决定下一步，而不是盲重试。"""

RPC_ERROR           = "RPC_ERROR"            # 协议层/服务端返回 error
TOOL_ERROR          = "TOOL_ERROR"           # 工具返回 ok:false
NEED_GRANT          = "NEED_GRANT"           # 工具侧要求授权（cvs_exec 等）
GATE_REQUIRED       = "GATE_REQUIRED"        # 工具侧闸门未过（缺 confirm 等）
DENIED_NO_GRANT     = "DENIED_NO_GRANT"      # 沙箱：没有有效授权票
DENIED_OP           = "DENIED_OP"            # 沙箱：该工具不在票允许的操作集
DENIED_ROOT         = "DENIED_ROOT"          # 沙箱：票的根与当前工作根不一致
DENIED_NO_PLAN      = "DENIED_NO_PLAN"       # 沙箱：未先看 diff 就要落盘
DENIED_POLICY       = "DENIED_POLICY"        # 沙箱：策略禁止（默认只读）
TIMEOUT             = "TIMEOUT"              # 调用超时
DEAD                = "DEAD"                 # 进程已退出
PROTOCOL            = "PROTOCOL"             # 帧/协议不符


class CvsError(Exception):
    def __init__(self, code, message, data=None):
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.data = data or {}

    def __str__(self):
        return f"[{self.code}] {self.message}"
