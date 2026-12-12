"""本地模拟 GPT-SoVITS /tts 响应，供无服务、无模型时联调。

生成 32kHz 双声道 16-bit WAV，用于验证解码 -> 重采样 -> 单声道 16kHz PCM 的完整链路。
"""
from __future__ import annotations

import asyncio
import io
import wave
from typing import Iterable

import httpx
import numpy as np


def make_test_wav(seconds: float = 0.35, sr: int = 32000, channels: int = 2) -> bytes:
    buffer = io.BytesIO()
    n = int(sr * seconds)
    t = np.arange(n) / sr
    mono = (np.sin(2 * np.pi * 220 * t) * 8000).astype("<i2")
    with wave.open(buffer, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        if channels == 1:
            wf.writeframes(mono.tobytes())
        else:
            stereo = np.column_stack([mono] * channels).astype("<i2")
            wf.writeframes(stereo.tobytes())
    return buffer.getvalue()


def make_mock_transport(
    *,
    delay: float = 0.0,
    wav_bytes: bytes | None = None,
    fail_status: int | None = None,
    captured: list | None = None,
) -> httpx.MockTransport:
    body = wav_bytes if wav_bytes is not None else make_test_wav()

    async def handler(request: httpx.Request) -> httpx.Response:
        if captured is not None:
            captured.append(request)
        if delay:
            await asyncio.sleep(delay)
        if fail_status is not None:
            return httpx.Response(fail_status, json={"detail": "mock tts failure"})
        return httpx.Response(200, content=body, headers={"content-type": "audio/wav"})

    return httpx.MockTransport(handler)
