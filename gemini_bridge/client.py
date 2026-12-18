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
DEFAULT_TOKEN = os.environ.get("GEMINI_BRIDGE_TOKEN", "")


class BridgeError(RuntimeError):
    def __init__(self, message: str, job: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.job = job


class GeminiBridgeClient:
    def __init__(self, base_url: str = DEFAULT_URL, timeout: float = 30, token: Optional[str] = None):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._session = requests.Session()
        token = DEFAULT_TOKEN if token is None else token
        if token:
            self._session.headers["X-Bridge-Token"] = token

    def close(self) -> None:
        self._session.close()

    def __enter__(self) -> "GeminiBridgeClient":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    # ---------- 低层 ----------
    def _req(self, method: str, path: str, **kwargs) -> Any:
        try:
            response = self._session.request(method, self.base_url + path, timeout=self.timeout, **kwargs)
        except requests.ConnectionError as exc:
            raise BridgeError(f"连不上桥接服务 {self.base_url}，先运行: python -m gemini_bridge serve") from exc
        except requests.RequestException as exc:
            raise BridgeError(f"请求桥接服务失败: {exc}") from exc
        if response.status_code >= 400:
            try:
                detail = response.json().get("detail", response.text)
            except ValueError:
                detail = response.text
            raise BridgeError(f"HTTP {response.status_code}: {detail}")
        return response.json()

    def health(self) -> Dict[str, Any]:
        return self._req("GET", "/api/health")

    def status(self, provider: Optional[str] = None) -> Dict[str, Any]:
        params = {"provider": provider} if provider else None
        return self._req("GET", "/api/status", params=params)

    def submit(self, prompt: str, reference_images: Iterable[str | Path] = (), **options: Any) -> Dict[str, Any]:
        """只入队，立即返回任务（含 id）。options 见 README 的任务字段（provider 默认 gemini，可选 chatgpt）。"""
        body = {"prompt": prompt, "reference_images": [str(Path(p).resolve()) for p in reference_images], **options}
        return self._req("POST", "/api/jobs", json=body)

    def submit_many(self, jobs: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        payload = [
            {**job, "reference_images": [str(Path(p).resolve()) for p in job.get("reference_images", [])]}
            for job in jobs
        ]
        return self._req("POST", "/api/jobs/batch", json=payload)

    def get(self, job_id: str) -> Dict[str, Any]:
        return self._req("GET", f"/api/jobs/{job_id}")

    def list(
        self,
        status: Optional[str] = None,
        tag: Optional[str] = None,
        ids: Optional[Iterable[str]] = None,
        provider: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        params: Dict[str, str] = {}
        if status:
            params["status"] = status
        if tag:
            params["tag"] = tag
        if provider:
            params["provider"] = provider
        if ids is not None:
            id_list = list(ids)
            if not id_list:
                return []
            params["ids"] = ",".join(id_list)
        return self._req("GET", "/api/jobs", params=params)

    def retry(self, job_id: str) -> Dict[str, Any]:
        return self._req("POST", f"/api/jobs/{job_id}/retry")

    def cancel(self, job_id: str) -> Dict[str, Any]:
        return self._req("POST", f"/api/jobs/{job_id}/cancel")

    def selectors(self, provider: str = "gemini") -> Dict[str, Any]:
        return self._req("GET", "/api/selectors", params={"provider": provider})

    def guide(self) -> Dict[str, Any]:
        """给 AI 的使用说明（markdown）与当前状态。"""
        return self._req("GET", "/api/guide")

    def update_selectors(self, provider: Optional[str] = None) -> Dict[str, Any]:
        """立即从 GitHub 拉取远程选择器（服务默认每 6 小时自动拉一次）。"""
        return self._req("POST", "/api/selectors/update", params={"provider": provider} if provider else None)

    def latest_diagnostics(self, provider: Optional[str] = None) -> Dict[str, Any]:
        params = {"provider": provider} if provider else None
        return self._req("GET", "/api/diagnostics/latest", params=params)

    def pause(
        self,
        paused: bool = True,
        reason: str = "手动暂停",
        provider: Optional[str] = None,
        worker_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"paused": paused, "reason": reason}
        if provider:
            body["provider"] = provider
        if worker_id:
            body["worker_id"] = worker_id
        return self._req("POST", "/api/runner/pause", json=body)

    def prune(self, max_age_days: float = 30.0) -> Dict[str, Any]:
        return self._req("POST", "/api/workspace/prune", json={"max_age_days": max_age_days})

    # ---------- 高层 ----------
    def wait(self, job_ids: Iterable[str], timeout: Optional[float] = None, poll: float = 3, on_update=None) -> List[Dict[str, Any]]:
        """等到所有任务进入终态（done / failed / cancelled），返回任务列表（顺序与入参一致）。"""
        ids = list(job_ids)
        if not ids:
            return []
        deadline = time.time() + timeout if timeout else None
        last: Dict[str, str] = {}
        cache: Dict[str, Dict[str, Any]] = {}
        final_states = ("done", "failed", "cancelled")
        while True:
            pending = [jid for jid in ids if jid not in cache or cache[jid]["status"] not in final_states]
            if len(pending) == 1:
                fetched = [self.get(pending[0])]
            else:
                fetched = []
                for start in range(0, len(pending), 100):
                    chunk = pending[start:start + 100]
                    found = {j["id"]: j for j in self.list(ids=chunk)}
                    for jid in chunk:
                        fetched.append(found[jid] if jid in found else self.get(jid))
            for job in fetched:
                cache[job["id"]] = job
                if on_update and last.get(job["id"]) != job["status"]:
                    on_update(job)
                last[job["id"]] = job["status"]
            ordered = [cache[jid] for jid in ids]
            if all(job["status"] in final_states for job in ordered):
                return ordered
            if deadline and time.time() > deadline:
                raise BridgeError("等待超时", {"jobs": ordered})
            time.sleep(poll)

    def generate(self, prompt: str, reference_images: Iterable[str | Path] = (), timeout: Optional[float] = None, **options: Any) -> List[str]:
        """提交一个任务并阻塞等待，成功返回结果文件路径列表，失败抛 BridgeError。"""
        job = self.submit(prompt, reference_images, **options)
        done = self.wait([job["id"]], timeout=timeout)[0]
        if done["status"] != "done":
            raise BridgeError(f"生图失败[{done.get('error_code')}]: {done.get('error')}", done)
        return done["result_paths"]
