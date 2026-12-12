"""命令行联调：输入文本 -> 实时增量 -> 实时切句输出。

用法（在项目根目录执行）：
    python tools/test_llm_stream.py --mock
    python tools/test_llm_stream.py --real --text "你好，介绍一下你自己"
    python tools/test_llm_stream.py --real --text "..." --api-key sk-xxx

--real 使用 .env 中的 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL。
"""
from __future__ import annotations

import argparse
import asyncio
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from config import LLMConfig, config  # noqa: E402
from llm.client import build_llm_client  # noqa: E402
from llm.splitter import StreamSentenceSplitter  # noqa: E402
from tools.mock_llm import make_mock_transport  # noqa: E402


async def run(text: str, *, real: bool, api_key: str, delay: float) -> None:
    if real:
        cfg = LLMConfig(
            provider="deepseek",
            model=config.llm.model,
            api_key=api_key or config.llm.api_key,
            base_url=config.llm.base_url,
            temperature=config.llm.temperature,
            max_tokens=config.llm.max_tokens,
            system_prompt=config.llm.system_prompt,
        )
        transport = None
    else:
        cfg = LLMConfig(api_key="mock-key", model="deepseek-chat")
        transport = make_mock_transport(delay=delay)

    client = build_llm_client(cfg, transport=transport)
    splitter = StreamSentenceSplitter()
    started = time.perf_counter()
    first_token_at: float | None = None
    sentence_count = 0

    print(f"[mode] {'真实 DeepSeek API' if real else '本地 Mock SSE'} | 输入: {text}", flush=True)
    try:
        async for delta in client.stream(text):
            now = (time.perf_counter() - started) * 1000
            if first_token_at is None:
                first_token_at = now
                print(f"[LLM 首字] {now:.1f} ms", flush=True)
            print(f"[+{now:7.1f} ms] delta={delta!r}", flush=True)
            for sentence in splitter.feed(delta):
                sentence_count += 1
                at = (time.perf_counter() - started) * 1000
                print(f"[+{at:7.1f} ms] 句子#{sentence_count}: {sentence}", flush=True)

        for sentence in splitter.flush():
            sentence_count += 1
            at = (time.perf_counter() - started) * 1000
            print(f"[+{at:7.1f} ms] 句子#{sentence_count}(flush): {sentence}", flush=True)
    finally:
        await client.aclose()

    total = (time.perf_counter() - started) * 1000
    print(f"[done] 共 {sentence_count} 句，总耗时 {total:.1f} ms", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--real", action="store_true", help="调用真实 DeepSeek API")
    parser.add_argument("--mock", action="store_true", help="使用本地 Mock（默认）")
    parser.add_argument("--text", default="你好，我们先做个最小可用版本")
    parser.add_argument("--api-key", default="")
    parser.add_argument("--delay", type=float, default=0.01, help="Mock 每块延迟（秒）")
    args = parser.parse_args()
    asyncio.run(run(args.text, real=args.real and not args.mock, api_key=args.api_key, delay=args.delay))


if __name__ == "__main__":
    main()
