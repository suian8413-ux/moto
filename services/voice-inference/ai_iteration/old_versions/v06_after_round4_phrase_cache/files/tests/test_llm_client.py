import asyncio
import json
import unittest

import httpx

from config import LLMConfig
from llm.client import DeepSeekClient, LLMError, build_llm_client
from llm.splitter import StreamSentenceSplitter
from pipeline import VoicePipeline, Turn
from tools.mock_llm import DEFAULT_CHUNKS, make_mock_transport


class LLMClientTest(unittest.IsolatedAsyncioTestCase):
    def _client(self, chunks=None, *, delay=0.0, cap=None):
        seen = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen["request"] = request
            seen["payload"] = json.loads(request.content)
            return make_mock_transport(chunks, delay=delay).handler(request)

        cfg = LLMConfig(api_key="test-key", model="deepseek-chat", base_url="http://mock.local")
        transport = httpx.MockTransport(handler)
        return DeepSeekClient(cfg, transport=transport), seen

    async def test_mock_stream_yields_all_deltas(self):
        client, seen = self._client()
        tokens = [token async for token in client.stream("测试输入")]
        self.assertEqual("".join(tokens), "".join(DEFAULT_CHUNKS))
        payload = seen["payload"]
        self.assertTrue(payload["stream"])
        self.assertEqual(payload["model"], "deepseek-chat")
        self.assertEqual(payload["messages"][-1], {"role": "user", "content": "测试输入"})
        self.assertEqual(payload["messages"][0]["role"], "system")
        self.assertEqual(seen["request"].headers["Authorization"], "Bearer test-key")
        await client.aclose()

    async def test_missing_api_key_raises(self):
        cfg = LLMConfig(api_key="", model="deepseek-chat")
        client = DeepSeekClient(cfg, transport=make_mock_transport())
        with self.assertRaises(LLMError):
            async for _ in client.stream("测试"):
                pass
        await client.aclose()

    async def test_integrated_splitting(self):
        client, _ = self._client(delay=0.001)
        splitter = StreamSentenceSplitter()
        sentences = []
        async for token in client.stream("测试切句"):
            sentences.extend(splitter.feed(token))
        sentences.extend(splitter.flush())
        self.assertEqual(len(sentences), 2)
        # 动态句长：首句硬切上限 8 字（first_max_chars），后续句合并到句末标点
        self.assertEqual(sentences[0], "好的，我们先做一个")
        self.assertEqual(sentences[1], "最小可用版本，然后再慢慢优化。")
        await client.aclose()

    async def test_pipeline_with_llm_client(self):
        events = []
        got_two = asyncio.Event()

        async def send(event):
            events.append(event)
            if sum(e["type"] == "subtitle" for e in events) >= 2:
                got_two.set()

        client, _ = self._client(delay=0.001)

        async def tts(text: str, turn: Turn):
            return text.encode("utf-8")

        pipe = VoicePipeline(send_json=send, llm_stream=client.stream, tts_fn=tts)
        await pipe.start()
        turn = await pipe.submit_user_text("你好")
        await asyncio.wait_for(got_two.wait(), timeout=5.0)
        await pipe.stop()
        subtitles = [e["text"] for e in events if e["type"] == "subtitle"]
        self.assertEqual(len(subtitles), 2)
        self.assertIn("首句切出耗时", turn.report())
        await client.aclose()

    async def test_warmup(self):
        client, _ = self._client()
        self.assertTrue(await client.warmup())
        await client.aclose()

    async def test_unsupported_provider(self):
        cfg = LLMConfig(provider="openai", api_key="x")
        with self.assertRaises(LLMError):
            build_llm_client(cfg)


if __name__ == "__main__":
    unittest.main()
