"""可复现的语音质量量化门禁：CER / SNR / VAD / 延迟 / CPU。

设计原则
- 标准文本是人工编写并逐字核对的固定脚本（CORPUS），不是 ASR 输出。
- 噪声由固定随机种子生成，或由一次真实麦克风环境录音固定复用。
- 每条样本的原始识别文本、参考文本、CER、耗时都写入 JSON，便于复核。
- ``--enhance none|dsp`` 只改变待测音频链路，不改 ASR 模型与云服务。

用法
  python ai_iteration/scripts/voice_quality_eval.py prepare
  python ai_iteration/scripts/voice_quality_eval.py cer --enhance none --rounds 1 --tag baseline_r1
  python ai_iteration/scripts/voice_quality_eval.py vad --enhance none --tag baseline_vad
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import re
import time
import wave
from pathlib import Path

import numpy as np
from scipy.signal import butter, sosfilt

ROOT = Path(__file__).resolve().parents[2]
FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
SPEECH_DIR = FIX / "speech"
NOISE_DIR = FIX / "noise"
REPORT_DIR = ROOT / "ai_iteration" / "cache" / "reports" / "voice_quality"
SR = 16000

# 人工编写并逐字核对的固定转写文本。只含汉字，CER 前去掉标点。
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

# 每个环境的噪声目标 SNR。quiet 为无噪声；mixed 为较强噪声。
CONDITIONS: dict[str, float | None] = {
    "quiet": None,
    "fan": 10.0,
    "keyboard": 10.0,
    "ac": 10.0,
    "mixed": 0.0,
}

_PUNCT = re.compile(r"[^\u4e00-\u9fff]")


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def write_wav(path: Path, x: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def normalize_text(s: str) -> str:
    return _PUNCT.sub("", s)


def cer(ref: str, hyp: str) -> float:
    """字符错误率（Levenshtein）。ref 为空时返回 1。"""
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


def snr_db(clean: np.ndarray, noisy: np.ndarray) -> float:
    """线性增益对齐后的 SNR，避免 AGC/滤波器整体增益污染测量。"""
    a = float(np.dot(clean, noisy) / (np.dot(clean, clean) + 1e-12))
    residual = noisy - a * clean
    return float(10 * math.log10((rms(a * clean) ** 2 + 1e-12) / (rms(residual) ** 2 + 1e-12)))


def _noise_sample(name: str, n: int, seed: int = 20261210) -> np.ndarray:
    rng = np.random.default_rng(seed + {"fan": 1, "keyboard": 2, "ac": 3, "mixed": 4}[name])
    t = np.arange(n) / SR
    if name == "fan":
        white = rng.standard_normal(n)
        sos = butter(4, 900, btype="low", fs=SR, output="sos")
        base = sosfilt(sos, white)
        hum = 0.5 * np.sin(2 * np.pi * 50 * t) + 0.25 * np.sin(2 * np.pi * 100 * t)
        x = base / (rms(base) + 1e-9) + hum
    elif name == "keyboard":
        x = np.zeros(n)
        pos = 0
        while pos < n:
            pos += int(rng.uniform(0.06, 0.35) * SR)
            length = int(rng.uniform(0.008, 0.022) * SR)
            env = np.exp(-np.arange(length) / max(1, length / 4))
            sos = butter(2, 1200, btype="high", fs=SR, output="sos")
            click = sosfilt(sos, rng.standard_normal(length)) * env
            end = min(n, pos + length)
            x[pos:end] += click[: end - pos]
    elif name == "ac":
        white = rng.standard_normal(n)
        sos = butter(3, 180, btype="low", fs=SR, output="sos")
        rumble = sosfilt(sos, white)
        hum = 0.8 * np.sin(2 * np.pi * 50 * t) + 0.3 * np.sin(2 * np.pi * 150 * t)
        hiss = 0.15 * rng.standard_normal(n)
        x = rumble / (rms(rumble) + 1e-9) + hum + hiss
    else:
        parts = []
        for k in ("fan", "keyboard", "ac"):
            p = _noise_sample(k, n, seed)
            parts.append(p / (rms(p) + 1e-9))
        x = sum(parts) / math.sqrt(3)
    return x / (rms(x) + 1e-9)


async def prepare(_args: argparse.Namespace) -> None:
    """合成固定文本的语音样本，并生成确定性噪声。"""
    import sys
    sys.path.insert(0, str(ROOT))
    from tts.gpt_sovits import GPTSovitsTTS

    SPEECH_DIR.mkdir(parents=True, exist_ok=True)
    NOISE_DIR.mkdir(parents=True, exist_ok=True)
    tts = GPTSovitsTTS()
    manifest = []
    try:
        for item in CORPUS:
            out = SPEECH_DIR / f"{item['id']}.wav"
            if out.exists() and out.stat().st_size > 1000:
                pcm = None
            pcm = await tts.synthesize(item["text"])
            write_wav(out, np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0)
            manifest.append({"id": item["id"], "text": item["text"], "wav": out.name})
            print(f"[prepare] {item['id']} {len(pcm) / 2 / SR:.2f}s", flush=True)
    finally:
        await tts.aclose()

    n = int(SR * 20)
    for name in ("fan", "keyboard", "ac", "mixed"):
        write_wav(NOISE_DIR / f"{name}.wav", _noise_sample(name, n) * 0.05)
    (FIX / "corpus.json").write_text(
        json.dumps({"sr": SR, "items": manifest}, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"[prepare] {len(manifest)} utterances, 4 noise conditions -> {FIX}")


def _mix(speech: np.ndarray, noise: np.ndarray, target_db: float | None) -> tuple[np.ndarray, np.ndarray]:
    """返回 (混合音频, 对齐的干净语音)。前置 0.3s 纯噪声供噪声底估计。"""
    prefix = SR // 3
    if target_db is None:
        return np.pad(speech, (prefix, 0)), np.pad(speech, (prefix, 0))
    start = int(np.random.default_rng(7).integers(0, max(1, len(noise) - len(speech) - prefix)))
    seg = noise[start : start + len(speech) + prefix]
    if len(seg) < len(speech) + prefix:
        seg = np.pad(seg, (0, len(speech) + prefix - len(seg)))
    scale = rms(speech) / (10 ** (target_db / 20) * (rms(seg) + 1e-9))
    clean = np.pad(speech, (prefix, 0))
    mixed = np.concatenate([seg[:prefix] * scale, speech + seg[prefix:] * scale])
    return mixed, clean


def _load_enhancer(mode: str):
    if mode == "none":
        return None
    import sys
    sys.path.insert(0, str(ROOT))
    from audio.enhance import AudioEnhancer

    return AudioEnhancer()


def enhance_audio(x: np.ndarray, enh) -> np.ndarray:
    if enh is None:
        return x
    out = []
    for i in range(0, len(x), 512):
        frame = np.zeros(512, dtype=np.float64)
        frame[: min(512, len(x) - i)] = x[i : i + 512]
        out.append(np.frombuffer(enh.process_frame(pcm16(frame)), dtype="<i2").astype(np.float64) / 32768.0)
    return np.concatenate(out)[: len(x)]


async def run_cer(args: argparse.Namespace) -> dict:
    import sys
    sys.path.insert(0, str(ROOT))
    from asr.cloud import CloudASRClient

    asr = CloudASRClient()
    records: list[dict] = []
    semaphore = asyncio.Semaphore(args.concurrency)
    started = time.perf_counter()

    jobs = [(rnd + 1, cond, db, item)
            for rnd in range(args.rounds)
            for cond, db in CONDITIONS.items()
            for item in CORPUS]

    async def one(rnd: int, cond: str, db: float | None, item: dict) -> dict:
        async with semaphore:
            speech = read_wav_float(SPEECH_DIR / f"{item['id']}.wav")
            if cond != "quiet":
                noise = read_wav_float(NOISE_DIR / f"{cond}.wav")
                noisy, clean = _mix(speech, noise, db)
            else:
                noisy = clean = np.pad(speech, (SR // 3, 0))
            before = snr_db(clean, noisy) if cond != "quiet" else float("inf")
            enhanced = enhance_audio(noisy, _load_enhancer(args.enhance))
            if cond != "quiet":
                clean_out = enhance_audio(clean, _load_enhancer(args.enhance))
                after = snr_db(clean_out, enhanced)
            else:
                after = float("inf")
            t0 = time.perf_counter()
            try:
                hyp = await asr.transcribe(pcm16(enhanced))
                err = None
            except Exception as exc:
                hyp, err = "", f"{type(exc).__name__}: {exc}"
            return {
                "round": rnd, "condition": cond, "id": item["id"],
                "ref": item["text"], "hyp": hyp, "cer": cer(item["text"], hyp),
                "snr_before_db": before, "snr_after_db": after,
                "asr_ms": round((time.perf_counter() - t0) * 1000, 1),
                "error": err,
            }

    try:
        for i in range(0, len(jobs), args.concurrency):
            batch = jobs[i : i + args.concurrency]
            records.extend(await asyncio.gather(*(one(*j) for j in batch)))
            if (i // args.concurrency) % 10 == 0:
                print(f"[cer] {len(records)}/{len(jobs)} done", flush=True)
    finally:
        await asr.aclose()

    summary: dict[str, dict] = {}
    for cond in CONDITIONS:
        rows = [r for r in records if r["condition"] == cond and not r["error"]]
        vals = sorted(r["cer"] for r in rows)
        snr_b = [r["snr_before_db"] for r in rows if math.isfinite(r["snr_before_db"])]
        snr_a = [r["snr_after_db"] for r in rows if math.isfinite(r["snr_after_db"])]
        summary[cond] = {
            "n": len(rows),
            "cer_mean": round(float(np.mean(vals)), 4) if vals else None,
            "cer_p50": round(float(np.percentile(vals, 50)), 4) if vals else None,
            "cer_p95": round(float(np.percentile(vals, 95)), 4) if vals else None,
            "snr_before_mean": round(float(np.mean(snr_b)), 2) if snr_b else None,
            "snr_after_mean": round(float(np.mean(snr_a)), 2) if snr_a else None,
            "snr_gain_db": round(float(np.mean(snr_a) - np.mean(snr_b)), 2) if snr_b and snr_a else None,
        }
    report = {
        "tag": args.tag, "enhance": args.enhance, "rounds": args.rounds,
        "elapsed_s": round(time.perf_counter() - started, 1),
        "summary": summary, "records": records,
    }
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    out = REPORT_DIR / f"cer_{args.tag}.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"out": str(out), "summary": summary}, ensure_ascii=False, indent=2))
    return report


def run_vad(args: argparse.Namespace) -> dict:
    import sys
    sys.path.insert(0, str(ROOT))
    from config import VADConfig
    from vad.silero import FRAME_BYTES, VoiceActivityDetector

    cfg = VADConfig()
    if args.barge_in_ms:
        cfg.barge_in_ms = args.barge_in_ms
    if args.barge_window_ms:
        cfg.barge_window_ms = args.barge_window_ms
    if args.min_silence_ms:
        cfg.min_silence_ms = args.min_silence_ms
    vad = VoiceActivityDetector(cfg)
    enh = _load_enhancer(args.enhance)

    def frame_bytes(frame: np.ndarray) -> bytes:
        return enh.process_frame(pcm16(frame)) if enh is not None else pcm16(frame)

    # 误触发：真实麦克风 10 分钟环境录音（若不存在则用确定性 fan 噪声）
    mic_path = NOISE_DIR / "mic_ambient_10min.wav"
    noise_path = mic_path if mic_path.exists() else NOISE_DIR / "fan.wav"
    noise = read_wav_float(noise_path)
    if len(noise) < SR * 600:
        noise = np.tile(noise, math.ceil(SR * 600 / len(noise)))[: SR * 600]
    n_frames = len(noise) // 512
    false_segments = 0
    rejected = 0
    started = time.perf_counter()
    for i in range(n_frames):
        frame = noise[i * 512 : (i + 1) * 512]
        r = vad.process_frame(frame_bytes(frame), ai_playing=False)
        if r.segment:
            false_segments += 1
        if r.rejected:
            rejected += 1
    false_trigger_s = round(time.perf_counter() - started, 1)

    # 端点/漏检/截断：30 条固定语句，前后各 0.5s 静音
    vad.reset()
    endpoint_delays: list[float] = []
    missed = 0
    truncated = 0
    frame_latency: list[float] = []
    for item in CORPUS:
        if enh is not None and hasattr(enh, "reset"):
            enh.reset()
        speech = read_wav_float(SPEECH_DIR / f"{item['id']}.wav")
        clip = np.concatenate([np.zeros(SR // 2), speech, np.zeros(SR // 2)])
        speech_end_frame = math.ceil((SR // 2 + len(speech)) / 512)
        emitted = None
        for i in range(len(clip) // 512):
            frame = clip[i * 512 : (i + 1) * 512]
            t0 = time.perf_counter()
            fb = frame_bytes(frame)
            r = vad.process_frame(fb, ai_playing=False)
            frame_latency.append((time.perf_counter() - t0) * 1000)
            if r.segment:
                emitted = (i, len(r.segment) // 2)
                break
        if emitted is None:
            missed += 1
        else:
            endpoint_delays.append((emitted[0] - speech_end_frame + 1) * 32.0)
            if emitted[1] < len(speech) - 512:
                truncated += 1

    # 打断延迟：AI 播放中从用户开口到 barge_in 标志
    vad.reset()
    barge_delays: list[float] = []
    speech_onset_frame = SR // 2 // 512
    for item in CORPUS[:10]:
        if enh is not None and hasattr(enh, "reset"):
            enh.reset()
        speech = read_wav_float(SPEECH_DIR / f"{item['id']}.wav")
        clip = np.concatenate([np.zeros(SR // 2), speech, np.zeros(SR // 2)])
        fired = None
        for i in range(len(clip) // 512):
            r = vad.process_frame(frame_bytes(clip[i * 512 : (i + 1) * 512]), ai_playing=True)
            if r.barge_in:
                fired = i
                break
        barge_delays.append(((fired - speech_onset_frame + 1) * 32.0) if fired is not None else 9999.0)

    def stats(values: list[float]) -> dict:
        if not values:
            return {"n": 0}
        v = sorted(values)
        return {
            "n": len(v), "mean": round(float(np.mean(v)), 2),
            "p50": round(float(np.percentile(v, 50)), 2),
            "p95": round(float(np.percentile(v, 95)), 2),
            "max": round(float(v[-1]), 2),
        }

    report = {
        "tag": args.tag, "enhance": args.enhance,
        "noise_source": str(noise_path.relative_to(ROOT)),
        "noise_duration_min": round(len(noise) / SR / 60, 2),
        "false_triggers": false_segments,
        "false_triggers_per_10min": round(false_segments / (len(noise) / SR / 600), 2),
        "rejected_segments": rejected,
        "false_trigger_eval_s": false_trigger_s,
        "endpoint_delay_ms": stats(endpoint_delays),
        "barge_delay_ms": stats(barge_delays),
        "frame_cpu_ms": stats(frame_latency),
        "missed_segments": missed,
        "truncated_segments": truncated,
        "cfg": {"barge_in_ms": cfg.barge_in_ms, "barge_window_ms": cfg.barge_window_ms,
                "min_silence_ms": cfg.min_silence_ms, "threshold": cfg.threshold},
    }
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    out = REPORT_DIR / f"vad_{args.tag}.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"out": str(out), **{k: v for k, v in report.items() if k != "cfg"}},
                     ensure_ascii=False, indent=2))
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("prepare")
    p_cer = sub.add_parser("cer")
    p_cer.add_argument("--enhance", choices=["none", "dsp"], default="none")
    p_cer.add_argument("--rounds", type=int, default=1)
    p_cer.add_argument("--concurrency", type=int, default=8)
    p_cer.add_argument("--tag", required=True)
    p_vad = sub.add_parser("vad")
    p_vad.add_argument("--enhance", choices=["none", "dsp"], default="none")
    p_vad.add_argument("--tag", required=True)
    p_vad.add_argument("--barge-in-ms", type=int, default=0)
    p_vad.add_argument("--barge-window-ms", type=int, default=0)
    p_vad.add_argument("--min-silence-ms", type=int, default=0)
    args = ap.parse_args()
    if args.cmd == "prepare":
        asyncio.run(prepare(args))
    elif args.cmd == "cer":
        asyncio.run(run_cer(args))
    else:
        run_vad(args)


if __name__ == "__main__":
    main()
