"""Silero VAD ONNX：16kHz 流式推理、端点断句与播放期间打断检测。

关键参数（经真实人声样本验证，不可随意改）：
- 上游帧：512 samples = 32ms @16kHz，16-bit mono PCM
- ONNX 推理窗口：1536 samples = 96ms。实测 512 窗口对真实人声概率只有 0.037，
  1536 窗口可达 0.986，因此内部按「1536 窗口 + 512 步长」滑动推理。
- 断句：静音累计 >= min_silence_ms 时切出，保留 speech_pad_ms 尾垫，过滤过短片段
- 打断：ai_playing=True 时持续开口 >= barge_in_ms 触发一次 barge_in
"""
from __future__ import annotations

import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnxruntime as ort

from config import VADConfig, config as global_config

FRAME_SAMPLES = 512                              # 上游帧 / 推理步长
FRAME_BYTES = FRAME_SAMPLES * 2                  # 1024 bytes
FRAME_MS = int(FRAME_SAMPLES / 16000 * 1000)     # 32 ms
WINDOW_SAMPLES = 1536                            # ONNX 实际需要
WINDOW_BYTES = WINDOW_SAMPLES * 2
DEFAULT_MODEL = Path(__file__).resolve().parents[1] / "models" / "silero_vad.onnx"


class VADError(RuntimeError):
    pass


@dataclass
class VADResult:
    probability: float
    is_speech: bool
    segment: bytes | None = None
    barge_in: bool = False


class SileroVAD:
    """维护 ONNX state 与滑动窗口，每个上游帧输出一个对齐到 32ms 的概率。"""

    def __init__(
        self,
        model_path: str | Path | None = None,
        *,
        sample_rate: int = 16000,
        providers: list[str] | None = None,
    ) -> None:
        path = Path(model_path) if model_path else DEFAULT_MODEL
        if not path.exists():
            raise VADError(f"Silero VAD 模型不存在: {path}")
        self.sample_rate = sample_rate
        self.session = ort.InferenceSession(
            str(path),
            providers=providers or ["CPUExecutionProvider"],
        )
        self.reset()

    def reset(self) -> None:
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self._window = bytearray()

    def process_frame(self, pcm: bytes) -> float:
        """喂入 512 样本帧；攒够 1536 样本窗口后推理一次，返回该帧概率。"""
        if len(pcm) != FRAME_BYTES:
            raise VADError(f"VAD 需要 {FRAME_BYTES} bytes/帧，实际收到 {len(pcm)}")
        self._window.extend(pcm)
        if len(self._window) < WINDOW_BYTES:
            # 前两个窗口不足，返回静音概率，避免误判
            return 0.0
        win = np.frombuffer(bytes(self._window[-WINDOW_BYTES:]), dtype="<i2")
        outputs = self.session.run(
            None,
            {
                "input": (win.astype(np.float32) / 32768.0).reshape(1, -1),
                "state": self.state,
                "sr": np.array(self.sample_rate, dtype=np.int64),
            },
        )
        self.state = np.asarray(outputs[1], dtype=np.float32)
        return float(outputs[0][0][0])


class VoiceActivityDetector:
    """在 SileroVAD 之上实现端点切分与 barge-in。"""

    def __init__(self, cfg: VADConfig | None = None, vad: SileroVAD | None = None) -> None:
        self.cfg = cfg or global_config.vad
        self.vad = vad or SileroVAD(self.cfg.model_path or None)
        self.reset()

    def reset(self) -> None:
        self.vad.reset()
        self._in_speech = False
        self._buffer = bytearray()
        self._silence_ms = 0
        self._speech_ms = 0
        self._barge_run_ms = 0
        self._barge_triggered = False

    def process_frame(self, pcm: bytes, *, ai_playing: bool = False) -> VADResult:
        probability = self.vad.process_frame(pcm)
        is_speech = probability >= self.cfg.threshold
        result = VADResult(probability=probability, is_speech=is_speech)

        # barge-in：AI 播放期间持续开口，只触发一次，直到调用方把 ai_playing 置回 False
        if ai_playing:
            if is_speech:
                self._barge_run_ms += FRAME_MS
            else:
                self._barge_run_ms = 0
            if self._barge_run_ms >= self.cfg.barge_in_ms and not self._barge_triggered:
                self._barge_triggered = True
                result.barge_in = True
        else:
            self._barge_run_ms = 0
            self._barge_triggered = False

        # 端点检测
        if is_speech:
            self._in_speech = True
            self._silence_ms = 0
            self._speech_ms += FRAME_MS
            self._buffer.extend(pcm)
            # 最长语音上限（P1-4）：连续语音超过 max_speech_ms 强制切段，
            # 防止用户长独白超出云端 ASR 的 60s/3MB 限制
            if self._speech_ms >= self.cfg.max_speech_ms:
                segment = bytes(self._buffer)
                self.reset()
                if segment:
                    result.segment = segment
        elif self._in_speech:
            self._silence_ms += FRAME_MS
            self._buffer.extend(pcm)
            if self._silence_ms >= self.cfg.min_silence_ms:
                speech_ms = self._speech_ms
                silence_frames = self._silence_ms // FRAME_MS
                speech_frames = max(0, len(self._buffer) // FRAME_BYTES - silence_frames)
                pad_frames = min(self.cfg.speech_pad_ms // FRAME_MS, silence_frames)
                end_bytes = (speech_frames + pad_frames) * FRAME_BYTES
                segment = bytes(self._buffer[:end_bytes])
                self.reset()
                if speech_ms >= self.cfg.min_speech_ms and segment:
                    result.segment = segment
        return result

    def warmup(self, frames: int = 3) -> bool:
        """静默预热：跑几帧静音，消除首次推理开销。"""
        started = time.perf_counter()
        try:
            for _ in range(frames + WINDOW_SAMPLES // FRAME_SAMPLES):
                self.vad.process_frame(b"\x00" * FRAME_BYTES)
            self.reset()
            print(f"[warmup] Silero VAD 预热完成 {(time.perf_counter() - started) * 1000:.1f} ms", flush=True)
            return True
        except Exception as exc:
            print(f"[warmup] Silero VAD 预热失败: {exc}", flush=True)
            return False
