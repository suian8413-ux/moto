"""非模型降噪（audio/enhance.py）及其接入实时链路的回归测试。

覆盖三件事：
1. 增强器本身的时序契约（预热期、固定延迟、透传开关）；
2. config.EnhanceConfig 与 audio.enhance.EnhancementConfig 的字段一致性
   —— 两边默认值漂移过一次就会变成「配置面板改了没反应」；
3. Session 接入的三条硬约束：预热帧不进 VAD、异常自动回退、帧长不符不介入。
"""
from __future__ import annotations

import dataclasses
import unittest
import wave
from pathlib import Path

import numpy as np

from audio.enhance import (
    FRAME_BUFFER,
    WARMUP_FRAMES,
    AudioEnhancer,
    EnhancementConfig,
    build_enhancer,
)
from config import EnhanceConfig
from vad.silero import FRAME_BYTES, VADResult

ROOT = Path(__file__).resolve().parents[1]
SR = 16000


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def tone(freq: float = 440.0, amp: float = 0.3, n: int = 512) -> np.ndarray:
    return amp * np.sin(2 * np.pi * freq * np.arange(n) / SR)


def frame_rms_dbfs(pcm: bytes) -> float:
    x = np.frombuffer(pcm, dtype="<i2").astype(np.float64)
    r = float(np.sqrt(np.mean(x * x)))
    return 20 * np.log10(r / 32768.0) if r > 0 else -120.0


class EnhancerTimingTest(unittest.TestCase):
    def test_warmup_frames_are_silence_then_real_audio(self):
        """前 WARMUP_FRAMES 次调用输出全零占位帧，第 WARMUP_FRAMES+1 次起才有真音频。"""
        enh = AudioEnhancer()
        frame = pcm16(tone())
        outs: list[bytes] = []
        primed_flags: list[bool] = []
        for _ in range(WARMUP_FRAMES + 3):
            outs.append(enh.process_frame(frame))
            primed_flags.append(enh.primed)
        for i in range(WARMUP_FRAMES):
            self.assertEqual(outs[i], b"\x00" * FRAME_BYTES, f"第 {i} 次调用应为占位静音")
            self.assertFalse(primed_flags[i], f"第 {i} 次调用后不应 primed")
        self.assertGreater(frame_rms_dbfs(outs[WARMUP_FRAMES]), -60.0)
        self.assertTrue(primed_flags[WARMUP_FRAMES])

    def test_fixed_latency_is_two_frames(self):
        """输出第 i 帧对应输入第 i-2 帧（固定延迟 64 ms）。

        做法：只有输入第 10 帧是有声正弦，其余全静音，找出输出里最响的那一帧。
        """
        enh = AudioEnhancer()
        burst_at = 10
        n = 24
        levels = []
        for i in range(n):
            x = tone(1000.0, 0.4) if i == burst_at else np.zeros(512)
            levels.append(frame_rms_dbfs(enh.process_frame(pcm16(x))))
        loudest = int(np.argmax(levels))
        self.assertEqual(loudest, burst_at + 2,
                         f"突发应在输出第 {burst_at + 2} 帧，实际最响帧是 {loudest}")
        self.assertEqual(enh.latency_samples, 2 * 512)

    def test_disabled_is_exact_passthrough(self):
        """ENHANCE_ENABLED=false 必须与优化前逐字节一致，且没有预热期。"""
        enh = AudioEnhancer(EnhancementConfig(enabled=False))
        frame = pcm16(tone())
        self.assertTrue(enh.primed, "透传模式不应有预热期")
        for _ in range(8):
            self.assertEqual(enh.process_frame(frame), frame)

    def test_wrong_frame_size_raises(self):
        enh = AudioEnhancer()
        with self.assertRaises(ValueError):
            enh.process_frame(b"\x00" * 512)

    def test_noise_only_input_gets_attenuated(self):
        """纯风扇噪声应被压低（降噪最基本的效果自检）。"""
        path = ROOT / "ai_iteration" / "fixtures" / "voice_quality" / "noise" / "fan.wav"
        if not path.exists():
            self.skipTest(f"缺少噪声素材 {path}")
        with wave.open(str(path), "rb") as w:
            raw = w.readframes(w.getnframes())
        x = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
        x = x[: 512 * 400]
        enh = AudioEnhancer()
        outs = b"".join(enh.process_frame(pcm16(x[i * 512:(i + 1) * 512]))
                        for i in range(len(x) // 512))
        before = frame_rms_dbfs(pcm16(x))
        after = frame_rms_dbfs(outs[FRAME_BUFFER * FRAME_BYTES:])
        self.assertLess(after, before - 3.0,
                        f"风扇噪声应被压低 3 dB 以上：{before:.1f} -> {after:.1f} dBFS")


class ConfigParityTest(unittest.TestCase):
    #: 只属于链路编排、不参与 DSP 参数搬运的字段（build_enhancer 会自然忽略）
    CONFIG_ONLY_FIELDS = {"vad_input"}

    def test_defaults_match_enhancement_config(self):
        """DSP 字段必须与 EnhancementConfig 同名同默认值；链路开关单独放行。"""
        enh_fields = {f.name: f for f in dataclasses.fields(EnhancementConfig)}
        cfg_fields = {f.name: f for f in dataclasses.fields(EnhanceConfig)}
        self.assertEqual(set(cfg_fields) - self.CONFIG_ONLY_FIELDS, set(enh_fields),
                         "两边字段名必须完全一致，否则 build_enhancer 会静默用旧默认值")
        for name, f in enh_fields.items():
            self.assertEqual(getattr(EnhanceConfig(), name), getattr(EnhancementConfig(), name),
                             f"字段 {name} 默认值不一致")

    def test_build_enhancer_copies_fields(self):
        cfg = EnhanceConfig(gain_floor=0.2, declick_enabled=False, highpass_hz=120.0)
        enh = build_enhancer(cfg)
        self.assertEqual(enh.cfg.gain_floor, 0.2)
        self.assertFalse(enh.cfg.declick_enabled)
        self.assertEqual(enh.cfg.highpass_hz, 120.0)

    def test_build_enhancer_ignores_unknown_fields(self):
        class Partial:
            gain_floor = 0.3

        enh = build_enhancer(Partial())
        self.assertEqual(enh.cfg.gain_floor, 0.3)
        self.assertEqual(enh.cfg.wiener_alpha, EnhancementConfig().wiener_alpha)


class _SpyVAD:
    def __init__(self) -> None:
        self.frames: list[bytes] = []

    def reset(self) -> None:
        pass

    def process_frame(self, pcm: bytes, *, ai_playing: bool = False) -> VADResult:
        self.frames.append(pcm)
        return VADResult(probability=0.0, is_speech=False)


class _FakeWS:
    async def send_json(self, event: dict) -> None:
        pass


async def _noop_llm(prompt, turn=None, history=None):
    if False:
        yield ""


async def _noop_tts(text, turn=None):
    return b""


def _session(vad, enhance):
    from server import Session

    return Session(_FakeWS(), llm_stream=_noop_llm, tts_fn=_noop_tts,
                   asr=object(), vad=vad, enhance=enhance)


class SessionIntegrationTest(unittest.IsolatedAsyncioTestCase):
    async def test_default_dual_path_feeds_vad_raw_frames(self):
        """默认双路：VAD 每一帧都拿到**原始**音频，不丢帧、不吃降噪结果。

        降噪放在 VAD 之前实测是负收益（误触发 0 → 2.24 次/10min、
        端点 P95 341 → 919 ms），所以 VAD 必须走原始帧这一路。
        """
        vad = _SpyVAD()
        session = _session(vad, True)
        self.assertFalse(session._enhance_vad, "默认不应让 VAD 吃降噪帧")
        frame = pcm16(tone())
        for _ in range(WARMUP_FRAMES + 3):
            await session.handle_frame(frame)
        self.assertEqual(len(vad.frames), WARMUP_FRAMES + 3, "双路模式不应丢帧")
        self.assertEqual(vad.frames, [frame] * (WARMUP_FRAMES + 3),
                         "VAD 收到的必须是原始帧")
        self.assertEqual(session._enhance_warmup_dropped, WARMUP_FRAMES)
        await session.close()

    async def test_vad_input_mode_drops_warmup_frames(self):
        """`vad_input=true` 的旧模式：预热期帧必须丢弃，不能把数字静音喂给 VAD。"""
        vad = _SpyVAD()
        session = _session(vad, True)
        session._enhance_vad = True
        frame = pcm16(tone())
        for _ in range(WARMUP_FRAMES + 3):
            await session.handle_frame(frame)
        self.assertEqual(len(vad.frames), 3,
                         f"VAD 应只收到预热后的 3 帧，实际 {len(vad.frames)}")
        self.assertEqual(session._enhance_warmup_dropped, WARMUP_FRAMES)
        for f in vad.frames:
            self.assertGreater(frame_rms_dbfs(f), -60.0, "VAD 不应收到全零占位帧")
        await session.close()

    async def test_enhanced_segment_aligns_to_input_frames(self):
        """ASR 取到的降噪片段必须与 VAD 片段逐帧对齐（含 2 帧内容延迟补偿）。"""
        from server import ENHANCE_DELAY_FRAMES, FRAME_BYTES as SRV_FRAME_BYTES

        session = _session(_SpyVAD(), True)
        frames = [pcm16(tone(freq=300.0 + 40.0 * i)) for i in range(12)]
        for f in frames:
            await session.handle_frame(f)
        self.assertGreaterEqual(len(session._enhance_ring), 12)

        # 取第 2 帧起的 4 帧：环形缓冲按输入帧号索引，应当都能命中降噪结果
        raw = b"".join(frames[2:6])
        out = session._enhanced_segment(2, raw)
        self.assertEqual(len(out), len(raw))
        ring = {seq: data for seq, data in session._enhance_ring if data is not None}
        for offset in range(4):
            expected = ring.get(2 + offset)
            self.assertIsNotNone(expected, f"输入帧 {2 + offset} 应有降噪结果")
            got = out[offset * SRV_FRAME_BYTES:(offset + 1) * SRV_FRAME_BYTES]
            self.assertEqual(got, expected, f"第 {offset} 帧未对齐")
        self.assertEqual(ENHANCE_DELAY_FRAMES, 2)
        await session.close()

    async def test_enhancer_exception_falls_back_to_passthrough(self):
        """降噪抛异常时必须降级为透传，而不是把会话带崩。"""
        class Boom:
            primed = True
            clicks_suppressed = 0

            def process_frame(self, pcm):
                raise RuntimeError("DSP 炸了")

        vad = _SpyVAD()
        session = _session(vad, True)
        session.enhancer = Boom()
        frame = pcm16(tone())
        for _ in range(5):
            await session.handle_frame(frame)
        self.assertTrue(session._enhance_failed)
        self.assertEqual(vad.frames, [frame] * 5, "回退后必须原样透传每一帧")
        await session.close()

    async def test_wrong_frame_size_bypasses_enhancer(self):
        """帧长不是 512 样本时降噪不介入，交给 VAD 照旧处理（行为与优化前一致）。"""
        class Counter:
            primed = True
            clicks_suppressed = 0

            def __init__(self):
                self.calls = 0

            def process_frame(self, pcm):
                self.calls += 1
                return pcm

        vad = _SpyVAD()
        session = _session(vad, True)
        spy = Counter()
        session.enhancer = spy
        odd = b"\x00" * 2048
        await session.handle_frame(odd)
        self.assertEqual(spy.calls, 0)
        self.assertEqual(vad.frames, [odd])
        await session.close()

    async def test_enhance_false_is_passthrough(self):
        vad = _SpyVAD()
        session = _session(vad, False)
        frame = pcm16(tone())
        for _ in range(4):
            await session.handle_frame(frame)
        self.assertIsNone(session.enhancer)
        self.assertEqual(vad.frames, [frame] * 4)
        await session.close()


if __name__ == "__main__":
    unittest.main()
