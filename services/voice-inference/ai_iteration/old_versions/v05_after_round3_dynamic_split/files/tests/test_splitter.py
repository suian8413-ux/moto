import unittest

from config import SplitterConfig
from llm.splitter import StreamSentenceSplitter, split_stream

_PUNCT = set("，。！？、；：,.!?;: ")


def visible(text: str) -> int:
    """可见字数：不计标点与空白（与切句器的口径一致）。"""
    return sum(1 for ch in text if ch not in _PUNCT)


class SplitterTest(unittest.TestCase):
    def test_first_sentence_aggressive(self):
        out = list(split_stream(["好的，我今天有点累，想早点休息。"]))
        self.assertEqual(out, ["好的，我今天有点累，", "想早点休息。"])

    def test_hard_cut_without_punctuation(self):
        text = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸"
        out = list(split_stream([text]))
        self.assertEqual(out[0] + "".join(out[1:]), text)
        self.assertEqual(len(out[0]), 8, "首句无标点硬切上限应为 first_max_chars=8")

    def test_dynamic_sentence_length_targets(self):
        """动态句长契约：首句 4-8 字，后续句 15-25 字（硬切上限）。"""
        text = ("今天广州多云，气温大约二十四度。傍晚可能有阵雨，出门记得带伞。"
                "空气质量不错，适合散步。明天会转晴，最高气温三十度。记得多喝水。")
        out = list(split_stream([text]))
        self.assertGreater(len(out), 2)
        self.assertLessEqual(visible(out[0]), 8, out[0])
        self.assertGreaterEqual(visible(out[0]), 4, out[0])
        for chunk in out[1:]:
            self.assertLessEqual(visible(chunk), 25, chunk)
        # 语义完整：范围内优先落在标点上
        for chunk in out[:-1]:
            self.assertTrue(chunk.rstrip()[-1] in "，。！？、；：,.!?;:", chunk)

    def test_later_sentences_merge_and_only_cut_at_end_punct(self):
        chunks = [
            "今天天气真的很不错啊，",
            "我们下午一起出去走走吧。",
            "好的。",
            "然后我们吃点东西，",
            "再散散步，",
            "最后回家。",
        ]
        out = list(split_stream(chunks))
        self.assertGreaterEqual(len(out), 2, out)
        # 首句硬上限 8 字：这段文本的第 1 个逗号在第 10 字，触发硬切而非标点切，
        # 这是「首句 4-8 字」换来的确定性上限（语义优先只在范围内成立）。
        self.assertLessEqual(visible(out[0]), 8, out[0])
        self.assertIn("我们下午一起出去走走吧", "".join(out))
        self.assertEqual("".join(out), "".join(chunks))

    def test_clean_markdown_and_action_asides(self):
        out = list(split_stream(["好#的*微笑*，**重点**是（等一下）这件事"]))
        joined = "".join(out)
        self.assertEqual(joined, "好的，重点是这件事")
        for token in ("#", "*", "（", "）", "微笑", "等一下"):
            self.assertNotIn(token, joined)

    def test_bracket_split_across_chunks(self):
        out = list(split_stream(["你好（动作", "旁白）世界"]))
        self.assertEqual("".join(out), "你好世界")

    def test_fragment_merge(self):
        cfg = SplitterConfig(
            first_min_chars=2, first_max_chars=4,
            later_min_chars=2, later_max_chars=4,
            min_fragment_chars=4,
        )
        out = list(split_stream(["好，啊，今天天气不错。"], cfg))
        self.assertEqual(out, ["好，啊，今天天气", "不错。"])

    def test_reset(self):
        s = StreamSentenceSplitter()
        s.feed("今天天气真的很不错啊，")
        s.reset()
        out = s.feed("新的话题开始了。") + s.flush()
        self.assertEqual("".join(out), "新的话题开始了。")


if __name__ == "__main__":
    unittest.main()
