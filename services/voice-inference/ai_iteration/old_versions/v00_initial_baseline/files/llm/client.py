"""DeepSeek 流式 LLM 客户端（OpenAI 兼容 SSE 协议）。

- 逐 delta 产出文本，供 StreamSentenceSplitter 实时切句；
- API Key 从 config.llm.api_key（.env 的 LLM_API_KEY）或环境变量 DEEPSEEK_API_KEY 读取；
- 可注入 httpx.MockTransport，便于无 Key、无网络的离线联调；
- 提供 warmup()，供服务启动时静默预热连接。
"""
from __future__ import annotations

import json
import os
import time
from typing import Any, AsyncIterator

import httpx

from config import LLMConfig, config as global_config

DEFAULT_BASE_URL = "https://api.deepseek.com"


class LLMError(RuntimeError):
    """LLM 调用失败（配置、网络或服务端错误）。"""


class DeepSeekClient:
    def __init__(
        self,
        cfg: LLMConfig | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.cfg = cfg or global_config.llm
        base = (self.cfg.base_url or DEFAULT_BASE_URL).rstrip("/")
        self.endpoint = f"{base}/chat/completions"
        self.api_key = self.cfg.api_key or os.getenv("DEEPSEEK_API_KEY", "")
        self._transport = transport
        self._client: httpx.AsyncClient | None = None

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            timeout = httpx.Timeout(30.0, connect=10.0, read=90.0, write=30.0)
            self._client = httpx.AsyncClient(timeout=timeout, transport=self._transport)
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()

    def _headers(self) -> dict[str, str]:
        if not self.api_key:
            raise LLMError(
                "缺少 LLM API Key：请在项目 .env 中设置 LLM_API_KEY "
                "或设置环境变量 DEEPSEEK_API_KEY"
            )
        return {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
        }

    def _payload(self, text: str, history: list[dict[str, str]] | None, max_tokens: int | None) -> dict[str, Any]:
        messages: list[dict[str, str]] = [{"role": "system", "content": self.cfg.system_prompt}]
        if history:
            messages.extend(history)
        messages.append({"role": "user", "content": text})
        return {
            "model": self.cfg.model,
            "messages": messages,
            "stream": True,
            "temperature": self.cfg.temperature,
            "max_tokens": max_tokens if max_tokens is not None else self.cfg.max_tokens,
        }

    async def stream(
        self,
        text: str,
        turn: object | None = None,
        *,
        history: list[dict[str, str]] | None = None,
        max_tokens: int | None = None,
    ) -> AsyncIterator[str]:
        """流式产出回复文本增量。

        第二个参数 turn 由流水线统一传入（此处不参与请求构造），
        用于保持所有 LLM 实现的调用签名一致。
        """
        try:
            async with self._get_client().stream(
                "POST",
                self.endpoint,
                json=self._payload(text, history, max_tokens),
                headers=self._headers(),
            ) as response:
                if response.status_code >= 400:
                    body = (await response.aread())[:500].decode("utf-8", errors="replace")
                    raise LLMError(f"LLM HTTP {response.status_code}: {body}")

                async for raw_line in response.aiter_lines():
                    line = raw_line.strip()
                    if not line or not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    try:
                        event = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    if "error" in event:
                        raise LLMError(f"LLM 服务端错误: {event['error']}")
                    choices = event.get("choices") or []
                    if not choices:
                        continue
                    delta = choices[0].get("delta") or {}
                    content = delta.get("content") or ""
                    if content:
                        yield content
        except httpx.HTTPError as exc:
            raise LLMError(f"LLM 网络错误: {exc}") from exc

    async def warmup(self) -> bool:
        """静默预热：建立连接并跑一次极短生成；失败不影响服务启动。"""
        if not self.api_key:
            print("[warmup] LLM 未配置 API Key，跳过预热", flush=True)
            return False
        started = time.perf_counter()
        try:
            async for _ in self.stream("请只回复：好", max_tokens=1):
                pass
            print(f"[warmup] LLM 预热完成 {(time.perf_counter() - started) * 1000:.1f} ms", flush=True)
            return True
        except Exception as exc:
            print(f"[warmup] LLM 预热失败（不影响启动）: {exc}", flush=True)
            return False


def build_llm_client(
    cfg: LLMConfig | None = None,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> DeepSeekClient:
    """工厂函数：后续扩展其它 Provider 时在此分流。"""
    active = cfg or global_config.llm
    if active.provider not in {"deepseek", ""}:
        raise LLMError(f"当前版本仅实现 DeepSeek 接入，收到 provider={active.provider!r}")
    return DeepSeekClient(active, transport=transport)
