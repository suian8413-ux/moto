"""web/index.html 前端一致性回归测试（离线，不启动服务）。

背景：2026-12-09 上传参考音频后前端报
「上传失败: Cannot set properties of null (setting 'value')」——
脚本用 $("cfg_GPT_SOVITS_REF_AUDIO") 回填路径，但 HTML 里没有该输入框，
TypeError 被 catch 误报为上传失败（服务端其实已成功）。

回归 seam：脚本中所有 $("字面量") 引用的 id 必须存在于 HTML。
动态拼接的键（如 "cfg_" + key）不在本测试范围，调用点须自行判空。
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

WEB_INDEX = Path(__file__).resolve().parent.parent / "web" / "index.html"


class WebIndexConsistencyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.html = WEB_INDEX.read_text(encoding="utf-8")

    def test_every_dollar_call_has_matching_id(self):
        """$("id") 的每个字面量 id 都必须在 HTML 中存在对应元素。"""
        # 去掉注释，避免把示例代码里的 $() 当成真实调用
        script = re.sub(r"/\*.*?\*/", "", self.html, flags=re.S)
        script = re.sub(r"//[^\n]*", "", script)
        refs = set(re.findall(r'\$\("([^"]+)"\)', script))
        self.assertTrue(refs, "未解析到任何 $() 引用，检查正则是否仍匹配当前脚本")
        missing = sorted(ref for ref in refs if f'id="{ref}"' not in self.html)
        self.assertEqual(
            missing, [],
            "以下 id 在脚本中被 $() 引用但 HTML 中不存在（运行时会 TypeError）："
            + ", ".join(missing),
        )

    def test_upload_ref_backfill_is_null_guarded(self):
        """上传回填 cfg_GPT_SOVITS_REF_AUDIO 的代码必须先判空再赋值。"""
        self.assertIn('id="cfg_GPT_SOVITS_REF_AUDIO"', self.html, "回填目标输入框必须存在")
        # uploadRef 函数体内不允许出现对 cfg_GPT_SOVITS_REF_AUDIO 的无保护赋值
        upload_match = re.search(
            r"async function uploadRef\(file\) \{.*?\n\}", self.html, flags=re.S
        )
        self.assertIsNotNone(upload_match, "未找到 uploadRef 函数")
        body = upload_match.group(0)
        self.assertNotIn(
            '$("cfg_GPT_SOVITS_REF_AUDIO").value',
            body,
            "uploadRef 内不得对 cfg_GPT_SOVITS_REF_AUDIO 直接赋值，必须先判空",
        )


if __name__ == "__main__":
    unittest.main()
