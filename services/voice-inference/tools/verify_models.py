"""按 tools/model_manifest.json 校验 models/ 下模型文件的 SHA-256。

用法：
    python tools/verify_models.py                # 校验全部条目
    python tools/verify_models.py --only-public # 只校验可公开下载的条目
    python tools/verify_models.py --quiet        # 只输出结论与失败项

退出码：0 = 已存在的文件全部匹配；1 = 存在不匹配或缺失；2 = 清单本身有问题。

缺失不算失败条件之外的意外：models/ 不入库，克隆后必然缺文件，
先用 tools/fetch_models.py 取回 public 条目，再跑本脚本。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "tools" / "model_manifest.json"
CHUNK = 1 << 22


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(CHUNK), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only-public", action="store_true", help="只校验 availability=public 的条目")
    parser.add_argument("--quiet", action="store_true", help="只打印结论与失败项")
    args = parser.parse_args()

    if not MANIFEST.exists():
        print(f"清单不存在: {MANIFEST}", file=sys.stderr)
        return 2
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    entries = manifest.get("models", [])
    if not entries:
        print("清单为空", file=sys.stderr)
        return 2
    if args.only_public:
        entries = [e for e in entries if e.get("availability") == "public"]

    ok = mismatch = missing = 0
    problems: list[str] = []
    for e in entries:
        rel = e["path"]
        path = ROOT / rel
        if not path.exists():
            missing += 1
            problems.append(f"MISSING   {rel}")
            continue
        actual = sha256_file(path)
        if actual == e["sha256"]:
            ok += 1
            if not args.quiet:
                print(f"OK        {rel}")
        else:
            mismatch += 1
            problems.append(
                f"MISMATCH  {rel}\n          期望 {e['sha256']}\n          实际 {actual}"
            )

    for line in problems:
        print(line)
    print(
        f"\n校验完成：匹配 {ok}，不匹配 {mismatch}，缺失 {missing}（共 {len(entries)} 条）"
    )
    if missing and not mismatch:
        print("缺失项可用 tools/fetch_models.py 取回 public 条目；derived 条目见 README 重建步骤。")
    return 1 if (mismatch or missing) else 0


if __name__ == "__main__":
    raise SystemExit(main())
