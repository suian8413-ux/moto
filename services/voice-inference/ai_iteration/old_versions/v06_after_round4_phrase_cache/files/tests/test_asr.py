import asyncio
import base64
import json
import unittest
import wave
import io

import httpx

from asr.cloud import ASRError, CloudASRClient, pcm_to_wav
from config import ASRConfig
from pipeline import VoicePipeline, demo_llm_stream


def make_transport(body, *, status=200, captured=None):
    async def handler(request):
        if captured is not None:
            captured.append(request)
        return httpx.Response(status, json=body)

    return httpx.MockTransport(handler)


class ASRTest(unittest.IsolatedAsyncioTestCase):
    def test_pcm_to_wav_header(self):
        pcm = b"\x00\x00" * 1600
        wav = pcm_to_wav(pcm, 16000)
        with wave.open(io.BytesIO(wav), "rb") as wf:
            self.assertEqual(wf.getframerate(), 16000)
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getnframes(), 1600)

    async def test_tencent_signature_and_parse(self):
        captured = []
        cfg = ASRConfig(
            provider="tencent_cloud", model="16k_zh", region="ap-guangzhou",
            secret_id="sid", secret_key="skey",
        )
        # 必须用真实响应形状：腾讯云 SentenceRecognition 把文本放在 Response.Result，
        # 不是 Response.Text。旧测试 mock 了不存在的 Text 字段，正好掩盖了这个 bug。
        client = CloudASRClient(cfg, transport=make_transport(
            {"Response": {"Result": "你好，世界", "RequestId": "r1", "AudioDuration": 2400}},
            captured=captured,
        ))
        text = await client.transcribe(b"\x01\x00" * 1000)
        self.assertEqual(text, "你好，世界")

        request = captured[0]
        self.assertEqual(request.headers["X-TC-Action"], "SentenceRecognition")
        self.assertEqual(request.headers["X-TC-Version"], "2019-06-14")
        self.assertTrue(request.headers["Authorization"].startswith("TC3-HMAC-SHA256 Credential=sid/"))
        payload = json.loads(request.content)
        self.assertEqual(payload["EngSerViceType"], "16k_zh")
        self.assertEqual(payload["SourceType"], 1)
        decoded = base64.b64decode(payload["Data"])
        self.assertEqual(len(decoded), payload["DataLen"])
        await client.aclose()

    async def test_custom_response_path(self):
        captured = []
        cfg = ASRConfig(
            provider="custom", custom_url="http://mock.local/asr",
            custom_response_path="data.result", secret_key="tok",
        )
        client = CloudASRClient(cfg, transport=make_transport(
            {"data": {"result": "自定义识别"}}, captured=captured
        ))
        self.assertEqual(await client.transcribe(b"\x00\x00" * 800), "自定义识别")
        self.assertEqual(captured[0].headers["Authorization"], "Bearer tok")
        await client.aclose()

    async def test_error_handling(self):
        cfg = ASRConfig(provider="tencent_cloud", secret_id="sid", secret_key="skey")
        client = CloudASRClient(cfg, transport=make_transport({
            "Response": {"Error": {"Code": "AuthFailure", "Message": "bad key"}}
        }))
        with self.assertRaises(ASRError) as ctx:
            await client.transcribe(b"\x00\x00" * 800)
        self.assertIn("bad key", str(ctx.exception))
        await client.aclose()

    async def test_missing_credentials(self):
        client = CloudASRClient(ASRConfig(provider="tencent_cloud"))
        with self.assertRaises(ASRError):
            await client.transcribe(b"\x00\x00" * 800)
        self.assertFalse(await client.warmup())
        await client.aclose()

    def test_credential_shape_validation(self):
        """凭据形态校验：拦住「非空但假」的密钥。

        真实事故：从控制台复制的遮罩值 `AKID******61jD`（14 字符）能通过非空检查，
        首页报「已配置」，但每次说话都 AuthFailure.SecretIdNotFound。
        """
        real = ASRConfig(
            provider="tencent_cloud",
            secret_id="AKID" + "a" * 32,
            secret_key="b" * 32,
        )
        self.assertIsNone(real.credential_issue())

        masked = ASRConfig(
            provider="tencent_cloud",
            secret_id="AKID******61jD",
            secret_key="b" * 32,
        )
        self.assertIn("遮罩", masked.credential_issue())

        short = ASRConfig(provider="tencent_cloud", secret_id="AKIDabc", secret_key="b" * 32)
        self.assertIn("36 字符", short.credential_issue())

        empty = ASRConfig(provider="tencent_cloud")
        self.assertIn("未配置", empty.credential_issue())

        # custom 端点鉴权由对端定义，不做形态假设
        custom = ASRConfig(provider="custom", custom_url="http://x/asr", secret_key="tok")
        self.assertIsNone(custom.credential_issue())

    async def test_pipeline_integration(self):
        events = []

        async def send(event):
            events.append(event)

        cfg = ASRConfig(provider="custom", custom_url="http://mock.local/asr", custom_response_path="data.result")
        asr = CloudASRClient(cfg, transport=make_transport({"data": {"result": "你好，请介绍一下你自己"}}))
        pipe = VoicePipeline(send_json=send, llm_stream=demo_llm_stream)
        await pipe.start()
        text = await asr.transcribe(b"\x00\x00" * 800)
        turn = await pipe.submit_user_text(text, asr_ms=42.0)
        await asyncio.sleep(0.6)
        await pipe.stop()
        self.assertEqual(turn.text, "你好，请介绍一下你自己")
        self.assertEqual(turn.marks["ASR 耗时"], 42.0)
        self.assertTrue(any(e["type"] == "audio" for e in events))
        await asr.aclose()


if __name__ == "__main__":
    unittest.main()
