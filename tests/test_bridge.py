"""不需要浏览器：用 TestClient 模拟插件领任务、回传图片、报错、额度暂停。"""

import base64
import json
import time
import importlib
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 4000
JPG = b"\xff\xd8\xff" + b"\0" * 4000


def data_url(raw: bytes, mime="image/png") -> str:
    return f"data:{mime};base64," + base64.b64encode(raw).decode()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_BRIDGE_WORKSPACE", str(tmp_path / "ws"))
    from fastapi.testclient import TestClient
    import gemini_bridge.server as server
    importlib.reload(server)
    return TestClient(server.app), tmp_path


def test_cycle_with_reference_keeps_original_bytes(client):
    c, tmp = client
    ref = tmp / "ref.jpg"
    ref.write_bytes(JPG)
    job = c.post("/api/jobs", json={
        "prompt": "a glass plate\non a table",
        "reference_images": [str(ref)],
        "output_dir": str(tmp / "out"),
        "output_name": "Plate hero",
        "tag": "demo/glass",
    }).json()
    task = c.get("/api/runner/next").json()
    assert task["has_task"] and task["job_id"] == job["id"]
    assert task["prompt_single_line"] == "a glass plate on a table"
    assert task["references"][0]["data_url"].startswith("data:image/jpeg;base64,")
    assert c.get("/api/runner/next").json()["has_task"] is False   # 已被锁定

    res = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG)}, {"data_url": data_url(JPG, "image/jpeg")}]}).json()
    first, second = map(Path, res["result_paths"])
    assert first.name == "Plate hero.png" and first.read_bytes() == PNG          # 原样保存，不裁切不转码
    assert second.name == "Plate hero_2.jpg" and second.read_bytes() == JPG
    assert c.get(f"/api/jobs/{job['id']}").json()["status"] == "done"
    assert len(c.get("/api/jobs", params={"tag": "demo"}).json()) == 1


def test_prompt_only_job_without_reference(client):
    c, _ = client
    job = c.post("/api/jobs", json={"prompt": "just text"}).json()
    task = c.get("/api/runner/next").json()
    assert task["references"] == []
    res = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG)}]}).json()
    assert Path(res["result_paths"][0]).name == f"{job['id']}.png"


def test_retry_then_fail(client):
    c, _ = client
    job = c.post("/api/jobs", json={"prompt": "x", "max_attempts": 2}).json()
    for expected in ("queued", "failed"):
        t = c.get("/api/runner/next").json()
        r = c.post("/api/runner/fail", json={"job_id": t["job_id"], "error": "no image", "code": "no_image"}).json()
        assert r["job_status"] == expected
    assert c.get(f"/api/jobs/{job['id']}").json()["attempts"] == 2


def test_quota_pauses_and_requeues_without_burning_attempt(client):
    c, _ = client
    job = c.post("/api/jobs", json={"prompt": "x", "max_attempts": 1}).json()
    t = c.get("/api/runner/next").json()
    r = c.post("/api/runner/fail", json={"job_id": t["job_id"], "error": "limit resets 07:42", "code": "quota", "pause_sec": 60}).json()
    assert r["job_status"] == "queued" and r["paused"]
    nxt = c.get("/api/runner/next").json()
    assert nxt["has_task"] is False and nxt["paused"]
    c.post("/api/runner/pause", json={"paused": False})
    assert c.get("/api/runner/next").json()["job_id"] == job["id"]


def test_missing_reference_rejected(client):
    c, tmp = client
    r = c.post("/api/jobs", json={"prompt": "x", "reference_images": [str(tmp / "nope.png")]})
    assert r.status_code == 400


def test_batch_is_atomic(client):
    c, tmp = client
    r = c.post("/api/jobs/batch", json=[{"prompt": "a"}, {"prompt": "b", "reference_images": [str(tmp / "nope.png")]}])
    assert r.status_code == 400
    assert c.get("/api/jobs").json() == []


def test_priority_and_persistence(client, monkeypatch):
    c, tmp = client
    c.post("/api/jobs", json={"prompt": "low"})
    hi = c.post("/api/jobs", json={"prompt": "high", "priority": 5}).json()
    t = c.get("/api/runner/next").json()
    assert t["job_id"] == hi["id"]
    # 重启服务：running 任务回到队列
    import gemini_bridge.server as server
    importlib.reload(server)
    from fastapi.testclient import TestClient
    c2 = TestClient(server.app)
    assert c2.get(f"/api/jobs/{hi['id']}").json()["status"] == "queued"


def test_legacy_txt_parser(tmp_path):
    from gemini_bridge.__main__ import parse_legacy_txt
    p = tmp_path / "Charger_Plate_pc.txt"
    p.write_text("Category: Charger Plate\nBanner-Type: pc\nWidth: 1920\nHeight: 715\n---\nPROMPT:\nhello world\n", encoding="utf-8")
    job = parse_legacy_txt(p)
    assert job["prompt"] == "hello world"
    assert job["output_name"] == "Charger_Plate_pc_rendered"
    assert "reference_images" not in job


# ---------------------------------------------------------------- v0.3：自检 / 热更新 / 现场 / 额度
def _queue_one(c, tmp):
    job = c.post("/api/jobs", json={"prompt": "p", "output_dir": str(tmp / "out")}).json()
    assert c.get("/api/runner/next").json()["has_task"]
    return job


def test_selector_overrides_hot_reload(client):
    c, tmp = client
    assert c.get("/api/selectors").json() == {"rev": "0", "overrides": {}, "path": str(tmp / "ws" / "selectors.json")}
    rev0 = c.get("/api/status").json()["selectors_rev"]
    (tmp / "ws" / "selectors.json").write_text(json.dumps({
        "_说明": "注释", "editor": ["div.new-editor"], "sendButton": [], "quotaText": "/foo/i", "bad": 3,
    }), encoding="utf-8")
    res = c.get("/api/selectors").json()
    assert res["overrides"] == {"editor": ["div.new-editor"], "quotaText": "/foo/i"}
    assert c.get("/api/status").json()["selectors_rev"] != rev0
    (tmp / "ws" / "selectors.json").write_text("{坏的 json", encoding="utf-8")
    broken = c.get("/api/selectors").json()
    assert broken["overrides"] == {} and "解析失败" in broken["error"]


def test_defaults_log_and_diagnostics(client):
    c, tmp = client
    c.post("/api/runner/selectors/defaults", json={"editor": ["a"], "quotaText": "/x/i"})
    assert json.loads((tmp / "ws" / "selectors.default.json").read_text(encoding="utf-8"))["editor"] == ["a"]
    path = Path(c.post("/api/runner/log", json={"lines": ["[1] 第一行", "[2] 多行\n内容"]}).json()["path"])
    assert path.read_text(encoding="utf-8").splitlines() == ["[1] 第一行", "[2] 多行 内容"]
    assert c.get("/api/diagnostics/latest").status_code == 404
    res = c.post("/api/runner/diagnostics", json={"summary": "必需项全部通过", "checks": {"editor": {"ok": True}}}).json()
    assert Path(res["path"]).is_file()
    assert c.get("/api/diagnostics/latest").json()["summary"] == "必需项全部通过"


def test_fail_saves_snapshot(client):
    c, tmp = client
    job = _queue_one(c, tmp)
    res = c.post("/api/runner/fail", json={"job_id": job["id"], "error": "没找到输入框", "code": "editor", "step": "写入提示词",
                                           "snapshot": {"input_area_html": "<div>x</div>"}}).json()
    snap = json.loads(Path(res["snapshot_path"]).read_text(encoding="utf-8"))
    assert snap["step"] == "写入提示词" and snap["snapshot"]["input_area_html"] == "<div>x</div>" and snap["prompt"] == "p"


def test_quota_uses_reset_time_from_page(client):
    c, tmp = client
    job = _queue_one(c, tmp)
    target = time.time() + 3 * 3600
    st = c.post("/api/runner/fail", json={"job_id": job["id"], "error": "limit resets 07:42", "code": "quota", "pause_until": target}).json()
    assert st["paused"] and abs(st["paused_until"] - (target + 60)) < 2
    assert "按 Gemini 提示的恢复时间" in st["pause_reason"]
    c.post("/api/runner/pause", json={"paused": False})
    # 不合理的恢复时间（超过 48 小时）退回默认暂停时长
    assert c.get("/api/runner/next").json()["has_task"]
    st = c.post("/api/runner/fail", json={"job_id": job["id"], "error": "limit", "code": "quota", "pause_until": time.time() + 9 * 86400}).json()
    assert st["paused_until"] - time.time() < 1900 and "默认时长" in st["pause_reason"]


def test_quota_parser_js():
    import shutil
    import subprocess
    node = shutil.which("node")
    if not node:
        pytest.skip("没有 node")
    script = Path(__file__).with_name("quota_parser.test.js")
    out = subprocess.run([node, str(script)], capture_output=True, text=True)
    assert out.returncode == 0, out.stdout + out.stderr


def test_resume_after_page_reload_and_interrupted(client):
    c, tmp = client
    job = _queue_one(c, tmp)
    again = c.get(f"/api/runner/resume/{job['id']}").json()
    assert again["has_task"] and again["resumed"] and again["job_id"] == job["id"] and again["attempt"] == 1
    st = c.post("/api/runner/fail", json={"job_id": job["id"], "error": "执行中页面被刷新", "code": "interrupted"}).json()
    assert st["job_status"] == "queued" and c.get(f"/api/jobs/{job['id']}").json()["attempts"] == 0
    assert c.get(f"/api/runner/resume/{job['id']}").json()["has_task"] is False   # 不在执行中就不给续做


def test_complete_from_local_download_file(client):
    """官方下载落到本机后，插件只传路径；服务读取原样保存并删除临时文件，返回尺寸。"""
    c, tmp = client
    job = c.post("/api/jobs", json={"prompt": "x", "output_dir": str(tmp / "out"), "output_name": "dl"}).json()
    c.get("/api/runner/next")
    dl = tmp / "Gemini_Generated_Image.png"
    dl.write_bytes(PNG)
    res = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"local_path": str(dl)}]}).json()
    out = Path(res["result_paths"][0])
    assert out.read_bytes() == PNG and not dl.exists()
    assert "×" in res["result_sizes"][0]


def test_image_size_reports_alpha():
    import struct
    import zlib
    from gemini_bridge.server import image_size

    def png(color_type):
        ihdr = struct.pack(">IIBBBBB", 640, 480, 8, color_type, 0, 0, 0)
        chunk = struct.pack(">I", 13) + b"IHDR" + ihdr + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr))
        return b"\x89PNG\r\n\x1a\n" + chunk
    assert image_size(png(6)) == "640×480，含透明通道"
    assert image_size(png(2)) == "640×480"
