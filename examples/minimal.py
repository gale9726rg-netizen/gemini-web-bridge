"""最小示例：任何 Python 工作流里三行接入。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from gemini_bridge import BridgeError, GeminiBridgeClient  # noqa: E402

bridge = GeminiBridgeClient()  # 默认 http://127.0.0.1:8765，可用环境变量 GEMINI_BRIDGE_URL 改

try:
    paths = bridge.generate(
        "Studio product photo of the chair in the reference image, warm light, white background, no text",
        # provider="chatgpt",  # 不填默认用 gemini；需要走 ChatGPT 网页端时取消注释
        reference_images=["D:/refs/chair.jpg"],
        output_dir="D:/out",
        output_name="chair_hero",
    )
    print("生成完成：", paths)
except BridgeError as err:
    print("失败：", err)
