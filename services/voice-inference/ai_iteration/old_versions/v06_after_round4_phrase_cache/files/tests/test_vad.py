import unittest
import wave
from pathlib import Path

from config import VADConfig
from vad.silero import FRAME_BYTES, FRAME_MS, SileroVAD, VoiceActivityDetector

SILENCE = b"\x00" * FRAME_BYTES
# 语音帧必须带真实能量：VAD 的整段 RMS 门限（默认 -42 dBFS）会把纯静音片段丢弃
LOUD = b"\x00\x40" * 512
REAL_SPEECH = Path(__file__).resolve().parents[1] / "models" / "vad_real_speech_16k.wav"


class FakeVAD:
    """受控概率序列，用于验证端点/打断状态机（不代表真实模型判别力）。"""

    def __init__(self, probabilities):
        self.probabilities = list(probabilities)

    def reset(self):
        pass

    def process_frame(self, pcm):
        return self.probabilities.pop(0) if self.probabilities else 0.0


class VADTest(unittest.TestCase):
    def test_real_model_silence_smoke(self):
        vad = SileroVAD()
        probs = [vad.process_frame(SILENCE) for _ in range(8)]
        self.assertTrue(all(0.0 <= p < 0.5 for p in probs), probs)
        self.assertTrue(VoiceActivityDetector(vad=vad).warmup(frames=2))

    def test_real_human_speech_detected(self):
        """回归测试：真实人声必须被检出（曾因 512 窗口导致概率仅 0.037 全部漏检）。"""
        if not REAL_SPEECH.exists():
            self.skipTest("缺少真实语音样本 models/vad_real_speech_16k.wav")
        with wave.open(str(REAL_SPEECH), "rb") as wf:
            self.assertEqual(wf.getframerate(), 16000)
            self.assertEqual(wf.getnchannels(), 1)
            pcm = wf.readframes(wf.getnframes())

        vad = SileroVAD()
        probs = [vad.process_frame(pcm[i:i + FRAME_BYTES])
                 for i in range(0, len(pcm) - FRAME_BYTES + 1, FRAME_BYTES)]
        peak = max(probs)
        hits = sum(1 for p in probs if p >= 0.5)
        self.assertGreater(peak, 0.9, f"真实人声峰值仅 {peak:.3f}，模型窗口可能配置错误")
        self.assertGreater(hits, 20, f"真实人声仅 {hits} 帧超过阈值，判别力不足")

    def test_endpointing_emits_segment_after_silence(self):
        cfg = VADConfig(threshold=0.5, min_silence_ms=400, speech_pad_ms=128, min_speech_ms=250)
        probs = [0.9] * 10 + [0.1] * 20  # 320ms 语音 + 640ms 静音
        detector = VoiceActivityDetector(cfg, vad=FakeVAD(probs))
        segment = None
        for _ in range(30):
            result = detector.process_frame(LOUD)
            if result.segment:
                segment = result.segment
                break
        self.assertIsNotNone(segment)
        # 语音 10 帧 + 尾垫 min(4 帧, 静音帧数) = 14 帧
        self.assertEqual(len(segment), 14 * FRAME_BYTES)

    def test_short_utterance_discarded(self):
        cfg = VADConfig(threshold=0.5, min_silence_ms=400, speech_pad_ms=128, min_speech_ms=500)
        probs = [0.9] * 4 + [0.1] * 20  # 128ms < 500ms
        detector = VoiceActivityDetector(cfg, vad=FakeVAD(probs))
        results = [detector.process_frame(LOUD) for _ in range(24)]
        self.assertFalse(any(r.segment for r in results))

    def test_barge_in_fires_once_and_resets(self):
        cfg = VADConfig(threshold=0.5, barge_in_ms=700)
        frames_needed = int(cfg.barge_in_ms / FRAME_MS) + 2
        detector = VoiceActivityDetector(cfg, vad=FakeVAD([0.9] * (frames_needed + 10)))
        triggers = []
        for _ in range(frames_needed + 5):
            result = detector.process_frame(SILENCE, ai_playing=True)
            if result.barge_in:
                triggers.append(result)
        self.assertEqual(len(triggers), 1)
        self.assertTrue(triggers[0].is_speech)

        # 下一帧仍说话不应重复触发；ai_playing=False 后重置
        self.assertFalse(detector.process_frame(SILENCE, ai_playing=True).barge_in)
        self.assertFalse(detector.process_frame(SILENCE, ai_playing=False).barge_in)
        detector.process_frame(SILENCE, ai_playing=True)
        self.assertFalse(detector.process_frame(SILENCE, ai_playing=True).barge_in)

    def test_max_speech_forces_segment(self):
        """回归（P1-4）：连续语音超过 max_speech_ms 必须强制切段，不能无限累积。"""
        cfg = VADConfig(threshold=0.5, max_speech_ms=1000, min_speech_ms=250)
        detector = VoiceActivityDetector(cfg, vad=FakeVAD([0.9] * 100))  # 100 帧 = 3.2s
        segments = []
        for _ in range(100):
            result = detector.process_frame(LOUD)
            if result.segment:
                segments.append(result.segment)
        self.assertEqual(len(segments), 3, "3.2s 语音在 1s 上限下应切 3 段")
        for seg in segments:
            self.assertLessEqual(len(seg), 1000 / FRAME_MS * FRAME_BYTES + FRAME_BYTES)
            self.assertGreater(len(seg), 250 / FRAME_MS * FRAME_BYTES)

    def test_no_barge_in_on_silence(self):
        cfg = VADConfig(threshold=0.5, barge_in_ms=700)
        detector = VoiceActivityDetector(cfg, vad=FakeVAD([0.0] * 40))
        self.assertFalse(any(
            detector.process_frame(SILENCE, ai_playing=True).barge_in for _ in range(40)
        ))

    def test_barge_in_tolerates_breath_gaps(self):
        """回归：连续帧判定会漏掉带换气间隙的自然说话。

        构造一个「每 4 帧就有 1 帧静音」的语音流：最长连续语音段只有 3 帧（96ms），
        远小于 barge_in_ms=700，旧实现永不触发；滑窗累计必须触发且只触发一次。
        """
        cfg = VADConfig(threshold=0.5, barge_in_ms=700, barge_window_ms=1200)
        pattern = ([0.9] * 3 + [0.1]) * 40          # 160 帧 = 5.12s
        detector = VoiceActivityDetector(cfg, vad=FakeVAD(pattern))
        triggers = [r for r in (detector.process_frame(SILENCE, ai_playing=True)
                                for _ in range(160)) if r.barge_in]
        self.assertEqual(len(triggers), 1, "带换气间隙的语音应触发一次打断")

    def test_barge_in_real_speech_triggers(self):
        """回归（真实样本）：60s 真实录音里必须能触发打断。

        实测该录音最长连续语音段仅 576ms < barge_in_ms(700)，旧实现 0 次触发；
        滑窗累计后应至少触发一次。
        """
        if not REAL_SPEECH.exists():
            self.skipTest("缺少真实语音样本 models/vad_real_speech_16k.wav")
        with wave.open(str(REAL_SPEECH), "rb") as wf:
            pcm = wf.readframes(wf.getnframes())
        detector = VoiceActivityDetector(VADConfig(threshold=0.3, barge_in_ms=700,
                                                   barge_window_ms=1200))
        triggers = 0
        for i in range(0, len(pcm) - FRAME_BYTES + 1, FRAME_BYTES):
            if detector.process_frame(pcm[i:i + FRAME_BYTES], ai_playing=True).barge_in:
                triggers += 1
        self.assertGreaterEqual(triggers, 1, "真实人声播放期间开口应能触发打断")

    def test_barge_window_never_shorter_than_threshold(self):
        """配置写反（window < barge_in）时必须自动放大窗口，而不是永远无法触发。"""
        cfg = VADConfig(threshold=0.5, barge_in_ms=700, barge_window_ms=100)
        detector = VoiceActivityDetector(cfg, vad=FakeVAD([0.9] * 60))
        self.assertGreaterEqual(detector._barge_window_frames, 700 // FRAME_MS)
        triggers = [r for r in (detector.process_frame(SILENCE, ai_playing=True)
                                for _ in range(60)) if r.barge_in]
        self.assertEqual(len(triggers), 1)


if __name__ == "__main__":
    unittest.main()
