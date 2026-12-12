"""TTS 文本清洗：把「适合阅读的文本」变成「适合朗读的文本」。

为什么单独一层
--------------
切句器只负责断句和丢弃旁白；模型偶尔仍会输出 Markdown 残留、装饰符号、
连续标点、拆开的数字。这些直接送进 TTS 会读成「星号」「井号」或干脆吞掉，
既难听又浪费一次合成。

处理原则：**只做可逆、无损语义的清理**，不猜测意图：
- 删除不可朗读的装饰符号（`# * ` ~ | \\ ^ _`、方括号、引号、emoji）；
- 空白归一，去掉汉字之间的空格；
- 连续重复标点压成一个（`！！！` -> `！`）；
- 独立的 0-9999 整数转中文读法（"15" -> "十五"），但**不碰**紧邻拉丁字母/
  单位的数字（"16k"、"v2" 保持原样，避免读成"十六k"这种更糟的结果）。
"""
from __future__ import annotations

import re

_DIGITS = "零一二三四五六七八九"
_MARKS = re.compile(r"[#*`~|\\^_\[\]【】「」『』《》<>\"'“”‘’]")
_EMOJI = re.compile(
    "[\U0001F300-\U0001FAFF\U00002600-\U000027BF\U0001F1E6-\U0001F1FF\uFE0F\u200d]")
_WS = re.compile(r"\s+")
_CJK_SPACE = re.compile(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])")
_REPEAT_PUNCT = re.compile(r"([，。！？、；：,.!?;:])\1+")
# 独立整数：左右都不是 ASCII 字母/数字，也不是小数点/千分位的一部分
_BARE_INT = re.compile(r"(?<![A-Za-z0-9_.])(\d{1,4})(?![A-Za-z0-9_.])")


def _int_to_zh(n: int) -> str:
    if n < 10:
        return _DIGITS[n]
    if n < 20:
        return "十" + (_DIGITS[n % 10] if n % 10 else "")
    if n < 100:
        tens, ones = divmod(n, 10)
        return _DIGITS[tens] + "十" + (_DIGITS[ones] if ones else "")
    if n < 1000:
        hundreds, rest = divmod(n, 100)
        head = _DIGITS[hundreds] + "百"
        if rest == 0:
            return head
        if rest < 10:
            return head + "零" + _DIGITS[rest]
        return head + _int_to_zh(rest)
    thousands, rest = divmod(n, 1000)
    head = _DIGITS[thousands] + "千"
    if rest == 0:
        return head
    if rest < 100:
        return head + "零" + _int_to_zh(rest) if rest >= 10 else head + "零" + _DIGITS[rest]
    return head + _int_to_zh(rest)


def normalize_for_tts(text: str) -> str:
    """返回可直接朗读的文本；不改变语义，只去掉朗读噪音。"""
    if not text:
        return ""
    out = _EMOJI.sub("", text)
    out = _MARKS.sub("", out)
    out = _REPEAT_PUNCT.sub(r"\1", out)

    def repl(match: re.Match[str]) -> str:
        try:
            return _int_to_zh(int(match.group(1)))
        except (TypeError, ValueError):
            return match.group(1)

    out = _BARE_INT.sub(repl, out)
    out = _WS.sub(" ", out).strip()
    out = _CJK_SPACE.sub("", out)
    return out


def is_speakable(text: str) -> bool:
    """清洗后是否还有可朗读内容（避免把纯符号当成一句话送 TTS）。"""
    return bool(re.search(r"[\u4e00-\u9fffA-Za-z0-9]", text or ""))
