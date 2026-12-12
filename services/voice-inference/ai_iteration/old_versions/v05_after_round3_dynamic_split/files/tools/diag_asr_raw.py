"""打印腾讯云 SentenceRecognition 的原始响应，定位「无错误但 Text 为空」。"""
from __future__ import annotations

import asyncio
import base64
import json
import sys
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import httpx
import numpy as np

from asr.cloud import _tc3_headers, pcm_to_wav
from config import config as global_config


def load_pcm16k(path: Path) -> bytes:
    with wave.open(str(path), "rb") as wf:
        sr, ch, width, frames = wf.getframerate(), wf.getnchannels(), wf.getsampwidth(), wf.getnframes()
        raw = wf.readframes(frames)
    data = np.frombuffer(raw, dtype=np.int16)
    if ch > 1:
        data = data.reshape(-1, ch).mean(axis=1).astype(np.int16)
    if sr != 16000:
        from scipy.signal import resample_poly

        data = resample_poly(data.astype(np.float32), 16000, sr)
        data = np.clip(data, -32768, 32767).astype(np.int16)
    return data.tobytes()


async def main() -> int:
    cfg = global_config.asr
    pcm = load_pcm16k(ROOT / "models" / "ref_audio" / "ref_upload.16k.wav")
    wav = pcm_to_wav(pcm, 16000)
    b64 = base64.b64encode(wav).decode("ascii")
    print(f"pcm={len(pcm)} bytes  wav={len(wav)} bytes  base64={len(b64)} chars")

    for voice_format in ("wav",):
        payload = json.dumps(
            {
                "EngSerViceType": cfg.model,
                "SourceType": 1,
                "VoiceFormat": voice_format,
                "Data": b64,
                "DataLen": len(wav),
                "ProjectId": 0,
            },
            ensure_ascii=False,
        )
        headers = _tc3_headers(cfg.secret_id, cfg.secret_key, payload, "asr.tencentcloudapi.com", cfg.region)
        async with httpx.AsyncClient(timeout=30) as client:
            resp = await client.post(cfg.endpoint, content=payload.encode(), headers=headers)
        print(f"--- VoiceFormat={voice_format} http={resp.status_code} ---")
        try:
            body = resp.json()
            print(json.dumps(body, ensure_ascii=False, indent=2)[:2000])
        except ValueError:
            print(resp.text[:800])
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
