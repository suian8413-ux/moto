import asyncio
import base64
import unittest
from unittest.mock import patch

import httpx
import numpy as np
from fastapi.testclient import TestClient

from asr.cloud import CloudASRClient
from config import ASRConfig, VADConfig
from server import Session, create_app
from vad.silero import FRAME_BYTES, VoiceActivityDetector

SILENCE = b"\x00" * FRAME_BYTES


def sine_frame(freq: float = 440.0, amp: float = 0.3) -> bytes:
    """一帧 512 样本的语音频段正弦。

    旧夹具是直流方波 ``b"\\x00\\x40" * 512``（恒定 0.5）。接入非模型降噪之后
    它会被 80 Hz 高通整个抹掉（实测输出 -120 dBFS），片段能量门直接丢弃，
    测试就永远卡在等 ASR 事件上。直流本来也不是任何真实麦克风会给出的信号，
    换成语音频段的正弦才是在测真实链路。
    """
    t = np.arange(512) / 16000.0
    return (np.sin(2 * np.pi * freq * t) * amp * 32767).astype("<i2").tobytes()


SPEECH = sine_frame()


class FakeVAD:
    def __init__(self, probs):
        self.probs = list(probs)

    def reset(self):
        pass

    def process_frame(self, pcm):
        return self.probs.pop(0) if self.probs else 0.0


def make_asr(text):
    async def handler(request):
        return httpx.Response(200, json={"data": {"result": text}})

    cfg = ASRConfig(provider="custom", custom_url="http://mock.local/asr", custom_response_path="data.result")
    return CloudASRClient(cfg, transport=httpx.MockTransport(handler))


async def llm(prompt, turn=None, history=None):
    for ch in "你好，这是一个测试回复，我们用它来验证整条链路是否通畅。":
        await asyncio.sleep(0.001)
        yield ch


async def tts(text, turn=None):
    return b"\x00\x00" * 3200


class ServerTest(unittest.TestCase):
    def _client(self, probs):
        vad = VoiceActivityDetector(VADConfig(), vad=FakeVAD(probs))
        return create_app(llm_stream=llm, tts_fn=tts, asr=make_asr("你好，测试语音识别"), vad=vad)

    def test_full_chain_over_websocket(self):
        probs = [0.9] * 12 + [0.1] * 20
        app = self._client(probs)
        with patch("server.global_config.warmup", False), TestClient(app) as client:
            self.assertEqual(client.get("/health").json()["sample_rate"], "16000")
            self.assertIn("低延迟语音交互", client.get("/").text)
            with client.websocket_connect("/ws") as ws:
                self.assertEqual(ws.receive_json()["state"], "ready")
                for _ in range(32):
                    ws.send_bytes(SPEECH if _ < 12 else SILENCE)
                seen = []
                for _ in range(12):
                    seen.append(ws.receive_json())
                    if any(e["type"] == "audio" for e in seen):
                        break
                kinds = [e["type"] for e in seen]
                self.assertIn("asr_text", kinds)
                self.assertIn("subtitle", kinds)
                self.assertIn("audio", kinds)
                asr_event = next(e for e in seen if e["type"] == "asr_text")
                self.assertEqual(asr_event["text"], "你好，测试语音识别")
                self._drain_and_close(ws)

    def test_play_until_accumulates_queued_audio(self):
        """回归（P1-1）：连续推送多包音频时播放时间窗必须累加。
        曾因每包覆盖 _play_until，0.6s 音频在 0.35s 时被误判为已播完。"""
        events: list[dict] = []
        sent = asyncio.Event()

        class FakeWS:
            async def send_json(self, event):
                events.append(event)
                if event.get("type") == "audio":
                    sent.set()

        async def multi_tts(text, turn=None):
            return b"\x00\x00" * 4800  # 0.3s @16kHz

        session = Session(
            FakeWS(), llm_stream=llm, tts_fn=multi_tts, asr=make_asr("测试"),
            vad=VoiceActivityDetector(VADConfig(), vad=FakeVAD([0.9] * 100)),
        )
        pcm = b"\x00\x00" * 4800

        async def scenario():
            await session.send({"type": "audio", "data": base64.b64encode(pcm).decode(), "sample_rate": 16000})
            await session.send({"type": "audio", "data": base64.b64encode(pcm).decode(), "sample_rate": 16000})
            # 两包共 0.6s；若被覆盖只剩 0.3s，0.35s 后就误判为播完
            await asyncio.sleep(0.35)
            return session._is_playing()

        playing = asyncio.run(scenario())
        self.assertTrue(playing, "0.6s 排队音频在 0.35s 时应仍在播放窗口内（累加而非覆盖）")

    def test_barge_in_during_playback(self):
        # 12 帧语音 + 20 帧静音触发一轮回复；随后 24 帧语音触发打断
        app = self._client([0.9] * 12 + [0.1] * 20 + [0.9] * 40)
        with patch("server.global_config.warmup", False), TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()  # ready
                for _ in range(12):
                    ws.send_bytes(SPEECH)
                for _ in range(20):
                    ws.send_bytes(SILENCE)
                got_audio = False
                for _ in range(10):
                    event = ws.receive_json()
                    if event["type"] == "audio":
                        got_audio = True
                        break
                self.assertTrue(got_audio)

                # 播放期间持续开口 -> 打断
                for _ in range(24):
                    ws.send_bytes(SPEECH)
                stops = []
                for _ in range(12):
                    event = ws.receive_json()
                    if event["type"] == "stop":
                        stops.append(event)
                        break
                self.assertTrue(stops, "播放期间持续开口应触发 stop")
                self.assertEqual(stops[0]["reason"], "barge-in")
                self._drain_and_close(ws)

    def test_text_input_channel(self):
        """回归（P2-3）：{"type":"text"} 指令直连 LLM→TTS，无需音频。"""
        app = self._client([])
        with patch("server.global_config.warmup", False), TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()  # ready
                ws.send_json({"type": "text", "text": "文本调试一句话"})
                seen = []
                for _ in range(12):
                    seen.append(ws.receive_json())
                    if any(e["type"] == "audio" for e in seen):
                        break
                kinds = [e["type"] for e in seen]
                self.assertIn("subtitle", kinds, "文本输入应产生 subtitle")
                self.assertIn("audio", kinds, "文本输入应产生 audio")
                self.assertNotIn("asr_text", kinds, "文本输入不经过 ASR")
                self._drain_and_close(ws)

    def test_reset_clears_history(self):
        """回归（P1-3 配套）：{"type":"reset"} 清空多轮记忆。"""
        app = self._client([])
        with patch("server.global_config.warmup", False), TestClient(app) as client:
            with client.websocket_connect("/ws") as ws:
                ws.receive_json()  # ready
                ws.send_json({"type": "text", "text": "第一句"})
                for _ in range(12):
                    e = ws.receive_json()
                    if e["type"] == "audio":
                        break
                # 通过 app deps 无法直接拿 session；用行为验证：reset 后 status 事件
                ws.send_json({"type": "reset"})
                got_reset = False
                for _ in range(8):
                    e = ws.receive_json()
                    if e["type"] == "status" and e.get("state") == "history-reset":
                        got_reset = True
                        break
                self.assertTrue(got_reset, "reset 应回执 history-reset 状态")
                self._drain_and_close(ws)

    def test_text_only_session_releases_pipeline_workers(self):
        """回归（P0 资源泄漏）：只用文本通道的会话，关闭后不得残留消费者协程。

        `handle_frame` 从未执行 => Session._started 仍为 False，旧实现因此跳过
        pipeline.stop()，tts-worker / play-worker 永久存活。
        """
        import asyncio as _asyncio

        events: list[dict] = []

        class FakeWS:
            async def send_json(self, event):
                events.append(event)

        async def scenario():
            session = Session(
                FakeWS(), llm_stream=llm, tts_fn=tts, asr=make_asr("测试"),
                vad=VoiceActivityDetector(VADConfig(), vad=FakeVAD([0.9] * 10)),
            )
            await session.pipeline.submit_user_text("纯文本会话")   # 只走文本通道
            await _asyncio.sleep(0.1)
            self.assertTrue(session.pipeline.started, "文本通道应已启动流水线")
            await session.close()
            return [t for t in _asyncio.all_tasks()
                    if t.get_name() in ("tts-worker", "play-worker") and not t.done()]

        leaked = _asyncio.run(scenario())
        self.assertEqual(leaked, [], "会话关闭后不得残留 tts-worker / play-worker")

    def _drain_and_close(self, ws):
        """测试收尾：让服务端先优雅退出（避免 TestClient 取消时序竞态），再断开。

        服务端收到 {"type":"close"} 后完成会话清理并从端点返回，之后停在
        TestClient 的 sleep_forever 上；此时再断开就不会把清理协程中途取消。
        （端点返回后 portal 并不关闭，send 探测不会失败，所以用固定等待。）
        """
        ws.send_json({"type": "close"})
        import time as _time
        _time.sleep(0.3)


if __name__ == "__main__":
    unittest.main()
