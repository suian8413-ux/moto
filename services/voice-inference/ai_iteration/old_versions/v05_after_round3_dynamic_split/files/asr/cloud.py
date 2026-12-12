"""云端一句话识别 ASR：腾讯云 SentenceRecognition + 可配置自定义 HTTP 端点。

- 输入：16kHz / 16-bit / 单声道 PCM（来自 VAD 切出的完整语音段）
- 腾讯云：TC3-HMAC-SHA256 签名，识别文本在 `Response.Result`
- 自定义：POST JSON {audio, format, sample_rate}，按点分路径提取文本
- 云端无模型预热，warmup() 仅做配置检查
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import time
import wave
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

import httpx

from config import ASRConfig, config as global_config

SERVICE = "asr"
ACTION = "SentenceRecognition"
VERSION = "2019-06-14"


class ASRError(RuntimeError):
    pass


def pcm_to_wav(pcm: bytes, sample_rate: int = 16000) -> bytes:
    """把 mono int16 PCM 封装成 WAV，供云端接口上传。"""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buffer.getvalue()


def _tc3_headers(
    secret_id: str,
    secret_key: str,
    payload: str,
    host: str,
    region: str,
) -> dict[str, str]:
    timestamp = int(time.time())
    date = datetime.fromtimestamp(timestamp, timezone.utc).strftime("%Y-%m-%d")
    content_type = "application/json; charset=utf-8"
    canonical_headers = f"content-type:{content_type}\nhost:{host}\n"
    signed_headers = "content-type;host"
    canonical_request = "\n".join([
        "POST", "/", "", canonical_headers, signed_headers,
        hashlib.sha256(payload.encode("utf-8")).hexdigest(),
    ])
    scope = f"{date}/{SERVICE}/tc3_request"
    string_to_sign = "\n".join([
        "TC3-HMAC-SHA256", str(timestamp), scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])
    key_date = hmac.new(("TC3" + secret_key).encode(), date.encode(), hashlib.sha256).digest()
    key_service = hmac.new(key_date, SERVICE.encode(), hashlib.sha256).digest()
    key_signing = hmac.new(key_service, b"tc3_request", hashlib.sha256).digest()
    signature = hmac.new(key_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "Authorization": (
            f"TC3-HMAC-SHA256 Credential={secret_id}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
        "Content-Type": content_type,
        "Host": host,
        "X-TC-Action": ACTION,
        "X-TC-Version": VERSION,
        "X-TC-Timestamp": str(timestamp),
        "X-TC-Region": region,
    }


def _dig(data: Any, path: str) -> Any:
    current = data
    for part in path.split("."):
        if not isinstance(current, dict) or part not in current:
            return None
        current = current[part]
    return current


class CloudASRClient:
    def __init__(
        self,
        cfg: ASRConfig | None = None,
        *,
        sample_rate: int = 16000,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.cfg = cfg or global_config.asr
        self.sample_rate = sample_rate
        self._transport = transport
        self._client: httpx.AsyncClient | None = None

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(20.0, connect=5.0, read=20.0),
                transport=self._transport,
            )
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()

    def _build_tencent_request(self, pcm: bytes) -> tuple[str, str, dict[str, str]]:
        if not self.cfg.secret_id or not self.cfg.secret_key:
            raise ASRError("缺少 ASR 密钥：请在 .env 设置 ASR_SECRET_ID / ASR_SECRET_KEY")
        wav = pcm_to_wav(pcm, self.sample_rate)
        import json
        payload = json.dumps({
            "EngSerViceType": self.cfg.model,
            "SourceType": 1,
            "VoiceFormat": "wav",
            "Data": base64.b64encode(wav).decode("ascii"),
            "DataLen": len(wav),
            "ProjectId": 0,
        }, ensure_ascii=False)
        host = urlparse(self.cfg.endpoint).netloc or "asr.tencentcloudapi.com"
        headers = _tc3_headers(self.cfg.secret_id, self.cfg.secret_key, payload, host, self.cfg.region)
        return self.cfg.endpoint, payload, headers

    def _build_custom_request(self, pcm: bytes) -> tuple[str, str, dict[str, str]]:
        if not self.cfg.custom_url:
            raise ASRError("ASR_PROVIDER=custom 时必须设置 ASR_CUSTOM_URL")
        import json
        wav = pcm_to_wav(pcm, self.sample_rate)
        payload = json.dumps({
            "audio": base64.b64encode(wav).decode("ascii"),
            "format": "wav",
            "sample_rate": self.sample_rate,
        })
        headers = {"Content-Type": "application/json"}
        if self.cfg.secret_key:
            headers["Authorization"] = f"Bearer {self.cfg.secret_key}"
        return self.cfg.custom_url, payload, headers

    async def transcribe(self, pcm: bytes, turn: object | None = None) -> str:
        """识别一段完整语音，返回文本。"""
        if not pcm:
            return ""
        provider = (self.cfg.provider or "tencent_cloud").lower()
        if provider in {"tencent_cloud", "tencent", "tencentcloud"}:
            url, payload, headers = self._build_tencent_request(pcm)
        elif provider == "custom":
            url, payload, headers = self._build_custom_request(pcm)
        else:
            raise ASRError(f"不支持的 ASR provider: {provider!r}")

        try:
            response = await self._get_client().post(url, content=payload.encode("utf-8"), headers=headers)
        except httpx.HTTPError as exc:
            raise ASRError(f"ASR 网络错误: {exc}") from exc
        if response.status_code >= 400:
            raise ASRError(f"ASR HTTP {response.status_code}: {response.text[:300]}")

        try:
            body = response.json()
        except ValueError as exc:
            raise ASRError(f"ASR 返回非 JSON: {response.text[:200]}") from exc

        if provider == "custom":
            text = _dig(body, self.cfg.custom_response_path)
            if not isinstance(text, str):
                raise ASRError(f"ASR 自定义响应路径未取到文本: {self.cfg.custom_response_path}")
            return text.strip()

        result = body.get("Response", {})
        if "Error" in result:
            error = result["Error"]
            raise ASRError(f"腾讯云 ASR 错误 {error.get('Code')}: {error.get('Message')}")
        # 实测响应字段是 Result（v2019-06-14 SentenceRecognition），不是 Text。
        # 旧代码只读 Text，于是无论说什么都得到空字符串——前端显示为一行空白「我：」，
        # 而鉴权、状态检查全部正常，很难怀疑到字段名。保留 Text 兼容旧的自定义端点。
        text = result.get("Result")
        if text is None:
            text = result.get("Text", "")
        return str(text).strip()

    async def warmup(self) -> bool:
        """云端无模型预热，仅做配置可用性检查。"""
        provider = (self.cfg.provider or "tencent_cloud").lower()
        if provider in {"tencent_cloud", "tencent", "tencentcloud"}:
            ok = bool(self.cfg.secret_id and self.cfg.secret_key)
        else:
            ok = bool(self.cfg.custom_url)
        print(f"[warmup] 云端 ASR 配置检查: {'通过' if ok else '未配置密钥/端点（不影响启动）'}", flush=True)
        return ok
