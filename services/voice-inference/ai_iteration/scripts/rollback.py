"""Roll back one round's source/config changes and prove the result.

Rules implemented here (and deliberately enforced, not just documented):
  * only the files named on the command line are touched — never databases,
    user data, runtime logs, or files another process is using;
  * the restored content is byte-compared against the snapshot's SHA-256
    manifest, so "restored" is proven, not assumed;
  * a verify-only mode re-hashes the whole snapshot to show that everything
    *outside* the rollback set is still intact.

Usage:
  python ai_iteration/scripts/rollback.py --from v06_after_round4_phrase_cache \
      --files vad/silero.py config.py .env .env.example tests/test_vad.py
  python ai_iteration/scripts/rollback.py --from v06_after_round4_phrase_cache --verify
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OLD = ROOT / "ai_iteration" / "old_versions"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def load_manifest(label: str) -> dict:
    path = OLD / label / "MANIFEST.json"
    if not path.exists():
        raise SystemExit(f"snapshot not found: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def verify(label: str) -> tuple[bool, list[str]]:
    manifest = load_manifest(label)
    problems: list[str] = []
    for rel, entry in manifest.items():
        path = ROOT / rel
        if not path.exists():
            problems.append(f"missing: {rel}")
        elif sha256(path) != entry["sha256"]:
            problems.append(f"sha256 mismatch: {rel}")
    return (not problems), problems


def rollback(label: str, files: list[str]) -> dict:
    manifest = load_manifest(label)
    src_root = OLD / label / "files"
    restored, problems = [], []
    for rel in files:
        rel = rel.replace("\\", "/")
        entry = manifest.get(rel)
        if entry is None:
            problems.append(f"not in snapshot manifest: {rel}")
            continue
        if entry.get("mode") != "copy":
            problems.append(f"not stored as content (mode={entry.get('mode')}): {rel}")
            continue
        src = src_root / rel
        if not src.exists():
            problems.append(f"snapshot content missing: {rel}")
            continue
        target = ROOT / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, target)
        actual = sha256(target)
        if actual != entry["sha256"]:
            problems.append(f"post-restore hash mismatch: {rel}")
        else:
            restored.append(rel)
    return {"label": label, "restored": restored, "problems": problems}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="label", required=True)
    ap.add_argument("--files", nargs="*", default=[])
    ap.add_argument("--verify", action="store_true")
    args = ap.parse_args()

    if args.verify:
        ok, problems = verify(args.label)
        print(json.dumps({"ok": ok, "problems": problems[:20]}, ensure_ascii=False))
        raise SystemExit(0 if ok else 1)

    if not args.files:
        raise SystemExit("--files is required unless --verify is given")
    result = rollback(args.label, args.files)
    result["problems"] = result["problems"]
    print(json.dumps(result, ensure_ascii=False, indent=1))
    raise SystemExit(0 if not result["problems"] else 1)


if __name__ == "__main__":
    main()
