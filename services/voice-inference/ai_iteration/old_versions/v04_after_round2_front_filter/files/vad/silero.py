"""Silero VAD ONNX：16kHz 流式推理、端点断句与播放期间打断检测。

关键参数（经真实人声样本验证，不可随意改）：
- 上游帧：512 samples = 32ms @16kHz，16-bit mono PCM
- ONNX 推理窗口：1536 samples = 96ms。实测 512 窗口对真实人声概率只有 0.037，
  1536 窗口可达 0.986，因此内部按「1536 窗口 + 512 步长」滑动推理。
- 断句：静音累计 >= min_silence_ms 时切出，保留 speech_pad_ms 尾垫，过滤过短片段
- 打断：ai_playing=True 时，最近 barge_window_ms 内累计说话时长 >= barge_in_ms
  触发一次 barge_in。

为什么打断用「滑窗累计」而不是「连续帧」：
  旧实现要求连续 barge_in_ms 帧全部判为语音。真实人声有大量音素间隙，
  实测 60s 真实录音（models/vad_real_speech_16k.wav）里最长的连续语音段只有
  576ms < 700ms，即**自然说话永远不会触发打断**（离线门禁 15/15 次全部未触发）。
  改成滑窗后，同一段录音中有 95 个满足条件的窗口；短停顿不再清零计数。
"""
from __future__ import annotations

import collections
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
    segment_rms_dbfs: float | None = None
    rejected: str | None = None      # 被丢弃的原因（时长/能量门限）


def segment_rms_dbfs(pcm: bytes) -> float:
    """16-bit mono PCM 的整段 RMS，单位 dBFS（0 dBFS = 满量程 32768）。"""
    usable = len(pcm) // 2 * 2
    if usable == 0:
        return -120.0
    samples = np.frombuffer(pcm[:usable], dtype="<i2").astype(np.float64)
    rms = float(np.sqrt((samples * samples).mean()))
    if rms <= 0:
        return -120.0
    return float(20.0 * np.log10(rms / 32768.0))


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
        # 滑窗长度：至少 1 帧；barge_window_ms < barge_in_ms 时窗口装不下判定所需语音，
        # 这里按「窗口不小于 barge_in_ms」兜底，避免配置写反后永远无法打断。
        window_ms = max(int(self.cfg.barge_window_ms), int(self.cfg.barge_in_ms))
        self._barge_window_frames = max(1, int(round(window_ms / FRAME_MS)))
        self.reset()

    def reset(self) -> None:
        self.vad.reset()
        self._in_speech = False
        self._buffer = bytearray()
        self._silence_ms = 0
        self._speech_ms = 0
        self._barge_triggered = False
        # 最近窗口内每一帧是否为语音（定长 deque，自动丢弃最旧帧）
        self._barge_window: collections.deque[bool] = collections.deque(
            maxlen=self._barge_window_frames)
        self._barge_window_speech_ms = 0
        # 累计计数用于可观测性（服务端日志/测试），reset() 不清零
        self.accepted_segments = getattr(self, "accepted_segments", 0)
        self.rejected_segments = getattr(self, "rejected_segments", 0)

    def _push_barge_window(self, is_speech: bool) -> None:
        if len(self._barge_window) == self._barge_window.maxlen:
            if self._barge_window[0]:
                self._barge_window_speech_ms -= FRAME_MS
        self._barge_window.append(is_speech)
        if is_speech:
            self._barge_window_speech_ms += FRAME_MS

    def process_frame(self, pcm: bytes, *, ai_playing: bool = False) -> VADResult:
        probability = self.vad.process_frame(pcm)
        is_speech = probability >= self.cfg.threshold
        result = VADResult(probability=probability, is_speech=is_speech)

        # barge-in：播放期间「最近窗口内累计说话 >= barge_in_ms」即视为打断意图，
        # 只触发一次，直到 ai_playing 变回 False 才重新布防。
        #
        # 窗口**始终**累计（不只在 ai_playing 时），因为 AI 播报存在句间间隙：
        # 一句播完到下一句音频到达之间 ai_playing 会短暂变 False，旧实现此时清零，
        # 用户在这段时间说的前缀被丢掉，等到下一句开播时又从 0 累计 —— 实测
        # 间隙约 0.9s，用户持续说话也永远凑不满 700ms。
        self._push_barge_window(is_speech)
        if ai_playing:
            if (self._barge_window_speech_ms >= self.cfg.barge_in_ms
                    and not self._barge_triggered):
                self._barge_triggered = True
                result.barge_in = True
        else:
            # 不在这里清空窗口：让语音帧按 barge_window_ms 自然滑出即可。
            # 新的一轮开始（端点触发 reset()）时会清空，用户自己那句话不会残留
            # 到 AI 开口时误触发打断。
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
                speech_ms = self._speech_ms      # reset() 会清零，必须先保存
                self.reset()
                self._accept(segment, speech_ms, result)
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
                self._accept(segment, speech_ms, result)
        return result

    def _accept(self, segment: bytes, speech_ms: int, result: VADResult) -> None:
        """双门限：有效时长（真实语音帧累计）与整段能量。

        两个门限都是在「送云端 ASR 之前」执行的纯本地判断：
        - 时长：speech_ms 只累计判为语音的帧，换气/静音不计入；
        - 能量：整段 RMS 太低说明麦克风没收到有效人声（实测 -47.6 dBFS 的轻声
          仍会被 Silero 判成语音），丢一次就省一次付费调用，也避免把「听不清」
          变成云端返回空文本。
        被丢弃的片段会写入 result.rejected，服务端照常打日志，不静默吞掉。
        """
        if not segment:
            return
        if speech_ms < self.cfg.min_speech_ms:
            self.rejected_segments += 1
            result.rejected = f"duration {speech_ms}ms < {self.cfg.min_speech_ms}ms"
            return
        rms = segment_rms_dbfs(segment)
        result.segment_rms_dbfs = round(rms, 1)
        if rms < self.cfg.min_rms_dbfs:
            self.rejected_segments += 1
            result.rejected = f"energy {rms:.1f}dBFS < {self.cfg.min_rms_dbfs}dBFS"
            return
        self.accepted_segments += 1
        result.segment = segment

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
