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
    segment_lead_frames: int = 0     # 片段在「首个过阈值帧」之前回溯了多少帧
    segment_start_frame: int | None = None  # 片段第一个样本所在的**绝对帧序号**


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


def frame_dbfs(pcm: bytes) -> float:
    """单帧 RMS（dBFS）。全静音返回 -120。"""
    return segment_rms_dbfs(pcm)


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
        self._preroll_frames = max(0, int(round(int(self.cfg.pre_roll_ms) / FRAME_MS)))
        self.reset()

    def reset(self) -> None:
        """重置本轮状态。

        **不重置 Silero 的 ONNX 状态**：实测 `SileroVAD.reset()` 把 LSTM 状态清零
        之后，前 ~40 帧（1.3 s）即使喂纯风扇噪声也会输出 0.83~0.97 的语音概率
        （启动瞬态）。旧实现每切出一段就 reset 一次，等于每句话开头都重新进入
        这个瞬态，是误触发的主要来源之一。模型状态属于流式环境状态，只在
        `hard_reset()` 里才清。
        """
        self._in_speech = False
        self._buffer = bytearray()
        self._silence_ms = 0
        self._speech_ms = 0
        self._prob_hold_ms = 0
        self._strong_run = 0
        self._segment_lead = 0
        self._barge_triggered = False
        # 语音起始回溯窗：(帧字节, 帧电平 dBFS)，用于补回 Silero 漏掉的起始段
        self._preroll: collections.deque[tuple[bytes, float]] = collections.deque(
            maxlen=self._preroll_frames)
        # 最近窗口内每一帧是否为语音（定长 deque，自动丢弃最旧帧）
        self._barge_window: collections.deque[bool] = collections.deque(
            maxlen=self._barge_window_frames)
        self._barge_window_speech_ms = 0
        # 自适应噪声底：环境属性，不属于单轮状态，reset() 不清零。
        self._noise_floor_dbfs = getattr(self, "_noise_floor_dbfs", -60.0)
        self._noise_floor_ready = getattr(self, "_noise_floor_ready", False)
        self._floor_hist: collections.deque[float] = getattr(
            self, "_floor_hist", collections.deque(maxlen=48))
        self._floor_stale = getattr(self, "_floor_stale", 0)
        self._prob_hist: collections.deque[float] = getattr(
            self, "_prob_hist", collections.deque(maxlen=3))
        # 累计计数用于可观测性（服务端日志/测试），reset() 不清零
        self.accepted_segments = getattr(self, "accepted_segments", 0)
        self.rejected_segments = getattr(self, "rejected_segments", 0)
        self.energy_gated_frames = getattr(self, "energy_gated_frames", 0)
        # 流式帧计数器：绝对帧序号，reset() 不清零（它描述的是音频流位置，
        # 不是单轮状态）。评测要靠它把片段对齐回原始音频。
        self.frame_index = getattr(self, "frame_index", 0)
        self._segment_start_frame = getattr(self, "_segment_start_frame", 0)

    def hard_reset(self) -> None:
        """连同 Silero 模型状态一起清零（仅用于显式重新初始化）。"""
        self.vad.reset()
        self._prob_hist.clear()
        self.reset()

    def _push_barge_window(self, is_speech: bool) -> None:
        if len(self._barge_window) == self._barge_window.maxlen:
            if self._barge_window[0]:
                self._barge_window_speech_ms -= FRAME_MS
        self._barge_window.append(is_speech)
        if is_speech:
            self._barge_window_speech_ms += FRAME_MS

    def process_frame(self, pcm: bytes, *, ai_playing: bool = False) -> VADResult:
        frame_index = self.frame_index
        self.frame_index += 1
        probability = self.vad.process_frame(pcm)
        is_speech = probability >= self.cfg.threshold
        result = VADResult(probability=probability, is_speech=is_speech)

        # 自适应噪声底 + 能量门（config.VADConfig.noise_gate_margin_db）。
        #
        # 噪声底**只在「Silero 判静音 且 当前不在语句内」的帧上更新**，取最近
        # ~1.5 s 静音帧电平的低分位。
        #
        # 为什么不能简单指数平滑：实测在 5 dB SNR 的风扇噪声下，Silero 只把
        # 35~56% 的语音帧判成语音，剩下那些「其实是语音」的帧会被当成静音去更新
        # 噪声底，噪声底在 3 秒内从 -75 dBFS 一路爬到 -26 dBFS（等于语音电平），
        # 于是回溯门限与能量门全部失效，语句中段被整段丢掉。
        level = frame_dbfs(pcm)
        if not is_speech and not self._in_speech:
            if not self._noise_floor_ready:
                # 冷启动：无条件学够 8 帧，否则「必须低于噪声底+12dB」的守卫会
                # 把初始默认 -60 dBFS 之外的帧全部拒之门外，噪声底永远学不出来。
                self._floor_hist.append(level)
                if len(self._floor_hist) >= 8:
                    self._noise_floor_dbfs = float(
                        np.percentile(self._floor_hist, self.cfg.noise_floor_percentile))
                    self._noise_floor_ready = True
            elif level <= self._noise_floor_dbfs + 12.0:
                self._floor_hist.append(level)
                self._floor_stale = 0
                self._noise_floor_dbfs = float(
                    np.percentile(self._floor_hist, self.cfg.noise_floor_percentile))
            else:
                # 环境可能变吵了：长时间学不到合格静音帧就重新学，避免噪声底
                # 永久停留在过低的旧值上（那会让能量门对一切误触发）。
                self._floor_stale += 1
                if self._floor_stale > 150:
                    self._floor_hist.clear()
                    self._noise_floor_ready = False
                    self._floor_stale = 0
        energy_speech = (
            self._noise_floor_ready
            and level >= self._noise_floor_dbfs + self.cfg.noise_gate_margin_db
            # 绝对下限：数字静音/极低底噪下噪声底会学到 -120 dBFS，
            # 此时任何数值噪声都「高于噪声底 8 dB」，滞回保持会永不结束，
            # 整段语音就发不出去（实测 s26 因此零输出）。低于 -60 dBFS 的帧
            # 无论如何都不算有声——这个电平本来也过不了片段能量门。
            and level >= self.cfg.energy_gate_min_dbfs
        )
        if energy_speech and not is_speech:
            self.energy_gated_frames += 1
        if self._preroll_frames:
            self._preroll.append((pcm, level))

        # 滞回（双门限）：进入语句用 threshold，**保持在语句内**用更低的
        # threshold_off 或能量门。实测噪声下 Silero 概率在 0.10~0.37 之间反复
        # 抖动，单门限会把一句话从中间切开，两段之间的语音被整段丢掉
        # （30 句噪声条件平均丢 21% 干净语音能量）。
        # 用**当前帧**概率而不是滑动平均：平均会把句末的静音多拖 2 帧，
        # 端点延迟因此多出 64 ms。
        self._prob_hist.append(probability)
        is_hold = probability >= self.cfg.threshold_off or energy_speech
        # 连续过阈值的帧数：单帧毛刺不算「明确语音」。
        # 实测降噪链路的尾部噪声里，Silero 会偶发 prob≥0.3 的孤立帧
        # （电平只有 -55 dBFS），如果只要过阈值就重置保持计数，
        # prob_hold_max_ms 这个上限形同虚设，端点延迟被拖到 860 ms。
        # 要求连续 strong_frames 帧过阈值才能重置，噪声毛刺（1~2 帧）不再
        # 打断计数，而安静语音句内停顿后的真实语音仍能及时重置。
        if is_speech:
            self._strong_run += 1
        else:
            self._strong_run = 0
        strong_speech = self._strong_run >= self.cfg.strong_frames
        # 只统计「纯概率保持」：能量门撑着的帧不算。早期把 energy_speech 也计入
        # 保持时长，安静条件立刻从 0 漏 0 截退化成 1 漏 10 截（安静语音的句内
        # 停顿靠能量门撑着，一旦计入就会被上限强制收尾）。
        if is_hold and not strong_speech and not energy_speech:
            self._prob_hold_ms += FRAME_MS
        else:
            self._prob_hold_ms = 0

        # barge-in：播放期间「最近窗口内累计说话 >= barge_in_ms」即视为打断意图，
        # 只触发一次，直到 ai_playing 变回 False 才重新布防。
        #
        # 窗口**始终**累计（不只在 ai_playing 时），因为 AI 播报存在句间间隙：
        # 一句播完到下一句音频到达之间 ai_playing 会短暂变 False，旧实现此时清零，
        # 用户在这段时间说的前缀被丢掉，等到下一句开播时又从 0 累计 —— 实测
        # 间隙约 0.9s，用户持续说话也永远凑不满 700ms。
        #
        # 打断用「Silero 或 能量门」的并集：实测 Silero 在语音起始处要 7 帧（224ms）
        # 才把概率拉过 0.3，且整段只有 35~56% 的帧过阈值，纯 Silero 累计到
        # barge_in_ms 要 640~1024ms，远超 500ms 预算。能量门在语音起始第一帧就
        # 成立；键盘敲击这类瞬态只占 1~2 帧，凑不满 barge_in_ms，不会误打断。
        barge_speech = is_speech or energy_speech
        self._push_barge_window(barge_speech)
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

        # 语音**起始**必须同时满足 Silero 与能量门（噪声底已知时）。
        # 原因：Silero 在风扇/工频哼声上会给出 0.35~0.97 的概率（实测 -40 dBFS
        # 风扇噪声 46.6% 的帧过 0.3 阈值），单靠概率必然误触发；噪声帧的能量
        # 就在噪声底附近，过不了 energy_speech 这一关。
        need_energy = self.cfg.start_energy_gate and self._noise_floor_ready
        speech_start = is_speech and (not need_energy or energy_speech)

        # 端点检测
        if speech_start:
            if not self._in_speech:
                self._in_speech = True
                # 语音起始回溯（pre-roll）：Silero 在语音起始处要 7~13 帧（224~416ms）
                # 才把概率拉过阈值，旧实现从「第一帧过阈值」才开始攒缓冲，等于把
                # 每个字的开头 200~400ms 直接丢掉（实测 30 句平均丢 17% 语音样本）。
                # 这里把缓冲区回溯到「能量首次高于噪声底」的那一帧，再往前留 2 帧
                # 余量；纯静音的前导帧不进缓冲，避免给 ASR 白塞噪声。
                payload, lead = self._preroll_payload()
                self._buffer = bytearray(payload)
                self._segment_lead = lead
                # 片段第一个样本所在的绝对帧序号 = 本帧序号 - 回溯帧数。
                # 评测必须用它对齐回原始音频：segment_lead_frames 是相对
                # 「语音真正起始帧」的回溯量，而首个过阈值帧可能早于或晚于
                # 起始帧（能量门），拿过阈值帧去减会整体错位。
                self._segment_start_frame = max(0, frame_index - lead)
            else:
                self._buffer.extend(pcm)
            self._silence_ms = 0
            self._speech_ms += FRAME_MS
            # 最长语音上限（P1-4）：连续语音超过 max_speech_ms 强制切段，
            # 防止用户长独白超出云端 ASR 的 60s/3MB 限制
            if self._speech_ms >= self.cfg.max_speech_ms:
                segment = bytes(self._buffer)
                speech_ms = self._speech_ms      # reset() 会清零，必须先保存
                lead = self._segment_lead
                self.reset()
                self._accept(segment, speech_ms, result, lead)
        elif self._in_speech:
            self._buffer.extend(pcm)
            if is_hold:
                # 滞回保持：概率/能量还在，就不算静音，不累加 speech_ms
                self._silence_ms = 0
            else:
                self._silence_ms += FRAME_MS
            # 端点硬上限：纯概率滞回保持连续超过 prob_hold_max_ms 就无条件收尾。
            # 早期版本用「距上一帧明确语音超过 N ms」，实测在安静条件下会把
            # 6/30 条语音的句尾切掉（截断率从 0 变成 20%），因为安静语音的
            # 尾音概率本来就低。改成只约束「靠概率硬撑」的那部分，安静条件
            # 不受影响，噪声条件的端点延迟仍被钉在门禁之内。
            if (self._silence_ms >= self.cfg.min_silence_ms
                    or self._prob_hold_ms >= self.cfg.prob_hold_max_ms):
                speech_ms = self._speech_ms
                silence_frames = self._silence_ms // FRAME_MS
                speech_frames = max(0, len(self._buffer) // FRAME_BYTES - silence_frames)
                pad_frames = min(self.cfg.speech_pad_ms // FRAME_MS, silence_frames)
                end_bytes = (speech_frames + pad_frames) * FRAME_BYTES
                segment = bytes(self._buffer[:end_bytes])
                lead = self._segment_lead
                self.reset()
                self._accept(segment, speech_ms, result, lead)
        return result

    def _preroll_payload(self) -> tuple[bytes, int]:
        """回溯缓冲：只保留「能量首次高于噪声底」之后的部分（再往前留 2 帧）。

        返回 (字节, 回溯帧数)。回溯帧数 = 片段起点比「首个过阈值帧」早多少帧，
        供外部把片段对齐回原始音频流（评测覆盖率的必需信息）。
        """
        if not self._preroll:
            return b"", 0
        if not self._noise_floor_ready:
            frames = [f for f, _ in self._preroll]
            return b"".join(frames), len(frames) - 1
        gate = self._noise_floor_dbfs + self.cfg.pre_roll_margin_db
        first = None
        for idx, (_, level) in enumerate(self._preroll):
            if level >= gate:
                first = idx
                break
        if first is None:
            # 回溯窗里没有任何「有声」帧：只留最后 2 帧做衔接
            first = max(0, len(self._preroll) - 2)
        start = max(0, first - 2)
        items = list(self._preroll)[start:]
        return b"".join(f for f, _ in items), len(items) - 1

    def _accept(self, segment: bytes, speech_ms: int, result: VADResult,
                lead: int = 0) -> None:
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
        result.segment_lead_frames = lead
        result.segment_start_frame = self._segment_start_frame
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
