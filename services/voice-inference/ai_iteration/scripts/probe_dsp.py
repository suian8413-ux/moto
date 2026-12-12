"""只读探针 v4：离线评估降噪器（高通参考对齐 + 参数扫描）。

关键口径
- 增强器固定 1 帧（512 样本 = 32 ms）前视延迟，比较前必须对齐。
- 「安静保真度」的参考是**同样过了一遍高通滤波器的干净语音**：高通是链路里
  有意保留的带限步骤，它的通带相位/群延迟不是增强器引入的失真，必须排除在
  失真度量之外，否则会把一个正常的预处理判成 12 dB 的「严重失真」。
- 噪声场景 SNR 增益 = after - before，after 的参考是「同样增强过的干净语音」。
- 噪声强度与 CER 门禁使用同一套 CONDITIONS（一般噪声 5 dB / 较强噪声 -5 dB）。

用法：
  python ai_iteration/scripts/probe_dsp.py            # 当前默认配置
  python ai_iteration/scripts/probe_dsp.py sweep      # 参数扫描
  python ai_iteration/scripts/probe_dsp.py click      # 瞬态门阈值扫描
"""
from __future__ import annotations

import math
import sys
import wave
from pathlib import Path

import numpy as np
from scipy.signal import butter, sosfilt

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
SPEECH_DIR = FIX / "speech"
NOISE_DIR = FIX / "noise"
SR = 16000
DELAY = 1024  # 增强器固定前视 2 帧（重叠相加 1 帧 + 孤立瞬态判别 1 帧）

CONDITIONS: dict[str, float | None] = {
    "fan": 5.0,
    "keyboard": 5.0,
    "ac": 5.0,
    "mixed": -5.0,
}


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x * x))) if len(x) else 0.0


def snr_db(ref: np.ndarray, test: np.ndarray) -> float:
    a = float(np.dot(ref, test) / (np.dot(ref, ref) + 1e-12))
    residual = test - a * ref
    return float(10 * math.log10((rms(a * ref) ** 2 + 1e-12) / (rms(residual) ** 2 + 1e-12)))


def fidelity_db(ref: np.ndarray, test: np.ndarray, max_shift: int = 96) -> float:
    best = -120.0
    n = min(len(ref), len(test))
    ref, test = ref[:n], test[:n]
    for shift in range(-max_shift, max_shift + 1, 4):
        if shift >= 0:
            r, t = ref[: n - shift], test[shift:]
        else:
            r, t = ref[-shift:], test[: n + shift]
        if len(r) < SR // 2:
            continue
        best = max(best, snr_db(r, t))
    return best


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def enhance(x: np.ndarray, enh) -> np.ndarray:
    out = []
    for i in range(0, len(x), 512):
        frame = np.zeros(512, dtype=np.float64)
        frame[: min(512, len(x) - i)] = x[i : i + 512]
        out.append(np.frombuffer(enh.process_frame(pcm16(frame)), dtype="<i2").astype(np.float64) / 32768.0)
    return np.concatenate(out)[: len(x)]


def hp_reference(x: np.ndarray, cutoff: float) -> np.ndarray:
    """把参考信号过一遍同样的高通，使保真度只反映增强链路的失真。"""
    sos = butter(2, cutoff, btype="highpass", fs=SR, output="sos")
    return sosfilt(sos, x)


def mix(speech: np.ndarray, noise: np.ndarray, target_db: float, start: int, prefix: int = SR // 3):
    seg = noise[start : start + len(speech) + prefix]
    if len(seg) < len(speech) + prefix:
        seg = np.pad(seg, (0, len(speech) + prefix - len(seg)))
    scale = rms(speech) / (10 ** (target_db / 20) * (rms(seg) + 1e-9))
    clean = np.pad(speech, (prefix, 0))
    mixed = np.concatenate([seg[:prefix] * scale, speech + seg[prefix:] * scale])
    return mixed, clean


def evaluate(cfg=None, n: int = 10, verbose: bool = True, conditions=None) -> dict:
    from audio.enhance import AudioEnhancer, EnhancementConfig

    cfg = cfg or EnhancementConfig()
    conditions = conditions or CONDITIONS
    rows = []
    for cond, db in conditions.items():
        noise = read_wav_float(NOISE_DIR / f"{cond}.wav")
        gains, befores, afters = [], [], []
        for k in range(n):
            item = sorted(SPEECH_DIR.glob("*.wav"))[k]
            speech = read_wav_float(item)
            start = int(np.random.default_rng(100 + k).integers(0, max(1, len(noise) - len(speech) - SR)))
            noisy, clean = mix(speech, noise, db, start)

            y_noisy = enhance(noisy, AudioEnhancer(cfg))
            y_clean = enhance(clean, AudioEnhancer(cfg))

            before = snr_db(clean, noisy)
            after = snr_db(y_clean[DELAY:], y_noisy[DELAY:])
            befores.append(before)
            afters.append(after)
            gains.append(after - before)
        rows.append({
            "cond": cond,
            "before": round(float(np.mean(befores)), 2),
            "after": round(float(np.mean(afters)), 2),
            "gain": round(float(np.mean(gains)), 2),
            "gain_min": round(float(np.min(gains)), 2),
        })

    fid, clicks = [], 0
    for k in range(n):
        speech = read_wav_float(sorted(SPEECH_DIR.glob("*.wav"))[k])
        clip = np.pad(speech, (SR // 3, 0))
        e = AudioEnhancer(cfg)
        y = enhance(clip, e)
        clicks += e.clicks_suppressed
        ref = hp_reference(clip, cfg.highpass_hz)
        fid.append(fidelity_db(ref[:-DELAY], y[DELAY:]))
    result = {
        "rows": rows,
        "quiet_fidelity_db": round(float(np.mean(fid)), 2),
        "quiet_fidelity_min_db": round(float(np.min(fid)), 2),
        "mean_gain_db": round(float(np.mean([r["gain"] for r in rows])), 2),
        "clean_speech_clicks": clicks,
    }
    if verbose:
        print(f"{'cond':10} {'before':>8} {'after':>8} {'gain':>8} {'min':>8}")
        for r in rows:
            print(f"{r['cond']:10} {r['before']:8.2f} {r['after']:8.2f} {r['gain']:8.2f} {r['gain_min']:8.2f}")
        print(f"噪声场景平均增益 {result['mean_gain_db']} dB")
        print(f"安静环境保真度 {result['quiet_fidelity_db']} dB "
              f"(最差 {result['quiet_fidelity_min_db']} dB)，干净语音误判瞬态 {clicks} 次")
    return result


def sweep() -> None:
    from audio.enhance import EnhancementConfig

    grid = [
        ("默认(AGC开)", {}),
        ("AGC关", {"agc_enabled": False}),
        ("AGC关+bias2.6", {"agc_enabled": False, "noise_bias": 2.6}),
        ("AGC关+over1.6", {"agc_enabled": False, "over_subtraction": 1.6}),
        ("AGC关+bias2.6+over1.6", {"agc_enabled": False, "noise_bias": 2.6, "over_subtraction": 1.6}),
        ("AGC关+bias2.6+over2.4", {"agc_enabled": False, "noise_bias": 2.6, "over_subtraction": 2.4}),
        ("AGC关+HP50", {"agc_enabled": False, "highpass_hz": 50.0}),
        ("AGC关+HP50+bias2.6", {"agc_enabled": False, "highpass_hz": 50.0, "noise_bias": 2.6}),
        ("AGC关+noclick", {"agc_enabled": False, "click_enabled": False}),
    ]
    print(f"{'name':26} {'fan':>7} {'kbd':>7} {'ac':>7} {'mixed':>7} {'mean':>7} {'quietFid':>9} {'minFid':>8} {'clicks':>7}")
    for name, kw in grid:
        r = evaluate(EnhancementConfig(**kw), n=6, verbose=False)
        g = {row["cond"]: row["gain"] for row in r["rows"]}
        print(f"{name:26} {g['fan']:7.2f} {g['keyboard']:7.2f} {g['ac']:7.2f} {g['mixed']:7.2f} "
              f"{r['mean_gain_db']:7.2f} {r['quiet_fidelity_db']:9.2f} {r['quiet_fidelity_min_db']:8.2f} "
              f"{r['clean_speech_clicks']:7d}")


def sweep_click() -> None:
    from audio.enhance import EnhancementConfig

    grid = [
        ("关", {"click_enabled": False}),
        ("flat.22/spike9 (当前)", {"click_flatness": 0.22, "click_spike_db": 9.0}),
        ("flat.35/spike12", {"click_flatness": 0.35, "click_spike_db": 12.0}),
        ("flat.50/spike15", {"click_flatness": 0.50, "click_spike_db": 15.0}),
        ("flat.65/spike18", {"click_flatness": 0.65, "click_spike_db": 18.0}),
    ]
    print(f"{'name':24} {'fan':>7} {'kbd':>7} {'ac':>7} {'mixed':>7} {'mean':>7} {'quietFid':>9} {'minFid':>8} {'clicks':>7}")
    for name, kw in grid:
        base = {"agc_enabled": False}
        base.update(kw)
        r = evaluate(EnhancementConfig(**base), n=6, verbose=False)
        g = {row["cond"]: row["gain"] for row in r["rows"]}
        print(f"{name:24} {g['fan']:7.2f} {g['keyboard']:7.2f} {g['ac']:7.2f} {g['mixed']:7.2f} "
              f"{r['mean_gain_db']:7.2f} {r['quiet_fidelity_db']:9.2f} {r['quiet_fidelity_min_db']:8.2f} "
              f"{r['clean_speech_clicks']:7d}")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "eval"
    if cmd == "sweep":
        sweep()
    elif cmd == "click":
        sweep_click()
    else:
        evaluate()
