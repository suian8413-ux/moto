import unittest

from config import SplitterConfig
from llm.splitter import StreamSentenceSplitter, split_stream


class SplitterTest(unittest.TestCase):
    def test_first_sentence_aggressive(self):
        out = list(split_stream(["好的，我今天有点累，想早点休息。"]))
        self.assertEqual(out, ["好的，我今天有点累，", "想早点休息。"])

    def test_hard_cut_without_punctuation(self):
        text = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸"
        out = list(split_stream([text]))
        self.assertEqual(len(out), 2)
        self.assertEqual(len(out[0]), 12)
        self.assertEqual(out[0] + out[1], text)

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
        self.assertEqual(len(out), 2, out)
        self.assertTrue(out[0].endswith("，"), out[0])
        self.assertTrue(out[1].endswith("。"), out[1])
        self.assertIn("然后我们吃点东西，再散散步", out[1])
        self.assertNotIn("好的。然后", out[0])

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
