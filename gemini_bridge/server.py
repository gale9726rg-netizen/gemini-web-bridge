"""Gemini 网页端生图桥接服务。

两类调用方：
1. 业务工作流（Python / PowerShell / 任何能发 HTTP 的程序）：POST /api/jobs 提交任务，轮询 GET /api/jobs/{id} 拿结果。
2. 浏览器插件：GET /api/runner/next 领任务 → 在 Gemini 网页里生图 → POST /api/runner/complete 回传图片。

服务本身不碰任何业务系统（数据库、SSH、官网上传），只负责「提示词 + 参考图 → 图片文件」。
"""

from __future__ import annotations

import base64
import json
import mimetypes
import os
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.request import Request, urlopen

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from . import __version__
from .store import CANCELLED, DONE, FAILED, FINAL_STATES, QUEUED, RUNNING, Job, JobStore

WORKSPACE = Path(os.environ.get("GEMINI_BRIDGE_WORKSPACE", Path.cwd() / "bridge_workspace")).resolve()
LOCK_TIMEOUT = float(os.environ.get("GEMINI_BRIDGE_LOCK_TIMEOUT", "300"))
QUOTA_PAUSE_SEC = float(os.environ.get("GEMINI_BRIDGE_QUOTA_PAUSE", "1800"))
MAX_REF_MB = float(os.environ.get("GEMINI_BRIDGE_MAX_REF_MB", "15"))

store = JobStore(WORKSPACE)
SELECTORS_FILE = Path(os.environ.get("GEMINI_BRIDGE_SELECTORS", WORKSPACE / "selectors.json"))
LOG_DIR = WORKSPACE / "logs"
DIAG_DIR = WORKSPACE / "diagnostics"
FAIL_DIR = WORKSPACE / "failures"
MAX_QUOTA_PAUSE = 48 * 3600
runner_state: Dict[str, Any] = {"paused_until": 0.0, "pause_reason": "", "manual_pause": False, "last_seen": 0.0, "last_log": ""}

app = FastAPI(title="Gemini Web Bridge", version=__version__)
# 插件通过 background 代理请求，一般不需要 CORS；保留以便调试页面直接访问
app.add_middleware(CORSMiddleware, allow_origins=["https://gemini.google.com"], allow_methods=["*"], allow_headers=["*"])


# ---------------------------------------------------------------- 模型
class JobIn(BaseModel):
    prompt: str = Field(..., min_length=1)
    reference_images: List[str] = Field(default_factory=list)
    output_dir: str = ""
    output_name: str = ""
    temporary_chat: bool = True
    max_attempts: int = Field(2, ge=1, le=10)
    timeout_sec: int = Field(240, ge=30, le=1800)
    priority: int = 0
    tag: str = ""
    metadata: Dict[str, Any] = Field(default_factory=dict)


class ImageIn(BaseModel):
    data_url: Optional[str] = None
    url: Optional[str] = None
    # 插件让 Chrome 把官方下载落到本机后传来的绝对路径；服务读完即删
    local_path: Optional[str] = None


class CompleteIn(BaseModel):
    job_id: str
    images: List[ImageIn]
    log: str = ""


class FailIn(BaseModel):
    job_id: str
    error: str
    code: str = "error"          # quota / no_image / refused / upload / editor / send / timeout / error
    retryable: bool = True
    pause_sec: Optional[float] = None
    pause_until: Optional[float] = None   # 插件从限额提示里读出的恢复时间（epoch 秒）
    step: str = ""
    snapshot: Optional[Dict[str, Any]] = None


class LogIn(BaseModel):
    lines: List[str]
    version: str = ""


class PauseIn(BaseModel):
    paused: bool
    reason: str = "手动暂停"


# ---------------------------------------------------------------- 工具
def sniff_ext(data: bytes) -> str:
    """按文件头判断格式，原样保存 Gemini 给的图，不做任何裁切或转码。"""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    return "png"


def has_alpha(data: bytes) -> bool:
    """是否带透明通道：PNG 色彩类型 4/6 或含 tRNS；WebP VP8X 的 alpha 标志或 VP8L 的 alpha 位。"""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return data[25] in (4, 6) or b"tRNS" in data[:4096]
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        if data[12:16] == b"VP8X":
            return bool(data[20] & 0x10)
        if data[12:16] == b"VP8L":
            return bool((int.from_bytes(data[21:25], "little") >> 28) & 1)
    return False


def image_size(data: bytes) -> str:
    """只读文件头取宽高（png/jpg/webp），用于日志核对是否拿到了完整尺寸、是否透明。"""
    size = _image_dims(data)
    try:
        return f"{size}，含透明通道" if has_alpha(data) else size
    except Exception:  # noqa: BLE001
        return size


def _image_dims(data: bytes) -> str:
    import struct
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            w, h = struct.unpack(">II", data[16:24]); return f"{w}×{h}"
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            kind = data[12:16]
            if kind == b"VP8X":
                return f"{int.from_bytes(data[24:27], 'little') + 1}×{int.from_bytes(data[27:30], 'little') + 1}"
            if kind == b"VP8 ":
                w, h = struct.unpack("<HH", data[26:30]); return f"{w & 0x3FFF}×{h & 0x3FFF}"
            if kind == b"VP8L":
                b = int.from_bytes(data[21:25], "little"); return f"{(b & 0x3FFF) + 1}×{((b >> 14) & 0x3FFF) + 1}"
        if data[:3] == b"\xff\xd8\xff":
            i = 2
            while i < len(data) - 9:
                if data[i] != 0xFF:
                    i += 1; continue
                marker = data[i + 1]
                if marker in (0xC0, 0xC1, 0xC2):
                    h, w = struct.unpack(">HH", data[i + 5:i + 9]); return f"{w}×{h}"
                i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    except Exception:  # noqa: BLE001
        pass
    return "?"


_SAFE_NAME = re.compile(r"[^0-9A-Za-z\u4e00-\u9fff._ -]+")


def _safe_name(value: str) -> str:
    value = _SAFE_NAME.sub("_", Path(value).name).strip(" .")
    return value or "image"


def _validate_job(payload: JobIn) -> Job:
    refs = []
    for raw in payload.reference_images:
        path = Path(raw).expanduser().resolve()
        if not path.is_file():
            raise HTTPException(400, f"参考图不存在: {raw}")
        if path.stat().st_size > MAX_REF_MB * 1024 * 1024:
            raise HTTPException(400, f"参考图超过 {MAX_REF_MB} MB: {raw}")
        refs.append(str(path))
    data = payload.model_dump()
    data["reference_images"] = refs
    data["output_name"] = _safe_name(payload.output_name) if payload.output_name else ""
    return Job(**data)


def _decode_image(item: ImageIn) -> bytes:
    raw = (item.data_url or "").strip()
    if raw.startswith("data:image/") and "," in raw:
        try:
            data = base64.b64decode(raw.split(",", 1)[1], validate=True)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, f"图片 Base64 无法解析: {exc}") from exc
        if len(data) >= 1000:
            return data
    if item.local_path:
        path = Path(item.local_path)
        if path.is_file() and path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
            data = path.read_bytes()
            if len(data) >= 1000:
                try:
                    path.unlink()
                except OSError:
                    pass
                return data
    if item.url and item.url.startswith("https://"):
        request = Request(item.url, headers={"User-Agent": "Mozilla/5.0", "Referer": "https://gemini.google.com/"})
        try:
            with urlopen(request, timeout=30) as response:  # noqa: S310
                data = response.read()
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, f"图片 URL 抓取失败: {exc}") from exc
        if len(data) >= 1000:
            return data
    raise HTTPException(400, "未收到有效图片（data_url / local_path / https url）")


def _selectors_rev() -> str:
    try:
        return str(SELECTORS_FILE.stat().st_mtime_ns)
    except OSError:
        return "0"


def load_selector_overrides() -> Dict[str, Any]:
    """bridge_workspace/selectors.json：覆盖插件里的默认选择器。以 _ 开头的键当注释忽略。"""
    if not SELECTORS_FILE.is_file():
        return {"rev": "0", "overrides": {}, "path": str(SELECTORS_FILE)}
    try:
        raw = json.loads(SELECTORS_FILE.read_text(encoding="utf-8-sig"))
        if not isinstance(raw, dict):
            raise ValueError("顶层必须是 JSON 对象")
    except Exception as exc:  # noqa: BLE001
        return {"rev": _selectors_rev(), "overrides": {}, "path": str(SELECTORS_FILE), "error": f"selectors.json 解析失败，已忽略: {exc}"}
    overrides = {k: v for k, v in raw.items() if not k.startswith("_") and isinstance(v, (list, str)) and v != []}
    return {"rev": _selectors_rev(), "overrides": overrides, "path": str(SELECTORS_FILE)}


def _stamp() -> str:
    return time.strftime("%Y%m%d-%H%M%S")


def _status() -> Dict[str, Any]:
    now = time.time()
    paused = runner_state["manual_pause"] or runner_state["paused_until"] > now
    return {
        "counts": store.counts(),
        "paused": paused,
        "pause_reason": runner_state["pause_reason"] if paused else "",
        "paused_until": runner_state["paused_until"] if runner_state["paused_until"] > now else 0,
        "runner_online": now - runner_state["last_seen"] < 30,
        "selectors_rev": _selectors_rev(),
        "workspace": str(WORKSPACE),
    }


# ---------------------------------------------------------------- 通用
@app.get("/api/health")
def health() -> dict:
    return {"status": "online", "service": "gemini-web-bridge", "version": __version__, "workspace": str(WORKSPACE)}


@app.get("/api/status")
def status() -> dict:
    return _status()


# ---------------------------------------------------------------- 工作流侧
@app.post("/api/jobs")
def create_job(payload: JobIn) -> dict:
    job = _validate_job(payload)
    store.save(job)
    return job.public()


@app.post("/api/jobs/batch")
def create_jobs(payload: List[JobIn]) -> List[dict]:
    jobs = [_validate_job(item) for item in payload]   # 先全部校验，避免半批入队
    for job in jobs:
        store.save(job)
    return [job.public() for job in jobs]


@app.get("/api/jobs")
def list_jobs(status: Optional[str] = None, tag: Optional[str] = None) -> List[dict]:
    return [job.public() for job in store.list(status, tag)]


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    return job.public()


@app.post("/api/jobs/{job_id}/retry")
def retry_job(job_id: str) -> dict:
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    job.status, job.attempts, job.error, job.error_code = QUEUED, 0, "", ""
    store.save(job)
    return job.public()


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str) -> dict:
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    if job.status not in FINAL_STATES:
        job.status = CANCELLED
        job.finished_at = time.time()
        store.save(job)
    return job.public()


# ---------------------------------------------------------------- 插件侧
@app.get("/api/runner/next")
def runner_next() -> dict:
    runner_state["last_seen"] = time.time()
    current = _status()
    if current["paused"]:
        return {"has_task": False, "paused": True, "reason": current["pause_reason"], "paused_until": current["paused_until"], **current}
    job = store.claim_next(LOCK_TIMEOUT)
    if not job:
        return {"has_task": False, "paused": False, **current}
    return _task_payload(job)


@app.get("/api/runner/resume/{job_id}")
def runner_resume(job_id: str) -> dict:
    """页面刷新（开临时对话时 Gemini 会整页刷新）后，插件凭 job_id 取回刚才那个任务继续做，不用等锁超时。"""
    runner_state["last_seen"] = time.time()
    job = store.get(job_id)
    if not job or job.status != RUNNING:
        return {"has_task": False, "paused": False, "reason": "任务已不在执行中", **_status()}
    job.started_at = time.time()      # 续租，避免被当成掉线回收
    store.save(job)
    return {**_task_payload(job), "resumed": True}


def _task_payload(job: Job) -> dict:
    references = []
    for path_str in job.reference_images:
        path = Path(path_str)
        if not path.is_file():
            job.status, job.error, job.error_code = FAILED, f"参考图已不存在: {path_str}", "reference_missing"
            store.save(job)
            return {"has_task": False, "paused": False, **_status()}
        mime = mimetypes.guess_type(path.name)[0] or "image/png"
        references.append({"name": path.name, "mime": mime, "data_url": f"data:{mime};base64,{base64.b64encode(path.read_bytes()).decode()}"})

    prompt_single_line = re.sub(r"\s+", " ", job.prompt).strip()
    return {
        "has_task": True,
        "job_id": job.id,
        "attempt": job.attempts,
        "prompt": job.prompt,
        "prompt_single_line": prompt_single_line,
        "temporary_chat": job.temporary_chat,
        "timeout_sec": job.timeout_sec,
        "references": references,
        "label": job.output_name or job.id,
        **_status(),
    }


@app.post("/api/runner/complete")
def runner_complete(payload: CompleteIn) -> dict:
    runner_state["last_seen"] = time.time()
    job = store.get(payload.job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    if job.status in FINAL_STATES:
        return {"success": True, "ignored": True, "status": job.status}
    if not payload.images:
        raise HTTPException(400, "images 为空")

    out_dir = store.output_dir_for(job)
    base = job.output_name or job.id
    paths: List[str] = []
    sizes: List[str] = []
    for index, item in enumerate(payload.images):
        data = _decode_image(item)
        sizes.append(f"{image_size(data)}，{len(data) // 1024} KB")
        name = base if index == 0 else f"{base}_{index + 1}"
        final = out_dir / f"{name}.{sniff_ext(data)}"
        final.write_bytes(data)
        paths.append(str(final))

    job.status, job.result_paths, job.finished_at = DONE, paths, time.time()
    store.save(job)
    return {"success": True, "job_id": job.id, "result_paths": paths, "result_sizes": sizes, **_status()}


@app.post("/api/runner/fail")
def runner_fail(payload: FailIn) -> dict:
    runner_state["last_seen"] = time.time()
    job = store.get(payload.job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    if job.status in FINAL_STATES:
        return {"ignored": True, "status": job.status}

    snapshot_path = ""
    if payload.snapshot:
        FAIL_DIR.mkdir(parents=True, exist_ok=True)
        target = FAIL_DIR / f"{_stamp()}_{job.id}_a{job.attempts}_{_safe_name(payload.code)}.json"
        record = {"job_id": job.id, "output_name": job.output_name, "attempt": job.attempts, "code": payload.code,
                  "step": payload.step, "error": payload.error, "prompt": job.prompt, "snapshot": payload.snapshot}
        target.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
        snapshot_path = str(target)

    job.error, job.error_code = payload.error[:2000], payload.code
    if payload.code == "quota":
        # 额度用完不算失败次数：任务回队列，整个执行器暂停到 Gemini 给出的恢复时间
        job.attempts = max(0, job.attempts - 1)
        job.status = QUEUED
        now = time.time()
        if payload.pause_until and now < payload.pause_until < now + MAX_QUOTA_PAUSE:
            until, how = payload.pause_until + 60, "按 Gemini 提示的恢复时间"
        else:
            until, how = now + (payload.pause_sec or QUOTA_PAUSE_SEC), "未读到恢复时间，按默认时长"
        runner_state["paused_until"] = until
        runner_state["pause_reason"] = f"Gemini 生图额度已用完（{how}，{time.strftime('%m-%d %H:%M', time.localtime(until))} 恢复）：" + payload.error[:160]
    elif payload.code == "interrupted":
        # 页面意外刷新导致中断：不算失败次数，直接回队列
        job.attempts = max(0, job.attempts - 1)
        job.status = QUEUED
    elif payload.retryable and job.attempts < job.max_attempts:
        job.status = QUEUED
    else:
        job.status, job.finished_at = FAILED, time.time()
    store.save(job)
    return {"job_status": job.status, "snapshot_path": snapshot_path, **_status()}


@app.get("/api/selectors")
def get_selectors() -> dict:
    return load_selector_overrides()


@app.post("/api/runner/selectors/defaults")
def save_default_selectors(payload: Dict[str, Any]) -> dict:
    """插件把内置默认选择器发过来，存一份 selectors.default.json 方便对照着写覆盖。"""
    target = WORKSPACE / "selectors.default.json"
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"path": str(target)}


@app.post("/api/runner/log")
def runner_log(payload: LogIn) -> dict:
    runner_state["last_seen"] = time.time()
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    target = LOG_DIR / f"runner-{time.strftime('%Y%m%d')}.log"
    with target.open("a", encoding="utf-8") as fh:
        for line in payload.lines[-500:]:
            fh.write(line.replace("\n", " ")[:2000] + "\n")
    return {"path": str(target)}


@app.post("/api/runner/diagnostics")
def runner_diagnostics(payload: Dict[str, Any]) -> dict:
    DIAG_DIR.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    target = DIAG_DIR / f"diag-{_stamp()}.json"
    target.write_text(text, encoding="utf-8")
    (DIAG_DIR / "latest.json").write_text(text, encoding="utf-8")
    return {"path": str(target), "summary": payload.get("summary", "")}


@app.get("/api/diagnostics/latest")
def latest_diagnostics() -> dict:
    latest = DIAG_DIR / "latest.json"
    if not latest.is_file():
        raise HTTPException(404, "还没有诊断报告：在 Gemini 页面面板上点「诊断」")
    return json.loads(latest.read_text(encoding="utf-8"))


@app.post("/api/runner/pause")
def runner_pause(payload: PauseIn) -> dict:
    runner_state["manual_pause"] = payload.paused
    runner_state["pause_reason"] = payload.reason if payload.paused else ""
    if not payload.paused:
        runner_state["paused_until"] = 0.0
    return _status()


__all__ = ["app", "store", "RUNNING"]
