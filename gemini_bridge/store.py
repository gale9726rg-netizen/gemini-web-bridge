"""基于文件的任务存储：每个任务一个 JSON，重启服务后队列不丢失。"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field  # noqa: F401
from pathlib import Path
from typing import Any, Dict, List, Optional

# 支持的生图站点（默认 gemini）
DEFAULT_PROVIDER = "gemini"
SUPPORTED_PROVIDERS = ("gemini", "chatgpt")

# 任务状态
QUEUED = "queued"        # 等待浏览器领取
RUNNING = "running"      # 浏览器已领取，正在生图
DONE = "done"            # 已保存结果
FAILED = "failed"        # 重试耗尽或不可重试的错误
CANCELLED = "cancelled"
FINAL_STATES = {DONE, FAILED, CANCELLED}


@dataclass
class Job:
    prompt: str
    provider: str = DEFAULT_PROVIDER                            # "gemini"（默认）或 "chatgpt"
    reference_images: List[str] = field(default_factory=list)   # 本地图片绝对路径
    output_dir: str = ""                                        # 结果保存目录，空则用工作区 outputs/
    output_name: str = ""                                       # 结果文件名（不含扩展名），空则用 id
    temporary_chat: bool = True                                 # 每个任务开新的临时对话
    max_attempts: int = 2
    timeout_sec: int = 240                                      # 单次生图等待上限
    priority: int = 0                                           # 越大越先执行
    tag: str = ""                                               # 业务分组，例如 "banner/tableware"
    metadata: Dict[str, Any] = field(default_factory=dict)      # 调用方自定义，原样返回
    edits: List[str] = field(default_factory=list)              # 多轮修图：首图出来后在同一对话里依次发送的修改指令
    id: str = field(default_factory=lambda: time.strftime("%Y%m%d%H%M%S") + "_" + uuid.uuid4().hex[:6])
    status: str = QUEUED
    attempts: int = 0
    worker_id: str = ""
    error: str = ""
    error_code: str = ""
    result_paths: List[str] = field(default_factory=list)
    result_steps: List[int] = field(default_factory=list)       # 与 result_paths 一一对应：0=首轮，k=第 k 条修改指令
    completed_step: int = -1                                    # 多轮修图已保存到第几轮（-1=还没有）；重试时从下一轮接着做
    overwrite: bool = False                                     # 同名输出是否覆盖（默认不覆盖，自动加 _v2、_v3）
    dedupe_key: str = ""                                        # 去重键：相同键的任务在窗口期内不重复入队
    created_at: float = field(default_factory=time.time)
    started_at: float = 0.0
    finished_at: float = 0.0

    def public(self) -> Dict[str, Any]:
        return asdict(self)


class JobStore:
    def __init__(self, workspace: Path):
        self.workspace = Path(workspace).resolve()
        self.jobs_dir = self.workspace / "jobs"
        self.outputs_dir = self.workspace / "outputs"
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.outputs_dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self._jobs: Dict[str, Job] = {}
        self._load()

    # ---------- 持久化 ----------
    def _path(self, job_id: str) -> Path:
        return self.jobs_dir / f"{job_id}.json"

    def _load(self) -> None:
        for path in self.jobs_dir.glob("*.json"):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                known = set(Job.__dataclass_fields__)
                job = Job(**{k: v for k, v in data.items() if k in known})
                # 服务重启时，未完成的 running 任务回到队列且不白白消耗尝试次数
                if job.status == RUNNING:
                    job.status = QUEUED
                    job.attempts = max(0, job.attempts - 1)
                    job.worker_id = ""
                    self._jobs[job.id] = job
                    self.save(job)
                else:
                    self._jobs[job.id] = job
            except Exception as exc:  # noqa: BLE001
                print(f"[store] 跳过损坏的任务文件 {path.name}: {exc}")

    def save(self, job: Job) -> None:
        with self.lock:
            self._jobs[job.id] = job
            tmp = self._path(job.id).with_suffix(".tmp")
            tmp.write_text(json.dumps(job.public(), ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, self._path(job.id))

    # ---------- 查询 ----------
    def get(self, job_id: str) -> Optional[Job]:
        with self.lock:
            return self._jobs.get(job_id)

    def list(self, status: Optional[str] = None, tag: Optional[str] = None, provider: Optional[str] = None) -> List[Job]:
        with self.lock:
            jobs = list(self._jobs.values())
        if status:
            jobs = [j for j in jobs if j.status == status]
        if provider:
            jobs = [j for j in jobs if j.provider == provider]
        if tag:
            jobs = [j for j in jobs if j.tag == tag or j.tag.startswith(tag.rstrip("/") + "/")]
        return sorted(jobs, key=lambda j: j.created_at)

    def counts(self, provider: Optional[str] = None) -> Dict[str, int]:
        result: Dict[str, int] = {}
        with self.lock:
            for job in self._jobs.values():
                if provider and job.provider != provider:
                    continue
                result[job.status] = result.get(job.status, 0) + 1
        return result

    # ---------- 调度 ----------
    def claim_next(self, lock_timeout: float, provider: Optional[str] = None, worker_id: str = "") -> Optional[Job]:
        """领取下一个任务；超时未回报的 running 任务视为掉线，按重试上限重新排队或标记失败。"""
        now = time.time()
        with self.lock:
            for job in self._jobs.values():
                if provider and job.provider != provider:
                    continue
                if job.status == RUNNING and now - job.started_at > max(lock_timeout, job.timeout_sec * (1 + len(job.edits)) + 60):   # 多轮修图按轮数放宽
                    job.worker_id = ""
                    if job.attempts >= job.max_attempts:
                        job.status = FAILED
                        job.error = "浏览器端超时未回报，已达最大重试次数"
                        job.error_code = "lock_timeout"
                        job.finished_at = now
                    else:
                        job.status = QUEUED
                        job.error = "浏览器端超时未回报，已重新排队"
                    self.save(job)
            queued = [j for j in self._jobs.values() if j.status == QUEUED and (not provider or j.provider == provider)]
            if not queued:
                return None
            job = sorted(queued, key=lambda j: (-j.priority, j.attempts, j.created_at))[0]
            job.status = RUNNING
            job.attempts += 1
            job.worker_id = worker_id
            job.started_at = now
            job.error = ""
            job.error_code = ""
            self.save(job)
            return job

    def prune(self, max_age_days: float = 30.0) -> int:
        """清理早于 max_age_days 天的已终态任务 JSON（不影响排队/执行中任务和输出图片）。"""
        if max_age_days <= 0:
            return 0
        cutoff = time.time() - max_age_days * 86400
        removed = 0
        with self.lock:
            for job_id, job in list(self._jobs.items()):
                if job.status in FINAL_STATES and (job.finished_at or job.created_at) < cutoff:
                    self._jobs.pop(job_id, None)
                    try:
                        self._path(job_id).unlink(missing_ok=True)
                    except OSError:
                        pass
                    removed += 1
        return removed

    def output_dir_for(self, job: Job) -> Path:
        directory = Path(job.output_dir).expanduser() if job.output_dir else self.outputs_dir
        directory.mkdir(parents=True, exist_ok=True)
        return directory
