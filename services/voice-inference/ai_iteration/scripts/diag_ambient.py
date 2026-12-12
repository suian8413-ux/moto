"""只读诊断：真实麦克风环境音里的 VAD 触发到底长什么样。"""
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


def dbfs(x: np.ndarray) -> float:
    r = float(np.sqrt(np.mean(x * x))) if len(x) else 0.0
    return 20 * np.log10(r + 1e-12)


def main() -> None:
    from config import VADConfig
    from vad.silero import VoiceActivityDetector

    noise = read_wav_float(FIX / "noise" / "mic_ambient_10min.wav")
    print(f"环境音总长 {len(noise)/SR/60:.1f} min, 整体 RMS {dbfs(noise):.1f} dBFS, "
          f"峰值 {20*np.log10(np.abs(noise).max()+1e-12):.1f} dBFS")

    # 每分钟能量分布
    per_min = [dbfs(noise[i * SR * 60 : (i + 1) * SR * 60]) for i in range(10)]
    print("每分钟 RMS dBFS:", [round(v, 1) for v in per_min])

    # 帧级能量直方
    frames = noise[: len(noise) // 512 * 512].reshape(-1, 512)
    frms = np.array([dbfs(f) for f in frames])
    q = [np.percentile(frms, p) for p in (5, 25, 50, 75, 95, 99, 100)]
    print("帧 RMS 分位: P5=%.1f P25=%.1f P50=%.1f P75=%.1f P95=%.1f P99=%.1f max=%.1f" % tuple(q))

    cfg = VADConfig()
    vad = VoiceActivityDetector(cfg)
    segs = []
    probs = []
    for i in range(len(frames)):
        r = vad.process_frame(pcm16(frames[i]), ai_playing=False)
        probs.append(r.probability)
        if r.segment:
            segs.append((i, len(r.segment) // 2, dbfs(np.frombuffer(r.segment, dtype="<i2").astype(np.float64) / 32768.0)))
        if r.rejected:
            segs.append((i, -1, r.rejected))

    probs = np.array(probs)
    print(f"Silero 概率分位: P50={np.percentile(probs,50):.3f} P90={np.percentile(probs,90):.3f} "
          f"P99={np.percentile(probs,99):.3f} max={probs.max():.3f}")
    print(f"概率>=0.3 的帧占比: {(probs>=0.3).mean()*100:.2f}%")

    accepted = [s for s in segs if s[1] > 0]
    rejected = [s for s in segs if s[1] == -1]
    print(f"接受 {len(accepted)} 段, 丢弃 {len(rejected)} 段")
    if accepted:
        durs = [s[1] / SR for s in accepted]
        levs = [s[2] for s in accepted]
        print(f"接受段时长: mean={np.mean(durs):.2f}s P50={np.percentile(durs,50):.2f}s max={np.max(durs):.2f}s")
        print(f"接受段 RMS: mean={np.mean(levs):.1f} min={np.min(levs):.1f} max={np.max(levs):.1f} dBFS")
        print("前 15 段 (帧号, 时长s, RMS dBFS):")
        for s in accepted[:15]:
            print(f"  t={s[0]*512/SR:7.1f}s  {s[1]/SR:5.2f}s  {s[2]:6.1f}")
    if rejected:
        reasons = {}
        for s in rejected:
            key = s[2].split()[0]
            reasons[key] = reasons.get(key, 0) + 1
        print("丢弃原因分布:", reasons)


if __name__ == "__main__":
    main()
