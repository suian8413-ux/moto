"""用真实人声样本直接打 ASR，隔离「识别能力」与「麦克风收音」两个变量。

用法：python tools/diag_asr_sample.py [wav路径]
不依赖 WebSocket / VAD / 前端，只验证 CloudASRClient 能否把一段已知人声转成文本。
"""
from __future__ import annotations

import asyncio
import sys
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import numpy as np

from asr.cloud import CloudASRClient
from config import config as global_config


def load_pcm16k(path: Path) -> bytes:
    """读 wav，统一成 16 kHz / 单声道 / int16 PCM。"""
    with wave.open(str(path), "rb") as wf:
        sr, ch, width, frames = wf.getframerate(), wf.getnchannels(), wf.getsampwidth(), wf.getnframes()
        raw = wf.readframes(frames)
    if width != 2:
        raise SystemExit(f"仅支持 16-bit wav，实际 {width * 8}-bit")
    data = np.frombuffer(raw, dtype=np.int16)
    if ch > 1:
        data = data.reshape(-1, ch).mean(axis=1).astype(np.int16)
    if sr != 16000:
        from scipy.signal import resample_poly

        data = resample_poly(data.astype(np.float32), 16000, sr)
        data = np.clip(data, -32768, 32767).astype(np.int16)
    return data.tobytes()


def metrics(pcm: bytes) -> str:
    a = np.frombuffer(pcm, dtype=np.int16).astype(np.float32)
    peak = float(np.abs(a).max()) or 1e-9
    rms = float(np.sqrt((a**2).mean())) or 1e-9
    return (
        f"{len(a) / 16000:.2f}s peak={20 * np.log10(peak / 32768):.1f}dBFS "
        f"rms={20 * np.log10(rms / 32768):.1f}dBFS"
    )


async def main() -> int:
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "models" / "ref_audio" / "ref_upload.16k.wav"
    if not target.exists():
        print(f"样本不存在: {target}")
        return 1

    issue = global_config.asr.credential_issue()
    print(f"凭据形态: {'OK' if issue is None else issue}")
    print(f"provider={global_config.asr.provider} model={global_config.asr.model} region={global_config.asr.region}")

    pcm = load_pcm16k(target)
    print(f"样本: {target.name}  {metrics(pcm)}")

    client = CloudASRClient()
    try:
        text = await client.transcribe(pcm)
    except Exception as exc:
        print(f"识别失败: {exc}")
        return 1
    finally:
        await client.aclose()

    print(f"识别结果: {text!r}")
    print("结论: " + ("ASR 链路可用，已取回文本" if text.strip() else "ASR 返回空文本：查音频格式、引擎参数或服务开通状态"))
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
