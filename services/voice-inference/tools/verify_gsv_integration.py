"""验收：用 Mote 真实的 GPTSovitsTTS 客户端打 gsv.cpp，确认配置生效与延迟。

不 mock、不改产品代码，直接实例化 tts.gpt_sovits.GPTSovitsTTS，
走它自己的 _payload / synthesize，等于产品链路里 _tts_worker 的那一次调用。
"""
from __future__ import annotations

import asyncio
import sys
import time

sys.path.insert(0, r"D:\mote\services\voice-inference")

from config import config  # noqa: E402
from tts.gpt_sovits import GPTSovitsTTS, decode_wav_to_pcm16  # noqa: E402

SENTENCES = [
    "你好，我是大肥鱼。",
    "这句话稍微长一点，用来看看第二句还会不会慢下来。",
]


def pcm_metrics(pcm: bytes) -> dict[str, float]:
    import numpy as np

    a = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    if a.size == 0:
        return {"dur": 0.0, "peak": 0.0, "rms": 0.0}
    return {
        "dur": len(a) / config.audio.sample_rate,
        "peak": float(np.abs(a).max()),
        "rms": float(np.sqrt((a ** 2).mean())),
    }


async def main() -> None:
    cfg = config.gpt_sovits
    print("=== 配置读取结果 ===")
    print(f"api_url     = {cfg.api_url}")
    print(f"ref_audio   = {cfg.ref_audio_path}")
    print(f"prompt_text = {cfg.prompt_text[:20]}...")
    print(f"text_lang   = {cfg.text_lang} / prompt_lang = {cfg.prompt_lang}")
    print(f"timeout_s   = {cfg.timeout_s}")
    if not cfg.ref_audio_path or not cfg.prompt_text:
        print("[FAIL] ref/prompt 为空：请求会不带参考音频，引擎必然 400")

    client = GPTSovitsTTS()
    try:
        for i, text in enumerate(SENTENCES, 1):
            t0 = time.perf_counter()
            pcm = await client.synthesize(text)
            elapsed = time.perf_counter() - t0
            m = pcm_metrics(pcm)
            print(
                f"[run{i}] {elapsed * 1000:7.1f} ms | {m['dur']:.2f}s audio "
                f"| RTF {elapsed / m['dur']:.3f} | peak {m['peak']:.2f} | rms {m['rms']:.3f} "
                f"| '{text[:14]}'"
            )
            if m["peak"] < 0.01:
                print("  [FAIL] 输出静音")
    finally:
        await client.aclose()


if __name__ == "__main__":
    asyncio.run(main())
