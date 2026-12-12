"""用云端 ASR 独立验证，构造「确定无人声」的真实麦克风环境音测试集。

为什么需要它
- 之前用来测 VAD 误触发的 `mic_ambient_10min.wav`，被接受的片段送 ASR 后返回了
  连贯中文（「他直接跟主持人交流。」），说明那段录音里**有人声**，
  用它算出来的 121 次「误触发」其实是真实语音。
- 这里把真实麦克风录音切成窗，逐窗送 ASR，只保留 ASR 返回空串的窗口，
  再拼成 `mic_verified_speechfree.wav`。判据独立于被测的 VAD/降噪链路。

v2 修正（第一版产出的素材是无效的，务必看下面这段）
- **错误窗口必须 fail-closed**。v1 的判据是
  `if text.strip() and not text.startswith("<ERR")` → 有文本才算语音，
  于是 `<ERR ...>`（调用失败）也落进了 `kept`。实测那一轮 500 次调用
  耗时 28 分钟 ≈ 20.5 s/次，正好等于 `CloudASRClient` 的 20 s 读超时，
  说明大面积超时；产出文件「500/500 窗口无语音」是假象。
  复核时该文件第 0 个窗口送 ASR 返回「这个我知道，他直接。」——确实有人声。
  现在：调用失败既不算干净也不算语音，直接剔除并单独计数，报告里必须写明。
- **边界泄漏**。3 s 窗会把一段语音切成两半，两半都可能识别为空而被保留。
  现在只保留「自己和左右邻居都干净」的窗口。
- **拼接处不能有突变**。不相邻的干净窗口直接首尾相接会产生阶跃，
  阶跃本身就是一次「敲击」，会让 VAD 误触发计数虚高。
  现在只输出**连续**的干净区间（run），区间之间插入 20 ms 淡出/淡入。

代价：N 次云端 ASR 调用（只用于构造测试集，不参与被测链路）。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
NOISE_DIR = FIX / "noise"
SR = 16000
FADE_MS = 20


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def write_wav(path: Path, x: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sources", nargs="+", default=[
        "mic_ambient2_10min.wav", "mic_ambient3_15min.wav"])
    ap.add_argument("--window-s", type=float, default=3.0)
    ap.add_argument("--out", default="mic_verified_speechfree.wav")
    ap.add_argument("--concurrency", type=int, default=3)
    ap.add_argument("--retries", type=int, default=1)
    args = ap.parse_args()

    from asr.cloud import CloudASRClient

    win = int(SR * args.window_s)
    # (源文件, 窗序号, 音频)；源文件内连续，方便后面找连续区间
    windows: list[tuple[str, int, np.ndarray]] = []
    for name in args.sources:
        path = NOISE_DIR / name
        if not path.exists():
            print(f"[skip] {path} 不存在")
            continue
        x = read_wav_float(path)
        n = len(x) // win
        for i in range(n):
            windows.append((name, i, x[i * win : (i + 1) * win]))
    print(f"[oracle] {len(windows)} 个 {args.window_s}s 窗口待验证", flush=True)

    asr = CloudASRClient()
    sem = asyncio.Semaphore(args.concurrency)
    # 状态：ok+空串 / ok+有文本 / 失败
    texts: list[str] = [""] * len(windows)
    failed: list[bool] = [False] * len(windows)

    async def one(idx: int) -> None:
        async with sem:
            last: Exception | None = None
            for _ in range(args.retries + 1):
                try:
                    texts[idx] = await asr.transcribe(pcm16(windows[idx][2]))
                    failed[idx] = False
                    return
                except Exception as exc:  # noqa: BLE001
                    last = exc
            failed[idx] = True
            texts[idx] = f"<ERR {type(last).__name__}: {last}>"

    try:
        for start in range(0, len(windows), 40):
            batch = range(start, min(start + 40, len(windows)))
            await asyncio.gather(*(one(i) for i in batch))
            n_fail = sum(failed[: min(start + 40, len(windows))])
            print(f"[oracle] {min(start + 40, len(windows))}/{len(windows)} "
                  f"失败累计={n_fail}", flush=True)
    finally:
        await asr.aclose()

    n = len(windows)
    errors = [{"source": windows[i][0], "index": windows[i][1], "error": texts[i]}
              for i in range(n) if failed[i]]
    if sum(failed) > n * 0.2:
        # 失败率过高时产出的素材没有验证价值，宁可报错也不要给下游一份假素材。
        print(f"[oracle] 失败窗口 {sum(failed)}/{n} 超过 20%，判定本轮验证无效", flush=True)
        for e in errors[:20]:
            print(f"  {e}", flush=True)
        raise SystemExit(2)

    clean = [not failed[i] and not texts[i].strip() for i in range(n)]
    speech = [{"source": windows[i][0], "index": windows[i][1], "text": texts[i]}
              for i in range(n) if not failed[i] and texts[i].strip()]

    # 边界守卫：自己与左右邻居都干净才可用（同一源文件内才算邻居）
    usable = [False] * n
    for i in range(n):
        if not clean[i]:
            continue
        left_ok = i == 0 or windows[i - 1][0] != windows[i][0] or clean[i - 1]
        right_ok = i == n - 1 or windows[i + 1][0] != windows[i][0] or clean[i + 1]
        usable[i] = left_ok and right_ok

    # 连续区间（run）
    runs: list[tuple[int, int]] = []
    i = 0
    while i < n:
        if not usable[i]:
            i += 1
            continue
        j = i
        while (j + 1 < n and usable[j + 1]
               and windows[j + 1][0] == windows[i][0]
               and windows[j + 1][1] == windows[j][1] + 1):
            j += 1
        runs.append((i, j))
        i = j + 1

    fade = int(SR * FADE_MS / 1000)
    parts: list[np.ndarray] = []
    run_meta: list[dict] = []
    for a, b in runs:
        seg = np.concatenate([windows[k][2] for k in range(a, b + 1)])
        seg = seg.copy()
        seg[:fade] *= np.linspace(0.0, 1.0, fade)
        seg[-fade:] *= np.linspace(1.0, 0.0, fade)
        run_meta.append({
            "source": windows[a][0],
            "first_window": windows[a][1],
            "windows": b - a + 1,
            "seconds": round(len(seg) / SR, 2),
        })
        parts.append(seg)

    total = np.concatenate(parts) if parts else np.zeros(0)
    out = NOISE_DIR / args.out
    write_wav(out, total)

    report = {
        "out": str(out.relative_to(ROOT)),
        "window_s": args.window_s,
        "windows": n,
        "clean_windows": int(sum(clean)),
        "usable_windows": int(sum(usable)),
        "speech_windows": len(speech),
        "error_windows": len(errors),
        "runs": len(runs),
        "kept_minutes": round(len(total) / SR / 60, 2),
        "rms_dbfs": round(20 * np.log10(np.sqrt(np.mean(total ** 2)) + 1e-12), 1)
        if len(total) else None,
        "run_detail": run_meta,
        "speech_samples": speech[:60],
        "error_samples": errors[:20],
    }
    rp = ROOT / "ai_iteration" / "cache" / "reports" / "voice_quality" / "verified_ambient.json"
    rp.parent.mkdir(parents=True, exist_ok=True)
    rp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items()
                      if k not in ("speech_samples", "error_samples", "run_detail")},
                     ensure_ascii=False, indent=2))
    print(f"-> {rp}")


if __name__ == "__main__":
    asyncio.run(main())
