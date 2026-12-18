"""MCP 接口：让 Antigravity、Claude Desktop、Cursor 等本地 AI 客户端直接调用 Web Bridge 生图。

运行（stdio）：python -m gemini_bridge mcp
前提：本地桥接服务已启动（python -m gemini_bridge serve），浏览器里 Gemini / ChatGPT 页面的插件在线。
服务地址默认 http://127.0.0.1:8765，可用环境变量 GEMINI_BRIDGE_URL 改。

依赖：pip install -r requirements-mcp.txt（mcp 1.x 或 2.x 均可）。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any, Dict, List, Optional

from pathlib import Path

from .client import DEFAULT_URL, BridgeError, GeminiBridgeClient

GUIDE_PATH = Path(__file__).with_name("ai_guide.md")


def load_guide() -> str:
    try:
        return GUIDE_PATH.read_text(encoding="utf-8")
    except OSError:
        return "（ai_guide.md 缺失）"

try:  # mcp 2.x
    from mcp.server.mcpserver import MCPServer as _Server
except ImportError:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP as _Server  # type: ignore[no-redef]

INSTRUCTIONS = (
    "本地网页生图桥：把提示词（可带本地参考图绝对路径）交给浏览器里已登录的 Gemini（默认，Nano Banana）或 ChatGPT 网页端生图，"
    "原图保存到本机并返回文件路径，一张通常 30 秒到 3 分钟。\n"
    "首次使用请先调用 get_usage_guide：它返回完整用法（多轮修图 edits、多张图与透明 PNG 的保存规则、错误码怎么处理、"
    "自动诊断与页面改版预警 drift_alert）以及当前队列/插件在线状态。\n"
    "要点：提交前看 bridge_status 的 runner_online / paused / drift_alert；一张图用 generate_image，批量用 submit_image_job + wait_job；"
    "edits=[...] 在同一对话里依次修改，每轮结果为 名字_e1、名字_e2…，result_steps 标明轮次；"
    "quota 会自动暂停并恢复，无需重提；refused 要改写提示词；连续 editor/send/upload/no_image/timeout 多半是页面改版，告知用户发诊断报告。"
)

server = _Server("gemini-web-bridge", instructions=INSTRUCTIONS)


def _client() -> GeminiBridgeClient:
    return GeminiBridgeClient(DEFAULT_URL)


def _brief(job: Dict[str, Any]) -> Dict[str, Any]:
    keys = ("id", "provider", "status", "output_name", "tag", "attempts", "max_attempts", "error_code", "error", "result_paths", "result_steps", "completed_step", "edits", "deduplicated")
    return {k: job.get(k) for k in keys if k in job}


def _dedupe_key(prompt: str, refs: Optional[List[str]], opts: Dict[str, Any]) -> str:
    """同样的请求（提示词、参考图、站点、修改指令、输出位置）算同一个任务：AI 超时后重试不会重复入队、重复耗额度。"""
    raw = json.dumps({"p": prompt.strip(), "r": sorted(refs or []), **{k: opts.get(k) for k in ("provider", "edits", "output_dir", "output_name")}}, ensure_ascii=False, sort_keys=True)
    return "mcp:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def _options(provider: str, edits: Optional[List[str]], output_dir: str, output_name: str,
             temporary_chat: Optional[bool], tag: str, timeout_sec: int, max_attempts: int) -> Dict[str, Any]:
    opts: Dict[str, Any] = {"provider": provider, "timeout_sec": timeout_sec, "max_attempts": max_attempts}
    if edits:
        opts["edits"] = [e for e in edits if e and e.strip()]
    if output_dir:
        opts["output_dir"] = output_dir
    if output_name:
        opts["output_name"] = output_name
    if temporary_chat is not None:
        opts["temporary_chat"] = temporary_chat
    if tag:
        opts["tag"] = tag
    return opts


@server.tool()
async def get_usage_guide() -> Dict[str, Any]:
    """返回给 AI 的完整使用说明（多轮修图、多图/透明 PNG、错误码处理、自动诊断与改版预警），并附当前状态。首次使用先调这个。"""
    def run() -> Dict[str, Any]:
        info: Dict[str, Any] = {"guide": load_guide()}
        try:
            with _client() as bridge:
                health = bridge.health()
                st = bridge.status()
            info["bridge"] = {"version": health.get("version"), "url": DEFAULT_URL}
            info["status"] = {k: st.get(k) for k in ("counts", "paused", "pause_reason", "runner_online", "active_workers", "drift_alert")}
            info["providers"] = {p: {k: v.get(k) for k in ("runner_online", "paused", "pause_reason", "drift_alert")} for p, v in (st.get("providers") or {}).items()}
        except BridgeError as exc:
            info["status_error"] = f"{exc}（本地服务未启动时，请让用户运行 python -m gemini_bridge serve）"
        return info
    return await asyncio.to_thread(run)


@server.resource("bridge://guide", name="usage-guide", description="Gemini Web Bridge 给 AI 的使用说明", mime_type="text/markdown")
def usage_guide_resource() -> str:
    return load_guide()


@server.tool()
async def generate_image(
    prompt: str,
    reference_images: Optional[List[str]] = None,
    provider: str = "gemini",
    edits: Optional[List[str]] = None,
    output_dir: str = "",
    output_name: str = "",
    temporary_chat: Optional[bool] = None,
    tag: str = "mcp",
    wait_minutes: float = 4,
    allow_duplicate: bool = False,
    overwrite: bool = False,
) -> Dict[str, Any]:
    """提交一个生图任务并等待完成，返回保存的图片路径。

    prompt: 提示词。reference_images: 本机参考图绝对路径（可选，多张）。
    provider: "gemini"（默认）或 "chatgpt"。edits: 多轮修图指令（可选，按顺序执行）。
    output_dir / output_name: 保存目录与文件名（不含扩展名）。temporary_chat: 不填按站点默认（Gemini 临时、ChatGPT 普通）。
    wait_minutes: 最长等待分钟数（默认 4，避免超过客户端工具超时）；到时没完成就返回任务 id 和 status，任务继续执行，用 wait_job / get_job 接着等，**不要重新提交**。
    allow_duplicate: 默认 false——相同请求 30 分钟内重复调用会返回同一个任务（deduplicated=true），不会重复生图。
    overwrite: 默认 false——同名文件已存在时自动另存为 _v2、_v3。
    返回 result_paths 与 result_steps（0=首轮，k=第 k 条修改）。完整规则见 get_usage_guide。
    """
    def run() -> Dict[str, Any]:
        with _client() as bridge:
            opts = _options(provider, edits, output_dir, output_name, temporary_chat, tag, 240, 2)
            opts["overwrite"] = overwrite
            if not allow_duplicate:
                opts["dedupe_key"] = _dedupe_key(prompt, reference_images, opts)
            job = bridge.submit(prompt, reference_images or [], **opts)
            if job.get("deduplicated"):
                note_dup = "相同请求已有任务，直接沿用（未重复生图）"
            else:
                note_dup = ""
            try:
                done = bridge.wait([job["id"]], timeout=wait_minutes * 60)[0]
            except BridgeError:
                return {**_brief(bridge.get(job["id"])), "note": f"{wait_minutes} 分钟内未完成，任务仍在执行：用 wait_job(['{job['id']}']) 继续等，不要重新提交" + (f"；{note_dup}" if note_dup else "")}
            return {**_brief(done), **({"note": note_dup} if note_dup else {})}
    try:
        return await asyncio.to_thread(run)
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def submit_image_job(
    prompt: str,
    reference_images: Optional[List[str]] = None,
    provider: str = "gemini",
    edits: Optional[List[str]] = None,
    output_dir: str = "",
    output_name: str = "",
    temporary_chat: Optional[bool] = None,
    tag: str = "mcp",
    priority: int = 0,
    allow_duplicate: bool = False,
    overwrite: bool = False,
) -> Dict[str, Any]:
    """只入队不等待，立即返回任务 id（批量生图时用；之后用 wait_job / get_job 取结果）。参数同 generate_image；相同请求默认去重。"""
    def run() -> Dict[str, Any]:
        with _client() as bridge:
            opts = _options(provider, edits, output_dir, output_name, temporary_chat, tag, 240, 2)
            opts["priority"] = priority
            opts["overwrite"] = overwrite
            if not allow_duplicate:
                opts["dedupe_key"] = _dedupe_key(prompt, reference_images, opts)
            return _brief(bridge.submit(prompt, reference_images or [], **opts))
    try:
        return await asyncio.to_thread(run)
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def wait_job(job_ids: List[str], wait_minutes: float = 4) -> Dict[str, Any]:
    """等待一个或多个任务结束（done / failed / cancelled），返回每个任务的状态和图片路径。"""
    def run() -> Dict[str, Any]:
        with _client() as bridge:
            try:
                return {"jobs": [_brief(j) for j in bridge.wait(job_ids, timeout=wait_minutes * 60)]}
            except BridgeError as exc:
                jobs = (exc.job or {}).get("jobs") or []
                return {"jobs": [_brief(j) for j in jobs], "note": f"{wait_minutes} 分钟内未全部完成"}
    try:
        return await asyncio.to_thread(run)
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def get_job(job_id: str) -> Dict[str, Any]:
    """查询单个任务的状态、错误和图片路径。"""
    try:
        return await asyncio.to_thread(lambda: _brief(_client().get(job_id)))
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def list_jobs(status: str = "", tag: str = "", provider: str = "", limit: int = 20) -> Dict[str, Any]:
    """列出任务（可按 status: queued/running/done/failed/cancelled、tag、provider 过滤），最新的在前。"""
    def run() -> Dict[str, Any]:
        jobs = _client().list(status or None, tag or None, provider=provider or None)
        jobs.sort(key=lambda j: j.get("created_at", 0), reverse=True)
        return {"total": len(jobs), "jobs": [_brief(j) for j in jobs[: max(1, limit)]]}
    try:
        return await asyncio.to_thread(run)
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def bridge_status(provider: str = "") -> Dict[str, Any]:
    """查看队列计数、插件是否在线、是否因额度/验证暂停、是否有「页面可能改版」预警。"""
    def run() -> Dict[str, Any]:
        st = _client().status(provider or None)
        keys = ("provider", "counts", "paused", "pause_reason", "paused_until", "runner_online", "active_workers", "drift_alert")
        return {k: st.get(k) for k in keys}
    try:
        return await asyncio.to_thread(run)
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def retry_job(job_id: str) -> Dict[str, Any]:
    """把失败或取消的任务重新放回队列。"""
    try:
        return await asyncio.to_thread(lambda: _brief(_client().retry(job_id)))
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def cancel_job(job_id: str) -> Dict[str, Any]:
    """取消排队中或执行中的任务。"""
    try:
        return await asyncio.to_thread(lambda: _brief(_client().cancel(job_id)))
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


def main() -> None:
    server.run("stdio")


if __name__ == "__main__":
    main()
