"""文本清洗 + 句级 TTS LRU 缓存的回归测试。"""
import tempfile
import unittest
from pathlib import Path

from tts.phrase_cache import PhraseCache, TtsPhraseCache, phrase_key, voice_key
from tts.text_normalize import is_speakable, normalize_for_tts


class TextNormalizeTest(unittest.TestCase):
    def test_strips_markdown_and_decorations(self):
        self.assertEqual(normalize_for_tts("**重点**是#这件事#"), "重点是这件事")
        self.assertEqual(normalize_for_tts("`代码` 和 |表格|"), "代码和表格")

    def test_collapses_repeated_punctuation(self):
        self.assertEqual(normalize_for_tts("真的吗？？？"), "真的吗？")
        self.assertEqual(normalize_for_tts("等一下。。。"), "等一下。")

    def test_numbers_read_as_chinese(self):
        self.assertEqual(normalize_for_tts("还有15分钟"), "还有十五分钟")
        self.assertEqual(normalize_for_tts("一共120块"), "一共一百二十块")
        self.assertEqual(normalize_for_tts("第3个"), "第三个")

    def test_keeps_numbers_attached_to_units(self):
        """紧邻拉丁字母/小数点/单位缩写的数字不动，避免读成「十六k」。"""
        for text in ("采样率16k", "版本v2", "概率0.95"):
            self.assertEqual(normalize_for_tts(text), text, text)
        # 纯中文语境下的数字仍要转读法
        self.assertEqual(normalize_for_tts("端口9880"), "端口九千八百八十")

    def test_removes_spaces_between_chinese(self):
        self.assertEqual(normalize_for_tts("你 好 世 界"), "你好世界")

    def test_is_speakable(self):
        self.assertFalse(is_speakable(""))
        self.assertFalse(is_speakable("，，。！"))
        self.assertTrue(is_speakable("好的"))


class PhraseCacheTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="phrase_cache_"))

    def test_roundtrip_and_stats(self):
        cache = PhraseCache(self.dir)
        pcm = b"\x01\x02" * 480
        cache.put("k", pcm, text="你好")
        self.assertEqual(cache.get("k"), pcm)
        self.assertEqual(cache.get("missing"), None)
        info = cache.info()
        self.assertEqual(info["hits"], 1)
        self.assertEqual(info["misses"], 1)
        self.assertEqual(info["entries"], 1)

    def test_corrupt_entry_is_a_miss_not_a_crash(self):
        cache = PhraseCache(self.dir)
        cache.put("k", b"\x00" * 100)
        (self.dir / f"{'k'}.pcm").write_bytes(b"\x00" * 50)   # 长度不符
        self.assertIsNone(cache.get("k"))
        self.assertGreaterEqual(cache.stats.corrupt, 1)

    def test_lru_eviction_by_entries(self):
        cache = PhraseCache(self.dir, max_entries=2, max_bytes=10 ** 9)
        for key in ("a", "b", "c"):
            cache.put(key, b"\x00" * 40)
        self.assertEqual(len(cache._index), 2)
        self.assertGreaterEqual(cache.stats.evictions, 1)

    def test_persists_across_instances(self):
        PhraseCache(self.dir).put("k", b"\x05" * 64)
        again = PhraseCache(self.dir)
        self.assertEqual(again.get("k"), b"\x05" * 64)

    def test_disabled_cache_is_a_noop(self):
        cache = PhraseCache(self.dir / "off", enabled=False)
        cache.put("k", b"\x00" * 10)
        self.assertIsNone(cache.get("k"))

    def test_voice_key_changes_with_voice_settings(self):
        base = dict(api_url="http://127.0.0.1:9880", ref_audio_path="ref.wav",
                    prompt_text="台词", prompt_lang="zh", text_lang="zh")
        k1 = voice_key(**base)
        k2 = voice_key(**{**base, "prompt_text": "别的台词"})
        k3 = voice_key(**{**base, "ref_audio_path": "other.wav"})
        self.assertNotEqual(k1, k2)
        self.assertNotEqual(k1, k3)

    def test_key_binds_speed_and_text(self):
        a = phrase_key("你好", "v", 1.0, 16000)
        self.assertNotEqual(a, phrase_key("你好", "v", 1.2, 16000))
        self.assertNotEqual(a, phrase_key("你好", "v2", 1.0, 16000))
        self.assertNotEqual(a, phrase_key("你好啊", "v", 1.0, 16000))
        self.assertEqual(a, phrase_key("你好", "v", 1.0, 16000))

    def test_tts_phrase_cache_hides_voice_context(self):
        v = voice_key(api_url="a", ref_audio_path="b", prompt_text="c",
                      prompt_lang="zh", text_lang="zh")
        cache = TtsPhraseCache(self.dir, voice=v, speed=1.0)
        cache.put("好的", b"\x07" * 32)
        self.assertEqual(cache.get("好的"), b"\x07" * 32)
        # 换音色后同一句话必须 miss
        other = TtsPhraseCache(self.dir, voice="different", speed=1.0)
        self.assertIsNone(other.get("好的"))


if __name__ == "__main__":
    unittest.main()
