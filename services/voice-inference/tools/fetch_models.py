"""按 tools/model_manifest.json 取回可公开下载的模型文件，并逐个校验 SHA-256。

只处理 availability=public 的条目；derived / unknown-source 条目一律拒绝，
它们要么需要按 README 重建（音色定制 GGUF），要么来源待人工确认。

用法：
    python tools/fetch_models.py --dry-run        # 只打印将要下载的内容
    python tools/fetch_models.py                 # 下载缺失的 public 条目并校验
    python tools/fetch_models.py --force         # 忽略已存在文件，全部重下并校验
    python tools/fetch_models.py --only models/silero_vad.onnx   # 只取指定文件

下载源（均已在 2026-12-11 逐文件比对过 SHA-256）：
    - Silero VAD：raw.githubusercontent.com/snakers4/silero-vad
    - gsv.cpp 前端与基础权重：huggingface.co/KakaruHayate/GSV.CPP
    - 社区音色 dfy：modelscope.cn seed200/MYSIR_DFY_YU1（CC BY-NC-SA 4.0，非商用）
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "tools" / "model_manifest.json"
CHUNK = 1 << 22
UA = {"User-Agent": "mote-voice-inference-fetch/1.0"}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(CHUNK), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as f:
        while True:
            chunk = resp.read(CHUNK)
            if not chunk:
                break
            f.write(chunk)
    tmp.replace(dest)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="只列出计划，不下载")
    parser.add_argument("--force", action="store_true", help="已存在也重新下载")
    parser.add_argument("--only", action="append", default=[], help="只处理指定 path，可重复")
    args = parser.parse_args()

    if not MANIFEST.exists():
        print(f"清单不存在: {MANIFEST}", file=sys.stderr)
        return 2
    entries = json.loads(MANIFEST.read_text(encoding="utf-8")).get("models", [])

    skipped: list[str] = []
    todo = []
    for e in entries:
        path = e["path"]
        if args.only and path not in args.only:
            continue
        if e.get("availability") != "public":
            skipped.append(f"{path}  [{e.get('availability')}] {e.get('note', '')}")
            continue
        if not e.get("url"):
            skipped.append(f"{path}  [public 但缺少 url] 清单需修正")
            continue
        todo.append(e)

    if skipped:
        print("以下条目不会自动获取（需按 README 重建或人工确认来源）：")
        for line in skipped:
            print(f"  - {line}")
        print()

    if not todo:
        print("没有可下载的条目。")
        return 0

    failures = 0
    for i, e in enumerate(todo, 1):
        dest = ROOT / e["path"]
        exists = dest.exists()
        if exists and not args.force:
            actual = sha256_file(dest)
            if actual == e["sha256"]:
                print(f"[{i}/{len(todo)}] 已存在且校验通过，跳过: {e['path']}")
                continue
            print(f"[{i}/{len(todo)}] 已存在但哈希不符，重新下载: {e['path']}")
        if args.dry_run:
            print(f"[{i}/{len(todo)}] 将下载 {e['size']} 字节 -> {e['path']}\n            {e['url']}")
            continue
        print(f"[{i}/{len(todo)}] 下载 {e['path']} ...", flush=True)
        try:
            download(e["url"], dest)
        except Exception as exc:  # 网络/鉴权/磁盘问题一律如实报告
            print(f"    失败: {exc}")
            failures += 1
            continue
        actual = sha256_file(dest)
        if actual == e["sha256"]:
            print(f"    校验通过 ({actual[:16]}…)")
        else:
            print(f"    校验失败：期望 {e['sha256']}，实际 {actual}")
            failures += 1

    if args.dry_run:
        print("\n(dry-run，未发生任何下载)")
        return 0
    print(f"\n完成：失败 {failures} / {len(todo)}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
