"""下载 GPT-SoVITS v5 权重（turbo 主用 + dev 音质备选）到 D:/GPT-SoVITS。

使用 huggingface_hub.hf_hub_download，支持断点续传、自动缓存与完整性校验。
断点续传：重复运行本脚本即可，已下载的文件不会重下。

用法：
    python tools/download_models.py              # 下载 v5 全套（约 2.3 GB）
    python tools/download_models.py --turbo-only # 只下 turbo（约 1.1 GB，最省）
"""
from __future__ import annotations

import argparse
import shutil
import sys
import time
from pathlib import Path

from huggingface_hub import hf_hub_download

REPO_ID = "lj1995/GPT-SoVITS"
TARGET = Path("D:/GPT-SoVITS/GPT_SoVITS/pretrained_models")

# v5 推理必需：S1 语义模型 + S2 生成器(turbo/dev) + v5 专用声码器
COMMON = [
    "s1v3.ckpt",                          # 148 MB，S1 通用底模
    "gsv-v5-pretrained/vocoder.pth",      # 55 MB，v5 专用声码器
]
TURBO = ["gsv-v5-pretrained/s2Gv5turbo.pth"]   # 731 MB，实时主用
DEV = ["gsv-v5-pretrained/s2Gv5dev.pth"]       # 731 MB，音质备选

# 辅助模型：HuBERT 声学特征 + RoBERTa 文本特征 + G2PW 中文多音字
AUXILIARY = [
    "chinese-hubert-base/pytorch_model.bin",
    "chinese-hubert-base/config.json",
    "chinese-hubert-base/preprocessor_config.json",
    "chinese-roberta-wwm-ext-large/pytorch_model.bin",
    "chinese-roberta-wwm-ext-large/config.json",
    "chinese-roberta-wwm-ext-large/tokenizer.json",
]


def human(size: int) -> str:
    return f"{size / 1048576:.1f} MB"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--turbo-only", action="store_true", help="只下 turbo，跳过 dev")
    parser.add_argument("--skip-aux", action="store_true", help="跳过辅助模型（已有则跳过）")
    args = parser.parse_args()

    files = COMMON + TURBO + ([] if args.turbo_only else DEV)
    if not args.skip_aux:
        files += AUXILIARY

    print(f"=== 下载 GPT-SoVITS v5 权重 -> {TARGET} ===", flush=True)
    print(f"共 {len(files)} 个文件\n", flush=True)
    TARGET.mkdir(parents=True, exist_ok=True)

    started = time.perf_counter()
    for i, filename in enumerate(files, 1):
        dest = TARGET / filename
        # huggingface_hub 缓存命中时直接复制，不重复下载
        if dest.exists() and dest.stat().st_size > 0:
            print(f"[{i}/{len(files)}] 已存在，跳过: {filename}", flush=True)
            continue
        print(f"[{i}/{len(files)}] 下载: {filename}", flush=True)
        t0 = time.perf_counter()
        try:
            cached = hf_hub_download(
                repo_id=REPO_ID,
                filename=filename,
                local_dir=str(TARGET),
                local_dir_use_symlinks=False,
            )
            size = Path(cached).stat().st_size
            print(f"          完成 {human(size)}，耗时 {time.perf_counter() - t0:.1f}s", flush=True)
        except Exception as exc:
            print(f"          失败: {exc}", flush=True)
            print("          可重新运行本脚本断点续传", flush=True)
            return

    total = sum(
        (TARGET / f).stat().st_size for f in files if (TARGET / f).exists()
    )
    print(f"\n=== 完成，共 {human(total)}，总耗时 {(time.perf_counter() - started) / 60:.1f} 分钟 ===", flush=True)
    print("\n下一步：配置 v5 API 服务（README 有说明），然后运行 tools/test_tts.py --real 验证", flush=True)


if __name__ == "__main__":
    main()
