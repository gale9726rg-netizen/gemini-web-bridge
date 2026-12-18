"""给其他工作流用的 Python 客户端（只依赖 requests）。

    from gemini_bridge import GeminiBridgeClient
    bridge = GeminiBridgeClient()                     # 默认 http://127.0.0.1:8765
    paths = bridge.generate("一张白色背景的玻璃杯产品图",
                            reference_images=["D:/refs/cup.jpg"],
                            output_dir="D:/out", output_name="cup_hero")
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

import requests

DEFAULT_URL = os.environ.get("GEMINI_BRIDGE_URL", "http://127.0.0.1:8765")


class BridgeError(RuntimeError):
    def __init__(self, message: str, job: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.job = job


class GeminiBridgeClient:
    def __init__(self, base_url: str = DEFAULT_URL, timeout: float = 30):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    # ---------- 低层 ----------
    def _req(self, method: str, path: str, **kwargs) -> Any:
        try:
            response = requests.request(method, self.base_url + path, timeout=self.timeout, **kwargs)
        except requests.ConnectionError as exc:
            raise BridgeError(f"连不上桥接服务 {self.base_url}，先运行: python -m gemini_bridge serve") from exc
        if response.status_code >= 400:
            try:
                detail = response.json().get("detail", response.text)
            except ValueError:
                detail = response.text
            raise BridgeError(f"HTTP {response.status_code}: {detail}")
        return response.json()

    def health(self) -> Dict[str, Any]:
        return self._req("GET", "/api/health")

    def status(self) -> Dict[str, Any]:
        return self._req("GET", "/api/status")

    def submit(self, prompt: str, reference_images: Iterable[str | Path] = (), **options: Any) -> Dict[str, Any]:
        """只入队，立即返回任务（含 id）。options 见 README 的任务字段。"""
        body = {"prompt": prompt, "reference_images": [str(Path(p).resolve()) for p in reference_images], **options}
        return self._req("POST", "/api/jobs", json=body)

    def submit_many(self, jobs: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        for job in jobs:
            job["reference_images"] = [str(Path(p).resolve()) for p in job.get("reference_images", [])]
        return self._req("POST", "/api/jobs/batch", json=jobs)

    def get(self, job_id: str) -> Dict[str, Any]:
        return self._req("GET", f"/api/jobs/{job_id}")

    def list(self, status: Optional[str] = None, tag: Optional[str] = None) -> List[Dict[str, Any]]:
        params = {k: v for k, v in {"status": status, "tag": tag}.items() if v}
        return self._req("GET", "/api/jobs", params=params)

    def retry(self, job_id: str) -> Dict[str, Any]:
        return self._req("POST", f"/api/jobs/{job_id}/retry")

    def cancel(self, job_id: str) -> Dict[str, Any]:
        return self._req("POST", f"/api/jobs/{job_id}/cancel")

    def selectors(self) -> Dict[str, Any]:
        return self._req("GET", "/api/selectors")

    def latest_diagnostics(self) -> Dict[str, Any]:
        return self._req("GET", "/api/diagnostics/latest")

    def pause(self, paused: bool = True, reason: str = "手动暂停") -> Dict[str, Any]:
        return self._req("POST", "/api/runner/pause", json={"paused": paused, "reason": reason})

    # ---------- 高层 ----------
    def wait(self, job_ids: Iterable[str], timeout: Optional[float] = None, poll: float = 3, on_update=None) -> List[Dict[str, Any]]:
        """等到所有任务进入终态（done / failed / cancelled），返回任务列表（顺序与入参一致）。"""
        ids = list(job_ids)
        deadline = time.time() + timeout if timeout else None
        last: Dict[str, str] = {}
        while True:
            jobs = [self.get(job_id) for job_id in ids]
            for job in jobs:
                if on_update and last.get(job["id"]) != job["status"]:
                    on_update(job)
                last[job["id"]] = job["status"]
            if all(job["status"] in ("done", "failed", "cancelled") for job in jobs):
                return jobs
            if deadline and time.time() > deadline:
                raise BridgeError("等待超时", {"jobs": jobs})
            time.sleep(poll)

    def generate(self, prompt: str, reference_images: Iterable[str | Path] = (), timeout: Optional[float] = None, **options: Any) -> List[str]:
        """提交一个任务并阻塞等待，成功返回结果文件路径列表，失败抛 BridgeError。"""
        job = self.submit(prompt, reference_images, **options)
        done = self.wait([job["id"]], timeout=timeout)[0]
        if done["status"] != "done":
            raise BridgeError(f"生图失败[{done.get('error_code')}]: {done.get('error')}", done)
        return done["result_paths"]
