import asyncio
import base64
import json
import unittest

from config import GPTSovitsConfig
from pipeline import VoicePipeline, demo_llm_stream
from tools.mock_gpt_sovits import make_mock_transport, make_test_wav
from tts.gpt_sovits import GPTSovitsTTS, TTSError, decode_wav_to_pcm16


class TTSTest(unittest.IsolatedAsyncioTestCase):
    def test_decode_resamples_to_16k_mono(self):
        wav = make_test_wav(seconds=0.35, sr=32000, channels=2)
        pcm = decode_wav_to_pcm16(wav, 16000)
        samples = len(pcm) // 2
        self.assertTrue(5500 <= samples <= 5700, samples)

    async def test_payload_and_synthesize(self):
        captured = []
        cfg = GPTSovitsConfig(
            api_url="http://mock.local:9880",
            ref_audio_path="ref.wav",
            prompt_text="这是参考音频",
            prompt_lang="zh",
            text_lang="zh",
            speed_factor=1.0,
        )
        tts = GPTSovitsTTS(cfg, transport=make_mock_transport(captured=captured))
        pcm = await tts.synthesize("你好")
        payload = json.loads(captured[0].content)
        self.assertEqual(payload["text"], "你好")
        self.assertEqual(payload["text_split_method"], "cut0")
        self.assertEqual(payload["ref_audio_path"], "ref.wav")
        self.assertEqual(payload["prompt_text"], "这是参考音频")
        self.assertEqual(captured[0].url.path, "/tts")
        self.assertTrue(len(pcm) > 0)
        await tts.aclose()

    async def test_http_error(self):
        tts = GPTSovitsTTS(transport=make_mock_transport(fail_status=400))
        with self.assertRaises(TTSError):
            await tts.synthesize("你好")
        await tts.aclose()

    async def test_pipeline_integration(self):
        events = []

        async def send(event):
            events.append(event)

        tts = GPTSovitsTTS(transport=make_mock_transport(delay=0.005))
        pipe = VoicePipeline(send_json=send, llm_stream=demo_llm_stream, tts_fn=tts.synthesize)
        await pipe.start()
        turn = await pipe.submit_user_text("你好，测试语音合成")
        await asyncio.sleep(1.0)
        await pipe.stop()

        audios = [e for e in events if e["type"] == "audio"]
        self.assertGreater(len(audios), 0)
        self.assertEqual(audios[0]["sample_rate"], 16000)
        self.assertTrue(base64.b64decode(audios[0]["data"]))
        self.assertIn("TTS/RVC 首句完成耗时", turn.report())
        await tts.aclose()

    async def test_warmup_non_fatal(self):
        tts = GPTSovitsTTS(transport=make_mock_transport(fail_status=400))
        self.assertFalse(await tts.warmup())
        await tts.aclose()


if __name__ == "__main__":
    unittest.main()
