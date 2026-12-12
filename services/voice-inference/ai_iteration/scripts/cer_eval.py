"""CER 量化门禁：基线链路 vs 降噪链路，同一测试集 / 同一 ASR / 同一测量方法。

设计要点
- **参考文本是人工编写并逐字核对的固定脚本**（CORPUS），不是 ASR 输出。
- 噪声条件可重复：合成噪声用固定随机种子；真实环境噪声用一次固定下来的
  真实麦克风录音（`mic_verified_speechfree.wav`，其人声窗口已由 ASR 逐窗剔除）。
- 每条样本的 ref / hyp / CER / SNR 前后 / ASR 耗时全部落盘，便于复核。
- `--chain none|dsp` 只改变待测音频链路，不改 ASR 模型与云服务。

条件矩阵
- quiet            无附加噪声
- <噪声类型>@5dB    一般噪声
- <噪声类型>@-5dB   较强噪声
噪声类型 = fan / keyboard / ac / mixed（合成）+ ambient（真实麦克风）

用法
  python ai_iteration/scripts/cer_eval.py --chain none --rounds 3 --tag cer_base
  python ai_iteration/scripts/cer_eval.py --chain dsp  --rounds 3 --tag cer_dsp
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import re
import sys
import time
import wave
from pathlib import Path

import numpy as np
from scipy.signal import butter, sosfilt

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
SPEECH_DIR = FIX / "speech"
NOISE_DIR = FIX / "noise"
REPORT_DIR = ROOT / "ai_iteration" / "cache" / "reports" / "voice_quality"
SR = 16000
FRAME = 512
DELAY = 2 * FRAME
PREFIX = SR // 2

# 人工编写并逐字核对的固定转写文本（与 fixtures/voice_quality/corpus.json 一致）
CORPUS: list[dict[str, str]] = [
    {"id": "s01", "text": "你好我现在能清楚地听到你的声音"},
    {"id": "s02", "text": "请把窗户关上外面有点吵"},
    {"id": "s03", "text": "今天下午三点我们开一个简单的会议"},
    {"id": "s04", "text": "我想查一下明天去上海的火车票"},
    {"id": "s05", "text": "空调声音太大了请你重复一遍"},
    {"id": "s06", "text": "这个方案我觉得可以再讨论一下"},
    {"id": "s07", "text": "请帮我把灯光调亮一点"},
    {"id": "s08", "text": "现在我需要将这段话完整地读出来"},
    {"id": "s09", "text": "不要停下来我还没有说完"},
    {"id": "s10", "text": "键盘的声音有点影响你听我说话吗"},
    {"id": "s11", "text": "我们下周一起去公园散步吧"},
    {"id": "s12", "text": "西红柿鸡蛋面我要一份"},
    {"id": "s13", "text": "他昨天买的新手机拍照效果很好"},
    {"id": "s14", "text": "这条路上的交通信号灯坏的"},
    {"id": "s15", "text": "请你告诉我现在的天气怎么样"},
    {"id": "s16", "text": "声音太小了能不能大一点"},
    {"id": "s17", "text": "我记得你把钥匙放在桌子上了"},
    {"id": "s18", "text": "我们先把这个问题放一放"},
    {"id": "s19", "text": "打开客厅的灯并且把音量调低"},
    {"id": "s20", "text": "这本书我已经看了大半本了"},
    {"id": "s21", "text": "刚才那句话没有听清楚请再说一次"},
    {"id": "s22", "text": "风扇一直在转有点影响录音"},
    {"id": "s23", "text": "周末的时候我想在家休息一下"},
    {"id": "s24", "text": "请把这个文件发给我的同事"},
    {"id": "s25", "text": "你刚才回答的速度有些快"},
    {"id": "s26", "text": "我需要一杯温水谢谢"},
    {"id": "s27", "text": "外面的车声很大的你听得见吗"},
    {"id": "s28", "text": "这个按钮是用来切换输入设备的"},
    {"id": "s29", "text": "我们再试一次这次慢一点说"},
    {"id": "s30", "text": "谢谢你我已经听明白了"},
]

NOISE_TYPES = ("fan", "keyboard", "ac", "mixed", "ambient")
# 验收门禁把噪声分两档：一般噪声 / 较强噪声。5 dB 与 -5 dB 是语音仍可辨的
# 边界档位；此前用的 10/0 dB 偏宽，测不出降噪链路的实际差别。
LEVELS = {"moderate": 5.0, "strong": -5.0}
_PUNCT = re.compile(r"[^\u4e00-\u9fff]")
_SOS_HP = butter(2, 80, btype="highpass", fs=SR, output="sos")


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def normalize_text(s: str) -> str:
    return _PUNCT.sub("", s)


def cer(ref: str, hyp: str) -> float:
    a, b = normalize_text(ref), normalize_text(hyp)
    if not a:
        return 1.0 if b else 0.0
    if len(b) > len(a) * 4:
        return 1.0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1] / len(a)


def rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x * x))) if len(x) else 0.0


def snr_db(clean: np.ndarray, y: np.ndarray) -> float:
    """最小二乘线性增益对齐后的 SNR，排除整体增益（高通/AGC）的污染。"""
    n = min(len(clean), len(y))
    clean, y = clean[:n], y[:n]
    a = float(np.dot(clean, y) / (np.dot(clean, clean) + 1e-12))
    res = y - a * clean
    return float(10 * math.log10((rms(a * clean) ** 2 + 1e-12) / (rms(res) ** 2 + 1e-12)))


def noise_path(name: str) -> Path:
    return NOISE_DIR / ("mic_verified_speechfree.wav" if name == "ambient" else f"{name}.wav")


def mix(speech: np.ndarray, noise: np.ndarray, target_db: float, idx: int) -> tuple[np.ndarray, np.ndarray]:
    """返回 (含噪混合, 对齐的干净语音)。前置 0.5 s 纯噪声供噪声估计收敛。"""
    rng = np.random.default_rng(20261210 + idx)
    need = PREFIX + len(speech)
    start = int(rng.integers(0, max(1, len(noise) - need - 1)))
    seg = noise[start : start + need]
    if len(seg) < need:
        seg = np.pad(seg, (0, need - len(seg)))
    scale = rms(speech) / (10 ** (target_db / 20) * (rms(seg) + 1e-9))
    mixed = np.concatenate([seg[:PREFIX] * scale, speech + seg[PREFIX:] * scale])
    clean = np.pad(speech, (PREFIX, 0))
    return mixed, clean


def make_enhancer(chain: str):
    if chain == "none":
        return None
    from audio.enhance import AudioEnhancer

    return AudioEnhancer()


def enhance(x: np.ndarray, enh) -> np.ndarray:
    if enh is None:
        return x
    n = len(x) // FRAME
    out = b"".join(enh.process_frame(pcm16(x[i * FRAME:(i + 1) * FRAME])) for i in range(n))
    return np.frombuffer(out, dtype="<i2").astype(np.float64) / 32768.0


async def run(args: argparse.Namespace) -> dict:
    from asr.cloud import CloudASRClient

    asr = CloudASRClient()
    sem = asyncio.Semaphore(args.concurrency)
    noise_cache: dict[str, np.ndarray] = {}
    for name in NOISE_TYPES:
        p = noise_path(name)
        if p.exists():
            noise_cache[name] = read_wav_float(p)
        else:
            print(f"[warn] 缺少噪声素材 {p}", flush=True)

    conditions: list[tuple[str, str | None, float | None]] = [("quiet", None, None)]
    for level, db in LEVELS.items():
        for name in noise_cache:
            conditions.append((f"{name}@{db:g}dB", name, db))

    jobs = [(rnd + 1, cond, name, db, item)
            for rnd in range(args.rounds)
            for cond, name, db in conditions
            for item in CORPUS]
    print(f"[cer] {len(jobs)} 次识别（{len(conditions)} 条件 × 30 句 × {args.rounds} 轮）", flush=True)

    records: list[dict] = []

    async def one(rnd: int, cond: str, name: str | None, db: float | None, item: dict) -> dict:
        async with sem:
            speech = read_wav_float(SPEECH_DIR / f"{item['id']}.wav")
            if name is None:
                mixed = clean = np.pad(speech, (PREFIX, 0))
                before = float("inf")
            else:
                mixed, clean = mix(speech, noise_cache[name], db, int(item["id"][1:]))
                ref_hp = sosfilt(_SOS_HP, clean)
                before = snr_db(ref_hp, mixed)
            enhanced = enhance(mixed, make_enhancer(args.chain))
            if name is not None:
                ref_hp = sosfilt(_SOS_HP, clean)
                n = min(len(ref_hp) - DELAY, len(enhanced) - DELAY)
                after = snr_db(ref_hp[:n], enhanced[DELAY:DELAY + n])
            else:
                after = float("inf")
            t0 = time.perf_counter()
            # 云端 ASR 偶发网络错误（并发跑两条链路时实测 15/450 次）。
            # 一次网络抖动不该让样本作废，但也不能悄悄记成空识别 ——
            # 重试 2 次，仍失败才落 error 并从统计里剔除。
            hyp, err = "", None
            for attempt in range(3):
                try:
                    hyp = await asr.transcribe(pcm16(enhanced))
                    err = None
                    break
                except Exception as exc:  # noqa: BLE001
                    err = f"{type(exc).__name__}: {exc}"
                    hyp = ""
                    if attempt < 2:
                        await asyncio.sleep(1.5 * (attempt + 1))
            return {
                "round": rnd, "condition": cond, "noise": name, "snr_target_db": db,
                "id": item["id"], "ref": item["text"], "hyp": hyp,
                "cer": round(cer(item["text"], hyp), 4),
                "snr_before_db": None if math.isinf(before) else round(before, 2),
                "snr_after_db": None if math.isinf(after) else round(after, 2),
                "asr_ms": round((time.perf_counter() - t0) * 1000, 1),
                "error": err,
            }

    started = time.perf_counter()
    try:
        for i in range(0, len(jobs), args.concurrency):
            batch = jobs[i : i + args.concurrency]
            records.extend(await asyncio.gather(*(one(*j) for j in batch)))
            if (i // args.concurrency) % 20 == 0:
                print(f"[cer] {len(records)}/{len(jobs)}", flush=True)
    finally:
        await asr.aclose()

    def agg(rows: list[dict]) -> dict:
        ok = [r for r in rows if not r["error"]]
        vals = sorted(r["cer"] for r in ok)
        sb = [r["snr_before_db"] for r in ok if r["snr_before_db"] is not None]
        sa = [r["snr_after_db"] for r in ok if r["snr_after_db"] is not None]
        return {
            "n": len(ok), "errors": len(rows) - len(ok),
            "cer_mean": round(float(np.mean(vals)), 4) if vals else None,
            "cer_p50": round(float(np.percentile(vals, 50)), 4) if vals else None,
            "cer_p95": round(float(np.percentile(vals, 95)), 4) if vals else None,
            "snr_before_mean": round(float(np.mean(sb)), 2) if sb else None,
            "snr_after_mean": round(float(np.mean(sa)), 2) if sa else None,
            "snr_gain_db": round(float(np.mean(sa) - np.mean(sb)), 2) if sb and sa else None,
        }

    summary = {cond: agg([r for r in records if r["condition"] == cond])
               for cond, _, _ in conditions}
    groups = {
        "quiet": [r for r in records if r["condition"] == "quiet"],
        "moderate": [r for r in records if r["snr_target_db"] == LEVELS["moderate"]],
        "strong": [r for r in records if r["snr_target_db"] == LEVELS["strong"]],
    }
    group_summary = {k: agg(v) for k, v in groups.items()}

    report = {
        "tag": args.tag, "chain": args.chain, "rounds": args.rounds,
        "conditions": [c for c, _, _ in conditions],
        "elapsed_s": round(time.perf_counter() - started, 1),
        "group_summary": group_summary,
        "summary": summary,
        "records": records,
    }
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    out = REPORT_DIR / f"cer_{args.tag}.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"out": str(out), "group_summary": group_summary, "summary": summary},
                     ensure_ascii=False, indent=2))
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--chain", choices=["none", "dsp"], required=True)
    ap.add_argument("--rounds", type=int, default=3)
    # 并发 6 实测卡在 6/330：腾讯云一句话识别对同一账号有并发限流，
    # 6 个请求同时发出后服务端不再返回。降到 2 保证门禁能跑完。
    ap.add_argument("--concurrency", type=int, default=2)
    ap.add_argument("--tag", required=True)
    asyncio.run(run(ap.parse_args()))


if __name__ == "__main__":
    main()
