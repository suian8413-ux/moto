"""用云端 ASR 当裁判：环境录音里被 VAD 接受的片段，到底是不是人声。

判据：ASR 对真实人声会返回连贯的中文；对噪声通常返回空串或明显的乱码。
同时对纯合成噪声做对照，避免把「ASR 对噪声也会吐字」误判成有人声。
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
SR = 16000


def read_wav_float(path: Path) -> np.ndarray:
    import wave
    with wave.open(str(path), "rb") as w:
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def collect_segments(x: np.ndarray, limit: int) -> list[bytes]:
    from config import VADConfig
    from vad.silero import VoiceActivityDetector

    vad = VoiceActivityDetector(VADConfig())
    frames = x[: len(x) // 512 * 512].reshape(-1, 512)
    out = []
    for i in range(len(frames)):
        r = vad.process_frame(pcm16(frames[i]), ai_playing=False)
        if r.segment:
            out.append(r.segment)
            if len(out) >= limit:
                break
    return out


async def main() -> None:
    from asr.cloud import CloudASRClient

    asr = CloudASRClient()
    report = {}
    try:
        for label, path in (
            ("real_mic_ambient2", FIX / "noise" / "mic_ambient2_10min.wav"),
            ("real_mic_ambient_old", FIX / "noise" / "mic_ambient_10min.wav"),
            ("synthetic_fan", FIX / "noise" / "fan.wav"),
            ("synthetic_ac", FIX / "noise" / "ac.wav"),
        ):
            x = read_wav_float(path)
            segs = collect_segments(x, 12)
            texts = []
            for s in segs:
                try:
                    texts.append(await asr.transcribe(s))
                except Exception as exc:
                    texts.append(f"<ERR {exc}>")
            nonempty = [t for t in texts if t and not t.startswith("<ERR")]
            report[label] = {
                "segments": len(segs),
                "nonempty": len(nonempty),
                "texts": texts,
            }
            print(f"\n=== {label}: {len(segs)} 段, {len(nonempty)} 段有文本 ===", flush=True)
            for t in texts:
                print(f"  {t!r}", flush=True)
    finally:
        await asr.aclose()

    out = ROOT / "ai_iteration" / "cache" / "reports" / "voice_quality" / "ambient_asr_oracle.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n-> {out}")


if __name__ == "__main__":
    asyncio.run(main())
