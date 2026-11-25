"""Gemini Web Bridge：用浏览器插件驱动 Gemini 网页端生图的独立小工具。"""

__version__ = "0.3.3"

from .client import BridgeError, GeminiBridgeClient  # noqa: E402

__all__ = ["GeminiBridgeClient", "BridgeError", "__version__"]
