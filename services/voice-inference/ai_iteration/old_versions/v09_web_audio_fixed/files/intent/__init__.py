"""高频道指令的本地直出（省钱 + 降延迟的前置过滤）。

为什么需要它
------------
「停止」「暂停」这类词在语音交互里出现频率极高，但它们语义固定、不需要模型
推理。若一律走 LLM，每次都要付一次云端调用、还要额外等首字和首句。这里用**严格
白名单 + 整句精确匹配**在本地直接给出回复：

- 只匹配完整短句（去标点/空白后全等），绝不部分匹配、绝不做模糊匹配，
  因此不会把「停止一下然后继续」这类语义复杂的话误判成指令；
- 命中后跳过 LLM，仍按正常流水线走切句/TTS/播放，turn_id、打断、历史
  语义完全不变；
- 未命中返回 None，调用方照常走云端 LLM。

设计上刻意不放正则：正则的惰性匹配很容易把「暂停」这类词从长句里抠出来。
"""
from __future__ import annotations

import re
from dataclasses import dataclass

# 指令 -> 本地回复（口语化、一句话，避免 TTS 切句额外开销）
LOCAL_COMMANDS: dict[str, str] = {
    "停止": "好，我停下了。",
    "停下": "好，我停下了。",
    "暂停": "好，已暂停。",
    "别说了": "好，我不说了。",
    "先别说": "好，我不说了。",
    "继续": "好的，继续。",
    "重复一遍": "好的，我再讲一遍。",
    "再说一遍": "好的，我再讲一遍。",
    "取消": "好的，已取消。",
    "退出": "好的，先到这里。",
}

_PUNCT_WS = re.compile(r"[\s，。！？、；：,.!?;:~…—\-]+")


def normalize(text: str) -> str:
    """去掉标点/空白，仅用于白名单全等比较。"""
    return _PUNCT_WS.sub("", text or "")


@dataclass(frozen=True)
class LocalReply:
    command: str
    text: str


def match_local_command(text: str) -> LocalReply | None:
    """整句精确命中白名单时返回本地回复，否则 None。"""
    key = normalize(text)
    if not key or len(key) > 8:
        # 白名单最长 6 字；超长句子一定不是纯指令
        return None
    reply = LOCAL_COMMANDS.get(key)
    if reply is None:
        return None
    return LocalReply(command=key, text=reply)
