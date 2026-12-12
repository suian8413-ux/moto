"""只读探针：离线评估当前降噪器 SNR 增益与 VAD 指标（不联网、不改被测代码）。

用法：
  python ai_iteration/scripts/probe_offline.py snr
  python ai_iteration/scripts/probe_offline.py vad
"""
from __future__ import annotations

import math
import sys
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
SPEECH_DIR = FIX / "speech"
NOISE_DIR = FIX / "noise"
SR = 16000


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x * x))) if len(x) else 0.0


def snr_db(clean: np.ndarray, noisy: np.ndarray) -> float:
    """线性增益对齐后的 SNR：先把 clean 缩放到与 noisy 最匹配，再算残差能量比。

    这样整体增益（AGC/滤波器）不会污染测量，只反映「噪声被压掉多少」。
    """
    a = float(np.dot(clean, noisy) / (np.dot(clean, clean) + 1e-12))
    residual = noisy - a * clean
    return float(10 * math.log10((rms(a * clean) ** 2 + 1e-12) / (rms(residual) ** 2 + 1e-12)))


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def enhance(x: np.ndarray, enh) -> np.ndarray:
    out = []
    for i in range(0, len(x), 512):
        frame = np.zeros(512, dtype=np.float64)
        frame[: min(512, len(x) - i)] = x[i : i + 512]
        out.append(np.frombuffer(enh.process_frame(pcm16(frame)), dtype="<i2").astype(np.float64) / 32768.0)
    return np.concatenate(out)[: len(x)]


def mix(speech: np.ndarray, noise: np.ndarray, target_db: float, start: int, prefix: int = SR // 3):
    seg = noise[start : start + len(speech) + prefix]
    if len(seg) < len(speech) + prefix:
        seg = np.pad(seg, (0, len(speech) + prefix - len(seg)))
    scale = rms(speech) / (10 ** (target_db / 20) * (rms(seg) + 1e-9))
    clean = np.pad(speech, (prefix, 0))
    mixed = np.concatenate([seg[:prefix] * scale, speech + seg[prefix:] * scale])
    return mixed, clean


def probe_snr() -> None:
    from audio.enhance import AudioEnhancer

    rows = []
    for cond, db in (("fan", 10.0), ("keyboard", 10.0), ("ac", 10.0), ("mixed", 0.0)):
        noise = read_wav_float(NOISE_DIR / f"{cond}.wav")
        gains, befores, afters, deg = [], [], [], []
        for k in range(10):
            item = sorted(SPEECH_DIR.glob("*.wav"))[k]
            speech = read_wav_float(item)
            start = int(np.random.default_rng(100 + k).integers(0, max(1, len(noise) - len(speech) - SR)))
            noisy, clean = mix(speech, noise, db, start)

            enh_noisy = AudioEnhancer()
            enh_clean = AudioEnhancer()
            y_noisy = enhance(noisy, enh_noisy)
            y_clean = enhance(clean, enh_clean)

            before = snr_db(clean, noisy)
            after = snr_db(y_clean, y_noisy)
            befores.append(before)
            afters.append(after)
            gains.append(after - before)
            # 安静通路保真度：干净语音经增强后相对原信号的失真（越接近 0 越好）
            deg.append(snr_db(clean, y_clean))
        rows.append({
            "cond": cond, "target_snr_db": db,
            "before_mean": round(float(np.mean(befores)), 2),
            "after_mean": round(float(np.mean(afters)), 2),
            "gain_mean": round(float(np.mean(gains)), 2),
            "gain_min": round(float(np.min(gains)), 2),
            "clean_fidelity_db": round(float(np.mean(deg)), 2),
        })
    print(f"{'cond':10} {'before':>8} {'after':>8} {'gain':>8} {'min':>8} {'cleanFid':>9}")
    for r in rows:
        print(f"{r['cond']:10} {r['before_mean']:8.2f} {r['after_mean']:8.2f} "
              f"{r['gain_mean']:8.2f} {r['gain_min']:8.2f} {r['clean_fidelity_db']:9.2f}")


def probe_vad() -> None:
    from config import VADConfig
    from vad.silero import VoiceActivityDetector

    print("VADConfig 默认值:", {k: v for k, v in vars(VADConfig()).items() if k != "model_path"})

    cfg = VADConfig()
    vad = VoiceActivityDetector(cfg)
    noise = read_wav_float(NOISE_DIR / "mic_ambient_10min.wav")
    false_seg, rejected = 0, 0
    for i in range(len(noise) // 512):
        r = vad.process_frame(pcm16(noise[i * 512 : (i + 1) * 512]), ai_playing=False)
        if r.segment:
            false_seg += 1
        if r.rejected:
            rejected += 1
    print(f"误触发(10min 真实麦克风环境音): {false_seg} 段, 被门限丢弃 {rejected} 段")

    vad.reset()
    missed, trunc, delays = 0, 0, []
    for item in sorted(SPEECH_DIR.glob("*.wav")):
        speech = read_wav_float(item)
        clip = np.concatenate([np.zeros(SR // 2), speech, np.zeros(SR // 2)])
        end_frame = math.ceil((SR // 2 + len(speech)) / 512)
        emitted = None
        for i in range(len(clip) // 512):
            r = vad.process_frame(pcm16(clip[i * 512 : (i + 1) * 512]), ai_playing=False)
            if r.segment:
                emitted = (i, len(r.segment) // 2)
                break
        if emitted is None:
            missed += 1
        else:
            delays.append((emitted[0] - end_frame + 1) * 32.0)
            if emitted[1] < len(speech) - 512:
                trunc += 1
    d = sorted(delays)
    print(f"漏检 {missed}/30, 单段不完整 {trunc}/30, "
          f"端点延迟 P50={np.percentile(d,50):.0f}ms P95={np.percentile(d,95):.0f}ms")

    vad.reset()
    onset = SR // 2 // 512
    bd = []
    for item in sorted(SPEECH_DIR.glob("*.wav"))[:10]:
        speech = read_wav_float(item)
        clip = np.concatenate([np.zeros(SR // 2), speech, np.zeros(SR // 2)])
        fired = None
        for i in range(len(clip) // 512):
            r = vad.process_frame(pcm16(clip[i * 512 : (i + 1) * 512]), ai_playing=True)
            if r.barge_in:
                fired = i
                break
        bd.append(((fired - onset + 1) * 32.0) if fired is not None else 9999.0)
    b = sorted(bd)
    print(f"打断延迟 P50={np.percentile(b,50):.0f}ms P95={np.percentile(b,95):.0f}ms "
          f"未触发={sum(1 for x in bd if x >= 9999)}/10")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "snr"
    if cmd == "snr":
        probe_snr()
    else:
        probe_vad()
