"""Build the deterministic audio fixtures used by the offline gate.

All fixtures are 16 kHz / 16-bit / mono PCM WAV, derived from the repository's
own real-speech recording (`models/vad_real_speech_16k.wav`) so that VAD,
energy and duration behaviour is exercised on genuine human speech rather than
synthetic beeps.

Fixture set
-----------
speech_8s.wav         8 s of the highest-RMS real speech window (VAD must accept)
speech_short_1_2s.wav 1.2 s of real speech (short-utterance / command path)
speech_quiet.wav      speech_8s attenuated to ~-52 dBFS RMS (energy gate must reject)
silence_2s.wav        2 s of digital silence (must reject)
noise_floor.wav       2 s of -58 dBFS pink-ish noise (energy gate must reject)
click_0_12s.wav       120 ms burst (duration gate must reject)

Deterministic: fixed seed, fixed source offsets, no network, no TTS engine.
"""
from __future__ import annotations

import json
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]          # .../voice-inference
OUT = ROOT / "ai_iteration" / "fixtures" / "audio_samples"
SR = 16000
SOURCE = ROOT / "models" / "vad_real_speech_16k.wav"
SEED = 20261210


def read_wav(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as wf:
        if wf.getframerate() != SR or wf.getnchannels() != 1 or wf.getsampwidth() != 2:
            raise SystemExit(f"{path}: expected 16k/mono/16-bit, got "
                             f"{wf.getframerate()}/{wf.getnchannels()}/{wf.getsampwidth()}")
        return np.frombuffer(wf.readframes(wf.getnframes()), dtype="<i2").astype(np.int16)


def write_wav(path: Path, samples: np.ndarray) -> dict:
    data = np.clip(samples, -32768, 32767).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(data.tobytes())
    f = data.astype(np.float64)
    rms = float(np.sqrt((f * f).mean())) if f.size else 0.0
    peak = float(np.abs(f).max()) if f.size else 0.0
    return {
        "file": path.name,
        "duration_s": round(len(data) / SR, 3),
        "samples": int(len(data)),
        "peak": int(peak),
        "rms": round(rms, 1),
        "peak_dbfs": round(20 * np.log10(max(peak, 1) / 32768), 1),
        "rms_dbfs": round(20 * np.log10(max(rms, 1) / 32768), 1),
    }


def best_window(x: np.ndarray, seconds: float) -> np.ndarray:
    """Pick the contiguous window with the highest RMS (most speech-dense)."""
    n = int(SR * seconds)
    if len(x) <= n:
        return x.copy()
    # coarse scan on 250 ms hops, then exact RMS check
    hop = int(SR * 0.25)
    best_i, best_rms = 0, -1.0
    for i in range(0, len(x) - n + 1, hop):
        seg = x[i:i + n].astype(np.float64)
        r = float(np.sqrt((seg * seg).mean()))
        if r > best_rms:
            best_rms, best_i = r, i
    return x[best_i:best_i + n].copy()


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(SEED)
    src = read_wav(SOURCE)

    speech = best_window(src, 8.0)
    meta = [write_wav(OUT / "speech_8s.wav", speech)]

    short = best_window(src, 1.2)
    meta.append(write_wav(OUT / "speech_short_1_2s.wav", short))

    # One complete utterance: 1.2 s speech + 600 ms trailing silence, so the
    # VAD endpointer (min_silence_ms=400) emits exactly one segment.
    utterance = np.concatenate([short, np.zeros(int(SR * 0.6), dtype=np.int16)])
    meta.append(write_wav(OUT / "utterance_1_2s.wav", utterance))
    meta.append(write_wav(OUT / "silence_600ms.wav", np.zeros(int(SR * 0.6), dtype=np.int16)))

    # Barge-in material: 1.5 s and 2.0 s excerpts of the *densest* real speech
    # regions, so that a correct detector can accumulate the configured 700 ms
    # of speech. (The original 960 ms excerpt contained only 608 ms of
    # VAD-positive speech, so no 700 ms rule could ever fire on it — that was a
    # fixture defect, recorded as GATE DEFECT #1.)
    meta.append(write_wav(OUT / "barge_speech_960ms.wav", short[: int(SR * 0.96)]))
    meta.append(write_wav(OUT / "barge_speech_1_5s.wav", src[int(SR * 52.64): int(SR * 54.14)]))
    meta.append(write_wav(OUT / "barge_speech_2s.wav", src[int(SR * 55.232): int(SR * 57.232)]))

    # Quiet speech: keep the waveform, drop the level ~26 dB (rms ~ -52 dBFS).
    # Purpose: prove the energy gate rejects it *without* touching real speech.
    quiet = (speech.astype(np.float64) * 0.05)
    meta.append(write_wav(OUT / "speech_quiet.wav", quiet))

    meta.append(write_wav(OUT / "silence_2s.wav", np.zeros(SR * 2, dtype=np.int16)))

    # -58 dBFS noise floor (集成噪声/风扇声的典型量级)
    noise = rng.normal(0, 1.0, SR * 2)
    noise = noise / max(1e-9, np.abs(noise).max()) * 40.0
    meta.append(write_wav(OUT / "noise_floor.wav", noise))

    click = np.zeros(int(SR * 0.12), dtype=np.int16)
    click[: int(SR * 0.02)] = (rng.normal(0, 1, int(SR * 0.02)) * 6000).astype(np.int16)
    meta.append(write_wav(OUT / "click_0_12s.wav", click))

    summary = {
        "generated_by": "ai_iteration/scripts/build_fixtures.py",
        "source": str(SOURCE.relative_to(ROOT)),
        "seed": SEED,
        "sample_rate": SR,
        "fixtures": meta,
    }
    (OUT / "fixtures.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
