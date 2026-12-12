"""用已有的验证结果重拼无人声环境音素材，**不重新调用 ASR**。

为什么需要重拼
- `build_verified_ambient.py` 第一版把不相邻的干净窗口直接首尾相接；后来改成
  「每段首尾各 20 ms 淡出/淡入到零」。淡到零会在素材里留下 39 处数字静音，
  VAD 的自适应噪声底在这些位置会学到接近 -120 dBFS，随后那段时间能量门
  退化成只剩 -60 dBFS 的绝对下限，误触发与端点延迟都被污染。
- 正确做法是**交叉淡化**：让相邻两段在重叠区平滑过渡，既没有阶跃（阶跃本身
  就是一次「敲击」），也没有数字静音。

输入：`ai_iteration/cache/reports/voice_quality/verified_ambient.json` 的 run_detail
输出：`mic_verified_speechfree.wav`（覆盖）+ `verified_ambient_runs.json`
"""
from __future__ import annotations

import json
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
NOISE_DIR = ROOT / "ai_iteration" / "fixtures" / "voice_quality" / "noise"
REPORT = ROOT / "ai_iteration" / "cache" / "reports" / "voice_quality" / "verified_ambient.json"
SR = 16000
WINDOW_S = 3.0
XFADE_MS = 50


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def main() -> None:
    rep = json.loads(REPORT.read_text(encoding="utf-8"))
    if rep.get("error_windows", 0) > 0:
        raise SystemExit("验证报告里存在 ASR 失败窗口，拒绝据此重建素材")
    runs = rep["run_detail"]
    win = int(SR * WINDOW_S)
    xf = int(SR * XFADE_MS / 1000)

    parts: list[np.ndarray] = []
    for r in runs:
        src = read_wav_float(NOISE_DIR / r["source"])
        a = r["first_window"] * win
        b = (r["first_window"] + r["windows"]) * win
        parts.append(src[a:b])

    out = parts[0].copy()
    for seg in parts[1:]:
        seg = seg.copy()
        if len(out) < xf or len(seg) < xf:
            out = np.concatenate([out, seg])
            continue
        fade_out = np.cos(np.linspace(0, np.pi / 2, xf)) ** 2
        fade_in = np.sin(np.linspace(0, np.pi / 2, xf)) ** 2
        overlap = out[-xf:] * fade_out + seg[:xf] * fade_in
        out = np.concatenate([out[:-xf], overlap, seg[xf:]])

    target = NOISE_DIR / "mic_verified_speechfree.wav"
    with wave.open(str(target), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(out, -1, 1) * 32767).astype("<i2").tobytes())

    meta = {
        "source_report": str(REPORT.relative_to(ROOT)),
        "xfade_ms": XFADE_MS,
        "runs": len(runs),
        "seconds": round(len(out) / SR, 2),
        "minutes": round(len(out) / SR / 60, 2),
        "rms_dbfs": round(20 * np.log10(np.sqrt(np.mean(out ** 2)) + 1e-12), 1),
        "speech_windows": rep.get("speech_windows"),
        "error_windows": rep.get("error_windows"),
    }
    mp = REPORT.parent / "verified_ambient_runs.json"
    mp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(meta, ensure_ascii=False, indent=2))
    print(f"-> {target}")


if __name__ == "__main__":
    main()
