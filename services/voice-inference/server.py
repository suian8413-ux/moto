"""FastAPI WebSocket 后端：音频帧 -> VAD -> ASR -> 流式 LLM -> TTS -> 前端播放。

依赖可通过 create_app() 注入，便于完全离线地做全链路与打断测试。
启动：uvicorn server:app --host 127.0.0.1 --port 8000
网页配置面板：GET /api/config、POST /api/config、POST /api/upload-ref-audio、
POST /api/test-connection（见 web/index.html 右上角「系统配置」抽屉）。
"""
from __future__ import annotations

import asyncio
import base64
import collections
import io
import json
import math
import shutil
import socket
import time
import wave
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable

import numpy as np
from fastapi import FastAPI, File, Form, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from scipy.signal import resample_poly

from asr.cloud import CloudASRClient
from audio.enhance import build_enhancer
from config import (
    EDITABLE_KEYS,
    SENSITIVE_KEYS,
    config as global_config,
    reload_config,
)
from env_io import is_masked, mask_secret, read_env_file, write_env_file
from llm.client import build_llm_client
from pipeline import VoicePipeline
from tts.gpt_sovits import GPTSovitsTTS
from vad.silero import FRAME_BYTES, FRAME_MS, VoiceActivityDetector

#: 增强器的内容延迟（帧）。实测输入帧 N 的信号出现在输出帧 N+2。
ENHANCE_DELAY_FRAMES = 2
#: 增强输出环形缓冲长度（帧）。要覆盖 max_speech_ms(30s) + pre_roll_ms(1.2s)，
#: 留足余量取 1200 帧 ≈ 38.4 s ≈ 1.2 MB。
ENHANCE_RING_FRAMES = 1200

WEB_DIR = Path(__file__).resolve().parent / "web"
ENV_PATH = Path(__file__).resolve().parent / ".env"
REF_AUDIO_DIR = Path(__file__).resolve().parent / "models" / "ref_audio"
ALLOWED_AUDIO_SUFFIX = {".wav", ".mp3", ".flac", ".m4a", ".ogg"}
MAX_UPLOAD_BYTES = 20 * 1024 * 1024  # 20MB，参考音频 3-10s 绰绰有余

LLMStream = Callable[..., AsyncIterator[str]]  # (text, turn=..., history=...) -> 流式增量
TTSFn = Callable[[str, Any], Awaitable[bytes]]


def pcm_metrics(pcm: bytes) -> dict[str, float]:
    """返回一段 mono int16 PCM 的时长与响度，用于诊断「识别为空」。"""
    usable = len(pcm) // 2 * 2
    if usable == 0:
        return {"ms": 0.0, "peak_dbfs": -120.0, "rms_dbfs": -120.0}
    samples = np.frombuffer(pcm[:usable], dtype=np.int16).astype(np.float32)
    peak = float(np.abs(samples).max())
    rms = float(np.sqrt((samples**2).mean()))

    def to_db(value: float) -> float:
        return round(20 * math.log10(value / 32768), 1) if value > 0 else -120.0

    return {
        "ms": round(len(samples) / 16.0, 1),  # 16 kHz -> 每毫秒 16 个样本
        "peak_dbfs": to_db(peak),
        "rms_dbfs": to_db(rms),
    }


class Session:
    """单个 WebSocket 连接的会话状态。"""

    def __init__(
        self,
        ws: WebSocket,
        *,
        llm_stream: LLMStream,
        tts_fn: TTSFn,
        asr: CloudASRClient,
        vad: VoiceActivityDetector,
        phrase_cache: Any | None = None,
        enhance: bool | None = None,
    ) -> None:
        self.ws = ws
        self.asr = asr
        self.vad = vad
        self.phrase_cache = phrase_cache
        # 非模型降噪（audio/enhance.py）。默认**双路**：VAD 吃原始帧，ASR 吃降噪帧。
        #
        # 早期版本把降噪放在 VAD 之前，实测是负收益：真实麦克风环境音上
        # 误触发 0 → 2.24 次/10min、端点 P95 341 → 919 ms、打断 P95 510 → 1548 ms。
        # 根因是降噪残差电平跨度 21 dB，VAD 的 20 分位噪声底被学到 -70.8 dBFS，
        # +8 dB 的能量门形同虚设；且残差在 Silero 眼里比原始噪声更像语音。
        # 降噪对 ASR 仍是正收益（噪声场景平均 SNR +6.40 dB），所以保留在 ASR 前。
        #
        # enhance=None 表示「按配置」，True/False 用于测试与应急强制开关。
        # global_config.enhance.vad_input=true 可回到「VAD 也吃降噪帧」的旧行为。
        enabled = global_config.enhance.enabled if enhance is None else bool(enhance)
        self.enhancer = build_enhancer(global_config.enhance) if enabled else None
        self._enhance_vad = bool(getattr(global_config.enhance, "vad_input", False))
        self._enhance_failed = False
        self._enhance_ms_total = 0.0
        self._enhance_frames = 0
        self._enhance_warmup_dropped = 0
        # 增强输出按帧序号缓存，供 ASR 取「与 VAD 片段同范围」的降噪音频。
        # 增强器有固定 2 帧内容延迟（实测：输入帧 10 的脉冲出现在输出帧 12），
        # 取用时按 ENHANCE_DELAY_FRAMES 偏移；尾部不足的帧用原始音频补齐。
        self._enhance_ring: collections.deque[tuple[int, bytes | None]] = collections.deque(
            maxlen=ENHANCE_RING_FRAMES)
        self._frame_seq = 0
        self.pipeline = VoicePipeline(send_json=self.send, llm_stream=llm_stream,
                                      tts_fn=tts_fn, phrase_cache=phrase_cache)
        self._send_lock = asyncio.Lock()
        self._play_until = 0.0
        self._started = False
        self._tasks: set[asyncio.Task] = set()

    async def send(self, event: dict[str, Any]) -> None:
        """所有事件经此出口，顺带维护 AI 是否仍在播放的时间窗。"""
        async with self._send_lock:
            await self.ws.send_json(event)
            kind = event.get("type")
            if kind == "audio":
                pcm = base64.b64decode(event["data"])
                sample_rate = event.get("sample_rate", 16000)
                duration = len(pcm) / (2 * sample_rate)
                # 累加排队时长而不是覆盖：前端按序播放，后到的一包要排在
                # 之前未播完的音频之后（P1-1：覆盖写会让打断窗口偏短）
                self._play_until = max(time.monotonic(), self._play_until) + duration
            elif kind == "stop":
                self._play_until = 0.0

    def _is_playing(self) -> bool:
        return time.monotonic() < self._play_until

    def _enhance(self, pcm: bytes) -> bytes | None:
        """把一帧送进降噪器并写入环形缓冲；返回 None 表示这一帧还在预热期。

        三条硬约束，缺一不可：
        1. **帧长不符不介入**：增强器只吃 512 样本帧，尺寸不对时原样透传，
           行为与优化前完全一致。
        2. **预热期标记为 None**：增强器前 4 次调用输出的是全零占位帧。
           双路模式下 VAD 根本不吃降噪帧，所以预热期不再丢帧（连接刚建立时
           丢 128 ms 音频没有任何收益）；只有 `vad_input=true` 的旧模式才丢。
        3. **异常即回退**：降噪是增益不是必需项。任何异常都立刻在本会话内
           关闭降噪并透传原始音频，绝不让一次 DSP 故障把整条语音链路带崩。
        """
        if self._enhance_failed or self.enhancer is None:
            return pcm
        if len(pcm) != FRAME_BYTES:
            return pcm
        try:
            started = time.perf_counter()
            out = self.enhancer.process_frame(pcm)
            self._enhance_ms_total += (time.perf_counter() - started) * 1000
            self._enhance_frames += 1
        except Exception as exc:  # noqa: BLE001 - 降噪故障必须降级而不是中断会话
            self._enhance_failed = True
            print(f"[enhance] 降噪异常，本会话已回退为透传: {type(exc).__name__}: {exc}",
                  flush=True)
            return pcm
        if not self.enhancer.primed:
            self._enhance_warmup_dropped += 1
            return None
        return out

    def _enhanced_segment(self, start_frame: int, raw: bytes) -> bytes:
        """取出与 VAD 片段同范围的降噪音频；取不到就原样返回原始片段。

        增强器有固定 2 帧内容延迟：原始帧 N 的降噪结果要到第 N+2 次调用才产出。
        VAD 片段在「发射那一帧」就交出来，此时最后 2 帧的降噪结果还没产出 ——
        用原始音频补齐尾部，不为了 64 ms 的对齐去推迟 ASR。
        """
        if self._enhance_failed or self.enhancer is None:
            return raw
        n_frames = len(raw) // FRAME_BYTES
        if n_frames <= 0:
            return raw
        index = {frame: data for frame, data in self._enhance_ring if data is not None}
        chunks: list[bytes] = []
        for offset in range(n_frames):
            data = index.get(start_frame + offset)
            chunks.append(data if data is not None
                          else raw[offset * FRAME_BYTES:(offset + 1) * FRAME_BYTES])
        return b"".join(chunks)

    async def handle_frame(self, pcm: bytes) -> None:
        if not self._started:
            await self.pipeline.start()
            self._started = True
        seq = self._frame_seq
        self._frame_seq += 1
        enhanced = self._enhance(pcm)
        # 环形缓冲按「**输入**帧序号」存：第 seq 次调用的输出含的是输入帧
        # seq - ENHANCE_DELAY_FRAMES 的内容（脉冲实测：输入帧 10 出现在输出帧 12）。
        # 存成输入帧号，_enhanced_segment 就能直接按 VAD 给的原始帧号查。
        self._enhance_ring.append((seq - ENHANCE_DELAY_FRAMES, enhanced))

        if self._enhance_vad:
            # 旧模式：VAD 也吃降噪帧。预热期照旧丢帧（占位静音会污染噪声底）。
            if enhanced is None:
                return
            result = self.vad.process_frame(enhanced, ai_playing=self._is_playing())
        else:
            # 默认双路：VAD 吃原始帧 —— 零额外延迟，也不会被降噪残差带偏。
            result = self.vad.process_frame(pcm, ai_playing=self._is_playing())

        if result.rejected:
            print(f"[vad] 片段被丢弃: {result.rejected}", flush=True)
        if result.barge_in:
            await self.pipeline.interrupt("barge-in")
            await self.send({"type": "status", "state": "barge-in"})
        if result.segment:
            asr_pcm = result.segment
            if not self._enhance_vad and result.segment_start_frame is not None:
                asr_pcm = self._enhanced_segment(result.segment_start_frame, result.segment)
            task = asyncio.create_task(self._handle_utterance(asr_pcm))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

    async def _handle_utterance(self, segment: bytes) -> None:
        # 双保险（P1-4）：VAD 已按 max_speech_ms 切段，这里再截断一次，
        # 防止注入路径直接送入超长音频（腾讯云一句话识别 ≤60s/3MB）
        max_bytes = global_config.audio.sample_rate * 2 * 30
        if len(segment) > max_bytes:
            segment = segment[:max_bytes]
        vad_ms = len(segment) / FRAME_BYTES * FRAME_MS
        started = time.perf_counter()
        metrics = pcm_metrics(segment)
        try:
            text = await self.asr.transcribe(segment)
            asr_ms = (time.perf_counter() - started) * 1000
            print(
                f"[asr] 段长={metrics['ms']:.0f}ms peak={metrics['peak_dbfs']:.1f}dBFS "
                f"rms={metrics['rms_dbfs']:.1f}dBFS 耗时={asr_ms:.0f}ms 文本长度={len(text.strip())}",
                flush=True,
            )
            await self.send({"type": "asr_text", "text": text, "turn_id": self.pipeline.turn_id})
            if not text.strip():
                # 空识别几乎都源于音频本身：太轻、太短，或麦克风没真正收音。
                hint = (
                    "麦克风几乎没有声音（peak < -45 dBFS），请检查系统输入设备和静音键"
                    if metrics["peak_dbfs"] < -45
                    else "这段语音没识别出文字，请靠近麦克风再说一次"
                )
                await self.send({"type": "status", "state": "empty-asr"})
                await self.send({"type": "error", "message": f"ASR 返回空文本：{hint}"})
                return
            await self.pipeline.submit_user_text(text, vad_ms=vad_ms, asr_ms=asr_ms)
        except Exception as exc:
            print(
                f"[asr] 失败 段长={metrics['ms']:.0f}ms peak={metrics['peak_dbfs']:.1f}dBFS 错误={exc}",
                flush=True,
            )
            await self.send({"type": "error", "message": str(exc)})

    async def close(self) -> None:
        if self.enhancer is not None:
            avg = (self._enhance_ms_total / self._enhance_frames) if self._enhance_frames else 0.0
            print(
                f"[enhance] 会话结束: 帧数={self._enhance_frames} "
                f"平均耗时={avg:.3f}ms/帧 预热丢帧={self._enhance_warmup_dropped} "
                f"压制敲击={getattr(self.enhancer, 'clicks_suppressed', 0)} "
                f"回退={self._enhance_failed}",
                flush=True,
            )
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        # 必须 await 被取消的任务并吞掉 CancelledError，
        # 否则异常会在 TestClient 的 exit stack / 服务关闭时冒泡
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        # P0 资源泄漏修复：只用 self._started 判断会漏掉「纯文本会话」——
        # submit_user_text 会启动 pipeline 的两个消费者协程，但 handle_frame 从未
        # 执行，self._started 仍是 False，于是 tts-worker / play-worker 永久存活。
        # 判据改成「本会话或 pipeline 任一方已启动」。
        if self._started or self.pipeline.started:
            try:
                await self.pipeline.stop()
            except Exception as exc:  # noqa: BLE001 - 关闭阶段不再向上抛
                print(f"[session] 关闭 pipeline 时忽略错误: {exc}", flush=True)
        if hasattr(self.asr, "aclose"):
            await self.asr.aclose()


async def _rebuild_clients(deps: dict[str, Any]) -> None:
    """配置热重载后重建 LLM/ASR/TTS 客户端（旧客户端先关闭，连接随之刷新）。

    仅当对应客户端不是外部注入（即由本模块按全局配置创建）时才重建；
    测试注入的 Mock 客户端保持原样，不被覆盖。
    """
    if deps.get("llm_client") is not None:
        old = deps["llm_client"]
        deps["llm_client"] = build_llm_client()
        deps["llm_stream"] = deps["llm_client"].stream
        if hasattr(old, "aclose"):
            try:
                await old.aclose()
            except Exception:
                pass
    if deps.get("tts_client") is not None:
        old = deps["tts_client"]
        deps["tts_client"] = GPTSovitsTTS()
        deps["tts_fn"] = deps["tts_client"].synthesize
        if hasattr(old, "aclose"):
            try:
                await old.aclose()
            except Exception:
                pass
    if deps.get("asr_client") is not None and deps.get("asr_injected") is not True:
        old = deps["asr_client"]
        deps["asr_client"] = CloudASRClient()
        if hasattr(old, "aclose"):
            try:
                await old.aclose()
            except Exception:
                pass
    print("[config] 客户端已按新配置重建", flush=True)


def _convert_to_16k_mono_wav(source: Path) -> Path:
    """任意格式音频 -> 16kHz mono 16-bit wav（覆盖同名 .wav）。

    wav 直接用 wave+scipy 处理；mp3 等压缩格式交给 ffmpeg（有则转，无则报错提示）。
    """
    target = source.with_suffix(".16k.wav")
    if source.suffix.lower() == ".wav":
        with wave.open(str(source), "rb") as wf:
            sr = wf.getframerate()
            channels = wf.getnchannels()
            width = wf.getsampwidth()
            raw = wf.readframes(wf.getnframes())
        if width != 2:
            raise ValueError(f"仅支持 16-bit wav，实际 {width * 8}-bit；请用 ffmpeg 转 mp3 后重试")
        samples = np.frombuffer(raw, dtype="<i2").astype(np.float64)
        if channels > 1:
            samples = samples.reshape(-1, channels).mean(axis=1)
        if sr != 16000:
            samples = resample_poly(samples, 16000, sr)
        samples = np.clip(np.rint(samples), -32768, 32767).astype("<i2")
        with wave.open(str(target), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            wf.writeframes(samples.tobytes())
    else:
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg is None:
            raise ValueError("服务器未安装 ffmpeg，无法转换压缩音频；请上传 wav 格式")
        import subprocess
        result = subprocess.run(
            [ffmpeg, "-y", "-i", str(source), "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", str(target)],
            capture_output=True, timeout=60,
        )
        if result.returncode != 0:
            raise ValueError(f"ffmpeg 转换失败: {result.stderr.decode(errors='replace')[:200]}")
    return target


def _wav_duration_seconds(path: Path) -> float:
    try:
        with wave.open(str(path), "rb") as wf:
            return wf.getnframes() / wf.getframerate()
    except Exception:
        return 0.0


def _audio_metrics(path: Path) -> dict[str, Any]:
    """读 wav 的真实内容特征，用于判定「上传后到底有没有声音」。

    只报时长不看波形是上一版的缺陷：静音文件、全零文件、解码失败都会
    「上传成功」，用户在页面上看到 5.7 秒却听不到任何声音。这里给出
    peak / rms / 是否静音 / 是否削波，既用于服务端拒收，也回传给前端展示。
    """
    blank: dict[str, Any] = {
        "duration_s": 0.0, "sample_rate": 0, "channels": 0,
        "peak": 0, "peak_dbfs": -120.0, "rms": 0.0,
        "silent": True, "clipped": False,
    }
    try:
        with wave.open(str(path), "rb") as wf:
            sr, channels, frames = wf.getframerate(), wf.getnchannels(), wf.getnframes()
            raw = wf.readframes(frames)
    except Exception as exc:  # 文件损坏 / 不是合法 wav
        blank["error"] = str(exc)
        return blank
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float64)
    if samples.size == 0:
        return blank
    peak = float(np.abs(samples).max())
    rms = float(np.sqrt((samples * samples).mean()))
    return {
        "duration_s": round(frames / sr, 2) if sr else 0.0,
        "sample_rate": sr,
        "channels": channels,
        "peak": int(peak),
        "peak_dbfs": round(20 * math.log10(max(peak, 1) / 32768), 1),
        "rms": round(rms, 1),
        # 16-bit 满量程 32768：peak<200 约 -44dBFS，人耳已近乎不可闻
        "silent": peak < 200 or rms < 20,
        "clipped": peak >= 32700,
    }


def _probe_port(api_url: str, timeout: float = 1.5) -> tuple[bool, str]:
    """秒级端口探活（不触发任何推理）。返回 (是否在线, 说明)。"""
    from urllib.parse import urlparse

    url = urlparse(api_url)
    host = url.hostname or "127.0.0.1"
    port = url.port or 80
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, "在线"
    except OSError:
        return False, f"9880 端口未在线：请先在 D:\\GPT-SoVITS 启动 api_v2.py（{host}:{port}）"


def _pcm16_to_wav(pcm: bytes, sample_rate: int = 16000) -> bytes:
    """把 16k mono PCM16 包成 wav，供前端 <audio> 直接播放。"""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue()


async def _test_llm(deps: dict[str, Any]) -> dict[str, Any]:
    """DeepSeek 连通性：无 Key 提示配置；有 Key 发一次 1-token 请求。"""
    if not global_config.llm.api_key:
        return {"ok": False, "message": "尚未配置 LLM_API_KEY（platform.deepseek.com 申请）"}
    client = deps.get("llm_client")
    if client is None or not hasattr(client, "stream"):
        return {"ok": False, "message": "LLM 客户端不可用（可能被测试注入覆盖）"}
    started = time.perf_counter()
    try:
        got = ""
        async for delta in client.stream("请只回复：好", max_tokens=1):
            got += delta
            if got:
                break
        ms = (time.perf_counter() - started) * 1000
        return {"ok": True, "message": f"DeepSeek 连通正常（首包 {ms:.0f} ms）"}
    except Exception as exc:
        return {"ok": False, "message": f"DeepSeek 连接失败: {exc}"}


async def _test_asr(deps: dict[str, Any]) -> dict[str, Any]:
    """腾讯云 ASR 鉴权：发一段 0.2s 静音，鉴权失败/成功都由服务端响应判定。"""
    issue = global_config.asr.credential_issue()
    if issue is not None:
        return {"ok": False, "message": issue}
    client = deps.get("asr_client")
    if client is None or not hasattr(client, "transcribe"):
        return {"ok": False, "message": "ASR 客户端不可用（可能被测试注入覆盖）"}
    try:
        await client.transcribe(b"\x00\x00" * 3200)  # 0.2s 静音
        return {"ok": True, "message": "腾讯云 ASR 鉴权成功（静音返回空文本属正常）"}
    except Exception as exc:
        text = str(exc)
        if "AuthFailure" in text or "Signature" in text or "SecretId" in text:
            return {"ok": False, "message": f"鉴权失败，请检查密钥: {text[:200]}"}
        return {"ok": False, "message": f"ASR 调用失败: {text[:200]}"}


async def _test_tts(deps: dict[str, Any]) -> dict[str, Any]:
    """GPT-SoVITS 连通性：**只做秒级端口探活**。

    上一版在已配置参考音频时会顺手跑一次完整合成，而 v5turbo + LoRA 在本机
    首包要 50-100 秒，健康点因此长时间停在灰色、超时后判定为红——把「引擎很慢」
    误报成「引擎连不上」。真正的出声验证拆到 /api/test-tts-synth（用户显式点击）。
    """
    cfg = global_config.gpt_sovits
    online, message = _probe_port(cfg.api_url)
    if not online:
        return {"ok": False, "message": message, "probe": "port"}

    if not (cfg.ref_audio_path and cfg.prompt_text):
        return {
            "ok": True,
            "message": "9880 在线，但参考音频/台词未配全，暂无法合成",
            "probe": "port",
        }
    ref = Path(cfg.ref_audio_path)
    if not ref.exists():
        return {
            "ok": False,
            "message": f"9880 在线，但参考音频文件不存在：{ref}",
            "probe": "port",
        }
    return {
        "ok": True,
        "message": "9880 在线（探活 1.5s 内返回；真正出声请点「试听合成」）",
        "probe": "port",
    }


async def _test_tts_synth(deps: dict[str, Any], text: str) -> dict[str, Any]:
    """真跑一次合成并把音频回传，用于「试听合成」按钮。

    慢是客观事实（本机首包 50-100s、热机 3-10s），所以：
    1. 与健康点彻底分离，不拖累状态指示；
    2. 返回耗时与波形指标，让「没声音」可被证伪（静音会直接判 fail）。
    """
    client = deps.get("tts_client")
    if client is None or not hasattr(client, "synthesize"):
        return {"ok": False, "message": "TTS 客户端不可用（测试注入覆盖）"}
    online, message = _probe_port(global_config.gpt_sovits.api_url)
    if not online:
        return {"ok": False, "message": message}
    started = time.perf_counter()
    try:
        pcm = await client.synthesize(text)
    except Exception as exc:
        elapsed = (time.perf_counter() - started) * 1000
        return {"ok": False, "message": f"合成失败（{elapsed:.0f} ms）: {str(exc)[:200]}"}
    elapsed = (time.perf_counter() - started) * 1000
    peak = int(np.abs(np.frombuffer(pcm, dtype="<i2")).max()) if pcm else 0
    duration = len(pcm) / (2 * 16000)
    if peak < 200:
        return {
            "ok": False,
            "message": f"合成返回静音（peak={peak}）：检查参考音频/台词是否匹配",
            "elapsed_ms": round(elapsed),
        }
    return {
        "ok": True,
        "message": f"合成成功：{duration:.2f} 秒，峰值 {peak}，耗时 {elapsed / 1000:.1f} 秒",
        "elapsed_ms": round(elapsed),
        "duration_s": round(duration, 2),
        "peak": peak,
        "sample_rate": 16000,
        "audio_b64": base64.b64encode(_pcm16_to_wav(pcm)).decode(),
    }


async def _warmup(deps: dict[str, Any]) -> None:
    if not global_config.warmup:
        print("[warmup] 已在 .env 中关闭", flush=True)
        return
    try:
        # 预热实例存入 deps 复用（工具瑕疵 4）：否则每个连接还要再加载一次 ONNX
        vad_instance = deps["vad_factory"]()
        vad_instance.warmup()
        deps["vad_instance"] = vad_instance
    except Exception as exc:
        print(f"[warmup] VAD 跳过: {exc}", flush=True)
    for key in ("llm_client", "tts_client", "asr_client"):
        client = deps.get(key)
        if client is None or not hasattr(client, "warmup"):
            continue
        if key == "tts_client":
            # TTS 预热 = 真跑一次合成。v5turbo+LoRA 本机冷启动 100-180s，
            # 同步 await 会把 uvicorn 的 startup 拖住整个时长（页面根本打不开）。
            # 改为后台任务：面板秒起，预热结果只进日志。
            async def _tts_warmup(c=client) -> None:
                try:
                    await c.warmup()
                except Exception as exc:  # noqa: BLE001
                    print(f"[warmup] tts_client 跳过: {exc}", flush=True)

            asyncio.create_task(_tts_warmup())
            print("[warmup] GPT-SoVITS 预热转入后台，不阻塞启动", flush=True)
            continue
        try:
            await client.warmup()
        except Exception as exc:
            print(f"[warmup] {key} 跳过: {exc}", flush=True)


def _build_phrase_cache() -> Any | None:
    """句级 TTS 缓存：目录/上限来自配置，默认落在 ai_iteration/cache/tts_phrases。

    缓存键包含音色/语速上下文（参考音频、逐字稿、语言、权重、引擎地址、speed），
    所以换音色后旧音频不会被复用，不会串音。
    """
    cfg = global_config.gpt_sovits
    if not cfg.cache_enabled:
        return None
    from tts.phrase_cache import TtsPhraseCache, voice_key

    directory = Path(cfg.cache_dir) if cfg.cache_dir else (
        Path(__file__).resolve().parent / "ai_iteration" / "cache" / "tts_phrases")
    voice = voice_key(
        api_url=cfg.api_url, ref_audio_path=cfg.ref_audio_path,
        prompt_text=cfg.prompt_text, prompt_lang=cfg.prompt_lang,
        text_lang=cfg.text_lang, gpt_weights=cfg.gpt_weights,
        sovits_weights=cfg.sovits_weights,
    )
    try:
        return TtsPhraseCache(directory, voice=voice, speed=cfg.speed_factor,
                              max_bytes=max(1, cfg.cache_max_mb) * 1024 * 1024)
    except Exception as exc:  # noqa: BLE001 - 缓存不可用不应阻断语音链路
        print(f"[cache] 句级 TTS 缓存初始化失败，已跳用: {exc}", flush=True)
        return None


def create_app(
    *,
    llm_stream: LLMStream | None = None,
    tts_fn: TTSFn | None = None,
    asr: CloudASRClient | None = None,
    vad: VoiceActivityDetector | None = None,
    enhance: bool | None = None,
) -> FastAPI:
    llm_client = None
    tts_client = None
    if llm_stream is None:
        llm_client = build_llm_client()
        llm_stream = llm_client.stream
    if tts_fn is None:
        tts_client = GPTSovitsTTS()
        tts_fn = tts_client.synthesize
    asr_client = asr if asr is not None else CloudASRClient()
    vad_factory = (lambda: vad) if vad is not None else (lambda: VoiceActivityDetector())

    deps: dict[str, Any] = {
        "llm_stream": llm_stream,
        "tts_fn": tts_fn,
        "asr_client": asr_client,
        "vad_factory": vad_factory,
        "enhance": enhance,              # None=按配置；测试可强制开关
        "llm_client": llm_client,
        "tts_client": tts_client,
        "asr_injected": asr is not None,   # 外部注入的 Mock 不参与热重载重建
        "phrase_cache": _build_phrase_cache(),
    }

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # 预热复用同一个 VAD 实例（工具瑕疵 4）：预热产物存入 deps，
        # WebSocket 连接时优先取用，避免每次连接重新加载 ONNX
        await _warmup(deps)
        yield
        for key in ("llm_client", "tts_client", "asr_client"):
            client = deps.get(key)
            if client is not None and hasattr(client, "aclose"):
                await client.aclose()

    app = FastAPI(title="低延迟语音交互系统", lifespan=lifespan)
    app.state.deps = deps

    @app.get("/")
    async def index() -> FileResponse:
        return FileResponse(WEB_DIR / "index.html")

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok", "sample_rate": "16000", "channels": "1", "sample_width": "2"}

    # ---------------- 配置面板 API ----------------

    @app.get("/api/config")
    async def get_config() -> dict[str, Any]:
        """当前配置快照：敏感键只回掩码，其余明文；附带「是否已配置」标记。

        以 .env 文件内容为准（而非运行时单例），保证「保存后立刻 GET」能看到最新值；
        文件里没有的键回落到运行时配置的当前值。
        """
        file_values = read_env_file(ENV_PATH)
        cfg = global_config

        def pick(key: str, current: str) -> str:
            return file_values.get(key, current)

        fields: dict[str, Any] = {
            "LLM_API_KEY": mask_secret(pick("LLM_API_KEY", cfg.llm.api_key)),
            "LLM_MODEL": pick("LLM_MODEL", cfg.llm.model),
            "LLM_BASE_URL": pick("LLM_BASE_URL", cfg.llm.base_url),
            "ASR_SECRET_ID": mask_secret(pick("ASR_SECRET_ID", cfg.asr.secret_id)),
            "ASR_SECRET_KEY": mask_secret(pick("ASR_SECRET_KEY", cfg.asr.secret_key)),
            "GPT_SOVITS_API_URL": pick("GPT_SOVITS_API_URL", cfg.gpt_sovits.api_url),
            "GPT_SOVITS_REF_AUDIO": pick("GPT_SOVITS_REF_AUDIO", cfg.gpt_sovits.ref_audio_path),
            "GPT_SOVITS_PROMPT_TEXT": pick("GPT_SOVITS_PROMPT_TEXT", cfg.gpt_sovits.prompt_text),
            "GPT_SOVITS_PROMPT_LANG": pick("GPT_SOVITS_PROMPT_LANG", cfg.gpt_sovits.prompt_lang),
            "GPT_SOVITS_TEXT_LANG": pick("GPT_SOVITS_TEXT_LANG", cfg.gpt_sovits.text_lang),
            "GPT_SOVITS_SPEED_FACTOR": pick("GPT_SOVITS_SPEED_FACTOR", str(cfg.gpt_sovits.speed_factor)),
        }
        return {
            "fields": fields,
            "configured": {
                "LLM_API_KEY": bool(pick("LLM_API_KEY", cfg.llm.api_key)),
                "ASR_SECRET_ID": bool(pick("ASR_SECRET_ID", cfg.asr.secret_id)),
                "ASR_SECRET_KEY": bool(pick("ASR_SECRET_KEY", cfg.asr.secret_key)),
                "GPT_SOVITS_REF_AUDIO": bool(pick("GPT_SOVITS_REF_AUDIO", cfg.gpt_sovits.ref_audio_path)),
                "GPT_SOVITS_PROMPT_TEXT": bool(pick("GPT_SOVITS_PROMPT_TEXT", cfg.gpt_sovits.prompt_text)),
            },
            "env_file_exists": ENV_PATH.exists(),
        }

    @app.post("/api/config")
    async def post_config(payload: dict[str, Any]) -> JSONResponse:
        """合并写入 .env（保留注释与未修改项）并热重载配置与客户端。

        掩码值（含 *）或空值表示「不修改」，不会覆盖已有配置。
        """
        updates: dict[str, str] = {}
        rejected: list[str] = []
        for key, value in (payload.get("fields") or {}).items():
            key = str(key).strip()
            if key not in EDITABLE_KEYS:
                rejected.append(key)
                continue
            text = "" if value is None else str(value).strip()
            if not text or (key in SENSITIVE_KEYS and is_masked(text)):
                continue  # 未修改
            updates[key] = text
        if not updates:
            return {
                "ok": True,
                "written": [],
                "rejected": rejected,
                "message": "没有需要写入的配置（掩码/空值视为不修改）",
            }

        write_env_file(ENV_PATH, updates)
        reload_config()
        await _rebuild_clients(deps)

        # 若参考音频路径更新了，同步给 TTS 客户端
        return {
            "ok": True,
            "written": sorted(updates.keys()),
            "rejected": rejected,
            "message": "配置已保存并热重载生效",
        }

    @app.post("/api/upload-ref-audio")
    async def upload_ref_audio(
        file: UploadFile = File(...),
        prompt_text: str | None = Form(None),
    ) -> JSONResponse:
        """上传参考音频：保存到 models/ref_audio/，重采样为 16k mono wav，并回填 .env 路径。

        prompt_text 可选：一并提交时同步写入逐字稿，避免「换了音频没换台词」导致音色跑偏。
        """
        suffix = Path(file.filename or "").suffix.lower()
        if suffix not in ALLOWED_AUDIO_SUFFIX:
            return JSONResponse(status_code=400, content={
                "ok": False,
                "message": f"不支持的格式 {suffix or '(无后缀)'}，请上传 {'/'.join(sorted(ALLOWED_AUDIO_SUFFIX))}",
            })
        data = await file.read()
        if len(data) > MAX_UPLOAD_BYTES:
            return JSONResponse(status_code=400, content={
                "ok": False, "message": "文件超过 20MB 上限，参考音频 3-10 秒即可",
            })

        REF_AUDIO_DIR.mkdir(parents=True, exist_ok=True)
        raw_path = REF_AUDIO_DIR / f"ref_upload{suffix}"
        raw_path.write_bytes(data)

        try:
            wav_path = _convert_to_16k_mono_wav(raw_path)
        except Exception as exc:
            return JSONResponse(status_code=400, content={
                "ok": False, "message": f"音频解码失败: {exc}",
            })

        # 客观校验：解码出来到底有没有声音、多长。静音必须在「上传成功」之前就拦下。
        metrics = _audio_metrics(wav_path)
        if metrics["silent"]:
            return JSONResponse(status_code=400, content={
                "ok": False,
                "metrics": metrics,
                "message": (
                    f"上传的音频解码后是静音（峰值 {metrics['peak']}，RMS {metrics['rms']}）。"
                    "请确认原文件本身能出声，或换一条干净的 wav 重试。"
                ),
            })

        warnings: list[str] = []
        if metrics["duration_s"] < 3:
            warnings.append(f"时长仅 {metrics['duration_s']} 秒，参考音频建议 3-10 秒")
        elif metrics["duration_s"] > 10:
            warnings.append(f"时长 {metrics['duration_s']} 秒偏长，参考音频建议 3-10 秒")
        if metrics["clipped"]:
            warnings.append("检测到削波（峰值接近满量程），建议降低录音音量重录")

        # 回填 .env 与运行时配置（绝对路径，供 9880 的 GPT-SoVITS 进程读取）
        updates = {"GPT_SOVITS_REF_AUDIO": str(wav_path)}
        transcript = (prompt_text or "").strip()
        if transcript:
            updates["GPT_SOVITS_PROMPT_TEXT"] = transcript
        write_env_file(ENV_PATH, updates)
        reload_config()
        await _rebuild_clients(deps)

        return {
            "ok": True,
            "path": str(wav_path),
            "duration_s": metrics["duration_s"],
            "sample_rate": 16000,
            "peak": metrics["peak"],
            "peak_dbfs": metrics["peak_dbfs"],
            "rms": metrics["rms"],
            "metrics": metrics,
            "prompt_text_saved": bool(transcript),
            "warnings": warnings,
            "message": f"已保存并回填路径（{metrics['duration_s']:.1f} 秒，峰值 {metrics['peak']}）",
        }

    @app.get("/api/ref-audio")
    async def get_ref_audio() -> FileResponse:
        """返回当前参考音频文件，供前端试听。"""
        path = Path(global_config.gpt_sovits.ref_audio_path or "")
        if not path.exists():
            return JSONResponse(status_code=404, content={"detail": "尚未配置参考音频"})
        return FileResponse(path, media_type="audio/wav")

    @app.post("/api/test-connection")
    async def test_connection(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """一键连通性检测：LLM（DeepSeek）、ASR（腾讯云鉴权）、TTS（9880 端口）。"""
        target = (payload or {}).get("target", "all")
        results: dict[str, Any] = {}
        if target in {"all", "llm"}:
            results["llm"] = await _test_llm(deps)
        if target in {"all", "asr"}:
            results["asr"] = await _test_asr(deps)
        if target in {"all", "tts"}:
            results["tts"] = await _test_tts(deps)
        return results

    @app.post("/api/test-tts-synth")
    async def test_tts_synth(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """慢速真实合成（显式点击才触发），返回 wav(base64) 供前端直接试听。"""
        text = str((payload or {}).get("text") or "你好，我是大肥鱼。").strip()[:120]
        return await _test_tts_synth(deps, text)

    @app.get("/api/status")
    async def status() -> dict[str, Any]:
        """首页状态徽章的权威来源：只做秒级检查，不做任何推理。

        「未连接」这个静态默认值曾长期挂在首页——它从不反映真实状态，
        用户看到红/灰都无从判断究竟是服务没起、还是引擎没起、还是没配密钥。
        """
        cfg = global_config
        online, message = _probe_port(cfg.gpt_sovits.api_url)
        ref_path = Path(cfg.gpt_sovits.ref_audio_path) if cfg.gpt_sovits.ref_audio_path else None
        asr_issue = cfg.asr.credential_issue()
        return {
            "server": {"ok": True},
            "llm": {
                "ok": bool(cfg.llm.api_key),
                "message": "已配置" if cfg.llm.api_key else "未配置 LLM_API_KEY",
            },
            "asr": {
                "ok": asr_issue is None,
                "message": "已配置" if asr_issue is None else asr_issue,
            },
            "tts": {"ok": online, "message": message},
            "enhance": {
                "ok": bool(cfg.enhance.enabled),
                "message": ("已启用（VAD 之前生效，固定延迟 64 ms）"
                            if cfg.enhance.enabled else "已关闭（逐帧透传）"),
            },
            "ref_audio": _audio_metrics(ref_path) if ref_path and ref_path.exists() else None,
            "tts_cache": (deps["phrase_cache"].info()
                          if deps.get("phrase_cache") is not None else {"enabled": False}),
            "ready": bool(online and cfg.llm.api_key and asr_issue is None),
        }

    @app.websocket("/ws")
    async def websocket_endpoint(ws: WebSocket) -> None:
        await ws.accept()
        d = ws.app.state.deps
        session = Session(
            ws,
            llm_stream=d["llm_stream"],
            tts_fn=d["tts_fn"],
            asr=d["asr_client"],
            vad=d["vad_factory"](),
            phrase_cache=d.get("phrase_cache"),
            enhance=d.get("enhance"),
        )
        # 复用预热过的 VAD 实例（工具瑕疵 4）：避免每个连接重复加载 ONNX
        warm_vad = d.get("vad_instance")
        if warm_vad is not None:
            session.vad = warm_vad
        await session.send({"type": "status", "state": "ready"})
        try:
            while True:
                message = await ws.receive()
                if message["type"] == "websocket.disconnect":
                    break
                payload = message.get("bytes")
                if payload:
                    await session.handle_frame(payload)
                    continue
                text = message.get("text")
                if text:
                    try:
                        command = json.loads(text)
                    except json.JSONDecodeError:
                        continue
                    if command.get("type") == "stop":
                        await session.pipeline.interrupt("client-stop")
                    elif command.get("type") == "reset":
                        # 新会话：清空多轮记忆（P1-3 配套）
                        session.pipeline.history.clear()
                        await session.send({"type": "status", "state": "history-reset"})
                    elif command.get("type") == "text":
                        # 文本输入调试通道（P2-3）：无麦克风/无密钥时直接走 LLM→TTS
                        content = str(command.get("text", "")).strip()
                        if content:
                            await session.pipeline.submit_user_text(content)
                    elif command.get("type") == "close":
                        # 应用层优雅退出：先完成会话清理再返回，避免传输层断开时
                        # 清理协程被中途取消（TestClient/anyio portal 的取消时序问题）
                        break
        except WebSocketDisconnect:
            pass
        finally:
            await session.close()
            # 让出事件循环一次：TestClient（anyio portal）退出时会先 cancel 应用任务再等结果，
            # 若协程停在两个 await 之间会被取消并抛 CancelledError（barge-in 测试偶发失败的根源）
            await asyncio.sleep(0)

    return app


app = create_app()
