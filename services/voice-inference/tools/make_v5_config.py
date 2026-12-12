"""生成 GPT-SoVITS v5 专用 tts_infer 配置（turbo / dev 两档）。

官方 tts_infer.yaml 只到 v4，v5 需单独指定 version: v5turbo / v5dev 与对应权重路径。
本脚本生成两个配置到 D:/GPT-SoVITS/configs/，不改官方文件。

关键约束（2026-12-08 实测）：GPT-SoVITS `TTS_Config` 取配置用的是
``configs_.get("custom", configs_["v2"])``，因此**顶层键必须是 `custom:`**；
写成别的名字（例如 `tts_config:`）会被静默忽略并回落到 v2 + CPU，
表现为"配置生成了却没生效"。见 docs/engineering/VOICE_STACK_AUDIT.md P0-3。

用法：
    python tools/make_v5_config.py
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path("D:/GPT-SoVITS")
PRETRAINED = "GPT_SoVITS/pretrained_models"

TEMPLATE = """custom:
  bert_base_path: {pretrained}/chinese-roberta-wwm-ext-large
  cnhuhbert_base_path: {pretrained}/chinese-hubert-base
  device: cuda
  is_half: true
  t2s_weights_path: {pretrained}/s1v3.ckpt
  version: {version}
  vits_weights_path: {pretrained}/{vits}
"""


def main() -> None:
    configs_dir = ROOT / "configs"
    configs_dir.mkdir(parents=True, exist_ok=True)

    for name, version, vits in (
        ("tts_infer_v5turbo.yaml", "v5turbo", "gsv-v5-pretrained/s2Gv5turbo.pth"),
        ("tts_infer_v5dev.yaml", "v5dev", "gsv-v5-pretrained/s2Gv5dev.pth"),
    ):
        path = configs_dir / name
        text = TEMPLATE.format(pretrained=PRETRAINED, version=version, vits=vits)
        path.write_text(text, encoding="utf-8")

        # 自检：GPT-SoVITS 只认顶层 custom:，写错会静默回落 v2/CPU（P0-3 回归）
        if not text.startswith("custom:"):
            raise SystemExit(f"生成内容顶层不是 custom:，GPT-SoVITS 会静默忽略: {path}")
        if f"s2G{version}.pth" not in text:
            raise SystemExit(f"权重与版本不匹配: {path}")
        print(f"已生成: {path}")

    print("\n启动 API（在项目根目录 D:/GPT-SoVITS 执行）：")
    print("  python api_v2.py -a 127.0.0.1 -p 9880 -c configs/tts_infer_v5turbo.yaml")
    print("\n切到音质档：")
    print("  python api_v2.py -a 127.0.0.1 -p 9880 -c configs/tts_infer_v5dev.yaml")
    print("\n注意：v5 权重必须成套使用（s1v3.ckpt + v5 vocoder.pth），")
    print("      不可用 v4 的 vocoder 替代，否则加载失败或出杂音。")
    print("验收：启动日志里 TTS_Config 的 version 必须是 v5turbo、device 必须是 cuda。")
    print("      看到 v2 / cpu 说明配置没被识别。")

    if not (ROOT / "GPT_SoVITS" / "pretrained_models" / "chinese-roberta-wwm-ext-large").exists():
        print("\n[警告] chinese-roberta-wwm-ext-large 权重缺失，api_v2 会在加载 Bert 时失败。")
        print("       先运行：python tools/download_fast.py --turbo-only")
        sys.exit(0)


if __name__ == "__main__":
    main()
