"""cvs.py — CodeVision Studio MCP 客户端命令行（取元宝版之利，补其缺失，加安全沙箱）

用法：
  python cvs.py tools                         看服务端现报工具清单（不硬编码）
  python cvs.py status                        查状态
  python cvs.py health                        体检
  python cvs.py call cvs_graph               统一调用口（任意工具，不新增方法）
  python cvs.py call cvs_open --arg path=D:\\电脑注入手机\\demo-todo
  python cvs.py grant --op cvs_apply --op cvs_plan --ttl 30 --root <项目>   ← 人发票
  python cvs.py policy                        看当前策略与票状态
  python cvs.py revoke                        收回授权
  python cvs.py audit -n 20                   看审计
  python cvs.py smoke                         只读冒烟（tools/status/health）

写盘类工具（cvs_apply / cvs_rewrite / cvs_rewrite_apply / cvs_exec / cvs_undo）
默认被拒；要写必须：人先 grant → 会话 allow_write=True → 先 cvs_plan/cvs_brief 看 diff → 再写。
"""

import argparse
import json
import os
import sys

if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from cvsclient import CvsClient, CvsError          # noqa: E402
from cvsclient.sandbox import Sandbox, WRITE_TOOLS  # noqa: E402


def _print(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def _parse_args(pairs):
    out = {}
    for p in pairs or []:
        if "=" not in p:
            raise SystemExit(f"--arg 需要 k=v：{p}")
        k, v = p.split("=", 1)
        if v.lower() in ("true", "false"):
            v = (v.lower() == "true")
        out[k] = v
    return out


def main(argv):
    ap = argparse.ArgumentParser(prog="cvs.py", description="CodeVision Studio MCP 客户端")
    ap.add_argument("-w", "--workspace", default=os.getcwd(), help="项目根（同时作为子进程 cwd）")
    ap.add_argument("--exe", default=None)
    ap.add_argument("--allow-write", action="store_true", help="本次会话允许写盘（仍需有效授权票 + 先看 diff）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("tools")
    sub.add_parser("status")
    sub.add_parser("health")
    sub.add_parser("smoke")

    c = sub.add_parser("call")
    c.add_argument("name")
    c.add_argument("--arg", action="append")

    g = sub.add_parser("grant", help="人给这个项目发授权票")
    g.add_argument("--op", action="append", required=True, help="允许的工具名，可多次")
    g.add_argument("--ttl", type=int, default=30, help="有效分钟数")
    g.add_argument("--root", default=None)

    sub.add_parser("revoke")
    sub.add_parser("policy")

    a = sub.add_parser("audit")
    a.add_argument("-n", type=int, default=15)

    args = ap.parse_args(argv)

    # 发票/查看票不需要起进程
    if args.cmd in ("grant", "revoke", "policy", "audit"):
        sb = Sandbox(args.workspace, allow_write=True)
        if args.cmd == "grant":
            print("已发授权票：")
            _print(sb.mint_grant(args.op, args.ttl, args.root))
        elif args.cmd == "revoke":
            sb.revoke()
            print("授权票已收回")
        elif args.cmd == "policy":
            g = sb.read_grant()
            _print({"root": sb.root, "allow_write": sb.allow_write,
                    "write_tools": sorted(WRITE_TOOLS),
                    "grant": g})
        else:
            p = sb.log_path
            if not os.path.exists(p):
                print("（无审计记录）")
                return 0
            lines = open(p, encoding="utf-8").read().splitlines()[-args.n:]
            print("\n".join(lines))
        return 0

    with CvsClient(args.workspace, exe=args.exe, allow_write=args.allow_write) as cli:
        print(f"# exe={cli.exe}  root={cli.workspace}  allow_write={args.allow_write}")
        print(f"# server={cli.server_info.get('name')} {cli.server_info.get('version')}  "
              f"protocol={cli.protocol}  tools={len(cli.tools)}")
        if args.cmd == "tools":
            _print(cli.tools)
        elif args.cmd == "status":
            _print(cli.status())
        elif args.cmd == "health":
            _print(cli.health())
        elif args.cmd == "smoke":
            _print({"tools": len(cli.tools),
                    "status_ok": cli.status().get("ok"),
                    "health_ok": cli.health().get("ok")})
        elif args.cmd == "call":
            _print(cli.call(args.name, _parse_args(args.arg)))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except CvsError as e:
        print(f"失败：{e}", file=sys.stderr)
        sys.exit(2)
