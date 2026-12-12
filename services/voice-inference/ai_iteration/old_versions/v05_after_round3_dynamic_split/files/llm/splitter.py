"""分级流式切句器 StreamSentenceSplitter。

策略：
- 首句激进：攒够 first_min_chars 个字且遇到逗号/顿号/分号/句末标点即切出；
  若一直无标点，超过 first_max_chars 个字硬切，压低首响延迟。
- 后续句合并：攒够 later_min_chars 个字且遇到句末标点才切；
  超过 later_max_chars 个字硬切，保证语调连贯。
- 清洗：跨 chunk 有状态丢弃 `（）()[]【】` 旁白与 `*动作*`，移除 Markdown 符号。
- 防碎句：不足 min_fragment_chars 字的片段暂存，并入下一句。
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Iterable, Iterator

from config import SplitterConfig, config as global_config

_FIRST_PUNCT = set("，,、；;：:。！？!?…")
_LATER_PUNCT = set("。！？!?…\n")
_ALL_PUNCT = _FIRST_PUNCT | _LATER_PUNCT
_OPEN_BRACKETS = set("（([【〔《〈{")
_CLOSE_BRACKETS = set("）)]】〕》〉}")
_MARKDOWN_MARKS = set("#`>|~\\")

_CJK_SPACE_RE = re.compile(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])")
_WS_RE = re.compile(r"\s+")


def _tidy(text: str) -> str:
    """收尾清洗：压缩空白、去掉汉字之间的空格。"""
    text = _WS_RE.sub(" ", text).strip()
    return _CJK_SPACE_RE.sub("", text)


class _StreamCleaner:
    """跨 chunk 有状态清洗器。括号未闭合时持续吞字，直到出现闭括号。"""

    def __init__(self) -> None:
        self._bracket_depth = 0
        self._in_action = False
        self._last_was_space = False

    def feed(self, chunk: str) -> str:
        out: list[str] = []
        for ch in chunk:
            if self._bracket_depth:
                if ch in _OPEN_BRACKETS:
                    self._bracket_depth += 1
                elif ch in _CLOSE_BRACKETS:
                    self._bracket_depth -= 1
                continue
            if ch in _OPEN_BRACKETS:
                self._bracket_depth = 1
                continue
            if ch == "*":
                self._in_action = not self._in_action
                self._last_was_space = False
                continue
            if self._in_action:
                continue
            if ch in _MARKDOWN_MARKS:
                continue
            if ch.isspace():
                if not self._last_was_space:
                    out.append(" ")
                    self._last_was_space = True
                continue
            out.append(ch)
            self._last_was_space = False
        return "".join(out)

    def flush(self) -> str:
        # 流结束时未闭合的旁白标记：丢弃被吞内容，重置状态
        self._in_action = False
        self._bracket_depth = 0
        self._last_was_space = False
        return ""


@dataclass
class Sentence:
    text: str
    index: int


class StreamSentenceSplitter:
    """把 LLM 的流式增量文本切成适合 TTS 的句子。"""

    def __init__(self, cfg: SplitterConfig | None = None) -> None:
        self.cfg = cfg or global_config.splitter
        self.reset()

    def reset(self) -> None:
        self._cleaner = _StreamCleaner()
        self._buf = ""
        self._pending = ""
        self.index = 0

    @staticmethod
    def _visible_len(text: str) -> int:
        return sum(1 for ch in text if not ch.isspace() and ch not in _ALL_PUNCT)

    @staticmethod
    def _absorb_punct(buf: str, cut: int) -> int:
        """把紧随切点的连续标点/空白并入当前句，避免孤零零的句号。"""
        n = len(buf)
        while cut < n and (buf[cut] in _ALL_PUNCT or buf[cut].isspace()):
            cut += 1
        return cut

    def _cut_index(self, buf: str, min_chars: int, max_chars: int, punct: set[str]) -> int:
        visible = 0
        for i, ch in enumerate(buf):
            if ch in punct and visible >= min_chars:
                return self._absorb_punct(buf, i + 1)
            if ch.isspace() or ch in _ALL_PUNCT:
                continue
            visible += 1
            if visible >= max_chars:
                return self._absorb_punct(buf, i + 1)
        return -1

    def _push(self, segment: str, force: bool = False) -> list[str]:
        segment = _tidy(segment)
        if not segment:
            return []
        merged = self._pending + segment
        # 按“可见字数”而非字符串长度判断，避免逗号等标点把短句误判为够长
        if merged and self._visible_len(merged) < self.cfg.min_fragment_chars and not force:
            self._pending = merged
            return []
        self._pending = ""
        return [merged] if merged else []

    def _drain(self, final: bool) -> list[str]:
        results: list[str] = []
        while self._buf:
            if self.index == 0:
                cut = self._cut_index(
                    self._buf,
                    self.cfg.first_min_chars,
                    self.cfg.first_max_chars,
                    _FIRST_PUNCT,
                )
            else:
                cut = self._cut_index(
                    self._buf,
                    self.cfg.later_min_chars,
                    self.cfg.later_max_chars,
                    _LATER_PUNCT,
                )
            if cut < 0:
                break
            segment = self._buf[:cut]
            self._buf = self._buf[cut:]
            self.index += 1
            results.extend(self._push(segment))

        if final:
            if self._buf:
                segment = self._buf
                self._buf = ""
                self.index += 1
                results.extend(self._push(segment, force=True))
            if self._pending:
                results.append(self._pending)
                self._pending = ""
        return results

    def feed(self, delta: str) -> list[str]:
        """喂入 LLM 输出增量，返回本次可播报的完整句子列表。"""
        if not delta:
            return []
        self._buf += self._cleaner.feed(delta)
        return self._drain(final=False)

    def flush(self) -> list[str]:
        """LLM 流结束后调用，冲刷剩余文本（含被暂存的短片段）。"""
        self._buf += self._cleaner.flush()
        return self._drain(final=True)


def split_stream(chunks: Iterable[str], cfg: SplitterConfig | None = None) -> Iterator[str]:
    """便捷函数：把可迭代的增量文本流切成句子。"""
    splitter = StreamSentenceSplitter(cfg)
    for chunk in chunks:
        yield from splitter.feed(chunk)
    yield from splitter.flush()
