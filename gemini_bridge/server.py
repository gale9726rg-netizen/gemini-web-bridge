"""Gemini 网页端生图桥接服务。

两类调用方：
1. 业务工作流（Python / PowerShell / 任何能发 HTTP 的程序）：POST /api/jobs 提交任务，轮询 GET /api/jobs/{id} 拿结果。
2. 浏览器插件：GET /api/runner/next 领任务 → 在 Gemini 网页里生图 → POST /api/runner/complete 回传图片。

服务本身不碰任何业务系统（数据库、SSH、官网上传），只负责「提示词 + 参考图 → 图片文件」。
"""

from __future__ import annotations

import base64
import hmac
import json
import mimetypes
import os
import re
import struct
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional
from urllib.request import Request, urlopen

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from . import __version__
from .store import (
    CANCELLED,
    DEFAULT_PROVIDER,
    DONE,
    FAILED,
    FINAL_STATES,
    QUEUED,
    RUNNING,
    SUPPORTED_PROVIDERS,
    Job,
    JobStore,
)

ProviderName = Literal["gemini", "chatgpt"]

WORKSPACE = Path(os.environ.get("GEMINI_BRIDGE_WORKSPACE", Path.cwd() / "bridge_workspace")).resolve()
LOCK_TIMEOUT = float(os.environ.get("GEMINI_BRIDGE_LOCK_TIMEOUT", "300"))
QUOTA_PAUSE_SEC = float(os.environ.get("GEMINI_BRIDGE_QUOTA_PAUSE", "1800"))
MAX_REF_MB = float(os.environ.get("GEMINI_BRIDGE_MAX_REF_MB", "15"))
MAX_RESULT_MB = float(os.environ.get("GEMINI_BRIDGE_MAX_RESULT_MB", "50"))
RETENTION_DAYS = float(os.environ.get("GEMINI_BRIDGE_RETENTION_DAYS", "30"))

store = JobStore(WORKSPACE)
SELECTORS_FILE = Path(os.environ.get("GEMINI_BRIDGE_SELECTORS", WORKSPACE / "selectors.json"))
LOG_DIR = WORKSPACE / "logs"
DIAG_DIR = WORKSPACE / "diagnostics"
FAIL_DIR = WORKSPACE / "failures"
MAX_QUOTA_PAUSE = 48 * 3600
log_lock = threading.Lock()
PROVIDER_REFERERS = {
    "gemini": "https://gemini.google.com/",
    "chatgpt": "https://chatgpt.com/",
}


def _new_worker_state() -> Dict[str, Any]:
    return {
        "paused_until": 0.0,
        "pause_reason": "",
        "manual_pause": False,
        "last_seen": 0.0,
        "current_job_id": "",
    }


def _new_runner_state() -> Dict[str, Any]:
    return {
        "paused_until": 0.0,
        "pause_reason": "",
        "manual_pause": False,
        "last_seen": 0.0,
        "last_log": "",
        "fail_streak": 0,          # 连续「疑似页面改版」类失败次数，成功一次清零
        "drift_alert": "",
        "last_autodiag": 0.0,
        "batch_ids": set(),
        "workers": {},
    }


def _norm_worker_id(worker_id: Optional[str]) -> str:
    value = (worker_id or "").strip()
    if not value:
        return ""
    return re.sub(r"[^0-9A-Za-z._-]+", "_", value)[:64]


def _touch_worker(
    provider: str,
    worker_id: str,
    now: float,
    job_id: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """更新站点及对应窗口（worker_id）的在线心跳。调用方需持有 store.lock。"""
    st = runner_states[provider]
    st["last_seen"] = now
    if not worker_id:
        return None
    worker = st["workers"].get(worker_id)
    if worker is None:
        worker = _new_worker_state()
        st["workers"][worker_id] = worker
    worker["last_seen"] = now
    if job_id is not None:
        worker["current_job_id"] = job_id
    return worker


def _prune_stale_workers(provider: str, now: float) -> None:
    """清理超过 10 分钟未活跃且未处于暂停状态的窗口记录，避免长期运行内存增长。"""
    workers = runner_states[provider]["workers"]
    stale = [
        wid
        for wid, w in workers.items()
        if not w["manual_pause"] and w["paused_until"] <= now and now - w["last_seen"] > 600
    ]
    for wid in stale:
        workers.pop(wid, None)


def _worker_public(wid: str, w: Dict[str, Any], now: float) -> Dict[str, Any]:
    paused = w["manual_pause"] or w["paused_until"] > now
    return {
        "worker_id": wid,
        "online": now - w["last_seen"] < 30,
        "paused": paused,
        "pause_reason": w["pause_reason"] if paused else "",
        "paused_until": w["paused_until"] if w["paused_until"] > now else 0,
        "current_job_id": w["current_job_id"],
        "last_seen": w["last_seen"],
    }


def _sync_batch_active(provider: str) -> None:
    """将当前活跃任务纳入本批进度；若上一批已全部终态，则开启新一批计数。"""
    st = runner_states[provider]
    active_ids = [j.id for j in store.list(provider=provider) if j.status in {QUEUED, RUNNING}]
    if not active_ids:
        return
    has_prev_active = any(
        (job := store.get(jid)) is not None and job.status in {QUEUED, RUNNING}
        for jid in st["batch_ids"]
    )
    if not has_prev_active:
        st["batch_ids"] = set(active_ids)
    else:
        st["batch_ids"].update(active_ids)


def _provider_progress(provider: str) -> Dict[str, int]:
    """返回当前批次的任务进度（不含历史已完成的旧批次，也不含已取消任务）。"""
    _sync_batch_active(provider)
    st = runner_states[provider]
    jobs = [
        job
        for jid in st["batch_ids"]
        if (job := store.get(jid)) is not None and job.status != CANCELLED
    ]
    done = sum(1 for j in jobs if j.status == DONE)
    failed = sum(1 for j in jobs if j.status == FAILED)
    running = sum(1 for j in jobs if j.status == RUNNING)
    queued = sum(1 for j in jobs if j.status == QUEUED)
    return {
        "total": len(jobs),
        "done": done,
        "failed": failed,
        "running": running,
        "queued": queued,
    }


runner_states: Dict[str, Dict[str, Any]] = {p: _new_runner_state() for p in SUPPORTED_PROVIDERS}
for _prov in SUPPORTED_PROVIDERS:
    _sync_batch_active(_prov)
# 兼容旧引用：默认指向 gemini 的执行器状态
runner_state = runner_states[DEFAULT_PROVIDER]

app = FastAPI(title="Gemini Web Bridge", version=__version__)


@app.middleware("http")
async def _token_guard(request, call_next):
    """设置了 GEMINI_BRIDGE_TOKEN 时，除健康检查外都要带口令（防本机其他程序随意调用）。"""
    token = BRIDGE_TOKEN
    path = request.url.path
    if token and path.startswith("/api/") and path != "/api/health" and request.method != "OPTIONS":
        given = request.headers.get("x-bridge-token") or request.query_params.get("token") or ""
        if not hmac.compare_digest(given, token):
            from fastapi.responses import JSONResponse
            return JSONResponse({"detail": "需要访问口令：请求头 X-Bridge-Token（插件面板与客户端用 GEMINI_BRIDGE_TOKEN 配置）"}, status_code=401)
    return await call_next(request)
# 插件通过 background 代理请求，一般不需要 CORS；保留以便调试页面直接访问
app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://gemini.google.com", "https://chatgpt.com"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def _norm_provider(provider: Optional[str]) -> str:
    value = (provider or DEFAULT_PROVIDER).strip().lower()
    if value not in SUPPORTED_PROVIDERS:
        raise HTTPException(400, f"不支持的 provider: {provider}（可选: {', '.join(SUPPORTED_PROVIDERS)}）")
    return value


def _selectors_file_for(provider: str) -> Path:
    provider = _norm_provider(provider)
    return SELECTORS_FILE if provider == DEFAULT_PROVIDER else WORKSPACE / f"selectors.{provider}.json"


def _defaults_selectors_file_for(provider: str) -> Path:
    provider = _norm_provider(provider)
    return WORKSPACE / ("selectors.default.json" if provider == DEFAULT_PROVIDER else f"selectors.{provider}.default.json")


DEDUPE_WINDOW = float(os.environ.get("GEMINI_BRIDGE_DEDUPE_WINDOW", "1800"))
# 可选访问口令：设置后除 /api/health 外的接口都要带请求头 X-Bridge-Token（或 ?token=）
BRIDGE_TOKEN = os.environ.get("GEMINI_BRIDGE_TOKEN", "")

# 这些失败码大多是页面元素找不到/没反应，连续出现通常意味着网页改版
DRIFT_CODES = {"editor", "send", "upload", "no_image", "timeout", "temporary_chat", "error"}
AUTODIAG_AFTER = int(os.environ.get("GEMINI_BRIDGE_AUTODIAG_AFTER", "2"))
AUTODIAG_COOLDOWN = float(os.environ.get("GEMINI_BRIDGE_AUTODIAG_COOLDOWN", "600"))

# 远程选择器：服务启动时及每隔几小时从 GitHub 拉 selectors/{provider}.json，网页改版时不用重装插件。
# 私有仓库需设 GEMINI_BRIDGE_GITHUB_TOKEN（只读 token）；拉不到时退回本地仓库里的同名文件（git pull 后生效）。
REMOTE_SELECTORS_URL = os.environ.get(
    "GEMINI_BRIDGE_SELECTORS_URL",
    "https://raw.githubusercontent.com/gale9726rg-netizen/gemini-web-bridge/main/selectors/{provider}.json",
)
REMOTE_SELECTORS_TOKEN = os.environ.get("GEMINI_BRIDGE_GITHUB_TOKEN", "")
REMOTE_REFRESH_HOURS = float(os.environ.get("GEMINI_BRIDGE_SELECTORS_REFRESH_HOURS", "6"))
REPO_SELECTORS_DIR = Path(__file__).resolve().parent.parent / "selectors"
remote_selectors_state: Dict[str, Dict[str, Any]] = {}

# 各站点默认是否开临时对话（任务里显式传 temporary_chat 时以任务为准）
TEMP_CHAT_DEFAULTS = {"gemini": True, "chatgpt": False}


# ---------------------------------------------------------------- 模型
class JobIn(BaseModel):
    prompt: str = Field(..., min_length=1)
    provider: ProviderName = DEFAULT_PROVIDER
    reference_images: List[str] = Field(default_factory=list)
    output_dir: str = ""
    output_name: str = ""
    # 不填则按站点默认：Gemini 用临时对话，ChatGPT 用普通对话（见 TEMP_CHAT_DEFAULTS）
    temporary_chat: Optional[bool] = None
    max_attempts: int = Field(2, ge=1, le=10)
    timeout_sec: int = Field(240, ge=30, le=1800)
    priority: int = 0
    tag: str = ""
    metadata: Dict[str, Any] = Field(default_factory=dict)
    # 多轮修图：首轮出图后，在同一对话里依次发送这些修改指令，每一轮的图都保存（名字_e1、名字_e2…）
    edits: List[str] = Field(default_factory=list, max_length=20)
    # 同名输出默认不覆盖（自动加 _v2、_v3）；true 时直接覆盖
    overwrite: bool = False
    # 去重键：同一个键在窗口期内（默认 30 分钟）已有未失败的任务时，直接返回那个任务，不重复入队（AI 超时重试时防重复耗额度）
    dedupe_key: Optional[str] = Field(None, max_length=200)


class ImageIn(BaseModel):
    data_url: Optional[str] = None
    url: Optional[str] = None
    # 插件让 Chrome 把官方下载落到本机后传来的绝对路径；服务读完即删
    local_path: Optional[str] = None
    step: int = Field(0, ge=0, le=20)   # 0=首轮，k=第 k 条修改指令


class PartialIn(BaseModel):
    job_id: str
    images: List[ImageIn]
    worker_id: str = ""


class CompleteIn(BaseModel):
    job_id: str
    images: List[ImageIn]
    log: str = ""
    worker_id: str = ""


class FailIn(BaseModel):
    job_id: str
    error: str
    code: str = "error"          # quota / challenge / no_image / refused / upload / editor / send / timeout / error
    retryable: bool = True
    pause_sec: Optional[float] = None
    pause_until: Optional[float] = None   # 插件从限额提示里读出的恢复时间（epoch 秒）
    step: str = ""
    snapshot: Optional[Dict[str, Any]] = None
    worker_id: str = ""


class LogIn(BaseModel):
    lines: List[str]
    version: str = ""
    provider: ProviderName = DEFAULT_PROVIDER
    worker_id: str = ""


class PauseIn(BaseModel):
    paused: bool
    reason: str = "手动暂停"
    provider: Optional[ProviderName] = None
    worker_id: Optional[str] = None


class PruneIn(BaseModel):
    max_age_days: float = Field(30.0, ge=0, le=3650)


# ---------------------------------------------------------------- 工具
def detect_ext(data: bytes) -> Optional[str]:
    """按文件头判断真实图片格式；无法识别返回 None，避免把 HTML 错误页存成 .png。"""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    return None


def sniff_ext(data: bytes) -> str:
    """按文件头判断格式，原样保存 Gemini 给的图，不做任何裁切或转码。"""
    return detect_ext(data) or "png"


def has_alpha(data: bytes) -> bool:
    """是否带透明通道：PNG 色彩类型 4/6 或含 tRNS；WebP VP8X 的 alpha 标志或 VP8L 的 alpha 位。"""
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            return data[25] in (4, 6) or b"tRNS" in data[:4096]
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            if data[12:16] == b"VP8X":
                return bool(data[20] & 0x10)
            if data[12:16] == b"VP8L":
                return bool((int.from_bytes(data[21:25], "little") >> 28) & 1)
    except IndexError:
        pass
    return False


def image_size(data: bytes) -> str:
    """宽高（Nano Banana 3 透明背景时附「含透明通道」），用于日志核对是否拿到完整尺寸、是否真透明。"""
    size = _image_dims(data)
    return f"{size}，含透明通道" if has_alpha(data) else size


def _image_dims(data: bytes) -> str:
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            w, h = struct.unpack(">II", data[16:24])
            return f"{w}×{h}"
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            kind = data[12:16]
            if kind == b"VP8X":
                return f"{int.from_bytes(data[24:27], 'little') + 1}×{int.from_bytes(data[27:30], 'little') + 1}"
            if kind == b"VP8 ":
                w, h = struct.unpack("<HH", data[26:30])
                return f"{w & 0x3FFF}×{h & 0x3FFF}"
            if kind == b"VP8L":
                b = int.from_bytes(data[21:25], "little")
                return f"{(b & 0x3FFF) + 1}×{((b >> 14) & 0x3FFF) + 1}"
        if data[:3] == b"\xff\xd8\xff":
            i, n = 2, len(data)
            while i < n - 1:
                if data[i] != 0xFF:
                    i += 1
                    continue
                while i < n and data[i] == 0xFF:
                    i += 1
                if i >= n:
                    break
                marker = data[i]
                i += 1
                if marker in (0x00, 0x01, 0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                    continue
                if i + 2 > n:
                    break
                seg_len = struct.unpack(">H", data[i:i + 2])[0]
                if seg_len < 2 or i + seg_len > n:
                    break
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    if i + 7 <= n:
                        h, w = struct.unpack(">HH", data[i + 3:i + 7])
                        return f"{w}×{h}"
                    break
                i += seg_len
    except Exception:  # noqa: BLE001
        pass
    return "?"


def _allowed_download_dirs() -> List[Path]:
    """允许 local_path 读取并删除的目录白名单：下载目录、系统临时目录、工作区。"""
    dirs: List[Path] = [WORKSPACE, Path(tempfile.gettempdir()).resolve()]
    raw = os.environ.get("GEMINI_BRIDGE_DOWNLOAD_DIRS", "").strip()
    if raw:
        for item in raw.split(os.pathsep):
            if item.strip():
                dirs.append(Path(item.strip()).expanduser().resolve())
    else:
        dirs.append((Path.home() / "Downloads").resolve())
        if os.name == "nt":
            try:
                import winreg
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as key:
                    val, _ = winreg.QueryValueEx(key, "{374DE290-123F-4565-9164-39C4925E467B}")
                    if val:
                        dirs.append(Path(os.path.expandvars(val)).expanduser().resolve())
            except Exception:  # noqa: BLE001
                pass
    return dirs


def _is_allowed_local_path(path: Path) -> bool:
    try:
        resolved = path.resolve()
    except OSError:
        return False
    return any(resolved.is_relative_to(base) for base in _allowed_download_dirs())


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
        with path.open("rb") as fh:
            head = fh.read(16)
        if detect_ext(head) is None:
            # 只接受真实图片（按文件头判断），防止把密钥、配置等任意本地文件当参考图传到网页
            raise HTTPException(400, f"参考图不是 png/jpg/webp/gif 图片（按文件内容判断）: {raw}")
        refs.append(str(path))
    edits = [e.strip() for e in payload.edits if e and e.strip()]
    data = payload.model_dump()
    data["edits"] = edits
    if data.get("temporary_chat") is None:
        data["temporary_chat"] = TEMP_CHAT_DEFAULTS.get(data.get("provider") or DEFAULT_PROVIDER, True)
    data["reference_images"] = refs
    data["output_name"] = _safe_name(payload.output_name) if payload.output_name else ""
    data["dedupe_key"] = (payload.dedupe_key or "").strip()
    return Job(**data)


def _find_duplicate(job: Job) -> Optional[Job]:
    if not job.dedupe_key:
        return None
    now = time.time()
    for other in store.list():
        if other.dedupe_key == job.dedupe_key and other.status not in (FAILED, CANCELLED) and now - other.created_at < DEDUPE_WINDOW:
            return other
    return None


_IMG_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif")


def _unique_stem(out_dir: Path, stem: str, overwrite: bool, taken: set) -> str:
    """默认不覆盖已有文件：同名（任何图片扩展名）已存在就依次试 _v2、_v3…"""
    def exists(name: str) -> bool:
        return name in taken or any((out_dir / f"{name}{ext}").exists() for ext in _IMG_EXTS)
    if overwrite and stem not in taken:
        return stem
    if not exists(stem):
        return stem
    n = 2
    while exists(f"{stem}_v{n}"):
        n += 1
    return f"{stem}_v{n}"


def _save_images(job: Job, items: List["ImageIn"], decoded: List[bytes]) -> Dict[str, List]:
    """按轮次命名保存：首轮 名字、名字_2…；第 k 轮 名字_ek、名字_ek_2…；与已保存的（分轮回传）接续编号。"""
    out_dir = store.output_dir_for(job)
    base = job.output_name or job.id
    seen_in_step: Dict[int, int] = {}
    for step in job.result_steps:
        seen_in_step[step] = seen_in_step.get(step, 0) + 1
    taken = {Path(p).stem for p in job.result_paths}
    paths: List[str] = []
    sizes: List[str] = []
    steps: List[int] = []
    for item, data in zip(items, decoded):
        step = item.step
        index = seen_in_step.get(step, 0)
        seen_in_step[step] = index + 1
        stem = base if step == 0 else f"{base}_e{step}"
        name = _unique_stem(out_dir, stem if index == 0 else f"{stem}_{index + 1}", job.overwrite, taken)
        taken.add(name)
        final = out_dir / f"{name}.{sniff_ext(data)}"
        final.write_bytes(data)
        paths.append(str(final))
        sizes.append(f"{image_size(data)}，{len(data) // 1024} KB")
        steps.append(step)
    job.result_paths = [*job.result_paths, *paths]
    job.result_steps = [*job.result_steps, *steps]
    if steps:
        job.completed_step = max(job.completed_step, max(steps))
    return {"paths": paths, "sizes": sizes, "steps": steps}


def _effective_refs(job: Job) -> List[str]:
    """多轮修图已保存过部分轮次时，重试改用上一轮结果作参考图，从下一轮接着改。"""
    if job.edits and 0 <= job.completed_step < len(job.edits):
        last = [p for p, s in zip(job.result_paths, job.result_steps) if s == job.completed_step]
        if last and Path(last[0]).is_file():
            return [last[0]]
    return list(job.reference_images)


def _continuation(job: Job) -> Optional[Dict[str, Any]]:
    if job.edits and 0 <= job.completed_step < len(job.edits):
        last = [p for p, s in zip(job.result_paths, job.result_steps) if s == job.completed_step]
        if last and Path(last[0]).is_file():
            nxt = job.completed_step + 1
            return {"step_offset": nxt, "prompt": job.edits[nxt - 1], "edits": job.edits[nxt:]}
    return None


def _decode_image(item: ImageIn, provider: str = DEFAULT_PROVIDER) -> bytes:
    max_bytes = int(MAX_RESULT_MB * 1024 * 1024)
    raw = (item.data_url or "").strip()
    if raw.startswith("data:image/") and "," in raw:
        try:
            data = base64.b64decode(raw.split(",", 1)[1], validate=True)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, f"图片 Base64 无法解析: {exc}") from exc
        if len(data) >= 1000 and detect_ext(data) is not None:
            return data
    if item.local_path:
        path = Path(item.local_path).expanduser()
        if not _is_allowed_local_path(path):
            raise HTTPException(400, "不允许读取该目录的本地文件（可通过 GEMINI_BRIDGE_DOWNLOAD_DIRS 配置允许的下载目录）")
        if path.is_file() and path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".jfif"}:
            if path.stat().st_size > max_bytes:
                raise HTTPException(400, f"本地图片超过 {MAX_RESULT_MB} MB 上限")
            data = path.read_bytes()
            if len(data) >= 1000 and detect_ext(data) is not None:
                try:
                    path.unlink()
                except OSError:
                    pass
                return data
    if item.url and item.url.startswith("https://"):
        referer = PROVIDER_REFERERS.get(provider, PROVIDER_REFERERS[DEFAULT_PROVIDER])
        request = Request(item.url, headers={"User-Agent": "Mozilla/5.0", "Referer": referer})
        try:
            with urlopen(request, timeout=30) as response:  # noqa: S310
                ctype = (response.headers.get("Content-Type") or "").lower()
                if ctype and not (ctype.startswith("image/") or ctype.startswith("application/octet-stream")):
                    raise HTTPException(400, f"图片 URL 返回非图片类型: {ctype}")
                data = response.read(max_bytes + 1)
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, f"图片 URL 抓取失败: {exc}") from exc
        if len(data) > max_bytes:
            raise HTTPException(400, f"图片 URL 内容超过 {MAX_RESULT_MB} MB 上限")
        if len(data) >= 1000 and detect_ext(data) is not None:
            return data
        raise HTTPException(400, "图片 URL 返回内容不是有效图片")
    raise HTTPException(400, "未收到有效图片（data_url / local_path / https url）")


def _prune_old_files(directory: Path, cutoff: float, skip: set[str] = frozenset()) -> int:
    if not directory.is_dir():
        return 0
    removed = 0
    for path in directory.iterdir():
        if not path.is_file() or path.name in skip:
            continue
        try:
            if path.stat().st_mtime < cutoff:
                path.unlink()
                removed += 1
        except OSError:
            pass
    return removed


def prune_workspace(max_age_days: float = 30.0) -> Dict[str, int]:
    """清理旧的已终态任务 JSON、日志、诊断报告与失败现场（不碰 outputs/ 和 latest*.json）。"""
    if max_age_days <= 0:
        return {"jobs": 0, "logs": 0, "diagnostics": 0, "failures": 0}
    cutoff = time.time() - max_age_days * 86400
    keep_diag = {"latest.json", *(f"latest.{p}.json" for p in SUPPORTED_PROVIDERS)}
    return {
        "jobs": store.prune(max_age_days),
        "logs": _prune_old_files(LOG_DIR, cutoff),
        "diagnostics": _prune_old_files(DIAG_DIR, cutoff, skip=keep_diag),
        "failures": _prune_old_files(FAIL_DIR, cutoff),
    }


if RETENTION_DAYS > 0:
    prune_workspace(RETENTION_DAYS)


def _remote_cache_file(provider: str) -> Path:
    return WORKSPACE / f"selectors.remote.{provider}.json"


def _mtime(path: Path) -> str:
    try:
        return str(path.stat().st_mtime_ns)
    except OSError:
        return "0"


def _selectors_rev(provider: str = DEFAULT_PROVIDER) -> str:
    user_rev = _mtime(_selectors_file_for(provider))
    remote_rev = _mtime(_remote_cache_file(provider))
    repo_rev = _mtime(REPO_SELECTORS_DIR / f"{provider}.json")
    if remote_rev == "0" and repo_rev == "0":
        return user_rev
    return f"{user_rev}.{remote_rev}.{repo_rev}"


def _clean_selector_dict(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("顶层必须是 JSON 对象")
    return {k: v for k, v in raw.items() if not k.startswith("_") and isinstance(v, (list, str)) and v != []}


def _remote_selector_layer(provider: str) -> Dict[str, Any]:
    """远程层：优先 GitHub 拉下来的缓存，没有则用本地仓库 selectors/{provider}.json。"""
    for path in (_remote_cache_file(provider), REPO_SELECTORS_DIR / f"{provider}.json"):
        if path.is_file():
            try:
                return {"overrides": _clean_selector_dict(json.loads(path.read_text(encoding="utf-8-sig"))), "path": str(path)}
            except Exception as exc:  # noqa: BLE001
                return {"overrides": {}, "path": str(path), "error": f"{path.name} 解析失败，已忽略: {exc}"}
    return {"overrides": {}, "path": ""}


def load_selector_overrides(provider: str = DEFAULT_PROVIDER) -> Dict[str, Any]:
    """合并两层覆盖：bridge_workspace/selectors[.provider].json（本机手改，优先）+ 远程/仓库层。以 _ 开头的键当注释忽略。"""
    provider = _norm_provider(provider)
    sel_file = _selectors_file_for(provider)
    remote = _remote_selector_layer(provider)
    result: Dict[str, Any] = {"rev": _selectors_rev(provider), "path": str(sel_file), "remote_path": remote["path"]}
    user: Dict[str, Any] = {}
    if sel_file.is_file():
        try:
            user = _clean_selector_dict(json.loads(sel_file.read_text(encoding="utf-8-sig")))
        except Exception as exc:  # noqa: BLE001
            result["error"] = f"{sel_file.name} 解析失败，已忽略: {exc}"
    if remote.get("error"):
        result["remote_error"] = remote["error"]
    merged: Dict[str, Any] = dict(remote["overrides"])
    for key, value in user.items():
        if isinstance(value, list) and isinstance(merged.get(key), list):
            merged[key] = list(dict.fromkeys([*value, *merged[key]]))
        else:
            merged[key] = value
    result["overrides"] = merged
    result["remote_keys"] = sorted(remote["overrides"])
    if provider in remote_selectors_state:
        result["remote_status"] = remote_selectors_state[provider]
    return result


def update_remote_selectors(provider: str) -> Dict[str, Any]:
    """从 GitHub 拉 selectors/{provider}.json 写入工作区缓存。内容不变不改文件（不触发插件重载）。"""
    provider = _norm_provider(provider)
    info: Dict[str, Any] = {"provider": provider, "time": time.strftime("%Y-%m-%d %H:%M:%S"), "ok": False}
    if not REMOTE_SELECTORS_URL or REMOTE_SELECTORS_URL.lower() == "off":
        info["error"] = "已关闭（GEMINI_BRIDGE_SELECTORS_URL=off）"
    else:
        url = REMOTE_SELECTORS_URL.replace("{provider}", provider)
        headers = {"User-Agent": "gemini-web-bridge", "Cache-Control": "no-cache"}
        if REMOTE_SELECTORS_TOKEN:
            headers["Authorization"] = f"token {REMOTE_SELECTORS_TOKEN}"
        try:
            with urlopen(Request(url, headers=headers), timeout=15) as response:  # noqa: S310
                text = response.read().decode("utf-8-sig")
            cleaned = _clean_selector_dict(json.loads(text))
            cache = _remote_cache_file(provider)
            old = cache.read_text(encoding="utf-8") if cache.is_file() else None
            info.update(ok=True, url=url, keys=sorted(cleaned), changed=old != text)
            if old != text:
                cache.parent.mkdir(parents=True, exist_ok=True)
                cache.write_text(text, encoding="utf-8")
        except Exception as exc:  # noqa: BLE001
            hint = "（私有仓库请设置 GEMINI_BRIDGE_GITHUB_TOKEN，或 git pull 后使用本地仓库 selectors/ 文件）" if "404" in str(exc) or "401" in str(exc) else ""
            info.update(url=url, error=f"{exc}{hint}")
    remote_selectors_state[provider] = info
    return info


def _remote_selectors_loop() -> None:
    while True:
        for prov in SUPPORTED_PROVIDERS:
            try:
                update_remote_selectors(prov)
            except Exception:  # noqa: BLE001
                pass
        time.sleep(max(0.25, REMOTE_REFRESH_HOURS) * 3600)


def start_remote_selectors_updater() -> bool:
    if not REMOTE_SELECTORS_URL or REMOTE_SELECTORS_URL.lower() == "off":
        return False
    threading.Thread(target=_remote_selectors_loop, name="remote-selectors", daemon=True).start()
    return True


def _stamp() -> str:
    return time.strftime("%Y%m%d-%H%M%S")


def _provider_status(provider: str, now: float) -> Dict[str, Any]:
    _prune_stale_workers(provider, now)
    st = runner_states[provider]
    paused = st["manual_pause"] or st["paused_until"] > now
    workers_map = {wid: _worker_public(wid, w, now) for wid, w in sorted(st["workers"].items())}
    online_workers = [info for info in workers_map.values() if info["online"]]
    runner_online = (now - st["last_seen"] < 30) or len(online_workers) > 0
    active_workers = len(online_workers) if workers_map else (1 if runner_online else 0)
    return {
        "counts": store.counts(provider),
        "progress": _provider_progress(provider),
        "paused": paused,
        "pause_reason": st["pause_reason"] if paused else "",
        "paused_until": st["paused_until"] if st["paused_until"] > now else 0,
        "runner_online": runner_online,
        "active_workers": active_workers,
        "online_workers": online_workers,
        "workers": workers_map,
        "selectors_rev": _selectors_rev(provider),
        "fail_streak": st.get("fail_streak", 0),
        "drift_alert": st.get("drift_alert", ""),
    }


def _status(provider: Optional[str] = None) -> Dict[str, Any]:
    now = time.time()
    target = _norm_provider(provider) if provider else DEFAULT_PROVIDER
    with store.lock:
        providers = {p: _provider_status(p, now) for p in SUPPORTED_PROVIDERS}
        total_counts = store.counts()
    cur = providers[target]
    return {
        "provider": target,
        "counts": cur["counts"] if provider else total_counts,
        "progress": cur["progress"],
        "paused": cur["paused"],
        "pause_reason": cur["pause_reason"],
        "paused_until": cur["paused_until"],
        "runner_online": cur["runner_online"],
        "active_workers": cur["active_workers"],
        "online_workers": cur["online_workers"],
        "workers": cur["workers"],
        "selectors_rev": cur["selectors_rev"],
        "drift_alert": cur["drift_alert"],
        "providers": providers,
        "workspace": str(WORKSPACE),
    }


# ---------------------------------------------------------------- 通用
@app.get("/api/health")
def health() -> dict:
    return {
        "status": "online",
        "service": "gemini-web-bridge",
        "version": __version__,
        "default_provider": DEFAULT_PROVIDER,
        "providers": list(SUPPORTED_PROVIDERS),
        "workspace": str(WORKSPACE),
    }


@app.get("/api/guide")
def guide() -> dict:
    """给 AI 调用方的使用说明（与 MCP 的 get_usage_guide 同源），附当前状态。"""
    path = Path(__file__).with_name("ai_guide.md")
    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    st = _status()
    return {
        "version": __version__,
        "guide": text,
        "status": {k: st.get(k) for k in ("counts", "paused", "pause_reason", "runner_online", "active_workers", "drift_alert")},
    }


@app.get("/api/status")
def status(provider: Optional[str] = None) -> dict:
    return _status(provider)


@app.post("/api/workspace/prune")
def workspace_prune(payload: PruneIn) -> dict:
    removed = prune_workspace(payload.max_age_days)
    return {"removed": removed, **_status()}


# ---------------------------------------------------------------- 工作流侧
@app.post("/api/jobs")
def create_job(payload: JobIn) -> dict:
    job = _validate_job(payload)
    with store.lock:
        dup = _find_duplicate(job)
        if dup:
            return {**dup.public(), "deduplicated": True}
        store.save(job)
        _sync_batch_active(job.provider)
    return job.public()


@app.post("/api/jobs/batch")
def create_jobs(payload: List[JobIn]) -> List[dict]:
    jobs = [_validate_job(item) for item in payload]   # 先全部校验，避免半批入队
    out: List[dict] = []
    with store.lock:
        touched_providers = set()
        for job in jobs:
            dup = _find_duplicate(job)
            if dup:
                out.append({**dup.public(), "deduplicated": True})
                continue
            store.save(job)
            touched_providers.add(job.provider)
            out.append(job.public())
        for prov in touched_providers:
            _sync_batch_active(prov)
    return out


@app.get("/api/jobs")
def list_jobs(
    status: Optional[str] = None,
    tag: Optional[str] = None,
    ids: Optional[str] = None,
    provider: Optional[str] = None,
) -> List[dict]:
    prov = _norm_provider(provider) if provider else None
    jobs = store.list(status, tag, prov)
    if ids is not None:
        id_set = {item.strip() for item in ids.split(",") if item.strip()}
        jobs = [job for job in jobs if job.id in id_set]
    return [job.public() for job in jobs]


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    return job.public()


@app.post("/api/jobs/{job_id}/retry")
def retry_job(job_id: str) -> dict:
    with store.lock:
        job = store.get(job_id)
        if not job:
            raise HTTPException(404, "任务不存在")
        job.status, job.attempts, job.worker_id, job.error, job.error_code, job.started_at, job.finished_at = QUEUED, 0, "", "", "", 0.0, 0.0
        if _continuation(job) is None:
            # 不是「多轮修图做到一半」的情况：从头重做，清掉旧结果记录（已保存的文件不删，新结果不会覆盖它们）
            job.result_paths, job.result_steps, job.completed_step = [], [], -1
        store.save(job)
        _sync_batch_active(job.provider)
        return job.public()


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str) -> dict:
    with store.lock:
        job = store.get(job_id)
        if not job:
            raise HTTPException(404, "任务不存在")
        if job.status not in FINAL_STATES:
            job.status = CANCELLED
            job.worker_id = ""
            job.finished_at = time.time()
            store.save(job)
        return job.public()


# ---------------------------------------------------------------- 插件侧
@app.get("/api/runner/next")
def runner_next(
    provider: str = DEFAULT_PROVIDER,
    inline_refs: bool = True,
    worker_id: Optional[str] = None,
) -> dict:
    prov = _norm_provider(provider)
    wid = _norm_worker_id(worker_id)
    now = time.time()
    with store.lock:
        worker = _touch_worker(prov, wid, now, job_id="")
        worker_paused = bool(worker and (worker["manual_pause"] or worker["paused_until"] > now))
        worker_reason = worker["pause_reason"] if (worker and worker_paused) else ""
        worker_until = worker["paused_until"] if (worker and worker["paused_until"] > now) else 0
    current = _status(prov)
    if current["paused"]:
        return {**current, "has_task": False, "paused": True, "reason": current["pause_reason"], "paused_until": current["paused_until"]}
    if worker_paused:
        return {
            **current,
            "has_task": False,
            "paused": True,
            "worker_paused": True,
            "worker_id": wid,
            "reason": worker_reason,
            "paused_until": worker_until,
        }
    while True:
        job = store.claim_next(LOCK_TIMEOUT, provider=prov, worker_id=wid)
        if not job:
            return {**_status(prov), "has_task": False, "paused": False}
        payload = _task_payload(job, inline_refs=inline_refs)
        if payload is not None:
            if wid:
                with store.lock:
                    _touch_worker(prov, wid, time.time(), job_id=job.id)
            return payload


@app.get("/api/runner/resume/{job_id}")
def runner_resume(
    job_id: str,
    provider: Optional[str] = None,
    inline_refs: bool = True,
    worker_id: Optional[str] = None,
) -> dict:
    """页面刷新（开临时对话时页面可能整页刷新）后，插件凭 job_id 取回刚才那个任务继续做，不用等锁超时。"""
    prov = _norm_provider(provider) if provider else None
    wid = _norm_worker_id(worker_id)
    now = time.time()
    with store.lock:
        if prov:
            _touch_worker(prov, wid, now)
        job = store.get(job_id)
        if not job or job.status != RUNNING or (prov and job.provider != prov):
            return {**_status(prov), "has_task": False, "paused": False, "reason": "任务已不在执行中"}
        if wid and job.worker_id and job.worker_id != wid:
            return {**_status(job.provider), "has_task": False, "paused": False, "reason": "任务正由其他窗口执行"}
        effective_wid = wid or job.worker_id
        _touch_worker(job.provider, effective_wid, now, job_id=job.id)
        job.started_at = now      # 续租，避免被当成掉线回收
        if effective_wid:
            job.worker_id = effective_wid
        store.save(job)
    payload = _task_payload(job, inline_refs=inline_refs)
    if payload is None:
        return {**_status(job.provider), "has_task": False, "paused": False, "reason": "参考图已不存在"}
    return {**payload, "resumed": True}


@app.get("/api/runner/jobs/{job_id}/references/{index}")
def runner_reference(job_id: str, index: int) -> dict:
    """按需拉取单张参考图，避免页面刷新反复传大图或撞上扩展 64MB 消息上限。"""
    with store.lock:
        job = store.get(job_id)
        if job:
            runner_states[job.provider]["last_seen"] = time.time()
    if not job:
        raise HTTPException(404, "任务不存在")
    refs = _effective_refs(job)
    if index < 0 or index >= len(refs):
        raise HTTPException(404, "参考图索引越界")
    path = Path(refs[index])
    if not path.is_file():
        raise HTTPException(404, f"参考图已不存在: {path}")
    raw = path.read_bytes()
    mime = mimetypes.guess_type(path.name)[0] or "image/png"
    return {
        "index": index,
        "name": path.name,
        "mime": mime,
        "size": len(raw),
        "data_url": f"data:{mime};base64,{base64.b64encode(raw).decode()}",
    }


def _task_payload(job: Job, inline_refs: bool = True) -> Optional[dict]:
    references = []
    cont = _continuation(job)
    for index, path_str in enumerate(_effective_refs(job)):
        path = Path(path_str)
        if not path.is_file():
            with store.lock:
                job.status, job.error, job.error_code, job.finished_at = FAILED, f"参考图已不存在: {path_str}", "reference_missing", time.time()
                store.save(job)
            return None
        mime = mimetypes.guess_type(path.name)[0] or "image/png"
        item: Dict[str, Any] = {"index": index, "name": path.name, "mime": mime, "size": path.stat().st_size}
        if inline_refs:
            item["data_url"] = f"data:{mime};base64,{base64.b64encode(path.read_bytes()).decode()}"
        references.append(item)

    prompt = cont["prompt"] if cont else job.prompt
    prompt_single_line = re.sub(r"\s+", " ", prompt).strip()
    return {
        "has_task": True,
        "job_id": job.id,
        "provider": job.provider,
        "attempt": job.attempts,
        "prompt": prompt,
        "prompt_single_line": prompt_single_line,
        "temporary_chat": job.temporary_chat,
        "timeout_sec": job.timeout_sec,
        "edits": cont["edits"] if cont else list(job.edits),
        "step_offset": cont["step_offset"] if cont else 0,
        "references": references,
        "metadata": dict(job.metadata or {}),
        "label": job.output_name or job.id,
        **_status(job.provider),
    }


@app.post("/api/runner/partial")
def runner_partial(payload: PartialIn) -> dict:
    """多轮修图：每轮出图后先保存，任务继续执行；之后失败重试时从下一轮接着做。"""
    with store.lock:
        job = store.get(payload.job_id)
        if not job:
            raise HTTPException(404, "任务不存在")
        prov = job.provider
        _touch_worker(prov, _norm_worker_id(payload.worker_id) or job.worker_id, time.time())
        if job.status != RUNNING:
            return {"success": False, "ignored": True, "status": job.status}
    if not payload.images:
        raise HTTPException(400, "images 为空")
    decoded = [_decode_image(item, provider=prov) for item in payload.images]
    with store.lock:
        job = store.get(payload.job_id)
        if not job or job.status != RUNNING:
            return {"success": False, "ignored": True, "status": job.status if job else "missing"}
        saved = _save_images(job, payload.images, decoded)
        job.started_at = time.time()   # 续租：多轮任务按轮续期，避免被当成掉线回收
        store.save(job)
    return {"success": True, "job_id": job.id, "saved_paths": saved["paths"], "saved_sizes": saved["sizes"], "completed_step": job.completed_step}


@app.post("/api/runner/complete")
def runner_complete(payload: CompleteIn) -> dict:
    with store.lock:
        job = store.get(payload.job_id)
        if not job:
            raise HTTPException(404, "任务不存在")
        prov = job.provider
        wid = _norm_worker_id(payload.worker_id) or job.worker_id
        _touch_worker(prov, wid, time.time())
        if job.status in FINAL_STATES:
            return {"success": True, "ignored": True, "status": job.status}
        if job.status != RUNNING:
            return {"success": False, "ignored": True, "status": job.status}
    if not payload.images and not job.result_paths:
        raise HTTPException(400, "images 为空")

    decoded = [_decode_image(item, provider=prov) for item in payload.images]
    with store.lock:
        job = store.get(payload.job_id)
        if not job:
            raise HTTPException(404, "任务不存在")
        if job.status != RUNNING:
            return {"success": job.status in FINAL_STATES, "ignored": True, "status": job.status}
        saved = _save_images(job, payload.images, decoded)
        sizes = saved["sizes"]
        paths = list(job.result_paths)
        steps = list(job.result_steps)
        st_ok = runner_states[prov]
        st_ok["fail_streak"] = 0
        st_ok["drift_alert"] = ""

        wid = _norm_worker_id(payload.worker_id) or job.worker_id
        _touch_worker(prov, wid, time.time(), job_id="")
        job.status, job.finished_at = DONE, time.time()
        store.save(job)
    return {**_status(prov), "success": True, "job_id": job.id, "result_paths": paths, "result_sizes": sizes}


@app.post("/api/runner/fail")
def runner_fail(payload: FailIn) -> dict:
    worker_pause_override: Dict[str, Any] = {}
    with store.lock:
        job = store.get(payload.job_id)
        if not job:
            raise HTTPException(404, "任务不存在")
        prov = job.provider
        st = runner_states[prov]
        wid = _norm_worker_id(payload.worker_id) or job.worker_id
        now = time.time()
        worker = _touch_worker(prov, wid, now, job_id="")
        if job.status != RUNNING:
            return {"ignored": True, "status": job.status}

        snapshot_path = ""
        if payload.snapshot:
            FAIL_DIR.mkdir(parents=True, exist_ok=True)
            target = FAIL_DIR / f"{_stamp()}_{job.id}_a{job.attempts}_{_safe_name(payload.code)}.json"
            record = {"job_id": job.id, "provider": prov, "worker_id": wid, "output_name": job.output_name, "attempt": job.attempts, "code": payload.code,
                      "step": payload.step, "error": payload.error, "prompt": job.prompt, "snapshot": payload.snapshot}
            target.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
            snapshot_path = str(target)

        job.error, job.error_code = payload.error[:2000], payload.code
        job.worker_id = ""
        label = "ChatGPT" if prov == "chatgpt" else "Gemini"
        pause_target = worker if worker is not None else st
        scope_tag = f" [{wid}]" if wid else ""
        if payload.code == "quota":
            # 额度用完不算失败次数：任务回队列；有 worker_id 时仅暂停该窗口，不影响其他账号并发继续执行
            job.attempts = max(0, job.attempts - 1)
            job.status = QUEUED
            if payload.pause_until and now < payload.pause_until < now + MAX_QUOTA_PAUSE:
                until, how = payload.pause_until + 60, f"按 {label} 提示的恢复时间"
            else:
                until, how = now + (payload.pause_sec or QUOTA_PAUSE_SEC), "未读到恢复时间，按默认时长"
            pause_target["paused_until"] = until
            pause_target["pause_reason"] = f"{label}{scope_tag} 生图额度已用完（{how}，{time.strftime('%m-%d %H:%M', time.localtime(until))} 恢复）：" + payload.error[:160]
            if worker is not None:
                worker_pause_override = {
                    "paused": True,
                    "worker_paused": True,
                    "worker_id": wid,
                    "pause_reason": pause_target["pause_reason"],
                    "paused_until": until,
                }
        elif payload.code == "challenge":
            # 触发人机校验或登录失效：不尝试绕过，任务退回队列；有 worker_id 时仅暂停该窗口等待人工处理
            job.attempts = max(0, job.attempts - 1)
            job.status = QUEUED
            pause_target["manual_pause"] = True
            pause_target["pause_reason"] = f"{label}{scope_tag} 需要人工完成验证/登录，完成后请执行 resume：" + payload.error[:160]
            if worker is not None:
                worker_pause_override = {
                    "paused": True,
                    "worker_paused": True,
                    "worker_id": wid,
                    "pause_reason": pause_target["pause_reason"],
                    "paused_until": 0,
                }
        elif payload.code == "interrupted":
            # 页面意外刷新导致中断：不算失败次数，直接回队列
            job.attempts = max(0, job.attempts - 1)
            job.status = QUEUED
        elif payload.retryable and job.attempts < job.max_attempts:
            job.status = QUEUED
        else:
            job.status, job.finished_at = FAILED, time.time()
        store.save(job)
        job_status = job.status

        # 连续「疑似页面改版」类失败：让插件自动跑一次诊断（10 分钟内最多一次），并在状态里给出预警
        drift: Dict[str, Any] = {}
        if payload.code in DRIFT_CODES:
            st["fail_streak"] = st.get("fail_streak", 0) + 1
            if st["fail_streak"] >= AUTODIAG_AFTER:
                st["drift_alert"] = f"{label} 已连续 {st['fail_streak']} 次因页面元素问题失败（最近：{payload.code}），可能页面改版，请查看 diagnostics/ 最新报告"
                if now - st.get("last_autodiag", 0.0) > AUTODIAG_COOLDOWN:
                    st["last_autodiag"] = now
                    drift["run_diagnose"] = True
        elif payload.code not in ("quota", "challenge", "interrupted", "stopped", "manual"):
            st["fail_streak"] = 0
        drift["fail_streak"] = st.get("fail_streak", 0)
    return {**_status(prov), "job_status": job_status, "snapshot_path": snapshot_path, **drift, **worker_pause_override}


@app.get("/api/selectors")
def get_selectors(provider: str = DEFAULT_PROVIDER) -> dict:
    return load_selector_overrides(provider)


@app.post("/api/selectors/update")
def selectors_update(provider: Optional[str] = None) -> dict:
    targets = [_norm_provider(provider)] if provider else list(SUPPORTED_PROVIDERS)
    return {"results": [update_remote_selectors(p) for p in targets]}



@app.post("/api/runner/selectors/defaults")
def save_default_selectors(payload: Dict[str, Any], provider: str = DEFAULT_PROVIDER) -> dict:
    """插件把内置默认选择器发过来，存一份 selectors[.provider].default.json 方便对照着写覆盖。"""
    target = _defaults_selectors_file_for(provider)
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"path": str(target)}


@app.post("/api/runner/log")
def runner_log(payload: LogIn) -> dict:
    prov = _norm_provider(payload.provider)
    wid = _norm_worker_id(payload.worker_id)
    now = time.time()
    with store.lock:
        _touch_worker(prov, wid, now)
        prov_status = _provider_status(prov, now)
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    prefix = "runner" if prov == DEFAULT_PROVIDER else f"runner-{prov}"
    target = LOG_DIR / f"{prefix}-{time.strftime('%Y%m%d')}.log"
    tag_prefix = f"[{wid}] " if wid else ""
    with log_lock, target.open("a", encoding="utf-8") as fh:
        for line in payload.lines[-500:]:
            fh.write(tag_prefix + line.replace("\n", " ")[:2000] + "\n")
    return {
        "path": str(target),
        "progress": prov_status["progress"],
        "active_workers": prov_status["active_workers"],
    }


@app.post("/api/runner/diagnostics")
def runner_diagnostics(payload: Dict[str, Any]) -> dict:
    prov = _norm_provider(payload.get("provider"))
    DIAG_DIR.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    name = f"diag-{_stamp()}.json" if prov == DEFAULT_PROVIDER else f"diag-{prov}-{_stamp()}.json"
    target = DIAG_DIR / name
    target.write_text(text, encoding="utf-8")
    (DIAG_DIR / "latest.json").write_text(text, encoding="utf-8")
    (DIAG_DIR / f"latest.{prov}.json").write_text(text, encoding="utf-8")
    return {"path": str(target), "summary": payload.get("summary", "")}


@app.get("/api/diagnostics/latest")
def latest_diagnostics(provider: Optional[str] = None) -> dict:
    if provider:
        prov = _norm_provider(provider)
        candidate = DIAG_DIR / f"latest.{prov}.json"
        if candidate.is_file():
            return json.loads(candidate.read_text(encoding="utf-8"))
        if prov != DEFAULT_PROVIDER:
            raise HTTPException(404, f"还没有 {prov} 诊断报告：在对应页面面板上点「诊断」")
    latest = DIAG_DIR / "latest.json"
    if not latest.is_file():
        raise HTTPException(404, "还没有诊断报告：在页面面板上点「诊断」")
    return json.loads(latest.read_text(encoding="utf-8"))


@app.post("/api/runner/pause")
def runner_pause(payload: PauseIn) -> dict:
    targets = [_norm_provider(payload.provider)] if payload.provider else list(SUPPORTED_PROVIDERS)
    wid = _norm_worker_id(payload.worker_id)
    now = time.time()
    with store.lock:
        for prov in targets:
            st = runner_states[prov]
            if wid:
                worker = st["workers"].get(wid)
                if worker is None:
                    worker = _new_worker_state()
                    worker["last_seen"] = now
                    st["workers"][wid] = worker
                worker["manual_pause"] = payload.paused
                worker["pause_reason"] = payload.reason if payload.paused else ""
                if not payload.paused:
                    worker["paused_until"] = 0.0
            else:
                st["manual_pause"] = payload.paused
                st["pause_reason"] = payload.reason if payload.paused else ""
                if not payload.paused:
                    st["paused_until"] = 0.0
                    # 站点级 resume 一并解除该站点下各窗口的暂停状态
                    for worker in st["workers"].values():
                        worker["manual_pause"] = False
                        worker["pause_reason"] = ""
                        worker["paused_until"] = 0.0
    return _status(payload.provider)


__all__ = ["app", "store", "RUNNING"]
