"""前置过滤（省钱）回归测试：本地指令直出 + VAD 能量/时长双门限。"""
import asyncio
import unittest

from config import VADConfig
from intent import LOCAL_COMMANDS, match_local_command, normalize
from pipeline import VoicePipeline, Turn
from vad.silero import FRAME_BYTES, FRAME_MS, VoiceActivityDetector


class FakeVAD:
    def __init__(self, probabilities):
        self.probabilities = list(probabilities)

    def reset(self):
        pass

    def process_frame(self, pcm):
        return self.probabilities.pop(0) if self.probabilities else 0.0


SILENCE = b"\x00" * FRAME_BYTES


class LocalCommandTest(unittest.TestCase):
    def test_exact_match_only(self):
        """"停止"命中；"停止一下然后继续"绝不能被本地直出吞掉。"""
        self.assertIsNotNone(match_local_command("停止"))
        self.assertIsNotNone(match_local_command("停止。"))
        self.assertIsNotNone(match_local_command(" 暂停！"))
        for sentence in ("停止一下然后继续", "为什么要暂停播放", "别再说了好吗谢谢",
                         "继续讲一下昨天的会议内容", ""):
            self.assertIsNone(match_local_command(sentence), sentence)

    def test_normalize_strips_punctuation_and_space(self):
        self.assertEqual(normalize(" 停止，，。 "), "停止")

    def test_every_whitelisted_command_matches_itself(self):
        for command in LOCAL_COMMANDS:
            self.assertIsNotNone(match_local_command(command), command)


class EnergyGateTest(unittest.TestCase):
    def _segments(self, probs, cfg, frames=40):
        detector = VoiceActivityDetector(cfg, vad=FakeVAD(probs))
        out = []
        for _ in range(frames):
            result = detector.process_frame(SILENCE)
            if result.segment:
                out.append((result.segment, result.segment_rms_dbfs))
        return detector, out

    def test_quiet_audio_rejected_before_asr(self):
        """整段能量低于门限时必须丢弃：否则会白送一次付费 ASR。"""
        cfg = VADConfig(threshold=0.5, min_silence_ms=400, min_speech_ms=250,
                        min_rms_dbfs=-42.0)
        # 0.9 概率 12 帧 + 静音 20 帧；PCM 是极低电平噪声（约 -60 dBFS）
        probs = [0.9] * 12 + [0.1] * 40
        detector = VoiceActivityDetector(cfg, vad=FakeVAD(probs))
        tiny = (b"\x01\x00" * 512)
        segments, rejected = [], []
        for _ in range(40):
            r = detector.process_frame(tiny)
            if r.segment:
                segments.append(r.segment)
            if r.rejected:
                rejected.append(r.rejected)
        self.assertEqual(segments, [], "低能量片段不得进入 ASR")
        self.assertTrue(rejected and "energy" in rejected[0], rejected)
        self.assertGreaterEqual(detector.rejected_segments, 1)

    def test_short_audio_rejected_by_duration(self):
        """有效语音时长不足 min_speech_ms 时丢弃（时长门限）。"""
        cfg = VADConfig(threshold=0.5, min_silence_ms=400, min_speech_ms=500,
                        min_rms_dbfs=-42.0)
        probs = [0.9] * 4 + [0.1] * 40
        detector = VoiceActivityDetector(cfg, vad=FakeVAD(probs))
        rejected = []
        for _ in range(40):
            r = detector.process_frame(b"\xff\x7f" * 512)   # 很响但太短
            if r.rejected:
                rejected.append(r.rejected)
        self.assertTrue(rejected and "duration" in rejected[0], rejected)

    def test_loud_long_audio_accepted(self):
        cfg = VADConfig(threshold=0.5, min_silence_ms=400, min_speech_ms=250,
                        min_rms_dbfs=-42.0)
        probs = [0.9] * 12 + [0.1] * 40
        detector = VoiceActivityDetector(cfg, vad=FakeVAD(probs))
        segments = []
        for _ in range(40):
            r = detector.process_frame(b"\x00\x40" * 512)    # 约 -12 dBFS
            if r.segment:
                segments.append(r.segment)
        self.assertEqual(len(segments), 1, "响亮且够长的语音必须通过双门限")

    def test_real_speech_still_passes_default_gate(self):
        """回归：默认门限不得误杀真实人声（实测段 RMS -19.5~-27.4 dBFS）。

        判据从「段数 >= 10」改成「捕获时长不低于纯 Silero 参考的 90%」。
        原因：
        - 段数断言测的是「切得够不够碎」，与「有没有误杀人声」无关。
          加入滞回门限（threshold_off）后，同一段 60 s 录音从 9 段合并成 6 段。
        - 绝对秒数断言会被无关改动带偏：修复「每段切出后 reset 模型状态」之后，
          Silero 不再每句话开头都进入 1.3 s 的启动瞬态，捕获时长从 44.2 s
          降到 37.8 s——而纯 Silero（状态保留）在这段录音上只判 15.6 s 为语音，
          37.8 s 仍然远高于它。真正要守住的是「不比纯 Silero 少」。
        """
        from pathlib import Path
        import wave

        from vad.silero import SileroVAD

        path = Path(__file__).resolve().parents[1] / "models" / "vad_real_speech_16k.wav"
        if not path.exists():
            self.skipTest("缺少真实语音样本")
        with wave.open(str(path), "rb") as wf:
            pcm = wf.readframes(wf.getnframes())

        detector = VoiceActivityDetector(VADConfig())
        segments = []
        for i in range(0, len(pcm) - FRAME_BYTES + 1, FRAME_BYTES):
            r = detector.process_frame(pcm[i:i + FRAME_BYTES])
            if r.segment:
                segments.append(r.segment)
        captured_s = sum(len(s) for s in segments) / 2 / 16000

        raw = SileroVAD()
        ref_s = sum(
            1 for i in range(0, len(pcm) - FRAME_BYTES + 1, FRAME_BYTES)
            if raw.process_frame(pcm[i:i + FRAME_BYTES]) >= VADConfig().threshold
        ) * 32 / 1000

        self.assertGreaterEqual(len(segments), 4, "真实人声段被能量门限误杀了")
        self.assertGreaterEqual(
            captured_s, ref_s * 0.9,
            f"真实人声只捕获到 {captured_s:.1f}s，低于纯 Silero 参考 {ref_s:.1f}s 的 90%")


class LocalCommandPipelineTest(unittest.IsolatedAsyncioTestCase):
    async def test_local_command_bypasses_llm(self):
        events = []
        llm_calls = {"n": 0}

        async def send(event):
            events.append(event)

        async def counting_llm(prompt: str, turn: Turn, history=None):
            llm_calls["n"] += 1
            yield "云端回复。"

        async def tts(text: str, turn: Turn):
            return b"\x00\x00" * 320

        pipe = VoicePipeline(send_json=send, llm_stream=counting_llm, tts_fn=tts)
        await pipe.start()
        await pipe.submit_user_text("停止")
        await asyncio.sleep(0.25)
        self.assertEqual(llm_calls["n"], 0, "本地指令不得调用云端 LLM")
        self.assertEqual(pipe.local_command_hits, 1)
        self.assertTrue([e for e in events if e["type"] == "audio"], "本地指令仍要出声")
        self.assertTrue([e for e in events
                         if e["type"] == "status" and e.get("state") == "local-command"])
        self.assertEqual(pipe.history[-2:],
                         [{"role": "user", "content": "停止"},
                          {"role": "assistant", "content": "好，我停下了。"}])
        await pipe.stop()

    async def test_non_command_still_uses_llm(self):
        llm_calls = {"n": 0}

        async def send(event):
            pass

        async def counting_llm(prompt: str, turn: Turn, history=None):
            llm_calls["n"] += 1
            yield "云端回复。"

        async def tts(text: str, turn: Turn):
            return b"\x00\x00" * 320

        pipe = VoicePipeline(send_json=send, llm_stream=counting_llm, tts_fn=tts)
        await pipe.start()
        await pipe.submit_user_text("停止一下然后继续")
        await asyncio.sleep(0.2)
        self.assertEqual(llm_calls["n"], 1, "非指令句必须走云端 LLM")
        self.assertEqual(pipe.local_command_hits, 0)
        await pipe.stop()


if __name__ == "__main__":
    unittest.main()
