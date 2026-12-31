"""cvsc — CodeVision Studio 的 MCP 客户端（裸 JSON-RPC + 安全操作沙箱）

设计取向（对照元宝那份 cvslib）：
  保留：不依赖 mcp SDK（绕开 2.0.0 删类）、content[].text 自动解析、with 上下文管进程
  补掉：工具不硬编码（动态 tools/list）、stderr 排水、按 id 配对丢通知帧、硬超时、
        错误分类、root 绑定、写入需人发票、审计落盘
  新增：安全操作沙箱（策略 + 授权票 + 根绑定 + 先 diff 再落盘 + 审计）

对外只两个调用口：tools() / call(name, **args)
"""

from .errors import CvsError                # noqa: F401
from .sandbox import Sandbox                # noqa: F401
from .client import CvsClient               # noqa: F401

__all__ = ["CvsClient", "CvsError", "Sandbox"]
__version__ = "1.0.0"
