"""非模型流式音频增强 v3：状态化高通 + 时域去敲击 + 语音感知最小统计噪声估计
+ 维纳增益 + 可选慢速 AGC。

约束
- 不加载任何模型，不调用外部服务，只用 numpy/scipy；
- 输入/输出都是 16 kHz / 16-bit / mono PCM，帧长 512 样本（32 ms）；
- 状态跨帧保存；额外延迟固定为 **2 帧 = 64 ms**。

v1 的两处结构性缺陷（本文件已修复，证据见 ai_iteration/logs/DSP_ROOTCAUSE.md）
1. **重叠相加从未发生**：v1 用 hanning(512) 零填充到 1024 点做 FFT，合成窗
   `win_pad` 又把后 512 点清零，于是 `y[512:]` 恒为 0，`_tail` 是死代码。
   实测输出每帧首尾 8 个样本全为 0 —— 等于给每 32 ms 帧套了一个汉宁窗，
   语音被 31.25 Hz 调幅撕裂。v1 的「SNR 增益 3~6 dB」是在这个失真参考上量的，
   数值不成立。
2. **高通滤波器每帧重启**：`sosfilt(sos, x)` 不带 zi，512 点一段一段重新起振，
   帧边界产生瞬态。v2/v3 用 `zi` 把状态跨帧带过去。

v2 → v3 的关键修正
- **噪声估计必须语音感知**：纯最小统计在「整段干净语音、没有真正噪声帧」时，
  会把窗口内最安静的语音时刻（塞音闭合、词间停顿）当成噪声底，
  实测安静保真度只有 ~17 dB。加语音判别后升到 **65 dB**（近似透明）。
- **噪声 PSD 跨频点平滑**：单频点平滑功率谱方差很大，在 48 块窗口里取最小值会
  系统性偏低；实测空调噪声在 50-300 Hz 段估计值比真实值低 6.3 dB。
  9 个频点（≈140 Hz）滑动平均把方差降下来，最小值偏差随之减小。
- **去敲击改到时域、按「孤立性」判别**：谱域判据（平坦度 + 突增）会在齿音上
  误触发，实测干净语音被误判 17~32 次、保真度从 65 dB 掉到 39 dB；
  时域孤立性判据要求突发的峰值能量**同时**远高于前后邻域，键盘敲击
  （8-22 ms，落在 2 ms 子块里只占 4-11 块）满足，齿音（跨多块）与
  爆破音（后接元音）不满足。
- **AGC 默认关闭**：开启后语句内部逐帧增益调制，噪声场景平均增益 6.14→4.97 dB、
  安静保真度 17.55→12.70 dB，而云端 ASR 本身对电平不敏感。
"""
from __future__ import annotations

import collections
import dataclasses
from dataclasses import dataclass
from typing import Any

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
from scipy.signal import butter, sosfilt

FRAME_SAMPLES = 512
HOP = FRAME_SAMPLES
N_FFT = 1024
SR = 16000
EPS = 1e-12
N_BINS = N_FFT // 2 + 1
FRAME_BUFFER = 4          # 去敲击需要前后各一帧上下文
SUB = 32                  # 去敲击子块长度（2 ms）
SUB_WINDOW = 24           # 背景分位窗口（48 ms）
WARMUP_FRAMES = FRAME_BUFFER  # 前 4 次调用只填充缓冲，输出的是全零占位帧


@dataclass
class EnhancementConfig:
    enabled: bool = True
    highpass_hz: float = 80.0
    # --- 噪声估计（语音感知最小统计）---
    psd_smooth: float = 0.85        # 功率谱时间平滑系数
    min_window_blocks: int = 48     # 最小值窗口 ≈ 1.54 s
    bootstrap_blocks: int = 12      # 启动期：一律当噪声块，让最小值先收敛
    speech_margin_db: float = 6.0   # 块能量高于噪声底这么多才判为语音块（不更新噪声）
    noise_bias: float = 1.8         # 最小值偏差补偿（最小统计系统性低估）
    noise_freq_smooth: int = 9      # 噪声 PSD 跨频点平滑 bin 数
    noise_floor: float = 1e-10      # 噪声 PSD 下限，防止除零放大
    # --- 增益 ---
    wiener_alpha: float = 0.96      # decision-directed 先验 SNR 平滑
    gain_floor: float = 0.06        # 单频点最小增益（约 -24 dB），抑制音乐噪声
    over_subtraction: float = 1.0   # >1 时更激进
    # --- 时域去敲击 ---
    declick_enabled: bool = True
    declick_hot_db: float = 6.0     # 子块能量高于背景这么多才进入候选突发
    declick_isolate_db: float = 11.0  # 突发峰值需同时高于前后邻域这么多
    declick_gain: float = 0.08      # 判为敲击时的时域增益（约 -22 dB）
    # --- AGC（默认关闭，见模块文档）---
    agc_enabled: bool = False
    agc_target_dbfs: float = -22.0
    agc_max_gain_db: float = 12.0
    agc_attack: float = 0.25
    agc_release: float = 0.08


class AudioEnhancer:
    """逐帧状态机：状态化高通 → 时域去敲击 → 1024 点 OLA 维纳谱处理 → 可选 AGC。

    时序：缓冲区保留最近 4 帧 f0..f3。当前可定案的是块 B = concat(f1, f2)，
    去敲击用 f0（之前）与 f3（之后）作为上下文。输出帧 = 上一块后半 + 本块前半，
    对应输入帧 f1，因此固定延迟 2 帧 = 64 ms。
    """

    def __init__(self, cfg: EnhancementConfig | None = None) -> None:
        self.cfg = cfg or EnhancementConfig()
        self._sos = butter(2, self.cfg.highpass_hz, btype="highpass", fs=SR, output="sos")
        # sqrt-Hann：分析×合成 = Hann，50% 重叠移位和恒为 1，无需任何补偿系数
        self._win = np.sqrt(np.hanning(N_FFT))
        self.reset()

    # ------------------------------------------------------------------ 状态
    def reset(self) -> None:
        self._hp_zi = np.zeros((self._sos.shape[0], 2), dtype=np.float64)
        self._frames: collections.deque[np.ndarray] = collections.deque(maxlen=FRAME_BUFFER)
        self._last_pw: np.ndarray | None = None
        self._psd_smooth: np.ndarray | None = None
        self._hist: collections.deque[np.ndarray] = collections.deque(
            maxlen=max(1, int(self.cfg.min_window_blocks)))
        self._noise_psd = np.full(N_BINS, 1e-7, dtype=np.float64)
        self._prev_clean_psd = np.zeros(N_BINS, dtype=np.float64)
        self._agc_gain = 1.0
        self.frames = 0
        self.clicks_suppressed = 0
        self._speech_blocks = 0

    def noise_psd(self) -> np.ndarray:
        """当前噪声 PSD 估计（只读快照，诊断用）。"""
        return self._noise_psd.copy()

    @property
    def latency_samples(self) -> int:
        """固定算法延迟（样本数）。"""
        return 2 * FRAME_SAMPLES

    @property
    def primed(self) -> bool:
        """是否已经输出过第一帧**真实**音频。

        前 ``WARMUP_FRAMES`` 次调用只是在填缓冲，输出的是全零占位帧。
        实时链路必须知道这一点：那几帧不能喂给 VAD——数字静音会让 VAD 的
        自适应噪声底学到 -120 dBFS，能量门在随后 ~4.8 s 内退化成只剩
        -60 dBFS 的绝对下限。调用方应在 primed 之前直接丢弃输入帧。
        """
        if not self.cfg.enabled:
            return True   # 透传模式没有预热期
        return self.frames > WARMUP_FRAMES

    # ------------------------------------------------------------------ 处理
    def process_frame(self, pcm: bytes) -> bytes:
        if len(pcm) != FRAME_SAMPLES * 2:
            raise ValueError(f"需要 {FRAME_SAMPLES * 2} bytes/帧，收到 {len(pcm)}")
        if not self.cfg.enabled:
            return pcm

        x = np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0
        # 状态化高通：zi 跨帧保留，帧边界不再重启
        x, self._hp_zi = sosfilt(self._sos, x, zi=self._hp_zi)
        self._frames.append(x)
        self.frames += 1

        if len(self._frames) < FRAME_BUFFER:
            return b"\x00" * (FRAME_SAMPLES * 2)

        f0, f1, f2, f3 = self._frames
        block = np.concatenate([f1, f2])
        if self.cfg.declick_enabled:
            block = self._declick(block, np.concatenate([f0, f1, f2, f3]))

        spec = np.fft.rfft(block * self._win, n=N_FFT)
        psd = np.abs(spec) ** 2
        self._update_noise(psd)
        gain = self._wiener_gain(psd)

        pw = np.fft.irfft(spec * gain, n=N_FFT) * self._win
        if self._last_pw is None:
            self._last_pw = pw
            return b"\x00" * (FRAME_SAMPLES * 2)
        out = self._last_pw[HOP:] + pw[:HOP]
        self._last_pw = pw
        out = self._apply_agc(out)
        return (np.clip(np.rint(out * 32767.0), -32768, 32767).astype("<i2")).tobytes()

    # ------------------------------------------------------------------ 去敲击
    def _declick(self, block: np.ndarray, context: np.ndarray) -> np.ndarray:
        """在 4 帧上下文里找孤立突发，只改写中间两块（block）。

        判据（两层，缺一不可）
        1. 候选：2 ms 子块能量高于「48 ms 窗口的 30 分位背景」`declick_hot_db`；
        2. 孤立：突发的峰值能量**同时**高于前后各 2 个子块的最大值
           `declick_isolate_db`。齿音跨多块、爆破音后接元音，都过不了这一关。

        只压低被判为敲击的子块，其余样本逐样本保持原值，所以语音波形不受影响。
        """
        cfg = self.cfg
        n_sub = len(context) // SUB
        e = (context[: n_sub * SUB].reshape(n_sub, SUB) ** 2).sum(axis=1)
        if n_sub < SUB_WINDOW:
            return block

        pad = SUB_WINDOW // 2
        ep = np.pad(e, (pad, SUB_WINDOW - 1 - pad), mode="edge")
        bg = np.percentile(sliding_window_view(ep, SUB_WINDOW), 30, axis=1)
        hot = e > bg * (10.0 ** (cfg.declick_hot_db / 10.0))

        iso_ratio = 10.0 ** (cfg.declick_isolate_db / 10.0)
        mask = np.zeros(n_sub, dtype=bool)
        i = 0
        while i < n_sub:
            if not hot[i]:
                i += 1
                continue
            j = i
            while j < n_sub and hot[j]:
                j += 1
            peak = float(e[i:j].max())
            before = float(e[max(0, i - 2) : i].max()) if i > 0 else 0.0
            after = float(e[j : j + 2].max()) if j < n_sub else 0.0
            if peak > before * iso_ratio and peak > after * iso_ratio:
                mask[i:j] = True
                # 两侧各扩一格，覆盖敲击的起振/衰减尾巴
                if i > 0:
                    mask[i - 1] = True
                if j < n_sub:
                    mask[j] = True
            i = j

        if not mask.any():
            return block

        gain = np.ones(n_sub * SUB, dtype=np.float64)
        sample_mask = np.repeat(mask, SUB)
        gain[: len(sample_mask)] = np.where(sample_mask, cfg.declick_gain, 1.0)
        # context = [f0 | f1 | f2 | f3]，block = f1+f2，因此从第 2 帧处开始取
        start = FRAME_SAMPLES
        seg = gain[start : start + len(block)]
        self.clicks_suppressed += int(mask.sum())
        return block * seg

    # ------------------------------------------------------------------ 增益
    def _wiener_gain(self, psd: np.ndarray) -> np.ndarray:
        cfg = self.cfg
        noise = self._noise_psd
        gamma = psd / (noise + EPS)
        xi = (cfg.wiener_alpha * (self._prev_clean_psd / (noise + EPS))
              + (1.0 - cfg.wiener_alpha) * np.maximum(gamma - 1.0, 0.0))
        xi = np.maximum(xi / max(cfg.over_subtraction, EPS), 0.0)
        gain = np.clip(xi / (1.0 + xi), cfg.gain_floor, 1.0)
        self._prev_clean_psd = (gain * gain) * psd
        return gain

    # ------------------------------------------------------------------ 噪声
    def _update_noise(self, psd: np.ndarray) -> None:
        """最小统计噪声估计，只在**非语音块**上更新。

        为什么必须加语音判别：纯最小统计在「整段都是干净语音、没有真正的噪声帧」
        时，会把窗口内最安静的语音时刻（塞音闭合、词间停顿）当成噪声底，
        于是 1.5 s 之后的语音被严重过减。实测安静环境保真度因此只有 ~17 dB；
        加了语音判别后升到 ~65 dB（近似透明）。
        """
        cfg = self.cfg
        a = cfg.psd_smooth
        if self._psd_smooth is None:
            self._psd_smooth = psd.copy()
        else:
            self._psd_smooth = a * self._psd_smooth + (1.0 - a) * psd

        block_energy = float(psd.sum())
        noise_energy = float(self._noise_psd.sum())
        bootstrapping = len(self._hist) < cfg.bootstrap_blocks
        speech_like = (
            not bootstrapping
            and block_energy > noise_energy * (10.0 ** (cfg.speech_margin_db / 10.0))
        )
        if speech_like:
            self._speech_blocks += 1
            return

        self._hist.append(self._smooth_freq(self._psd_smooth))
        if len(self._hist) >= 3:
            stacked = np.stack(self._hist)
            self._noise_psd = np.maximum(stacked.min(axis=0) * cfg.noise_bias, cfg.noise_floor)

    def _smooth_freq(self, psd: np.ndarray) -> np.ndarray:
        """跨频点滑动平均，减小最小统计的偏差。"""
        k = max(1, int(self.cfg.noise_freq_smooth))
        if k <= 1:
            return psd
        kernel = np.ones(k, dtype=np.float64) / k
        padded = np.pad(psd, (k // 2, k - 1 - k // 2), mode="edge")
        return np.convolve(padded, kernel, mode="valid")

    # ------------------------------------------------------------------ AGC
    def _apply_agc(self, out: np.ndarray) -> np.ndarray:
        cfg = self.cfg
        if not cfg.agc_enabled:
            return out
        frame_rms = float(np.sqrt(np.mean(out * out)))
        noise_rms = float(np.sqrt(np.mean(self._noise_psd)) / N_FFT)
        is_speech = frame_rms > max(noise_rms * 2.0, 1e-4)
        if is_speech:
            target = 10.0 ** (cfg.agc_target_dbfs / 20.0)
            max_gain = 10.0 ** (cfg.agc_max_gain_db / 20.0)
            wanted = float(np.clip(target / max(frame_rms, EPS), 1.0, max_gain))
            self._agc_gain = (1.0 - cfg.agc_attack) * self._agc_gain + cfg.agc_attack * wanted
        else:
            self._agc_gain = (1.0 - cfg.agc_release) * self._agc_gain + cfg.agc_release * 1.0
        return out * self._agc_gain


def build_enhancer(cfg: Any | None = None) -> AudioEnhancer:
    """按配置对象构造增强器；配置对象字段名与 ``EnhancementConfig`` 一致即可。

    刻意不 import config：``config.py`` 只依赖标准库，而本模块依赖 numpy/scipy，
    反向依赖会让「只读配置」的模块被拖进科学计算栈。字段名对不上时保留本模块默认值。
    """
    ec = EnhancementConfig()
    if cfg is not None:
        for f in dataclasses.fields(EnhancementConfig):
            if hasattr(cfg, f.name):
                setattr(ec, f.name, getattr(cfg, f.name))
    return AudioEnhancer(ec)
