"""只读诊断：判断 mic_ambient_10min.wav 里被 VAD 接受的片段到底是人声还是噪声。

方法（不引入任何新模型）：
- 谐波性：短时自相关峰值（人声有稳定基频，宽带噪声没有）
- 谱平坦度：噪声接近 1，人声远低于 1
- 能量调制深度：人声在 4Hz 附近有 syllabic 调制，稳态噪声没有
对照组：models/vad_real_speech_16k.wav（真实人声）、合成 fan/keyboard/ac 噪声。
"""
from __future__ import annotations

import sys
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
SR = 16000


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def features(x: np.ndarray) -> dict[str, float]:
    """对一段音频算三个判别特征。"""
    x = x - x.mean()
    n = 1024
    frames = x[: len(x) // n * n].reshape(-1, n)
    if len(frames) == 0:
        return {"harmonicity": 0.0, "flatness": 1.0, "voiced_ratio": 0.0}
    win = np.hanning(n)
    # 谱平坦度（300-4000Hz 语音带）
    spec = np.abs(np.fft.rfft(frames * win, axis=1)) ** 2
    freqs = np.fft.rfftfreq(n, 1 / SR)
    band = (freqs >= 300) & (freqs <= 4000)
    psd = spec[:, band] + 1e-12
    flat = np.exp(np.log(psd).mean(axis=1)) / psd.mean(axis=1)
    # 谐波性：80-400Hz 范围内自相关归一化峰值
    ac = np.fft.irfft(spec, axis=1)
    lo = int(SR / 400)
    hi = int(SR / 80)
    peak = ac[:, lo:hi].max(axis=1) / (ac[:, 0] + 1e-12)
    voiced = (peak > 0.45) & (flat < 0.25)
    return {
        "harmonicity": float(np.median(peak)),
        "flatness": float(np.median(flat)),
        "voiced_ratio": float(voiced.mean()),
    }


def summarize(name: str, x: np.ndarray) -> None:
    f = features(x)
    print(f"{name:34} harmonicity={f['harmonicity']:.3f} flatness={f['flatness']:.3f} "
          f"voiced_ratio={f['voiced_ratio']*100:5.1f}%")


def main() -> None:
    print("--- 对照组 ---")
    summarize("真实人声 vad_real_speech_16k", read_wav_float(ROOT / "models" / "vad_real_speech_16k.wav"))
    for i in (1, 5, 10):
        summarize(f"TTS 语料 s{i:02d}", read_wav_float(FIX / "speech" / f"s{i:02d}.wav"))
    for cond in ("fan", "keyboard", "ac"):
        summarize(f"合成噪声 {cond}", read_wav_float(FIX / "noise" / f"{cond}.wav"))

    print("\n--- mic_ambient_10min.wav 逐分钟 ---")
    amb = read_wav_float(FIX / "noise" / "mic_ambient_10min.wav")
    for m in range(10):
        seg = amb[m * SR * 60 : (m + 1) * SR * 60]
        summarize(f"第 {m+1} 分钟", seg)

    print("\n--- 被 VAD 接受的片段（前 20 段）---")
    from config import VADConfig
    from vad.silero import VoiceActivityDetector

    vad = VoiceActivityDetector(VADConfig())
    frames = amb[: len(amb) // 512 * 512].reshape(-1, 512)
    got = 0
    for i in range(len(frames)):
        r = vad.process_frame(pcm16(frames[i]), ai_playing=False)
        if r.segment:
            seg = np.frombuffer(r.segment, dtype="<i2").astype(np.float64) / 32768.0
            f = features(seg)
            rms = 20 * np.log10(np.sqrt(np.mean(seg ** 2)) + 1e-12)
            print(f"  t={i*512/SR:7.1f}s dur={len(seg)/SR:5.2f}s rms={rms:6.1f}dBFS "
                  f"harm={f['harmonicity']:.3f} flat={f['flatness']:.3f} voiced={f['voiced_ratio']*100:5.1f}%")
            got += 1
            if got >= 20:
                break


if __name__ == "__main__":
    main()
