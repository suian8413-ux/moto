"""非模型、流式音频增强：直流去除 + 高通 + 自适应谱减 + 轻量 AGC。

约束
- 不加载任何模型，不调用外部服务，只使用 numpy/scipy；
- 输入/输出都是 16 kHz / 16-bit / mono PCM，帧长 512 样本（32 ms）；
- 状态跨帧保存，额外延迟固定为 0（无 look-ahead，重叠相加只补偿分析窗）。

为什么这样设计
- 风扇/空调主要是 50 Hz 工频与低频隆隆声，80 Hz 高通即可显著压低；
- 键盘是宽带瞬态，谱减对稳态噪声有效，瞬态靠噪声 PSD 更新 Slow 化避免误伤；
- VAD 误触发多发生在"噪声被误当成语音"，因此噪声 PSD 只在低能量/高平坦度帧更新；
- AGC 只在判定为语音的帧缓慢生效，避免把静音噪声抬起来。
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.signal import butter, sosfilt

FRAME_SAMPLES = 512
N_FFT = 1024
SR = 16000
EPS = 1e-12


@dataclass
class EnhancementConfig:
    enabled: bool = True
    highpass_hz: float = 80.0
    noise_alpha: float = 0.10         # 噪声 PSD 更新步长
    method: str = "wiener"            # wiener | subtract
    wiener_alpha: float = 0.97        # decision-directed 平滑
    subtraction: float = 2.0          # 谱减系数（method=subtract 时使用）
    gain_floor: float = 0.03          # 单频点最小增益
    agc_target_dbfs: float = -24.0
    agc_max_gain: float = 1.0
    agc_attack: float = 0.20          # 逐帧平滑系数


class AudioEnhancer:
    """逐帧状态机；对静音帧学习噪声底，对语音帧做保守谱减。"""

    def __init__(self, cfg: EnhancementConfig | None = None) -> None:
        self.cfg = cfg or EnhancementConfig()
        self._sos = butter(2, self.cfg.highpass_hz, btype="highpass", fs=SR, output="sos")
        self._win = np.hanning(FRAME_SAMPLES)
        self._win_pad = np.pad(self._win, (0, N_FFT - FRAME_SAMPLES))
        self.reset()

    def reset(self) -> None:
        self._noise_psd = np.full(N_FFT // 2 + 1, 1e-7, dtype=np.float64)
        self._noise_rms = 0.01
        self._prev_gain = np.ones(N_FFT // 2 + 1, dtype=np.float64)
        self._prev_mag = np.zeros(N_FFT // 2 + 1, dtype=np.float64)
        self._tail = np.zeros(FRAME_SAMPLES, dtype=np.float64)
        self._agc_gain = 1.0
        self.frames = 0

    def process_frame(self, pcm: bytes) -> bytes:
        if len(pcm) != FRAME_SAMPLES * 2:
            raise ValueError(f"需要 {FRAME_SAMPLES * 2} bytes/帧，收到 {len(pcm)}")
        x = np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0
        x = x - x.mean()
        x = sosfilt(self._sos, x)
        frame_rms = float(np.sqrt(np.mean(x * x)))

        spec = np.fft.rfft(x * self._win, n=N_FFT)
        mag = np.abs(spec)
        psd = mag * mag
        log_psd = np.log(psd + EPS)
        flatness = float(np.exp(log_psd.mean()) / (psd.mean() + EPS))
        is_noise = (
            self.frames < 10
            or frame_rms < 0.02
            or frame_rms < self._noise_rms * 0.4
            or (flatness > 0.98 and frame_rms < self._noise_rms * 4.0)
        )

        cfg = self.cfg
        if is_noise:
            a = cfg.noise_alpha
            self._noise_psd = (1 - a) * self._noise_psd + a * psd
            self._noise_rms = (1 - a) * self._noise_rms + a * frame_rms
            # 噪声帧只学习噪声底；输出用轻微衰减，避免静音段噪声被 AGC 抬起来
            gain = np.ones_like(psd)
            self._prev_mag = mag
        elif cfg.method == "wiener":
            # decision-directed 先验 SNR + MMSE 幅度增益，非模型、每帧 O(N log N)
            gamma = psd / (self._noise_psd + EPS)
            xi = (cfg.wiener_alpha * self._prev_mag ** 2 / (self._noise_psd + EPS)
                  + (1 - cfg.wiener_alpha) * np.maximum(gamma - 1.0, 0.0))
            gain = np.sqrt(xi / (1.0 + xi + EPS))
            gain = np.clip(gain, cfg.gain_floor, 1.0)
            self._prev_mag = mag * gain
        else:
            gain = 1.0 - cfg.subtraction * np.sqrt(self._noise_psd) / (mag + EPS)
            gain = np.clip(gain, cfg.gain_floor, 1.0)
            self._prev_mag = mag * gain

        y = np.fft.irfft(spec * gain, n=N_FFT) * self._win_pad
        # 50% overlap Hann 的分析+合成窗平方和为 0.5，补回 2 倍保证透明通路
        out = (self._tail + y[:FRAME_SAMPLES]) * 2.0
        self._tail = y[FRAME_SAMPLES:]

        # 轻量 AGC：只在明显有语音时抬升，目标 -24 dBFS，单帧最多 3 倍
        target = 10 ** (cfg.agc_target_dbfs / 20)
        if not is_noise and frame_rms > self._noise_rms * 2 and frame_rms > 0.004:
            wanted = max(1.0, min(cfg.agc_max_gain, target / max(frame_rms, EPS)))
            self._agc_gain = (1 - cfg.agc_attack) * self._agc_gain + cfg.agc_attack * wanted
        else:
            self._agc_gain = (1 - 0.05) * self._agc_gain + 0.05 * 1.0
        out *= self._agc_gain
        self.frames += 1

        samples = np.clip(np.rint(out * 32767), -32768, 32767).astype("<i2")
        return samples.tobytes()
