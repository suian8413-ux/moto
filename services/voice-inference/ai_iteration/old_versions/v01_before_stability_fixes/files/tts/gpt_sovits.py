"""GPT-SoVITS 本地 TTS 客户端（对接官方 api_v2.py 的 POST /tts）。

- 按句调用，text_split_method=cut0 关闭服务端内部分句，避免与我们分级切句重复；
- 服务端返回 WAV（默认 32kHz），统一解码/重采样为 16kHz / 16-bit / 单声道 PCM；
- 支持注入 httpx.MockTransport，便于无服务、无模型时做无麦联调；
- 由 pipeline 的单协程顺序调用，不会并发打爆显存。
"""
from __future__ import annotations

import io
import time
import wave
from typing import Any

import httpx
import numpy as np
from scipy.signal import resample_poly

from config import Config, GPTSovitsConfig, config as global_config

TARGET_SAMPLE_RATE = 16000


class TTSError(RuntimeError):
    """TTS 调用或音频解码失败。"""


def decode_wav_to_pcm16(data: bytes, target_sr: int = TARGET_SAMPLE_RATE) -> bytes:
    """WAV -> 16kHz mono int16 PCM。"""
    try:
        with wave.open(io.BytesIO(data), "rb") as wf:
            sr = wf.getframerate()
            channels = wf.getnchannels()
            width = wf.getsampwidth()
            raw = wf.readframes(wf.getnframes())
    except (wave.Error, EOFError) as exc:
        raise TTSError(f"GPT-SoVITS 返回的不是有效 WAV: {exc}") from exc

    if width != 2:
        raise TTSError(f"仅支持 16-bit WAV，实际 sampwidth={width}")
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float64)
    if samples.size == 0:
        raise TTSError("GPT-SoVITS 返回空音频")
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    if sr != target_sr:
        samples = resample_poly(samples, target_sr, sr)
    samples = np.clip(np.rint(samples), -32768, 32767).astype("<i2")
    return samples.tobytes()


class GPTSovitsTTS:
    def __init__(
        self,
        cfg: GPTSovitsConfig | None = None,
        *,
        global_cfg: Config | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.cfg = cfg or (global_cfg or global_config).gpt_sovits
        self.sample_rate = (global_cfg or global_config).audio.sample_rate
        self.endpoint = self.cfg.api_url.rstrip("/") + "/tts"
        self._transport = transport
        self._client: httpx.AsyncClient | None = None

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            timeout = self.cfg.timeout_s
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(timeout, connect=5.0, read=timeout),
                transport=self._transport,
            )
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()

    def _payload(self, text: str) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "text": text,
            "text_lang": self.cfg.text_lang,
            "prompt_lang": self.cfg.prompt_lang,
            "speed_factor": self.cfg.speed_factor,
            "text_split_method": "cut0",   # 关闭服务端内部分句，由 StreamSentenceSplitter 负责
            "batch_size": 1,
            "media_type": "wav",
            "streaming_mode": self.cfg.streaming_mode,
        }
        if self.cfg.ref_audio_path:
            payload["ref_audio_path"] = self.cfg.ref_audio_path
        if self.cfg.prompt_text:
            payload["prompt_text"] = self.cfg.prompt_text
        return payload

    async def synthesize(self, text: str, turn: object | None = None) -> bytes:
        """合成一句话，返回 16kHz mono PCM16。"""
        try:
            response = await self._get_client().post(self.endpoint, json=self._payload(text))
        except httpx.HTTPError as exc:
            raise TTSError(f"GPT-SoVITS 网络错误: {exc}") from exc
        if response.status_code >= 400:
            raise TTSError(f"GPT-SoVITS HTTP {response.status_code}: {response.text[:300]}")
        return decode_wav_to_pcm16(response.content, self.sample_rate)

    async def warmup(self) -> bool:
        """静默预热：短文本跑一次推理；无服务/无参考音频时跳过而不阻断启动。"""
        started = time.perf_counter()
        try:
            await self.synthesize("好")
            print(f"[warmup] GPT-SoVITS 预热完成 {(time.perf_counter() - started) * 1000:.1f} ms", flush=True)
            return True
        except Exception as exc:
            print(f"[warmup] GPT-SoVITS 预热跳过（不影响启动）: {exc}", flush=True)
            return False
