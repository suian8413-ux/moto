"""句级 TTS LRU 缓存：同一句话（同一音色/语速）只合成一次。

为什么有效
----------
语音对话里短句重复率很高（「好的」「收到」「稍等」以及固定播报）。本地引擎单句
要几十到几百毫秒，重复合成纯属浪费 GPU 时间；命中缓存后这一句的延迟接近 0，
直接体现在 TTFA 和句间停顿上。

正确性约束（防串音色/串语速）
----------------------------
缓存键 = `sha256(清洗后的文本 | voice_key | speed | sample_rate)`，其中
`voice_key` 由**参考音频路径 + 逐字稿 + 语言 + 权重路径 + 引擎地址**共同决定。
只要换了音色、参考音频、台词或语速，键就变，旧音频永远不会被复用。

存储
----
`<dir>/<key>.pcm`（16 kHz mono PCM16 原始字节）+ `<dir>/index.json`（LRU 元数据）。
索引写入用进程内锁；超过 `max_bytes` 或 `max_entries` 时按最后访问时间淘汰。
损坏的条目（文件缺失/长度不符）视作未命中并清理，不会让一次坏写永久毒化缓存。
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


def voice_key(
    *,
    api_url: str,
    ref_audio_path: str,
    prompt_text: str,
    prompt_lang: str,
    text_lang: str,
    gpt_weights: str = "",
    sovits_weights: str = "",
) -> str:
    raw = "|".join([
        api_url or "", ref_audio_path or "", prompt_text or "",
        prompt_lang or "", text_lang or "", gpt_weights or "", sovits_weights or "",
    ])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def phrase_key(text: str, voice: str, speed: float, sample_rate: int) -> str:
    raw = f"{text}\x00{voice}\x00{speed:.4f}\x00{sample_rate}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


@dataclass
class CacheStats:
    hits: int = 0
    misses: int = 0
    stores: int = 0
    evictions: int = 0
    corrupt: int = 0

    def as_dict(self) -> dict[str, int]:
        return {
            "hits": self.hits, "misses": self.misses, "stores": self.stores,
            "evictions": self.evictions, "corrupt": self.corrupt,
            "hit_rate": round(self.hits / max(1, self.hits + self.misses), 3),
        }


class TtsPhraseCache:
    """把「音色/语速上下文」绑定进缓存，调用方只需传文本。

    pipeline 不知道音色配置，也不该知道；它只问「这句话的音频缓存了吗」。
    """

    def __init__(self, directory: str | Path, *, voice: str, speed: float,
                 sample_rate: int = 16000, **kwargs: Any) -> None:
        self._cache = PhraseCache(directory, **kwargs)
        self.voice = voice
        self.speed = float(speed)
        self.sample_rate = int(sample_rate)

    def _key(self, text: str) -> str:
        return phrase_key(text, self.voice, self.speed, self.sample_rate)

    def get(self, text: str) -> bytes | None:
        return self._cache.get(self._key(text))

    def put(self, text: str, pcm: bytes) -> None:
        self._cache.put(self._key(text), pcm, text=text)

    def info(self) -> dict[str, Any]:
        return self._cache.info()


class PhraseCache:
    """进程内 LRU + 磁盘持久化。单个 TTS 消费者协程使用，因此只需一把短锁。"""

    def __init__(self, directory: str | Path, *, max_bytes: int = 64 * 1024 * 1024,
                 max_entries: int = 512, enabled: bool = True) -> None:
        self.dir = Path(directory)
        self.max_bytes = max_bytes
        self.max_entries = max_entries
        self.enabled = enabled
        self.stats = CacheStats()
        self._lock = threading.Lock()
        self._index: dict[str, dict[str, Any]] = {}
        if self.enabled:
            self.dir.mkdir(parents=True, exist_ok=True)
            self._load_index()

    # ---------------- index ----------------
    @property
    def _index_path(self) -> Path:
        return self.dir / "index.json"

    def _load_index(self) -> None:
        try:
            raw = json.loads(self._index_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._index = {k: v for k, v in raw.items() if isinstance(v, dict)}
        except (OSError, ValueError):
            self._index = {}

    def _save_index(self) -> None:
        tmp = self._index_path.with_suffix(".tmp")
        try:
            tmp.write_text(json.dumps(self._index, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self._index_path)
        except OSError:
            pass

    # ---------------- api ----------------
    def get(self, key: str) -> bytes | None:
        if not self.enabled:
            return None
        with self._lock:
            entry = self._index.get(key)
            if entry is None:
                self.stats.misses += 1
                return None
            path = self.dir / entry["file"]
            try:
                data = path.read_bytes()
            except OSError:
                self._index.pop(key, None)
                self.stats.corrupt += 1
                self.stats.misses += 1
                return None
            if len(data) != entry.get("size") or not data:
                self._index.pop(key, None)
                self.stats.corrupt += 1
                self.stats.misses += 1
                return None
            entry["atime"] = time.time()
            self.stats.hits += 1
            return data

    def put(self, key: str, pcm: bytes, *, text: str = "") -> None:
        if not self.enabled or not pcm:
            return
        with self._lock:
            name = f"{key}.pcm"
            try:
                (self.dir / name).write_bytes(pcm)
            except OSError:
                return
            self._index[key] = {
                "file": name, "size": len(pcm), "atime": time.time(),
                "text": text[:80],
            }
            self.stats.stores += 1
            self._evict_locked()
            self._save_index()

    def _evict_locked(self) -> None:
        total = sum(int(v.get("size", 0)) for v in self._index.values())
        while self._index and (total > self.max_bytes or len(self._index) > self.max_entries):
            oldest = min(self._index.items(), key=lambda kv: kv[1].get("atime", 0))[0]
            entry = self._index.pop(oldest)
            try:
                (self.dir / entry["file"]).unlink(missing_ok=True)
            except OSError:
                pass
            total -= int(entry.get("size", 0))
            self.stats.evictions += 1

    def clear(self) -> None:
        with self._lock:
            for entry in self._index.values():
                try:
                    (self.dir / entry["file"]).unlink(missing_ok=True)
                except OSError:
                    pass
            self._index.clear()
            self.stats = CacheStats()
            self._save_index()

    def info(self) -> dict[str, Any]:
        with self._lock:
            sizes = [int(v.get("size", 0)) for v in self._index.values()]
            return {
                "enabled": self.enabled,
                "dir": str(self.dir),
                "entries": len(self._index),
                "bytes": sum(sizes),
                "max_bytes": self.max_bytes,
                **self.stats.as_dict(),
            }
