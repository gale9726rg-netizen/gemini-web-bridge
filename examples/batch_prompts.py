"""示例：把一个文件夹里的提示词文件（.txt / .md）批量交给 Gemini 生图。

  python examples/batch_prompts.py D:/prompts D:/out
  python examples/batch_prompts.py D:/prompts D:/out --ref D:/refs/style.jpg     # 所有任务共用参考图（可选）

同名图片规则（可选）：prompt 文件旁边若有同名 .jpg/.png/.webp，会自动作为该任务的参考图，
例如 chair.txt + chair.jpg。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from gemini_bridge import GeminiBridgeClient  # noqa: E402

IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("prompt_dir")
    ap.add_argument("output_dir")
    ap.add_argument("--ref", action="append", default=[], help="所有任务共用的参考图，可选")
    ap.add_argument("--tag", default="batch")
    args = ap.parse_args()

    jobs = []
    for prompt_file in sorted(Path(args.prompt_dir).iterdir()):
        if prompt_file.suffix.lower() not in (".txt", ".md"):
            continue
        refs = list(args.ref)
        refs += [str(p) for p in (prompt_file.with_suffix(ext) for ext in IMAGE_EXTS) if p.exists()]
        jobs.append({
            "prompt": prompt_file.read_text(encoding="utf-8"),
            "reference_images": refs,
            "output_dir": args.output_dir,
            "output_name": prompt_file.stem,
            "tag": args.tag,
        })
    if not jobs:
        print("文件夹里没有 .txt / .md 提示词")
        return 1

    bridge = GeminiBridgeClient()
    created = bridge.submit_many(jobs)
    print(f"已入队 {len(created)} 个任务，在 Gemini 页面上点「开始」即可执行")
    results = bridge.wait([j["id"] for j in created], on_update=lambda j: print(f"  {j['output_name']}: {j['status']} {j['error']}"))
    done = [j for j in results if j["status"] == "done"]
    print(f"\n完成 {len(done)}/{len(results)}")
    return 0 if len(done) == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
