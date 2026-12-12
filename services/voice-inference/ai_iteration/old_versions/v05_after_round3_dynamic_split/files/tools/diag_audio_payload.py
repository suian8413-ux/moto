"""抓取一次真实对话里下发给浏览器的 audio 事件，判断「不出声」在服务端还是浏览器。

用法：python tools/diag_audio_payload.py
产物：logs/diag_audio_payload.wav（可直接双击播放，验证音频本身是否正常）
"""
from __future__ import annotations

import asyncio
import base64
import json
import sys
import wave
from pathlib import Path

import numpy as np
import websockets

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "logs" / "diag_audio_payload.wav"


async def main() -> int:
    chunks: list[np.ndarray] = []
    rates: list[int] = []
    t0 = None
    first = None

    async with websockets.connect("ws://127.0.0.1:8000/ws", max_size=None) as ws:
        async def drain() -> bool:
            nonlocal first
            while True:
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=15)
                except asyncio.TimeoutError:
                    return False
                msg = json.loads(raw)
                kind = msg.get("type")
                now = asyncio.get_event_loop().time()
                if kind == "audio":
                    pcm = base64.b64decode(msg["data"])
                    arr = np.frombuffer(pcm, dtype=np.int16)
                    chunks.append(arr)
                    rates.append(int(msg.get("sample_rate") or 0))
                    if first is None:
                        first = now - t0
                        print(f"[首次音频] {first*1000:.0f}ms  {len(arr)/ (msg.get('sample_rate') or 16000):.2f}s  "
                              f"format={msg.get('format')} rate={msg.get('sample_rate')}")
                elif kind == "error":
                    print(f"[错误] {msg.get('message')}")
                elif kind == "status" and msg.get("state") == "tts-failed":
                    print(f"[TTS 失败] {msg.get('message')}")
                elif kind == "llm_done":
                    print("[LLM 完成]")
                elif kind == "subtitle":
                    print(f"[字幕] {msg.get('text')}")

        t0 = asyncio.get_event_loop().time()
        await ws.send(json.dumps({"type": "text", "text": "你好，我是大肥鱼。今天天气不错。"}))

        # 收到首个音频后再收集，直到 4 秒无新事件
        while True:
            got = await drain()
            if first is not None and not got:
                break
            if first is None and not got:
                print("未收到任何音频")
                return 1

    if not chunks:
        print("没有音频块")
        return 1

    rate = rates[0] or 16000
    pcm = np.concatenate(chunks)
    peak = float(np.abs(pcm).max())
    rms = float(np.sqrt((pcm.astype(np.float32) ** 2).mean()))

    def db(v: float) -> float:
        return round(20 * np.log10(v / 32768), 1) if v > 0 else -120.0

    print(f"\n收到 {len(chunks)} 块  采样率={set(rates)}  总时长={len(pcm)/rate:.2f}s")
    print(f"peak={db(peak)}dBFS  rms={db(rms)}dBFS  静音={peak < 100}")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(OUT), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(pcm.tobytes())
    print(f"已写出 {OUT}")
    print("判读: 若该 wav 有声音而网页无声，问题在浏览器播放（自动播放策略/输出设备）；"
          "若 wav 无声，问题在服务端音频链路。")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
