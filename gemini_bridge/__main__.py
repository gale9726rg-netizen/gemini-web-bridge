"""命令行：python -m gemini_bridge <命令>

  serve                         启动本地桥接服务（插件和工作流都连它）
  gen   "提示词" [-r a.jpg] -o out  提交并等待，打印结果路径（参考图可选）
  submit "提示词" -r a.jpg       只入队，打印任务 id
  batch jobs.json [--wait]      批量入队（JSON 数组，字段同 /api/jobs）
  import-txt <目录>              兼容旧 Banner 项目的 ready/*.txt 任务
  status / list / retry <id> / cancel <id> / pause / resume
  diag                          查看插件最近一次「诊断」报告
  selectors [--init]            查看选择器覆盖；--init 生成可编辑的 selectors.json 模板
  prune [--days 30]             清理工作区中旧的历史任务 JSON、日志、诊断与失败现场（不删输出图）
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import webbrowser
from pathlib import Path

from .client import DEFAULT_URL, BridgeError, GeminiBridgeClient


def _print(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def _post(args) -> dict:
    opts = {}
    for key in ("output_dir", "output_name", "tag"):
        if getattr(args, key, None):
            opts[key] = getattr(args, key)
    if getattr(args, "provider", None):
        opts["provider"] = args.provider
    if args.no_temp:
        opts["temporary_chat"] = False
    elif getattr(args, "temp", False):
        opts["temporary_chat"] = True
    if getattr(args, "overwrite", False):
        opts["overwrite"] = True
    if getattr(args, "edit", None):
        opts["edits"] = args.edit
    opts["max_attempts"] = args.attempts
    opts["timeout_sec"] = args.timeout
    return opts


def _read_prompt(value: str) -> str:
    path = Path(value)
    if len(value) < 260 and path.suffix.lower() in (".txt", ".md") and path.is_file():
        return path.read_text(encoding="utf-8")
    return value


SELECTORS_TEMPLATE = {
    "_说明": "覆盖插件内置的 Gemini 页面选择器。列表项会排在默认值前面优先尝试；正则写成 \"/表达式/标志\"。以 _ 开头的键是注释。保存后约 10 秒自动生效。可用的键见同目录 selectors.default.json。",
    "_示例_editor": ["rich-textarea div[contenteditable='true']"],
    "_示例_quotaText": "/limit resets|已达到.{0,8}限额/i",
    "editor": [],
    "sendButton": [],
    "newChat": [],
    "tempChat": [],
    "uploadMenuButton": [],
    "generatedImage": [],
    "downloadButton": [],
}


def parse_legacy_txt(path: Path) -> dict:
    """旧项目 ready/*.txt：头部 Key: Value，'PROMPT:' 之后是正文。"""
    content = path.read_text(encoding="utf-8")
    header, sep, prompt = content.partition("PROMPT:\n")
    meta = {}
    for line in header.splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            meta[key.strip().lower().replace("-", "_").replace(" ", "_")] = value.strip()
    job = {"prompt": (prompt if sep else content).strip(), "output_name": f"{path.stem}_rendered", "metadata": meta}
    ref = meta.get("reference_image")
    if ref:
        job["reference_images"] = [ref]
    return job


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="gemini_bridge", description="Gemini 网页端生图桥接工具")
    parser.add_argument("--url", default=DEFAULT_URL, help="桥接服务地址")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("serve", help="启动本地桥接服务")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--workspace", default="bridge_workspace", help="任务与默认输出目录")
    p.add_argument("--open", action="store_true", help="启动后打开对应生图网页")
    p.add_argument("--provider", choices=("gemini", "chatgpt", "both"), default="gemini", help="配合 --open 打开哪个站点（默认 gemini）")

    def add_job_args(sp):
        sp.add_argument("prompt", help="提示词，或 .txt/.md 文件路径")
        sp.add_argument("-p", "--provider", choices=("gemini", "chatgpt"), default="gemini", help="生图站点（默认 gemini）")
        sp.add_argument("-r", "--ref", action="append", default=[], help="参考图（可选，可多次指定）")
        sp.add_argument("-o", "--output-dir")
        sp.add_argument("-n", "--output-name")
        sp.add_argument("--tag")
        sp.add_argument("--attempts", type=int, default=2)
        sp.add_argument("--timeout", type=int, default=240, help="单次生图等待秒数")
        sp.add_argument("--no-temp", action="store_true", help="强制普通对话（Gemini 默认临时对话）")
        sp.add_argument("--temp", action="store_true", help="强制临时对话（ChatGPT 默认普通对话）")
        sp.add_argument("--overwrite", action="store_true", help="同名输出直接覆盖（默认另存为 _v2、_v3）")
        sp.add_argument("-e", "--edit", action="append", default=[], help="多轮修图：首图出来后在同一对话里发送的修改指令（可多次，按顺序执行）")

    add_job_args(sub.add_parser("gen", help="提交并等待结果"))
    add_job_args(sub.add_parser("submit", help="只入队"))

    p = sub.add_parser("batch", help="从 JSON 数组批量入队")
    p.add_argument("file")
    p.add_argument("--wait", action="store_true")

    p = sub.add_parser("import-txt", help="导入旧 Banner 项目 ready/*.txt")
    p.add_argument("directory")
    p.add_argument("-p", "--provider", choices=("gemini", "chatgpt"), default="gemini")
    p.add_argument("-o", "--output-dir")
    p.add_argument("--tag", default="legacy")

    p = sub.add_parser("status")
    p.add_argument("-p", "--provider", choices=("gemini", "chatgpt"))
    p = sub.add_parser("list")
    p.add_argument("--status")
    p.add_argument("--tag")
    p.add_argument("-p", "--provider", choices=("gemini", "chatgpt"))
    for name in ("retry", "cancel"):
        sub.add_parser(name).add_argument("job_id")
    for name in ("pause", "resume"):
        sp = sub.add_parser(name)
        sp.add_argument("-p", "--provider", choices=("gemini", "chatgpt"), help="只暂停/恢复指定站点（不填则全部）")
        sp.add_argument("-w", "--worker", dest="worker_id", help="只暂停/恢复指定窗口 worker_id（不填则作用于整个站点）")
    p = sub.add_parser("diag", help="查看最近一次诊断报告")
    p.add_argument("-p", "--provider", choices=("gemini", "chatgpt"))
    p = sub.add_parser("selectors", help="查看选择器覆盖")
    p.add_argument("--init", action="store_true", help="在工作区生成 selectors[.provider].json 模板")
    p.add_argument("--update", action="store_true", help="立即从 GitHub 拉取远程选择器")
    p.add_argument("-p", "--provider", choices=("gemini", "chatgpt"), default="gemini")
    p.add_argument("--workspace", default="bridge_workspace")
    sub.add_parser("guide", help="打印给 AI 调用方的使用说明（多轮修图、错误码、自动诊断等）")
    sub.add_parser("mcp", help="以 MCP（stdio）方式提供生图工具，给 Antigravity / Claude Desktop / Cursor 等客户端调用")
    p = sub.add_parser("prune", help="清理旧的历史任务 JSON、日志与失败现场（不删输出图）")
    p.add_argument("--days", type=float, default=30.0, help="清理早于指定天数的记录（默认 30 天）")

    args = parser.parse_args(argv)

    if args.cmd == "guide":
        print((Path(__file__).with_name("ai_guide.md")).read_text(encoding="utf-8"))
        return 0

    if args.cmd == "mcp":
        try:
            from .mcp_server import main as mcp_main
        except ImportError as exc:
            print(f"[x] 缺少 MCP 依赖：{exc}\n    先运行：pip install -r requirements-mcp.txt", file=sys.stderr)
            return 2
        mcp_main()
        return 0

    if args.cmd == "serve":
        os.environ["GEMINI_BRIDGE_WORKSPACE"] = str(Path(args.workspace).resolve())
        import uvicorn  # 延迟导入：只用客户端时不需要装 uvicorn

        if args.open:
            if args.provider in ("gemini", "both"):
                webbrowser.open("https://gemini.google.com/app?bridge=1")
            if args.provider in ("chatgpt", "both"):
                webbrowser.open("https://chatgpt.com/?bridge=1")
        print(f"[*] Web Bridge (默认 Gemini，兼容 ChatGPT): http://{args.host}:{args.port}  工作区: {os.environ['GEMINI_BRIDGE_WORKSPACE']}")
        from .server import start_remote_selectors_updater
        if start_remote_selectors_updater():
            print("[*] 远程选择器自动更新已开启（GitHub selectors/，每 6 小时；GEMINI_BRIDGE_SELECTORS_URL=off 可关闭）")
        uvicorn.run("gemini_bridge.server:app", host=args.host, port=args.port, log_level="warning")
        return 0

    if args.cmd == "selectors" and args.init:
        filename = "selectors.json" if args.provider == "gemini" else f"selectors.{args.provider}.json"
        target = Path(args.workspace) / filename
        if target.exists():
            print(f"[!] 已存在，不覆盖: {target.resolve()}")
            return 1
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(SELECTORS_TEMPLATE, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[*] 已生成 {target.resolve()}（保存后约 10 秒内插件自动生效，无需重载）")
        return 0

    client = GeminiBridgeClient(args.url)
    try:
        if args.cmd in ("gen", "submit"):
            job = client.submit(_read_prompt(args.prompt), args.ref, **_post(args))
            if args.cmd == "submit":
                print(job["id"])
                return 0
            print(f"[*] 已入队 {job['id']}，等待浏览器插件执行…", file=sys.stderr)
            done = client.wait([job["id"]], on_update=lambda j: print(f"    状态: {j['status']} {j.get('error') or ''}", file=sys.stderr))[0]
            if done["status"] != "done":
                print(f"[x] 失败[{done['error_code']}]: {done['error']}", file=sys.stderr)
                return 1
            print("\n".join(done["result_paths"]))
            return 0
        if args.cmd == "batch":
            jobs = json.loads(Path(args.file).read_text(encoding="utf-8"))
            created = client.submit_many(jobs)
            print(f"[*] 已入队 {len(created)} 个任务", file=sys.stderr)
            if args.wait:
                result = client.wait([j["id"] for j in created], on_update=lambda j: print(f"    {j['output_name'] or j['id']}: {j['status']}", file=sys.stderr))
                _print([{k: j[k] for k in ("id", "output_name", "status", "error", "result_paths")} for j in result])
                return 0 if all(j["status"] == "done" for j in result) else 1
            _print([j["id"] for j in created])
            return 0
        if args.cmd == "import-txt":
            jobs = []
            for path in sorted(Path(args.directory).glob("*.txt")):
                job = parse_legacy_txt(path)
                job["tag"] = args.tag
                job["provider"] = args.provider
                if args.output_dir:
                    job["output_dir"] = args.output_dir
                jobs.append(job)
            created = client.submit_many(jobs) if jobs else []
            print(f"[*] 已导入 {len(created)} 个任务")
            return 0
        if args.cmd == "status":
            _print(client.status(args.provider))
        elif args.cmd == "list":
            _print([{k: j[k] for k in ("id", "provider", "output_name", "tag", "status", "attempts", "error")} for j in client.list(args.status, args.tag, provider=args.provider)])
        elif args.cmd == "retry":
            _print(client.retry(args.job_id))
        elif args.cmd == "cancel":
            _print(client.cancel(args.job_id))
        elif args.cmd == "pause":
            _print(client.pause(True, provider=args.provider, worker_id=args.worker_id))
        elif args.cmd == "resume":
            _print(client.pause(False, provider=args.provider, worker_id=args.worker_id))
        elif args.cmd == "diag":
            report = client.latest_diagnostics(args.provider)
            print(f"[*] {report.get('time', '')}  [{report.get('provider', 'gemini')}] 插件 v{report.get('version', '?')}  {report.get('summary', '')}")
            for check in report.get("checks", {}).values():
                mark = "OK " if check.get("ok") else ("XX " if check.get("required") else "-- ")
                detail = check.get("element") or check.get("note") or ""
                print(f"  {mark}{check.get('label')}: {detail}")
        elif args.cmd == "selectors" and args.update:
            _print(client.update_selectors(args.provider))
        elif args.cmd == "selectors":
            _print(client.selectors(args.provider))
        elif args.cmd == "prune":
            _print(client.prune(args.days))
        return 0
    except BridgeError as exc:
        print(f"[x] {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
