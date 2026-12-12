"""端到端验收：走真实 WebSocket 链路（LLM 流式 -> 分句 -> gsv.cpp TTS -> 音频帧）。

用服务端内置的 {"type":"text"} 调试入口，跳过麦克风/VAD/ASR，只量「用户说完之后
到耳朵听到声音」这一段，也就是这次提速真正影响的部分。

指标：
  first_subtitle  首句切出（LLM 首句完成）
  first_audio     首个音频帧到达（体感延迟的关键）
  total           整轮结束
"""
from __future__ import annotations

import asyncio
import base64
import json
import sys
import time

import websockets

URL = "ws://127.0.0.1:8000/ws"
PROMPT = "用两句话说说今天适合做什么。"

async def main() -> int:
    t0 = time.perf_counter()
    first_subtitle = None
    first_audio = None
    audio_frames = 0
    audio_bytes = 0
    done = False

    try:
        async with websockets.connect(URL, max_size=None) as ws:
            await ws.send(json.dumps({"type": "text", "text": PROMPT}))
            while not done:
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=3)
                except asyncio.TimeoutError:
                    # 已有音频且 3 秒静默 = 本轮自然收尾
                    if first_audio is not None:
                        break
                    raise
                evt = json.loads(raw)
                kind = evt.get("type")
                now = time.perf_counter() - t0
                if kind == "subtitle":
                    if first_subtitle is None:
                        first_subtitle = now
                    print(f"  [{now:6.3f}s] subtitle: {evt.get('text','')[:40]}")
                elif kind == "audio":
                    if first_audio is None:
                        first_audio = now
                        pcm = base64.b64decode(evt["data"])
                        dur = len(pcm) / 2 / evt["sample_rate"]
                        print(f"  [{now:6.3f}s] FIRST AUDIO ({dur:.2f}s of pcm16)")
                    audio_frames += 1
                    audio_bytes += len(evt["data"])
                elif kind == "llm_done":
                    print(f"  [{now:6.3f}s] llm_done")
                elif kind == "status" and evt.get("state") == "ready":
                    pass
                elif kind == "error":
                    print(f"  [ERR] {evt}")
                    return 1
                else:
                    print(f"  [{now:6.3f}s] {kind}: {str(evt)[:80]}")
    except Exception as exc:  # noqa: BLE001
        print(f"[FAIL] {type(exc).__name__}: {exc}")
        return 1

    total = time.perf_counter() - t0
    sr = 16000
    print("\n=== 结果 ===")
    print(f"first_subtitle = {first_subtitle * 1000:.0f} ms" if first_subtitle else "first_subtitle = N/A")
    print(f"first_audio    = {first_audio * 1000:.0f} ms" if first_audio else "first_audio    = N/A")
    print(f"audio frames   = {audio_frames}, {audio_bytes / 2 / sr:.2f}s total audio")
    print(f"wall total     = {total:.2f}s")
    return 0 if first_audio else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
