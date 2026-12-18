"""MCP 接口：让 Antigravity、Claude Desktop、Cursor 等本地 AI 客户端直接调用 Web Bridge 生图。

运行（stdio）：python -m gemini_bridge mcp
前提：本地桥接服务已启动（python -m gemini_bridge serve），浏览器里 Gemini / ChatGPT 页面的插件在线。
服务地址默认 http://127.0.0.1:8765，可用环境变量 GEMINI_BRIDGE_URL 改。

依赖：pip install -r requirements-mcp.txt（mcp 1.x 或 2.x 均可）。
"""

from __future__ import annotations

import asyncio
from typing import Any, Dict, List, Optional

from .client import DEFAULT_URL, BridgeError, GeminiBridgeClient

try:  # mcp 2.x
    from mcp.server.mcpserver import MCPServer as _Server
except ImportError:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP as _Server  # type: ignore[no-redef]

INSTRUCTIONS = (
    "本地网页生图桥：把提示词（可带本地参考图路径）交给浏览器里已登录的 Gemini（默认，Nano Banana）或 ChatGPT 网页端生图，"
    "原图保存到本地并返回文件路径。生图一张通常 30 秒到 3 分钟。"
    "简单场景用 generate_image（会等结果）；批量或很慢时用 submit_image_job + wait_job / get_job。"
    "edits 可做多轮修图：首图出来后在同一对话里依次发送修改指令，每轮的图都保存（名字_e1、名字_e2…）。"
)

server = _Server("gemini-web-bridge", instructions=INSTRUCTIONS)


def _client() -> GeminiBridgeClient:
    return GeminiBridgeClient(DEFAULT_URL)


def _brief(job: Dict[str, Any]) -> Dict[str, Any]:
    keys = ("id", "provider", "status", "output_name", "tag", "attempts", "max_attempts", "error_code", "error", "result_paths", "result_steps", "edits")
    return {k: job.get(k) for k in keys if k in job}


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
async def generate_image(
    prompt: str,
    reference_images: Optional[List[str]] = None,
    provider: str = "gemini",
    edits: Optional[List[str]] = None,
    output_dir: str = "",
    output_name: str = "",
    temporary_chat: Optional[bool] = None,
    tag: str = "mcp",
    wait_minutes: float = 15,
) -> Dict[str, Any]:
    """提交一个生图任务并等待完成，返回保存的图片路径。

    prompt: 提示词。reference_images: 本机参考图绝对路径（可选，多张）。
    provider: "gemini"（默认）或 "chatgpt"。edits: 多轮修图指令（可选，按顺序执行）。
    output_dir / output_name: 保存目录与文件名（不含扩展名）。temporary_chat: 不填按站点默认（Gemini 临时、ChatGPT 普通）。
    wait_minutes: 最长等待分钟数；超时时任务仍在队列里继续，可用 get_job 查询。
    """
    def run() -> Dict[str, Any]:
        with _client() as bridge:
            job = bridge.submit(prompt, reference_images or [], **_options(provider, edits, output_dir, output_name, temporary_chat, tag, 240, 2))
            try:
                done = bridge.wait([job["id"]], timeout=wait_minutes * 60)[0]
            except BridgeError:
                return {**_brief(bridge.get(job["id"])), "note": f"{wait_minutes} 分钟内未完成，任务仍在执行，稍后用 get_job 查询"}
            return _brief(done)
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
) -> Dict[str, Any]:
    """只入队不等待，立即返回任务 id（批量生图时用；之后用 wait_job / get_job 取结果）。参数同 generate_image。"""
    def run() -> Dict[str, Any]:
        with _client() as bridge:
            opts = _options(provider, edits, output_dir, output_name, temporary_chat, tag, 240, 2)
            opts["priority"] = priority
            return _brief(bridge.submit(prompt, reference_images or [], **opts))
    try:
        return await asyncio.to_thread(run)
    except BridgeError as exc:
        return {"status": "error", "error": str(exc)}


@server.tool()
async def wait_job(job_ids: List[str], wait_minutes: float = 15) -> Dict[str, Any]:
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
