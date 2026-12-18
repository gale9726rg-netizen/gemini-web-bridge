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
    first = c.get("/api/selectors").json()
    assert first["overrides"] == {} and first["path"] == str(tmp / "ws" / "selectors.json")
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


def test_download_capture_js():
    import shutil
    import subprocess
    node = shutil.which("node")
    if not node:
        pytest.skip("没有 node")
    script = Path(__file__).with_name("download_capture.test.js")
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


def test_lazy_reference_loading(client):
    c, tmp = client
    ref1 = tmp / "a.jpg"
    ref2 = tmp / "b.png"
    ref1.write_bytes(JPG)
    ref2.write_bytes(PNG)
    job = c.post("/api/jobs", json={"prompt": "p", "reference_images": [str(ref1), str(ref2)]}).json()

    task = c.get("/api/runner/next", params={"inline_refs": "0"}).json()
    assert task["has_task"] and len(task["references"]) == 2
    assert "data_url" not in task["references"][0]
    assert task["references"][0]["index"] == 0 and task["references"][0]["size"] == len(JPG)

    resumed = c.get(f"/api/runner/resume/{job['id']}", params={"inline_refs": "0"}).json()
    assert resumed["resumed"] and "data_url" not in resumed["references"][1]

    r0 = c.get(f"/api/runner/jobs/{job['id']}/references/0").json()
    r1 = c.get(f"/api/runner/jobs/{job['id']}/references/1").json()
    assert r0["data_url"].startswith("data:image/jpeg;base64,")
    assert base64.b64decode(r0["data_url"].split(",", 1)[1]) == JPG
    assert base64.b64decode(r1["data_url"].split(",", 1)[1]) == PNG


def test_local_path_whitelist_and_magic_validation(client, monkeypatch):
    import gemini_bridge.server as server

    c, tmp = client
    job = _queue_one(c, tmp)

    # 非图片内容伪装成 data_url 应被拒
    fake_html = b"<html><body>Sign in to Google</body></html>" * 80
    r = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"data_url": data_url(fake_html)}]})
    assert r.status_code == 400

    # 非图片内容的 local_path 应被拒，且不得删除原文件
    fake_png = tmp / "not_really_image.png"
    fake_png.write_bytes(fake_html)
    r = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"local_path": str(fake_png)}]})
    assert r.status_code == 400 and fake_png.exists()

    # 不在允许目录内的 local_path 应被拒，且不得删除原文件
    outside = Path.cwd() / "tests" / "_tmp_outside_guard.png"
    outside.write_bytes(PNG)
    try:
        r = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"local_path": str(outside)}]})
        assert r.status_code == 400 and outside.exists()
    finally:
        outside.unlink(missing_ok=True)

    # URL 兜底返回 HTML 登录页时应被拒，不得存成 .png
    class FakeResp:
        headers = {"Content-Type": "text/html; charset=utf-8"}

        def read(self, _n=-1):
            return fake_html

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

    monkeypatch.setattr(server, "urlopen", lambda req, timeout=30: FakeResp())
    r = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"url": "https://example.com/login"}]})
    assert r.status_code == 400


def test_jpeg_image_size_with_fill_bytes_and_rst():
    import struct
    import gemini_bridge.server as server

    # SOI + APP0 + 填充 0xFF + RST0(无长度) + SOF0(1920x1080) + EOI
    sof0 = b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, 1080, 1920, 1) + b"\x01\x11\x00"
    raw = b"\xff\xd8\xff\xe0\x00\x04\x00\x00\xff\xff\xd0\xff\xff" + sof0 + b"\xff\xd9"
    assert server.image_size(raw) == "1920×1080"


def test_lock_timeout_respects_max_attempts(client):
    import gemini_bridge.server as server

    c, _ = client
    job = c.post("/api/jobs", json={"prompt": "x", "max_attempts": 2, "timeout_sec": 30}).json()

    t1 = c.get("/api/runner/next").json()
    assert t1["attempt"] == 1
    server.store.get(job["id"]).started_at = time.time() - 9999

    t2 = c.get("/api/runner/next").json()
    assert t2["has_task"] and t2["attempt"] == 2
    server.store.get(job["id"]).started_at = time.time() - 9999

    t3 = c.get("/api/runner/next").json()
    assert not t3["has_task"]
    final = c.get(f"/api/jobs/{job['id']}").json()
    assert final["status"] == "failed" and final["error_code"] == "lock_timeout"


def test_stale_complete_and_fail_ignored_when_not_running(client):
    c, tmp = client
    job = _queue_one(c, tmp)
    r1 = c.post("/api/runner/fail", json={"job_id": job["id"], "error": "手动退回", "code": "manual", "retryable": True}).json()
    assert r1["job_status"] == "queued"

    # 任务已回到 queued，迟到的 fail/complete 必须被忽略
    r2 = c.post("/api/runner/fail", json={"job_id": job["id"], "error": "迟到报错", "code": "timeout"}).json()
    assert r2["ignored"] is True and c.get(f"/api/jobs/{job['id']}").json()["attempts"] == 1

    r3 = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG)}]}).json()
    assert r3["ignored"] is True and c.get(f"/api/jobs/{job['id']}").json()["status"] == "queued"


def test_missing_reference_skips_to_next_job(client):
    c, tmp = client
    ref = tmp / "vanish.jpg"
    ref.write_bytes(JPG)
    j1 = c.post("/api/jobs", json={"prompt": "first", "reference_images": [str(ref)]}).json()
    j2 = c.post("/api/jobs", json={"prompt": "second"}).json()
    ref.unlink()

    nxt = c.get("/api/runner/next").json()
    assert nxt["has_task"] and nxt["job_id"] == j2["id"]
    failed = c.get(f"/api/jobs/{j1['id']}").json()
    assert failed["status"] == "failed" and failed["error_code"] == "reference_missing" and failed["finished_at"] > 0


def test_batch_ids_filter_and_client_lightweight_wait(client):
    from gemini_bridge.client import GeminiBridgeClient

    c, tmp = client
    j1 = c.post("/api/jobs", json={"prompt": "one"}).json()
    j2 = c.post("/api/jobs", json={"prompt": "two"}).json()
    j3 = c.post("/api/jobs", json={"prompt": "three"}).json()

    filtered = c.get("/api/jobs", params={"ids": f"{j1['id']},{j3['id']}"}).json()
    assert {j["id"] for j in filtered} == {j1["id"], j3["id"]}

    # submit_many 不应原地修改入参字典
    raw_jobs = [{"prompt": "hello"}]
    cli = GeminiBridgeClient()
    called = []
    cli._req = lambda method, path, **kw: (called.append((method, path, kw)), [])[1]
    cli.submit_many(raw_jobs)
    assert raw_jobs == [{"prompt": "hello"}]
    assert called[0][2]["json"] == [{"prompt": "hello", "reference_images": []}]

    # wait() 对已终态任务跳过重复轮询，多任务合并 ids 查询
    polls = []
    states = {
        j1["id"]: [{"id": j1["id"], "status": "done"}],
        j2["id"]: [{"id": j2["id"], "status": "running"}, {"id": j2["id"], "status": "done"}],
    }

    def fake_req(method, path, **kw):
        polls.append((path, kw.get("params")))
        if path == "/api/jobs":
            req_ids = kw["params"]["ids"].split(",")
            return [states[i].pop(0) if len(states[i]) > 1 else states[i][0] for i in req_ids]
        jid = path.rsplit("/", 1)[-1]
        return states[jid].pop(0) if len(states[jid]) > 1 else states[jid][0]

    cli._req = fake_req
    result = cli.wait([j1["id"], j2["id"]], poll=0)
    assert [r["id"] for r in result] == [j1["id"], j2["id"]]
    # 第 1 轮合并查 2 个 ID，第 2 轮只查未完成的 j2
    assert polls[0] == ("/api/jobs", {"ids": f"{j1['id']},{j2['id']}"})
    assert polls[1] == (f"/api/jobs/{j2['id']}", None)


def test_workspace_prune_keeps_active_and_outputs(client):
    import gemini_bridge.server as server

    c, tmp = client
    old_done = _queue_one(c, tmp)
    c.post("/api/runner/complete", json={"job_id": old_done["id"], "images": [{"data_url": data_url(PNG)}]})
    recent_done = _queue_one(c, tmp)
    c.post("/api/runner/complete", json={"job_id": recent_done["id"], "images": [{"data_url": data_url(PNG)}]})
    queued = c.post("/api/jobs", json={"prompt": "still queued"}).json()

    old_ts = time.time() - 45 * 86400
    server.store.get(old_done["id"]).finished_at = old_ts
    server.store.save(server.store.get(old_done["id"]))
    server.store.get(queued["id"]).created_at = old_ts
    server.store.save(server.store.get(queued["id"]))

    # 旧日志、旧诊断、latest.json 与旧失败现场
    server.LOG_DIR.mkdir(parents=True, exist_ok=True)
    old_log = server.LOG_DIR / "runner-20200101.log"
    old_log.write_text("old", encoding="utf-8")
    os.utime(old_log, (old_ts, old_ts))

    server.DIAG_DIR.mkdir(parents=True, exist_ok=True)
    old_diag = server.DIAG_DIR / "diag-20200101.json"
    latest_diag = server.DIAG_DIR / "latest.json"
    old_diag.write_text("{}", encoding="utf-8")
    latest_diag.write_text("{}", encoding="utf-8")
    os.utime(old_diag, (old_ts, old_ts))
    os.utime(latest_diag, (old_ts, old_ts))

    res = c.post("/api/workspace/prune", json={"max_age_days": 30}).json()
    assert res["removed"] == {"jobs": 1, "logs": 1, "diagnostics": 1, "failures": 0}
    assert c.get(f"/api/jobs/{old_done['id']}").status_code == 404
    assert c.get(f"/api/jobs/{recent_done['id']}").status_code == 200
    assert c.get(f"/api/jobs/{queued['id']}").status_code == 200
    assert not old_log.exists() and not old_diag.exists() and latest_diag.exists()
    assert (tmp / "out" / f"{old_done['id']}.png").is_file()


def test_multi_provider_isolation_default_gemini_and_chatgpt(client):
    c, tmp = client
    g_job = c.post("/api/jobs", json={"prompt": "gemini default", "output_dir": str(tmp / "out")}).json()
    c_job = c.post("/api/jobs", json={"prompt": "chatgpt image", "provider": "chatgpt", "output_dir": str(tmp / "out")}).json()
    assert g_job["provider"] == "gemini" and c_job["provider"] == "chatgpt"

    # 非法 provider 被拒绝
    assert c.post("/api/jobs", json={"prompt": "x", "provider": "unknown"}).status_code == 422

    # 按 provider 筛选列表
    assert [j["id"] for j in c.get("/api/jobs", params={"provider": "chatgpt"}).json()] == [c_job["id"]]
    assert [j["id"] for j in c.get("/api/jobs", params={"provider": "gemini"}).json()] == [g_job["id"]]

    # ChatGPT 执行器只领取 chatgpt 任务，不会抢走默认 gemini 任务
    ct = c.get("/api/runner/next", params={"provider": "chatgpt"}).json()
    assert ct["has_task"] and ct["job_id"] == c_job["id"] and ct["provider"] == "chatgpt"
    assert c.get("/api/runner/next", params={"provider": "chatgpt"}).json()["has_task"] is False

    # Gemini 执行器（默认）领取 gemini 任务
    gt = c.get("/api/runner/next").json()
    assert gt["has_task"] and gt["job_id"] == g_job["id"] and gt["provider"] == "gemini"

    # 不能跨站点 resume
    assert c.get(f"/api/runner/resume/{g_job['id']}", params={"provider": "chatgpt"}).json()["has_task"] is False
    assert c.get(f"/api/runner/resume/{c_job['id']}", params={"provider": "chatgpt"}).json()["resumed"] is True


def test_provider_pause_and_challenge_isolation(client):
    c, _ = client
    g_job = c.post("/api/jobs", json={"prompt": "g"}).json()
    c_job = c.post("/api/jobs", json={"prompt": "c", "provider": "chatgpt", "max_attempts": 1}).json()

    c.get("/api/runner/next", params={"provider": "chatgpt"})
    # ChatGPT 触发人机验证：退回队列且不扣次数，只暂停 chatgpt
    r = c.post("/api/runner/fail", json={"job_id": c_job["id"], "error": "Cloudflare challenge", "code": "challenge"}).json()
    assert r["job_status"] == "queued" and r["paused"] is True
    assert c.get(f"/api/jobs/{c_job['id']}").json()["attempts"] == 0
    assert c.get("/api/status", params={"provider": "chatgpt"}).json()["paused"] is True
    assert c.get("/api/status", params={"provider": "gemini"}).json()["paused"] is False

    # Gemini 仍可正常领取任务，不受 ChatGPT 暂停影响
    gt = c.get("/api/runner/next", params={"provider": "gemini"}).json()
    assert gt["has_task"] and gt["job_id"] == g_job["id"]

    # 仅恢复 ChatGPT
    c.post("/api/runner/pause", json={"paused": False, "provider": "chatgpt"})
    ct = c.get("/api/runner/next", params={"provider": "chatgpt"}).json()
    assert ct["has_task"] and ct["job_id"] == c_job["id"]


def test_provider_selectors_logs_and_diagnostics_isolated(client):
    c, tmp = client
    # 选择器覆盖与默认文件按站点隔离
    c.post("/api/runner/selectors/defaults", params={"provider": "chatgpt"}, json={"editor": ["#prompt-textarea"]})
    assert (tmp / "ws" / "selectors.chatgpt.default.json").is_file()
    (tmp / "ws" / "selectors.chatgpt.json").write_text(json.dumps({"editor": ["div.custom-gpt"]}), encoding="utf-8")
    assert c.get("/api/selectors", params={"provider": "chatgpt"}).json()["overrides"] == {"editor": ["div.custom-gpt"]}
    assert c.get("/api/selectors", params={"provider": "gemini"}).json()["overrides"] == {}

    # 日志分文件落盘
    c_log = Path(c.post("/api/runner/log", json={"lines": ["[1] gpt"], "provider": "chatgpt"}).json()["path"])
    g_log = Path(c.post("/api/runner/log", json={"lines": ["[1] gem"]}).json()["path"])
    assert "runner-chatgpt-" in c_log.name and "runner-chatgpt-" not in g_log.name

    # 诊断报告按站点独立读取
    c.post("/api/runner/diagnostics", json={"provider": "gemini", "summary": "gemini ok", "checks": {}})
    c.post("/api/runner/diagnostics", json={"provider": "chatgpt", "summary": "chatgpt ok", "checks": {}})
    assert c.get("/api/diagnostics/latest", params={"provider": "gemini"}).json()["summary"] == "gemini ok"
    assert c.get("/api/diagnostics/latest", params={"provider": "chatgpt"}).json()["summary"] == "chatgpt ok"


def test_batch_progress_tracking_and_reset(client):
    c, tmp = client
    assert c.get("/api/status").json()["progress"] == {"total": 0, "done": 0, "failed": 0, "running": 0, "queued": 0}

    # 第一批提交 2 个任务
    batch = c.post("/api/jobs/batch", json=[
        {"prompt": "p1", "output_dir": str(tmp / "out")},
        {"prompt": "p2", "output_dir": str(tmp / "out"), "max_attempts": 1},
    ]).json()
    st = c.get("/api/status").json()
    assert st["progress"] == {"total": 2, "done": 0, "failed": 0, "running": 0, "queued": 2}

    # 领取第 1 个任务：total=2, running=1, queued=1
    t1 = c.get("/api/runner/next").json()
    assert t1["progress"] == {"total": 2, "done": 0, "failed": 0, "running": 1, "queued": 1}

    # 批次中途追加 1 个任务 -> total 升为 3
    extra = c.post("/api/jobs", json={"prompt": "p3", "output_dir": str(tmp / "out")}).json()
    log_res = c.post("/api/runner/log", json={"lines": ["[1] working"]}).json()
    assert log_res["progress"] == {"total": 3, "done": 0, "failed": 0, "running": 1, "queued": 2}

    # 取消第 3 个任务 -> 从总数中剔除，total 回到 2
    c.post(f"/api/jobs/{extra['id']}/cancel")
    assert c.get("/api/status").json()["progress"] == {"total": 2, "done": 0, "failed": 0, "running": 1, "queued": 1}

    # 第 1 个完成 -> done=1/2
    r1 = c.post("/api/runner/complete", json={"job_id": t1["job_id"], "images": [{"data_url": data_url(PNG)}]}).json()
    assert r1["progress"] == {"total": 2, "done": 1, "failed": 0, "running": 0, "queued": 1}

    # 第 2 个失败 -> done=1, failed=1, total=2
    t2 = c.get("/api/runner/next").json()
    r2 = c.post("/api/runner/fail", json={"job_id": t2["job_id"], "error": "refused", "code": "refused", "retryable": False}).json()
    assert r2["progress"] == {"total": 2, "done": 1, "failed": 1, "running": 0, "queued": 0}

    # 上一批已全部终态后，再提交新任务自动开启新一批（0/1），不混入历史任务
    c.post("/api/jobs", json={"prompt": "new batch", "output_dir": str(tmp / "out")})
    assert c.get("/api/status").json()["progress"] == {"total": 1, "done": 0, "failed": 0, "running": 0, "queued": 1}
    # ChatGPT 站点进度独立为 0/0
    assert c.get("/api/status", params={"provider": "chatgpt"}).json()["progress"] == {"total": 0, "done": 0, "failed": 0, "running": 0, "queued": 0}
    assert batch[0]["id"] != extra["id"]


def test_multi_worker_concurrent_dispatch_and_isolated_pause(client):
    c, tmp = client
    jobs = c.post("/api/jobs/batch", json=[
        {"prompt": "p1", "output_dir": str(tmp / "out"), "output_name": "j1"},
        {"prompt": "p2", "output_dir": str(tmp / "out"), "output_name": "j2"},
        {"prompt": "p3", "output_dir": str(tmp / "out"), "output_name": "j3"},
    ]).json()

    # 两个不同账号窗口并发领取任务：不重复派发
    t_a = c.get("/api/runner/next", params={"provider": "gemini", "worker_id": "u0_aaa111"}).json()
    t_b = c.get("/api/runner/next", params={"provider": "gemini", "worker_id": "u1_bbb222"}).json()
    assert t_a["has_task"] and t_b["has_task"]
    assert t_a["job_id"] != t_b["job_id"]

    # 窗口 B 不能越权续做窗口 A 正在执行的任务；窗口 A 自己可以续做
    assert c.get(f"/api/runner/resume/{t_a['job_id']}", params={"provider": "gemini", "worker_id": "u1_bbb222"}).json()["has_task"] is False
    assert c.get(f"/api/runner/resume/{t_a['job_id']}", params={"provider": "gemini", "worker_id": "u0_aaa111"}).json()["resumed"] is True

    # 状态中可见 2 个并发在线窗口
    st = c.get("/api/status", params={"provider": "gemini"}).json()
    assert st["active_workers"] == 2
    assert set(st["workers"].keys()) == {"u0_aaa111", "u1_bbb222"}

    # 窗口 A 撞限额：任务退回队列且不扣重试次数，仅暂停窗口 A，不暂停站点和其他窗口
    fail_a = c.post("/api/runner/fail", json={
        "job_id": t_a["job_id"],
        "error": "limit resets 07:42",
        "code": "quota",
        "pause_sec": 600,
        "worker_id": "u0_aaa111",
    }).json()
    assert fail_a["job_status"] == "queued"
    assert fail_a["paused"] is True and fail_a["worker_paused"] is True and fail_a["worker_id"] == "u0_aaa111"
    assert c.get(f"/api/jobs/{t_a['job_id']}").json()["attempts"] == 0

    # 站点本身未暂停；窗口 A 再次轮询显示暂停；窗口 B 完成手头任务后无缝接管其余全部任务
    st2 = c.get("/api/status", params={"provider": "gemini"}).json()
    assert st2["paused"] is False
    assert st2["workers"]["u0_aaa111"]["paused"] is True
    assert st2["workers"]["u1_bbb222"]["paused"] is False

    poll_a = c.get("/api/runner/next", params={"provider": "gemini", "worker_id": "u0_aaa111"}).json()
    assert poll_a["has_task"] is False and poll_a["paused"] is True and poll_a["worker_paused"] is True

    c.post("/api/runner/complete", json={"job_id": t_b["job_id"], "images": [{"data_url": data_url(PNG)}], "worker_id": "u1_bbb222"})
    claimed_by_b = []
    for _ in range(2):
        nxt = c.get("/api/runner/next", params={"provider": "gemini", "worker_id": "u1_bbb222"}).json()
        assert nxt["has_task"]
        claimed_by_b.append(nxt["job_id"])
        c.post("/api/runner/complete", json={"job_id": nxt["job_id"], "images": [{"data_url": data_url(PNG)}], "worker_id": "u1_bbb222"})
    assert set(claimed_by_b) == {t_a["job_id"], jobs[2]["id"]}
    assert c.get("/api/status", params={"provider": "gemini"}).json()["progress"] == {"total": 3, "done": 3, "failed": 0, "running": 0, "queued": 0}

    # 日志携带 worker_id 前缀，单窗口 resume 恢复窗口 A
    log_res = c.post("/api/runner/log", json={"lines": ["[1] hello"], "worker_id": "u0_aaa111"}).json()
    assert log_res["active_workers"] == 2
    assert "[u0_aaa111] [1] hello" in Path(log_res["path"]).read_text(encoding="utf-8")

    c.post("/api/runner/pause", json={"paused": False, "provider": "gemini", "worker_id": "u0_aaa111"})
    assert c.get("/api/status", params={"provider": "gemini"}).json()["workers"]["u0_aaa111"]["paused"] is False


def test_image_size_reports_alpha_for_transparent_png():
    """Nano Banana 3 透明背景：日志里要能看出下载到的 PNG 是否真的带透明通道。"""
    import struct
    import zlib
    from gemini_bridge import server

    def png(color_type):
        ihdr = struct.pack(">IIBBBBB", 1024, 1024, 8, color_type, 0, 0, 0)
        return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + ihdr + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr))
    assert server.image_size(png(6)) == "1024×1024，含透明通道"
    assert server.image_size(png(2)) == "1024×1024"


def test_temporary_chat_default_per_provider(client):
    """Gemini 默认临时对话，ChatGPT 默认普通对话；任务里显式指定时以任务为准。"""
    c, _ = client
    g = c.post("/api/jobs", json={"prompt": "a"}).json()
    o = c.post("/api/jobs", json={"prompt": "b", "provider": "chatgpt"}).json()
    o2 = c.post("/api/jobs", json={"prompt": "c", "provider": "chatgpt", "temporary_chat": True}).json()
    g2 = c.post("/api/jobs", json={"prompt": "d", "temporary_chat": False}).json()
    got = {j["id"]: c.get(f"/api/jobs/{j['id']}").json()["temporary_chat"] for j in (g, o, o2, g2)}
    assert [got[g["id"]], got[o["id"]], got[o2["id"]], got[g2["id"]]] == [True, False, True, False]


def test_remote_selector_layer_merges_under_user_overrides(client, monkeypatch, tmp_path):
    """远程/仓库层 selectors/{provider}.json 与本机覆盖合并：列表本机在前，字符串本机优先；远程缓存优先于仓库文件。"""
    c, tmp = client
    from gemini_bridge import server
    repo = tmp_path / "repo_selectors"
    repo.mkdir()
    (repo / "gemini.json").write_text(json.dumps({"_说明": "x", "editor": ["div.repo"], "downloadText": "/repo/i"}), encoding="utf-8")
    monkeypatch.setattr(server, "REPO_SELECTORS_DIR", repo)
    res = c.get("/api/selectors").json()
    assert res["overrides"] == {"editor": ["div.repo"], "downloadText": "/repo/i"}
    rev_repo = c.get("/api/status").json()["selectors_rev"]
    (tmp / "ws" / "selectors.json").write_text(json.dumps({"editor": ["div.mine"], "downloadText": "/mine/i"}), encoding="utf-8")
    res = c.get("/api/selectors").json()
    assert res["overrides"] == {"editor": ["div.mine", "div.repo"], "downloadText": "/mine/i"}
    (tmp / "ws" / "selectors.remote.gemini.json").write_text(json.dumps({"editor": ["div.remote"]}), encoding="utf-8")
    res = c.get("/api/selectors").json()
    assert res["overrides"]["editor"] == ["div.mine", "div.remote"] and res["remote_path"].endswith("selectors.remote.gemini.json")
    assert c.get("/api/status").json()["selectors_rev"] != rev_repo


def test_remote_selector_update_off_and_fetch(client, monkeypatch):
    c, tmp = client
    from gemini_bridge import server
    monkeypatch.setattr(server, "REMOTE_SELECTORS_URL", "off")
    assert server.update_remote_selectors("gemini")["ok"] is False
    src = tmp / "remote_src.json"
    src.write_text(json.dumps({"editor": ["div.from-github"]}), encoding="utf-8")
    monkeypatch.setattr(server, "REMOTE_SELECTORS_URL", src.as_uri().replace("remote_src", "remote_src").replace(".json", "") + ".json")
    info = c.post("/api/selectors/update", params={"provider": "gemini"}).json()["results"][0]
    assert info["ok"] and info["changed"] and info["keys"] == ["editor"]
    assert c.get("/api/selectors").json()["overrides"]["editor"][0] == "div.from-github"
    again = server.update_remote_selectors("gemini")
    assert again["ok"] and again["changed"] is False


def test_multi_turn_edits_saved_per_step(client):
    c, tmp = client
    job = c.post("/api/jobs", json={"prompt": "a chair", "edits": ["make it red", "  ", "add a lamp"], "output_dir": str(tmp / "out"), "output_name": "chair"}).json()
    task = c.get("/api/runner/next").json()
    assert task["edits"] == ["make it red", "add a lamp"]
    imgs = [{"data_url": data_url(PNG), "step": 0}, {"data_url": data_url(PNG), "step": 0},
            {"data_url": data_url(PNG), "step": 1}, {"data_url": data_url(JPG, "image/jpeg"), "step": 2}]
    res = c.post("/api/runner/complete", json={"job_id": job["id"], "images": imgs}).json()
    names = [Path(p).name for p in res["result_paths"]]
    assert names == ["chair.png", "chair_2.png", "chair_e1.png", "chair_e2.jpg"]
    assert c.get(f"/api/jobs/{job['id']}").json()["result_steps"] == [0, 0, 1, 2]


def test_drift_streak_triggers_autodiag_once(client):
    c, _ = client
    ids = [c.post("/api/jobs", json={"prompt": f"p{i}", "max_attempts": 1}).json()["id"] for i in range(4)]
    out = []
    for jid in ids[:3]:
        c.get("/api/runner/next")
        out.append(c.post("/api/runner/fail", json={"job_id": jid, "error": "x", "code": "editor"}).json())
    assert [o.get("run_diagnose", False) for o in out] == [False, True, False]   # 第 2 次触发，冷却期内不重复
    assert out[-1]["fail_streak"] == 3 and "可能页面改版" in c.get("/api/status").json()["drift_alert"]
    c.get("/api/runner/next")
    c.post("/api/runner/complete", json={"job_id": ids[3], "images": [{"data_url": data_url(PNG)}]})
    assert c.get("/api/status").json()["drift_alert"] == ""


def test_mcp_server_registers_tools():
    pytest.importorskip("mcp")
    from gemini_bridge import mcp_server
    assert mcp_server.server is not None and callable(mcp_server.generate_image)


def test_ai_guide_served(client):
    c, _ = client
    res = c.get("/api/guide").json()
    assert "多轮修图" in res["guide"] and "drift_alert" in res["guide"] and "runner_online" in res["status"]


def test_reference_must_be_real_image(client):
    c, tmp = client
    secret = tmp / "id_ed25519.png"          # 扩展名伪装成图片也不行，按文件内容判断
    secret.write_text("-----BEGIN OPENSSH PRIVATE KEY-----\nxxx", encoding="utf-8")
    res = c.post("/api/jobs", json={"prompt": "x", "reference_images": [str(secret)]})
    assert res.status_code == 400 and "不是" in res.json()["detail"]


def test_outputs_never_overwrite_by_default(client):
    c, tmp = client
    out = tmp / "out"
    names = []
    for i in range(2):
        job = c.post("/api/jobs", json={"prompt": f"p{i}", "output_dir": str(out), "output_name": "hero"}).json()
        c.get("/api/runner/next")
        names += [Path(p).name for p in c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG)}]}).json()["result_paths"]]
    assert names == ["hero.png", "hero_v2.png"]
    job = c.post("/api/jobs", json={"prompt": "p3", "output_dir": str(out), "output_name": "hero", "overwrite": True}).json()
    c.get("/api/runner/next")
    assert Path(c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG)}]}).json()["result_paths"][0]).name == "hero.png"


def test_dedupe_key_returns_existing_job(client):
    c, _ = client
    a = c.post("/api/jobs", json={"prompt": "x", "dedupe_key": "k1"}).json()
    b = c.post("/api/jobs", json={"prompt": "x", "dedupe_key": "k1"}).json()
    assert b["id"] == a["id"] and b["deduplicated"] is True
    batch = c.post("/api/jobs/batch", json=[{"prompt": "x", "dedupe_key": "k1"}, {"prompt": "y", "dedupe_key": "k2"}]).json()
    assert batch[0]["id"] == a["id"] and "deduplicated" not in batch[1]
    c.post(f"/api/jobs/{a['id']}/cancel")
    assert c.post("/api/jobs", json={"prompt": "x", "dedupe_key": "k1"}).json()["id"] != a["id"]   # 已取消的不算


def test_multi_turn_partial_save_and_continue_after_failure(client):
    c, tmp = client
    job = c.post("/api/jobs", json={"prompt": "a chair", "edits": ["red", "add lamp", "zoom out"], "output_dir": str(tmp / "out"), "output_name": "chair", "max_attempts": 3}).json()
    t = c.get("/api/runner/next").json()
    assert t["step_offset"] == 0 and t["edits"] == ["red", "add lamp", "zoom out"]
    r0 = c.post("/api/runner/partial", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG), "step": 0}]}).json()
    r1 = c.post("/api/runner/partial", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG), "step": 1}]}).json()
    assert r1["completed_step"] == 1 and Path(r0["saved_paths"][0]).name == "chair.png"
    c.post("/api/runner/fail", json={"job_id": job["id"], "error": "x", "code": "timeout"})     # 第 2 轮失败
    t2 = c.get("/api/runner/next").json()
    assert t2["step_offset"] == 2 and t2["prompt"] == "add lamp" and t2["edits"] == ["zoom out"]
    ref = c.get(f"/api/runner/jobs/{job['id']}/references/0").json()
    assert ref["name"] == "chair_e1.png"                                                    # 用上一轮结果当参考图
    c.post("/api/runner/partial", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG), "step": 2}]})
    done = c.post("/api/runner/complete", json={"job_id": job["id"], "images": [{"data_url": data_url(PNG), "step": 3}]}).json()
    assert [Path(p).name for p in done["result_paths"]] == ["chair.png", "chair_e1.png", "chair_e2.png", "chair_e3.png"]
    assert c.get(f"/api/jobs/{job['id']}").json()["result_steps"] == [0, 1, 2, 3]


def test_optional_token(client, monkeypatch):
    c, _ = client
    from gemini_bridge import server
    monkeypatch.setattr(server, "BRIDGE_TOKEN", "s3cret")
    assert c.get("/api/health").status_code == 200
    assert c.get("/api/status").status_code == 401
    assert c.get("/api/status", headers={"X-Bridge-Token": "s3cret"}).status_code == 200
    assert c.get("/api/status", params={"token": "wrong"}).status_code == 401
