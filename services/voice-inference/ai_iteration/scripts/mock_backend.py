"""Loopback-only mock cloud backend for zero-cost gate runs.

One ASGI app, three production-shaped endpoints, so the **real** clients in this
repository are exercised end to end instead of being replaced by lambdas:

  POST /v1/chat/completions  OpenAI-compatible SSE  -> llm/client.py parses it
  POST /asr                  Tencent-shaped envelope -> asr/cloud.py parses it
                             (TC3-HMAC-SHA256 is still computed client-side)
  POST /tts                  WAV response           -> tts/gpt_sovits.py decodes it

Counters are the independent "paid API call" accounting for the gate: every
call that would have cost money increments one of them. The netguard
(`scripts/netguard.py`) is the second, socket-level counter.

Endpoints are served on 127.0.0.1 only and the process runs under the egress
guard, so a misconfigured production client cannot reach the real cloud.
"""
from __future__ import annotations

import asyncio
import io
import json
import math
import os
import threading
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "ai_iteration" / "fixtures"


class Counters:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with getattr(self, "lock", threading.Lock()):
            self.asr = 0
            self.llm = 0
            self.tts = 0
            self.llm_tokens = 0
            self.tts_chars = 0
            self.events: list[dict[str, Any]] = []
            self.last_asr_text = ""
            self.next_asr_text: str | None = None
            self.llm_response: str | None = None
            self.tts_fail = False
            self.tts_delay_ms: float | None = None

    def bump(self, kind: str, **extra: Any) -> None:
        with self.lock:
            setattr(self, kind, getattr(self, kind) + 1)
            self.events.append({"t": time.time(), "kind": kind, **extra})

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {
                "asr": self.asr,
                "llm": self.llm,
                "tts": self.tts,
                "llm_tokens": self.llm_tokens,
                "tts_chars": self.tts_chars,
                "last_asr_text": self.last_asr_text,
                "n_events": len(self.events),
            }


COUNTERS = Counters()


def _load_cfg() -> dict[str, Any]:
    return json.loads((FIXTURES / "mock_streams" / "mock_config.json").read_text(encoding="utf-8"))


CFG = _load_cfg()


def _response_text() -> str:
    path = FIXTURES / "mock_streams" / "llm_response.txt"
    if COUNTERS.llm_response:
        return COUNTERS.llm_response
    return path.read_text(encoding="utf-8").strip()


def _tts_wav(text: str) -> bytes:
    sr = int(CFG["tts"]["sample_rate"])
    per_char = float(CFG["tts"]["seconds_per_char"])
    # Speaking rate is monotone in text length but capped, so a long sentence
    # still yields a plausible clip rather than a 30 s file.
    seconds = min(20.0, max(0.24, len(text) * per_char))
    n = int(sr * seconds)
    t = np.arange(n, dtype=np.float64) / sr
    # Voiced-ish carrier with per-character amplitude modulation: non-silent,
    # low crest factor, and different from a pure tone (so "is it silence" and
    # "is it a valid wav" checks are meaningful).
    carrier = 0.55 * np.sin(2 * np.pi * 165 * t) + 0.25 * np.sin(2 * np.pi * 330 * t)
    env = 0.5 + 0.5 * np.sin(2 * np.pi * (2.2 + len(text) % 3) * t)
    pcm = np.clip(carrier * env * 9000, -32768, 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def build_app() -> FastAPI:
    app = FastAPI(title="mock-cloud")

    @app.post("/control")
    async def control(payload: dict[str, Any]) -> dict[str, Any]:
        with COUNTERS.lock:
            if "next_asr_text" in payload:
                COUNTERS.next_asr_text = payload["next_asr_text"]
            if "llm_response" in payload:
                COUNTERS.llm_response = payload["llm_response"]
            if "tts_fail" in payload:
                COUNTERS.tts_fail = bool(payload["tts_fail"])
            if "tts_delay_ms" in payload:
                COUNTERS.tts_delay_ms = payload["tts_delay_ms"]
            if payload.get("reset"):
                COUNTERS.asr = COUNTERS.llm = COUNTERS.tts = 0
                COUNTERS.llm_tokens = 0
                COUNTERS.tts_chars = 0
                COUNTERS.events.clear()
                COUNTERS.next_asr_text = None
                COUNTERS.llm_response = None
                COUNTERS.tts_fail = False
                COUNTERS.tts_delay_ms = None
        return {"ok": True, "counters": COUNTERS.snapshot()}

    @app.get("/stats")
    async def stats() -> dict[str, Any]:
        return COUNTERS.snapshot()

    @app.post("/v1/chat/completions")
    async def chat(request: Request) -> Response:
        body = await request.json()
        text = _response_text()
        COUNTERS.bump("llm", chars=len(text))
        delay = float(CFG["llm"]["token_delay_ms"]) / 1000.0
        first = float(CFG["llm"]["first_token_delay_ms"]) / 1000.0

        async def gen():
            await asyncio.sleep(first)
            _t0 = time.monotonic()
            for ch in text:
                COUNTERS.llm_tokens += 1
                chunk = {"choices": [{"delta": {"content": ch}, "index": 0}]}
                if os.getenv("MOCK_DEBUG") == "1":
                    print(f"[mock-llm] yield at {(time.monotonic() - _t0) * 1000:.1f}ms delay={delay!r}",
                          file=__import__("sys").stderr, flush=True)
                yield f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"
                await asyncio.sleep(delay)
            yield "data: [DONE]\n\n"

        return StreamingResponse(gen(), media_type="text/event-stream")

    @app.post("/asr")
    async def asr(request: Request) -> Response:
        await request.body()
        with COUNTERS.lock:
            text = COUNTERS.next_asr_text
            if text is None:
                text = COUNTERS.last_asr_text or CFG["asr"]["transcript"]
            COUNTERS.next_asr_text = None
            COUNTERS.last_asr_text = text
        COUNTERS.bump("asr", chars=len(text))
        await asyncio.sleep(float(CFG["asr"]["latency_ms"]) / 1000.0)
        return JSONResponse({"Response": {"Result": text, "RequestId": "mock-asr"}})

    @app.post("/tts")
    async def tts(request: Request) -> Response:
        body = await request.json()
        text = str(body.get("text", ""))
        delay_ms = COUNTERS.tts_delay_ms
        if COUNTERS.tts_fail:
            COUNTERS.bump("tts", chars=len(text), failed=True)
            return JSONResponse({"error": "mock tts failure"}, status_code=503)
        COUNTERS.tts_chars += len(text)
        COUNTERS.bump("tts", chars=len(text))
        if delay_ms is None:
            delay_ms = float(CFG["tts"]["base_latency_ms"]) + float(CFG["tts"]["per_char_ms"]) * len(text)
        await asyncio.sleep(delay_ms / 1000.0)
        return Response(content=_tts_wav(text), media_type="audio/wav")

    return app
