"""无麦联调：文本 -> GPT-SoVITS -> 16kHz PCM，打印首句与端到端耗时。

用法（项目根目录）：
    python tools/test_tts.py                 # 本地 Mock，无服务无模型
    python tools/test_tts.py --real          # 调用 .env 指向的真实 GPT-SoVITS 服务
"""
from __future__ import annotations

import argparse
import asyncio
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from pipeline import VoicePipeline, demo_llm_stream  # noqa: E402
from tts.gpt_sovits import GPTSovitsTTS  # noqa: E402
from tools.mock_gpt_sovits import make_mock_transport  # noqa: E402


async def main(real: bool, delay: float) -> None:
    transport = None if real else make_mock_transport(delay=delay)
    tts = GPTSovitsTTS(transport=transport)
    print(f"[mode] {'真实 GPT-SoVITS 服务' if real else '本地 Mock TTS'}", flush=True)

    events = []

    async def send(event):
        events.append(event)
        if event["type"] in {"subtitle", "stop", "error"}:
            print(f"[ws] {event['type']} {event.get('text', event.get('reason', ''))}", flush=True)

    pipe = VoicePipeline(send_json=send, llm_stream=demo_llm_stream, tts_fn=tts.synthesize)
    await pipe.start()
    started = time.perf_counter()
    turn = await pipe.submit_user_text("你好，测试一下语音合成")
    await asyncio.sleep(1.2)
    await pipe.stop()

    audios = [e for e in events if e["type"] == "audio"]
    print(f"[result] 音频包 {len(audios)} 个", flush=True)
    for i, event in enumerate(audios[:3], 1):
        import base64
        pcm = base64.b64decode(event["data"])
        seconds = len(pcm) / (2 * 16000)
        print(f"[result] 第{i}句 PCM {len(pcm)} bytes / {seconds:.3f} s", flush=True)
    print(f"[result] 总耗时 {(time.perf_counter() - started) * 1000:.1f} ms", flush=True)
    for name, ms in turn.report().items():
        print(f"[report] {name}: {ms:.1f} ms", flush=True)
    await tts.aclose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--real", action="store_true")
    parser.add_argument("--delay", type=float, default=0.05)
    args = parser.parse_args()
    asyncio.run(main(args.real, args.delay))
