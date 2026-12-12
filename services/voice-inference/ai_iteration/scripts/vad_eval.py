"""VAD 量化门禁（口径已按真实缺陷重写）。

与旧口径的区别
1. **误触发**：旧基线用 `mic_ambient_10min.wav`，但云端 ASR 对其中被接受的片段
   返回了连贯中文（「他直接跟主持人交流。」「但是其实你的总资产没有这么多。」），
   证明那段录音里**有人声**，121 段不是误触发而是真实语音。新的误触发测试集
   必须是经 ASR 独立验证无人声的片段拼接（`mic_verified_speechfree.wav`）。
2. **截断**：旧口径判「单段是否覆盖整句」，把「句内停顿被切成两段、两段都送
   ASR」误判成截断。新口径统计**真正丢失的语音样本占比**（未被任何输出片段覆盖）。
3. **延迟**：统一按端到端时间戳计，并包含降噪链路的固定前视延迟。

用法：
  python ai_iteration/scripts/vad_eval.py --enhance none --tag baseline
  python ai_iteration/scripts/vad_eval.py --enhance dsp  --tag optimized
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import sys
import time
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

FIX = ROOT / "ai_iteration" / "fixtures" / "voice_quality"
SPEECH_DIR = FIX / "speech"
NOISE_DIR = FIX / "noise"
REPORT_DIR = ROOT / "ai_iteration" / "cache" / "reports" / "voice_quality"
SR = 16000
FRAME = 512
ENHANCER_DELAY = 2 * FRAME  # audio/enhance.py 固定前视


def read_wav_float(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        pcm = w.readframes(w.getnframes())
    return np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0


def pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x * x))) if len(x) else 0.0


def mix_noise(speech: np.ndarray, noise: np.ndarray, target_db: float, start: int,
              prefix: int = SR // 3) -> np.ndarray:
    seg = noise[start : start + len(speech) + prefix]
    if len(seg) < len(speech) + prefix:
        seg = np.pad(seg, (0, len(speech) + prefix - len(seg)))
    scale = rms(speech) / (10 ** (target_db / 20) * (rms(seg) + 1e-9))
    return np.concatenate([seg[:prefix] * scale, speech + seg[prefix:] * scale])


def stats(values: list[float]) -> dict:
    if not values:
        return {"n": 0}
    v = sorted(values)
    return {
        "n": len(v),
        "mean": round(float(np.mean(v)), 1),
        "p50": round(float(np.percentile(v, 50)), 1),
        "p95": round(float(np.percentile(v, 95)), 1),
        "max": round(float(v[-1]), 1),
    }


def make_vad(cfg_overrides: dict | None = None):
    from config import VADConfig
    from vad.silero import VoiceActivityDetector

    cfg = VADConfig()
    for k, v in (cfg_overrides or {}).items():
        setattr(cfg, k, v)
    return VoiceActivityDetector(cfg), cfg


def make_enhancer(mode: str):
    if mode == "none":
        return None
    from audio.enhance import AudioEnhancer

    return AudioEnhancer()


def frame_iter(x: np.ndarray, enh):
    """按 512 样本切帧，产出 ``(输入帧序号, 送 VAD 的 PCM 或 None)``。

    ``None`` 表示增强器还在预热：那几帧输出的是全零占位帧，喂给 VAD 会让它的
    自适应噪声底学到 -120 dBFS，能量门随即退化成只剩 -60 dBFS 的绝对下限
    （实测误触发从 6 次涨到 19 次、噪声条件漏检从 70% 涨到 93%）。
    处理方式与 ``server.Session._enhance`` 完全一致：预热帧直接丢弃。

    序号始终是**输入帧**序号，调用方沿用原有公式即可；增强器的内容延迟
    由 ``ENHANCER_DELAY`` 单独计入。
    """
    n = len(x) // FRAME
    for i in range(n):
        frame = x[i * FRAME : (i + 1) * FRAME]
        pcm = pcm16(frame)
        if enh is None:
            yield i, pcm
            continue
        out = enh.process_frame(pcm)
        yield i, (out if enh.primed else None)


def run_false_triggers(noise_path: Path, enh_mode: str, cfg_overrides: dict | None) -> dict:
    """跑环境音，返回被接受的片段（含音频），供后续 ASR 裁定。

    注意：**这里不做「是否误触发」的判断**。环境录音里几乎一定有非本轮测试
    的人声（说话声、媒体声），是否算误触发必须由独立裁判决定，见
    ``judge_segments``。
    """
    vad, cfg = make_vad(cfg_overrides)
    enh = make_enhancer(enh_mode)
    x = read_wav_float(noise_path)
    accepted: list[dict] = []
    rejected = 0
    started = time.perf_counter()
    for i, pcm in frame_iter(x, enh):
        if pcm is None:
            continue
        r = vad.process_frame(pcm, ai_playing=False)
        if r.segment:
            accepted.append({
                "frame": i,
                "seconds": round(len(r.segment) / 2 / SR, 2),
                "rms_dbfs": r.segment_rms_dbfs,
                "pcm": r.segment,
            })
        if r.rejected:
            rejected += 1
    minutes = len(x) / SR / 60.0
    return {
        "noise_source": str(noise_path.relative_to(ROOT)),
        "duration_min": round(minutes, 2),
        "accepted_segments": accepted,
        "rejected_segments": rejected,
        "eval_wall_s": round(time.perf_counter() - started, 1),
    }


async def judge_segments(result: dict, concurrency: int = 3) -> dict:
    """用云端 ASR 裁定每个被接受的片段里到底有没有人声。

    为什么不能靠「3 s 窗口预先验证无人声」
    - 第一版把录音切成 3 s 窗逐窗送 ASR，只保留返回空串的窗。实测那 6 个
      「已验证无人声」区间里的 6 个 VAD 片段，有 5 个送 ASR 返回了连贯中文
      （「没有没有没有。」「哦，这是换别人了？」）。短句跨窗、或在 3 s 窗里
      太短太轻，ASR 判空；VAD 把它单独切出来之后就成了可识别的完整句子。
    - 所以裁判必须作用在 **VAD 切出的片段本身** 上，而不是预先切好的窗口上。

    判据：ASR 返回空串 = 误触发；返回文本 = 片段里确实有人声。
    对照：纯合成噪声的片段 ASR 同样返回空串（见 ambient_asr_oracle.py），
    说明 ASR 不会在噪声上凭空吐字，判据偏保守而非偏宽松。
    """
    from asr.cloud import CloudASRClient

    asr = CloudASRClient()
    sem = asyncio.Semaphore(concurrency)
    segs = result["accepted_segments"]

    async def one(idx: int) -> None:
        async with sem:
            try:
                segs[idx]["asr_text"] = await asr.transcribe(segs[idx]["pcm"])
            except Exception as exc:  # noqa: BLE001
                segs[idx]["asr_text"] = f"<ERR {type(exc).__name__}: {exc}>"

    try:
        for start in range(0, len(segs), 20):
            await asyncio.gather(*(one(i) for i in range(start, min(start + 20, len(segs)))))
    finally:
        await asr.aclose()

    errors = [s for s in segs if s["asr_text"].startswith("<ERR")]
    speech = [s for s in segs if s["asr_text"].strip() and not s["asr_text"].startswith("<ERR")]
    false = [s for s in segs if not s["asr_text"].strip() and not s["asr_text"].startswith("<ERR")]
    minutes = result["duration_min"]
    return {
        "noise_source": result["noise_source"],
        "duration_min": minutes,
        "accepted_segments": len(segs),
        "speech_segments": len(speech),
        "asr_error_segments": len(errors),
        "false_trigger_segments": len(false),
        "false_triggers_per_10min": round(len(false) / minutes * 10.0, 2),
        "rejected_segments": result["rejected_segments"],
        "detail": [
            {"frame": s["frame"], "seconds": s["seconds"], "rms_dbfs": s["rms_dbfs"],
             "asr_text": s["asr_text"]}
            for s in segs
        ],
    }


def build_clip(speech: np.ndarray, noise: np.ndarray, snr_db: float, idx: int,
               prefix: int, suffix: int) -> np.ndarray:
    """真实条件下的测试片段：前后不是数字静音，而是**同一段真实环境噪声**。

    用数字静音做前后缀会让 VAD 的噪声底学到 -120 dBFS，能量门与回溯门限全部
    失真（实测打断延迟从 428 ms 变成 510 ms 就是这个假象）。真实麦克风永远有
    底噪，所以这里按同一 SNR 铺真实环境噪声。
    """
    rng = np.random.default_rng(500 + idx)
    need = prefix + len(speech) + suffix
    start = int(rng.integers(0, max(1, len(noise) - need - 1)))
    seg = noise[start : start + need]
    if len(seg) < need:
        seg = np.pad(seg, (0, need - len(seg)))
    scale = rms(speech) / (10 ** (snr_db / 20) * (rms(seg) + 1e-9))
    body = speech + seg[prefix : prefix + len(speech)] * scale
    return np.concatenate([seg[:prefix] * scale, body, seg[prefix + len(speech) :] * scale])


def run_utterances(enh_mode: str, cfg_overrides: dict | None,
                   noise: np.ndarray | None, snr_db: float | None) -> dict:
    """端点/漏检/截断/打断，逐条 30 句。

    `snr_db` 为 None 时用 40 dB（近似安静房间但保留真实麦克风底噪）。

    坐标约定（增强器接入后必须分清，否则覆盖率会被算错 2×delay）：
    - 帧序号 ``i`` 是**输入帧**序号；第 ``i`` 帧送进 VAD 的内容对应输入样本
      ``i*FRAME - delay``（增强器的固定前视）。
    - ``covered`` 一律按**输入样本坐标**标记，语音区间就是 ``[prefix, prefix+len(speech))``，
      不再叠加 delay。
    - 端点/打断延迟是端到端的：从语音在输入里的真实位置算到 VAD 给出结论的那一帧，
      增强器的缓冲延迟已经自然包含在内。
    """
    items = sorted(SPEECH_DIR.glob("*.wav"))
    missed = 0
    lost_ratios: list[float] = []
    truncated = 0
    endpoint_delays: list[float] = []
    barge_delays: list[float] = []
    frame_ms: list[float] = []
    split_count = 0
    false_barge_count = 0
    prefix = SR // 2
    # 尾部必须给够：min_silence_ms=320 加上滞回保持，0.5 s 的尾部根本凑不满
    # 10 帧静音，片段会「开始了但永不结束」而被误记成漏检（实测 20 dB SNR 下
    # 漏检 13/30，加长到 1.5 s 后降到 3/30）。
    suffix = int(SR * 1.5)
    eff_snr = 40.0 if snr_db is None else snr_db

    for idx, path in enumerate(items):
        speech = read_wav_float(path)
        if noise is not None:
            clip = build_clip(speech, noise, eff_snr, idx, prefix, suffix)
        else:
            clip = np.concatenate([np.zeros(prefix), speech, np.zeros(suffix)])

        # ---------- 端点 / 漏检 / 截断 ----------
        vad, _ = make_vad(cfg_overrides)
        enh = make_enhancer(enh_mode)
        delay = ENHANCER_DELAY if enh is not None else 0
        speech_start = prefix
        speech_end = prefix + len(speech)
        covered = np.zeros(len(clip), dtype=bool)
        emitted = 0
        emit_frames: list[int] = []
        for i, pcm in frame_iter(clip, enh):
            if pcm is None:
                continue
            t0 = time.perf_counter()
            r = vad.process_frame(pcm, ai_playing=False)
            frame_ms.append((time.perf_counter() - t0) * 1000)
            if r.segment:
                emitted += 1
                emit_frames.append(i)
                # 用 VAD 自己给出的绝对起始帧对齐回原始音频。
                # 早期版本用「首个过阈值帧 - segment_lead_frames」，那是错的：
                # lead 是相对语音真正起始帧的回溯量，而首个过阈值帧与起始帧
                # 并不重合（能量门会推迟起始），结果覆盖率整体错位，
                # 明明没丢语音却被记成句尾丢失 300~1200 ms。
                if r.segment_start_frame is not None:
                    s0 = max(0, r.segment_start_frame * FRAME - delay)
                    covered[s0 : s0 + len(r.segment) // 2] = True
        if emitted == 0:
            missed += 1
            lost_ratios.append(1.0)
            truncated += 1
            continue
        # 端点延迟 = 语音真正结束之后**第一次**收尾的延迟。
        # 取最后一次发射会把「一句被切成多段」的末段延迟算进来，那是切分问题，
        # 由截断率单独统计。
        end_frame = math.ceil(speech_end / FRAME)
        after = [f for f in emit_frames if f >= end_frame]
        if after:
            endpoint_delays.append(((after[0] + 1) * FRAME - speech_end) / 16.0)
        split_count += 1 if emitted > 1 else 0
        # 截断按**干净语音能量加权**统计：未被任何输出片段覆盖的语音帧能量 /
        # 干净语音总能量。必须用干净参考而不是含噪混合信号——噪声能量会被算进
        # 「语音能量」，把句内停顿里纯粹的噪声误判成丢失的语音。
        seg = covered[speech_start:speech_end]
        n_f = len(speech) // FRAME
        if n_f:
            e = (speech[: n_f * FRAME].reshape(n_f, FRAME) ** 2).sum(axis=1)
            cov_f = seg[: n_f * FRAME].reshape(n_f, FRAME).any(axis=1)
            lost = float(e[~cov_f].sum() / max(e.sum(), 1e-12))
        else:
            lost = 0.0
        lost_ratios.append(lost)
        if lost > 0.02:
            truncated += 1

        # ---------- 打断 ----------
        vad2, _ = make_vad(cfg_overrides)
        enh2 = make_enhancer(enh_mode)
        onset_frame = prefix // FRAME
        fired = None
        false_barge = False
        for i, pcm in frame_iter(clip, enh2):
            if pcm is None:
                continue
            # ai_playing 整段为真（AI 一直在播）。前缀里若发生误打断，
            # _barge_triggered 会被置位且在 ai_playing 不变回 False 之前不会
            # 重新布防，真正那次打断就永远不触发、延迟被记成 9999 ms
            # （实测 dsp 链路 20 dB 下 2/30 次如此）。这里把误打断单独计数，
            # 并 reset 重新布防，保证真实延迟仍可测。
            r = vad2.process_frame(pcm, ai_playing=True)
            if r.barge_in:
                if i < onset_frame:
                    false_barge = True
                    vad2.reset()
                elif fired is None:
                    fired = i
        if false_barge:
            false_barge_count += 1
        barge_delays.append((((fired + 1) * FRAME - prefix) / 16.0) if fired is not None else 9999.0)

    n = len(items)
    return {
        "utterances": n,
        "missed_segments": missed,
        "missed_rate": round(missed / n, 4),
        "truncated_segments": truncated,
        "split_utterances": split_count,
        "truncated_rate": round(truncated / n, 4),
        "lost_speech_ratio_mean": round(float(np.mean(lost_ratios)), 4),
        "lost_speech_ratio_p95": round(float(np.percentile(lost_ratios, 95)), 4),
        "endpoint_delay_ms": stats(endpoint_delays),
        "barge_delay_ms": stats(barge_delays),
        "barge_never_fired": sum(1 for d in barge_delays if d >= 9999.0),
        "false_barge_before_onset": false_barge_count,
        "frame_cpu_ms": stats(frame_ms),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--enhance", choices=["none", "dsp"], default="none")
    ap.add_argument("--tag", required=True)
    ap.add_argument("--ambient", default="mic_verified_speechfree.wav")
    ap.add_argument("--utterance-noise", default="mic_verified_speechfree.wav")
    ap.add_argument("--utterance-snrs", default="20,10,5,0",
                    help="逗号分隔的 SNR 列表（dB），逐档跑 30 句")
    ap.add_argument("--barge-in-ms", type=int, default=0)
    ap.add_argument("--barge-window-ms", type=int, default=0)
    ap.add_argument("--min-silence-ms", type=int, default=0)
    ap.add_argument("--noise-gate-margin-db", type=float, default=-1.0)
    ap.add_argument("--judge-asr", action="store_true",
                    help="把每个被接受的片段送云端 ASR 裁定是否含人声")
    args = ap.parse_args()

    overrides = {}
    if args.barge_in_ms:
        overrides["barge_in_ms"] = args.barge_in_ms
    if args.barge_window_ms:
        overrides["barge_window_ms"] = args.barge_window_ms
    if args.min_silence_ms:
        overrides["min_silence_ms"] = args.min_silence_ms
    if args.noise_gate_margin_db >= 0:
        overrides["noise_gate_margin_db"] = args.noise_gate_margin_db

    ambient = NOISE_DIR / args.ambient
    if not ambient.exists():
        ambient = NOISE_DIR / "fan.wav"
    utt_noise_path = NOISE_DIR / args.utterance_noise
    utt_noise = read_wav_float(utt_noise_path) if utt_noise_path.exists() else None

    raw = run_false_triggers(ambient, args.enhance, overrides)
    report = {
        "tag": args.tag,
        "enhance": args.enhance,
        "overrides": overrides,
        "false_trigger": asyncio.run(judge_segments(raw)) if args.judge_asr else {
            "noise_source": raw["noise_source"],
            "duration_min": raw["duration_min"],
            "accepted_segments": len(raw["accepted_segments"]),
            "rejected_segments": raw["rejected_segments"],
            "note": "未启用 --judge-asr：accepted_segments 是「被接受的片段数」，"
                    "其中包含真实人声，不能当作误触发数",
        },
        "utterance_clean": run_utterances(args.enhance, overrides, None, None),
        "utterance_noisy": {
            f"snr_{snr:g}dB": run_utterances(args.enhance, overrides, utt_noise, snr)
            for snr in [float(x) for x in args.utterance_snrs.split(",") if x.strip()]
        },
    }
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    out = REPORT_DIR / f"vad_eval_{args.tag}.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
