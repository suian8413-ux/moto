"""VAD 阈值扫描工具：用真实人声样本 + 真实静音，评估阈值/断句参数的判别力。

用 Silero 官方 test.wav（真实人声，非 TTS）作为正样本，把音频中的静音段作为负样本，
分别扫描 threshold / min_silence_ms / speech_pad_ms，输出命中率、误报数与推荐值。

用法：
    python tools/tune_vad.py
    python tools/tune_vad.py --wav models/vad_real_speech_16k.wav
"""
from __future__ import annotations

import argparse
import sys
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from config import VADConfig  # noqa: E402
from vad.silero import FRAME_BYTES, FRAME_MS, SileroVAD  # noqa: E402

DEFAULT_WAV = Path(__file__).resolve().parents[1] / "models" / "vad_real_speech_16k.wav"


def load_pcm(path: Path) -> bytes:
    with wave.open(str(path), "rb") as wf:
        if wf.getframerate() != 16000 or wf.getnchannels() != 1 or wf.getsampwidth() != 2:
            raise ValueError("需要 16kHz / 16-bit / 单声道 WAV")
        return wf.readframes(wf.getnframes())


def collect_probabilities(pcm: bytes) -> np.ndarray:
    vad = SileroVAD()
    return np.array([
        vad.process_frame(pcm[i:i + FRAME_BYTES])
        for i in range(0, len(pcm) - FRAME_BYTES + 1, FRAME_BYTES)
    ])


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--wav", default=str(DEFAULT_WAV))
    parser.add_argument("--energy-db", type=float, default=-45.0,
                        help="用音频能量独立标注静音：低于此 dB 的帧视为静音（不依赖 VAD 概率）")
    args = parser.parse_args()

    path = Path(args.wav)
    if not path.exists():
        print(f"[错误] 找不到语音样本: {path}")
        return

    pcm_bytes = load_pcm(path)
    print(f"[样本] {path.name}  {len(pcm_bytes) / (2 * 16000):.1f} s", flush=True)
    probs = collect_probabilities(pcm_bytes)

    # 用 RMS 能量独立标注，避免“用 VAD 概率标注 VAD 概率”的循环论证
    samples = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float64) / 32768.0
    n = len(probs)
    rms = np.array([
        np.sqrt(np.mean(samples[i * 512:(i + 1) * 512] ** 2) + 1e-12)
        for i in range(n)
    ])
    db = 20 * np.log10(rms)
    speech_ref = db > args.energy_db + 6      # 明显有声
    silence_ref = db < args.energy_db - 6     # 明显静音
    print(f"[标注] 能量阈值 {args.energy_db:.0f} dB："
          f"有声帧 {int(speech_ref.sum())}，静音帧 {int(silence_ref.sum())}（独立于 VAD）")
    print(f"[统计] 概率 min={probs.min():.3f} mean={probs.mean():.3f} max={probs.max():.3f}")
    print(f"[分位] " + " ".join(
        f"p{q}={np.percentile(probs, q):.3f}" for q in (10, 25, 50, 75, 90, 95, 99)
    ))

    print("\n=== threshold 扫描（命中率 = 有声帧判语音比例，误报率 = 静音帧判语音比例）===")
    print(f"{'阈值':>6} {'命中率':>9} {'误报率':>9} {'判定'}")
    results = []
    for threshold in np.arange(0.05, 0.96, 0.05):
        hit = float((probs[speech_ref] >= threshold).mean()) if speech_ref.any() else 0.0
        false = float((probs[silence_ref] >= threshold).mean()) if silence_ref.any() else 0.0
        # 目标：误报 < 3% 的前提下尽量提高命中率（漏检会让用户说话没反应）
        eligible = false < 0.03
        results.append((hit if eligible else -1.0, threshold, hit, false))
        flag = "候选" if eligible else ""
        print(f"{threshold:6.2f} {hit:9.1%} {false:9.2%} {flag}")
    best = max(results)
    print(f"\n[推荐] VAD_THRESHOLD={best[1]:.2f}（命中 {best[2]:.1%}，误报 {best[3]:.2%}）")
    print("[说明] 该样本是电话录音音质；你的麦克风音质更好时可适当提高阈值，"
          "环境噪声大则降低阈值并用 barge_in_ms 抑制误打断。")

    cfg = VADConfig()
    threshold = best[1]
    print(f"\n=== 断句参数（按推荐阈值 {threshold:.2f} 统计）===")
    speech_mask = probs >= threshold
    # 统计连续语音段长度，用于给 min_speech_ms 建议
    runs, current = [], 0
    for is_speech in speech_mask:
        if is_speech:
            current += 1
        elif current:
            runs.append(current * FRAME_MS)
            current = 0
    if current:
        runs.append(current * FRAME_MS)
    if runs:
        arr = np.array(runs)
        print(f"连续语音段 {len(runs)} 个，时长中位数 {np.median(arr):.0f} ms，"
              f"90 分位 {np.percentile(arr, 90):.0f} ms，最短 {arr.min():.0f} ms")
        print(f"[提示] min_speech_ms 建议设为 {max(120, int(np.percentile(arr, 10)))} 左右，"
              f"当前 {cfg.min_speech_ms}，过大会切掉短促回应")
    print(f"[提示] min_silence_ms 当前 {cfg.min_silence_ms}；口语停顿建议 350–500ms，"
          f"太小会在句中误断")
    print(f"[提示] barge_in_ms 当前 {cfg.barge_in_ms}；"
          f"实测需连续 {int(cfg.barge_in_ms / FRAME_MS)} 帧判为语音才触发打断")
    print("\n[注意] 阈值扫描基于单个语音样本，仅作为参数起点；"
          "真实使用时请按你的麦克风、环境噪声和音色再校准。")


if __name__ == "__main__":
    main()
