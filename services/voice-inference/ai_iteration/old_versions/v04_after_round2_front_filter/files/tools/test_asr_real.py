"""真实腾讯云 ASR 联调：从 .env 读密钥，不打印明文。

用法：
    python tools/test_asr_real.py                          # 用随项目附带的真实人声样本
    python tools/test_asr_real.py --wav my_voice.wav       # 指定 16k/mono/16bit WAV
    python tools/test_asr_real.py --pcm my_voice.pcm       # 指定裸 16k/mono/16bit PCM
"""
from __future__ import annotations

import argparse
import asyncio
import sys
import time
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from asr.cloud import ASRError, CloudASRClient, pcm_to_wav  # noqa: E402
from config import config  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_WAV = ROOT / "models" / "vad_real_speech_16k.wav"


def mask(value: str) -> str:
    if not value:
        return "<未配置>"
    if len(value) <= 8:
        return "*" * len(value)
    return value[:4] + "*" * (len(value) - 8) + value[-4:]


def load_audio(wav_path: str, pcm_path: str) -> bytes:
    if pcm_path:
        return Path(pcm_path).read_bytes()
    path = Path(wav_path)
    if not path.exists():
        raise FileNotFoundError(f"找不到音频: {path}")
    with wave.open(str(path), "rb") as wf:
        if wf.getframerate() != 16000 or wf.getnchannels() != 1 or wf.getsampwidth() != 2:
            raise ValueError("需要 16kHz / 16-bit / 单声道 WAV；"
                             f"实际 {wf.getframerate()}Hz / {wf.getsampwidth()*8}bit / {wf.getnchannels()}ch")
        return wf.readframes(wf.getnframes())


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--wav", default=str(DEFAULT_WAV))
    parser.add_argument("--pcm", default="")
    parser.add_argument("--limit-seconds", type=float, default=6.0,
                        help="只取前 N 秒，控制 API 费用；0 表示全部")
    args = parser.parse_args()

    print("=== 腾讯云一句话识别联调 ===\n")
    print(f"  SecretId  : {mask(config.asr.secret_id)}")
    print(f"  SecretKey : {mask(config.asr.secret_key)}")
    print(f"  Region    : {config.asr.region}")
    print(f"  引擎模型  : {config.asr.model}")

    if not config.asr.secret_id or not config.asr.secret_key:
        print("\n[中止] 请先在 .env 填写 ASR_SECRET_ID 与 ASR_SECRET_KEY")
        return

    pcm = load_audio(args.wav, args.pcm)
    if args.limit_seconds > 0:
        pcm = pcm[:int(args.limit_seconds * 16000) * 2]
    print(f"\n  音频长度: {len(pcm) / (2 * 16000):.2f} s ({len(pcm)} bytes)")

    client = CloudASRClient()
    started = time.perf_counter()
    try:
        text = await client.transcribe(pcm)
        elapsed = (time.perf_counter() - started) * 1000
        print(f"\n[成功] 耗时 {elapsed:.1f} ms")
        print(f"[识别结果] {text or '<空>'}")
    except ASRError as exc:
        print(f"\n[失败] {exc}")
        print("排查：密钥是否正确、是否开通一句话识别、系统时钟是否准确（TC3 签名对时间敏感）")
    finally:
        await client.aclose()


if __name__ == "__main__":
    asyncio.run(main())
