"""真实麦克风采集：录一段环境音 / 语音到 16 kHz mono wav。

用途：为 VAD 误触发、降噪 SNR、ASR CER 提供**真实麦克风**样本，
不依赖任何合成噪声，也不替换任何模型。

用法：
  python ai_iteration/scripts/mic_record.py --out <wav> --seconds 600 --label ambient
"""
from __future__ import annotations

import argparse
import json
import time
import wave
from pathlib import Path

import numpy as np

SR = 16000


def record(out: Path, seconds: float, device: str | None, label: str) -> dict:
    import soundcard as sc

    mics = sc.all_microphones()
    if not mics:
        raise SystemExit("没有可用麦克风")
    mic = None
    if device:
        for m in mics:
            if device.lower() in m.name.lower():
                mic = m
                break
    if mic is None:
        mic = mics[0]

    out.parent.mkdir(parents=True, exist_ok=True)
    total = int(SR * seconds)
    chunks: list[np.ndarray] = []
    started = time.time()
    with mic.recorder(samplerate=SR, channels=1) as rec:
        while sum(len(c) for c in chunks) < total:
            need = total - sum(len(c) for c in chunks)
            data = rec.record(numframes=min(need, SR))
            chunks.append(np.asarray(data, dtype=np.float32).reshape(-1))
    x = np.concatenate(chunks)[:total]

    peak = float(np.abs(x).max())
    rms = float(np.sqrt(np.mean(x * x)))
    with wave.open(str(out), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())

    meta = {
        "label": label,
        "device": mic.name,
        "seconds": round(len(x) / SR, 2),
        "peak_dbfs": round(20 * np.log10(peak + 1e-12), 1),
        "rms_dbfs": round(20 * np.log10(rms + 1e-12), 1),
        "recorded_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "wall_s": round(time.time() - started, 1),
    }
    print(json.dumps(meta, ensure_ascii=False, indent=2), flush=True)
    return meta


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--seconds", type=float, default=60.0)
    ap.add_argument("--device", default="")
    ap.add_argument("--label", default="ambient")
    args = ap.parse_args()
    record(Path(args.out), args.seconds, args.device or None, args.label)


if __name__ == "__main__":
    main()
