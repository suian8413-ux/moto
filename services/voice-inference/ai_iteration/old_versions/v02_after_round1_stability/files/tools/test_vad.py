"""命令行 VAD 自检：真实模型静音/合成信号概率 + 受控状态机断句与打断时序。

注意：正弦/白噪声不是真实语音，低于阈值属正常现象，仅用于确认推理链路可用。
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from config import VADConfig  # noqa: E402
from vad.silero import FRAME_BYTES, FRAME_MS, SileroVAD, VoiceActivityDetector  # noqa: E402


class FakeVAD:
    def __init__(self, values):
        self.values = list(values)

    def reset(self):
        pass

    def process_frame(self, pcm):
        return self.values.pop(0) if self.values else 0.0


def main() -> None:
    started = time.perf_counter()
    model = SileroVAD()
    print(f"[model] 加载耗时 {(time.perf_counter() - started) * 1000:.1f} ms", flush=True)
    silence = b"\x00" * FRAME_BYTES
    tone = (np.sin(2 * np.pi * 220 * np.arange(512) / 16000) * 12000).astype("<i2").tobytes()
    print("[real] 静音概率:", [round(model.process_frame(silence), 4) for _ in range(4)], flush=True)
    print("[real] 正弦概率:", [round(model.process_frame(tone), 4) for _ in range(4)], flush=True)

    cfg = VADConfig(threshold=0.5, min_silence_ms=400, speech_pad_ms=128, barge_in_ms=700)
    detector = VoiceActivityDetector(cfg, vad=FakeVAD([0.9] * 26 + [0.1] * 26))
    detector.warmup()
    for i in range(26):
        result = detector.process_frame(silence, ai_playing=True)
        if result.barge_in:
            print(f"[barge-in] 第 {i + 1} 帧（{(i + 1) * FRAME_MS} ms）触发", flush=True)
    for i in range(26, 52):
        result = detector.process_frame(silence, ai_playing=False)
        if result.segment:
            print(f"[endpoint] 第 {i + 1} 帧切出 {len(result.segment)} bytes", flush=True)
            break


if __name__ == "__main__":
    main()
