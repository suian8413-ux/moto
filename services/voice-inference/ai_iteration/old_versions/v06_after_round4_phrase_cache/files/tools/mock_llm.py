"""本地模拟 DeepSeek SSE 流式响应，供无 API Key、无网络的联调使用。"""
from __future__ import annotations

import asyncio
import json
from typing import Iterable

import httpx

DEFAULT_CHUNKS = [
    "好的，",
    "我们",
    "先做",
    "一个",
    "最小",
    "可用",
    "版本，",
    "然后",
    "再慢",
    "慢优化。",
]


class MockSSEStream(httpx.AsyncByteStream):
    def __init__(self, chunks: Iterable[str], delay: float) -> None:
        self._chunks = list(chunks)
        self._delay = delay

    async def __aiter__(self):
        for content in self._chunks:
            if self._delay:
                await asyncio.sleep(self._delay)
            event = {
                "id": "mock-chunk",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "deepseek-chat",
                "choices": [{"index": 0, "delta": {"content": content}, "finish_reason": None}],
            }
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8")
        yield b"data: [DONE]\n\n"

    async def aclose(self) -> None:
        return None


def make_mock_transport(
    chunks: Iterable[str] | None = None,
    *,
    delay: float = 0.0,
) -> httpx.MockTransport:
    """返回一个可注入 DeepSeekClient 的 MockTransport。"""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            stream=MockSSEStream(chunks if chunks is not None else DEFAULT_CHUNKS, delay),
            headers={"content-type": "text/event-stream"},
        )

    return httpx.MockTransport(handler)
