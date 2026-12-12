"""多线程分块下载 HF 大文件（断点续传 + 校验），用于网络较慢时加速。

单线程在本机约 0.45 MB/s，8 线程并发可达 ~1.2 MB/s。
已完整下载的文件自动跳过；未完成的按 .part 分块续传。

用法：
    python tools/download_fast.py                 # 下载 v5 全套
    python tools/download_fast.py --turbo-only    # 只下 turbo
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import os
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

REPO = "lj1995/GPT-SoVITS"
BASE = "https://hf-mirror.com"
TARGET = Path("D:/GPT-SoVITS/GPT_SoVITS/pretrained_models")
CHUNK = 8 * 1024 * 1024       # 每块 8MB
THREADS = 8
EXPECTED = {                  # 从 HF API 核实的字节数，用于校验
    "s1v3.ckpt": 155284856,
    "gsv-v5-pretrained/vocoder.pth": 57761163,
    "gsv-v5-pretrained/s2Gv5turbo.pth": 766406144,
    "gsv-v5-pretrained/s2Gv5dev.pth": 766385517,
    "chinese-hubert-base/pytorch_model.bin": 188811417,
    "chinese-roberta-wwm-ext-large/pytorch_model.bin": 651225145,
}

COMMON = ["gsv-v5-pretrained/vocoder.pth"]
TURBO = ["gsv-v5-pretrained/s2Gv5turbo.pth"]
DEV = ["gsv-v5-pretrained/s2Gv5dev.pth"]
AUX = [
    "chinese-hubert-base/pytorch_model.bin",
    "chinese-hubert-base/config.json",
    "chinese-hubert-base/preprocessor_config.json",
    "chinese-roberta-wwm-ext-large/pytorch_model.bin",
    "chinese-roberta-wwm-ext-large/config.json",
    "chinese-roberta-wwm-ext-large/tokenizer.json",
]
SMALL = {
    "chinese-hubert-base/config.json": 1449,
    "chinese-hubert-base/preprocessor_config.json": 212,
    "chinese-roberta-wwm-ext-large/config.json": 963,
    "chinese-roberta-wwm-ext-large/tokenizer.json": 268962,
}


def url_of(name: str) -> str:
    return f"{BASE}/{REPO}/resolve/main/{name}"


def get_size(name: str) -> int:
    if name in EXPECTED:
        return EXPECTED[name]
    if name in SMALL:
        return SMALL[name]
    req = urllib.request.Request(url_of(name), method="HEAD")
    with urllib.request.urlopen(req, timeout=30) as resp:
        return int(resp.headers["Content-Length"])


def fetch_range(name: str, start: int, end: int, part: Path, retries: int = 4) -> None:
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url_of(name), headers={"Range": f"bytes={start}-{end}"})
            with urllib.request.urlopen(req, timeout=120) as resp, open(part, "wb") as f:
                while True:
                    buf = resp.read(256 * 1024)
                    if not buf:
                        break
                    f.write(buf)
            if part.stat().st_size == end - start + 1:
                return
        except Exception:
            if attempt == retries - 1:
                raise
            time.sleep(2 * (attempt + 1))


def download(name: str) -> None:
    dest = TARGET / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    total = get_size(name)

    if dest.exists() and dest.stat().st_size == total:
        print(f"[skip] {name} ({total / 1048576:.0f} MB 已完整)", flush=True)
        return

    parts_dir = dest.parent / (".parts_" + dest.name)
    parts_dir.mkdir(exist_ok=True)
    ranges = []
    start = 0
    idx = 0
    while start < total:
        end = min(start + CHUNK - 1, total - 1)
        part = parts_dir / f"{idx:05d}"
        if part.exists() and part.stat().st_size == end - start + 1:
            start = end + 1
            idx += 1
            continue
        ranges.append((idx, start, end, part))
        start = end + 1
        idx += 1

    print(f"[down] {name} {total / 1048576:.0f} MB / {len(ranges)} 块待下载", flush=True)
    started = time.perf_counter()

    def task(item):
        i, s, e, p = item
        fetch_range(name, s, e, p)
        return i

    with cf.ThreadPoolExecutor(max_workers=THREADS) as pool:
        done = 0
        for _ in pool.map(task, ranges):
            done += 1
            if done % 4 == 0 or done == len(ranges):
                elapsed = time.perf_counter() - started
                speed = done * CHUNK / 1048576 / max(elapsed, 0.1)
                print(f"       {done}/{len(ranges)} 块  {speed:.2f} MB/s", flush=True)

    with open(dest, "wb") as out:
        for i in range(idx):
            part = parts_dir / f"{i:05d}"
            if not part.exists():
                raise RuntimeError(f"缺失分块 {part}")
            out.write(part.read_bytes())
    actual = dest.stat().st_size
    if actual != total:
        raise RuntimeError(f"校验失败 {name}: {actual} != {total}")

    import shutil
    shutil.rmtree(parts_dir, ignore_errors=True)
    print(f"[done] {name} {actual / 1048576:.1f} MB，耗时 {(time.perf_counter() - started) / 60:.1f} 分钟", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--turbo-only", action="store_true")
    parser.add_argument("--skip-aux", action="store_true")
    args = parser.parse_args()

    files = COMMON + TURBO + ([] if args.turbo_only else DEV)
    if not args.skip_aux:
        files += AUX

    print(f"=== 多线程下载 v5 权重（{THREADS} 线程）-> {TARGET} ===", flush=True)
    for name in files:
        try:
            download(name)
        except Exception as exc:
            print(f"[FAIL] {name}: {exc}", flush=True)
            print("可重新运行本脚本断点续传", flush=True)
            return
    print("\n全部完成。", flush=True)


if __name__ == "__main__":
    main()
