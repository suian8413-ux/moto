"""GPT-SoVITS 部署助手：检测环境、给出准确的安装步骤。

刻意做成「检测 + 打印命令」而非自动下载数 GB 模型：
- 官方仓库、依赖版本与模型链接会变，自动下载容易装错；
- 音色由你决定，脚本不替你选参考音频或权重；
- 本机 Python 3.11 与 GPT-SoVITS 官方环境（Python 3.9/3.10）不完全一致，
  强行混装可能污染当前可用的 torch 2.11+cu128。

用法：
    python tools/setup_gpt_sovits.py                 # 检测并打印步骤
    python tools/setup_gpt_sovits.py --repo D:/GPT-SoVITS   # 指定仓库路径
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OFFICIAL_REPO = "https://github.com/RVC-Boss/GPT-SoVITS.git"
API_SCRIPT = "api_v2.py"
CONFIG_PATH = "GPT_SoVITS/configs/tts_infer.yaml"


def run(cmd: list[str]) -> tuple[int, str]:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        return proc.returncode, (proc.stdout + proc.stderr).strip()
    except (OSError, subprocess.TimeoutExpired) as exc:
        return -1, str(exc)


def check(label: str, ok: bool, detail: str = "") -> None:
    print(f"  [{('OK' if ok else '--')}] {label:<28} {detail}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default="", help="已克隆的 GPT-SoVITS 仓库路径")
    args = parser.parse_args()

    print("=== GPT-SoVITS 部署检测 ===\n")
    print("[本机环境]")
    code, ver = run([sys.executable, "--version"])
    check("Python", code == 0, ver)
    check("git", shutil.which("git") is not None, shutil.which("git") or "未找到")
    check("NVIDIA 驱动", shutil.which("nvidia-smi") is not None)
    if shutil.which("nvidia-smi"):
        code, out = run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"])
        check("GPU", code == 0, out.splitlines()[0] if out else "")

    repo = Path(args.repo) if args.repo else None
    print("\n[GPT-SoVITS 仓库]")
    if repo is None:
        for candidate in (Path("D:/GPT-SoVITS"), Path("C:/GPT-SoVITS"),
                          ROOT.parent / "GPT-SoVITS", Path.cwd() / "GPT-SoVITS"):
            if candidate.exists():
                repo = candidate
                break
    if repo is None or not repo.exists():
        print("  未找到已部署的 GPT-SoVITS。建议部署到 D:/GPT-SoVITS：")
        print(f"    git clone {OFFICIAL_REPO} D:/GPT-SoVITS")
        print("    注意：官方推荐 Python 3.9/3.10 独立环境，不要直接装进本项目的 3.11，")
        print("          以免破坏当前可用的 torch 2.11+cu128。")
        print("\n  装好后再运行：python tools/setup_gpt_sovits.py --repo D:/GPT-SoVITS")
        return

    print(f"  仓库路径: {repo}")
    api = repo / API_SCRIPT
    cfg = repo / CONFIG_PATH
    check(API_SCRIPT, api.exists(), str(api))
    check("tts_infer.yaml", cfg.exists(), str(cfg))

    pretrained = repo / "GPT_SoVITS" / "pretrained_models"
    check("预训练模型目录", pretrained.exists(), str(pretrained))
    v5 = pretrained / "gsv-v5-pretrained"
    for path, label in (
        (pretrained / "s1v3.ckpt", "S1 语义模型 s1v3"),
        (v5 / "s2Gv5turbo.pth", "S2 实时档 v5turbo（主用）"),
        (v5 / "s2Gv5dev.pth", "S2 音质档 v5dev（备选）"),
        (v5 / "vocoder.pth", "v5 专用声码器"),
        (pretrained / "chinese-hubert-base" / "pytorch_model.bin", "Chinese-HuBERT"),
        (pretrained / "chinese-roberta-wwm-ext-large" / "pytorch_model.bin", "Chinese-RoBERTa"),
    ):
        check(label, path.exists() and path.stat().st_size > 0)

    configs = repo / "configs"
    check("v5turbo 配置", (configs / "tts_infer_v5turbo.yaml").exists())
    check("v5dev 配置", (configs / "tts_infer_v5dev.yaml").exists())

    print("\n[下一步]")
    print("  1. 下载权重（多线程断点续传，可重复运行）：")
    print("       python tools/download_fast.py")
    print("  2. 生成 v5 配置：")
    print("       python tools/make_v5_config.py")
    print("  3. 启动 API（需独立 Python 3.9/3.10 环境 + 官方依赖，勿污染本项目 3.11）：")
    print(f"       cd {repo}")
    print("       python api_v2.py -a 127.0.0.1 -p 9880 -c configs/tts_infer_v5turbo.yaml")
    print("  4. 在项目 .env 填写：")
    print("       GPT_SOVITS_REF_AUDIO=<你的参考音频绝对路径>")
    print("       GPT_SOVITS_PROMPT_TEXT=<参考音频对应的准确文字>")
    print("  5. 验证：python tools/test_tts.py --real")
    print("\n  v5 注意：参考音频必须 3–10 秒且需逐字文本（不支持无参考文本模式）；")
    print("  权重必须成套，v5 的 s2G 不可配 v4 的 vocoder。")


if __name__ == "__main__":
    main()
