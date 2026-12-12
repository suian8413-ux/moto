"""Version snapshot tool for the autonomous voice-stack iteration.

Creates `ai_iteration/old_versions/<label>/` containing:
  files/          byte-for-byte copies of source, config, dependency manifests
                  and *small* resources (<= SMALL_LIMIT bytes each)
  MANIFEST.json   path -> {sha256, size, mode} for every covered file, where
                  mode is "copy" (content stored) or "hash" (content referenced
                  in place because it is a large immutable resource)
  META.json       label, phase, timestamp, covered/excluded policy, git-less note

Design notes (why not a plain recursive copy):
  models/gsv (2.6 GB GGUF) and engines/gsv (45 MB Vulkan DLL) never change during
  this iteration and are far too large to duplicate 6 times. They are still
  covered by mode="hash", so integrity is verifiable, and rollback refuses to
  touch them at all (rollback only restores mode="copy" entries).

Usage:
  python ai_iteration/scripts/snapshot.py --label v00_initial_baseline --phase baseline
  python ai_iteration/scripts/snapshot.py --label v01_before_vad_energy_gate --phase pre-round-1
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]          # .../voice-inference
AITER = ROOT / "ai_iteration"
OLD = AITER / "old_versions"

SMALL_LIMIT = 8 * 1024 * 1024                       # <= 8 MB -> copied verbatim

COPY_SUFFIXES = {
    ".py", ".md", ".txt", ".bat", ".cmd", ".sh", ".ps1", ".json",
    ".html", ".js", ".css", ".toml", ".ini", ".cfg", ".yaml", ".yml",
    ".wav", ".onnx", ".env", ".example", "",
}
COPY_NAMES = {".env", ".env.example", "requirements.txt", "requirements-dev.txt"}

# Never traversed at all (regenerated / volatile / this iteration's own assets)
SKIP_DIRS = {
    "__pycache__", ".pytest_cache", ".git", ".tmp_probe", ".tmp_rvc_distill",
    "ai_iteration", "logs", "node_modules", ".mypy_cache", ".ruff_cache",
}
# Traversed but only hashed (large immutable resources)
HASH_ONLY_DIRS = {"models", "engines", "third_party"}


def sha256_file(path: Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            block = fh.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def classify(path: Path) -> str:
    """Return 'copy' | 'hash' | 'skip'."""
    rel = path.relative_to(ROOT)
    parts = rel.parts
    if any(p in SKIP_DIRS for p in parts[:-1]):
        return "skip"
    if path.name in COPY_NAMES:
        return "copy"
    if path.suffix.lower() in {".log", ".pyc"}:
        return "skip"
    if parts[0] in HASH_ONLY_DIRS:
        # small text/manifest resources inside those trees are worth storing
        if path.suffix.lower() in {".json", ".py", ".txt", ".yaml", ".yml"} and path.stat().st_size <= 256 * 1024:
            return "copy"
        return "hash"
    if path.stat().st_size > SMALL_LIMIT:
        return "hash"
    return "copy"


def iter_files() -> list[Path]:
    out: list[Path] = []
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        if any(p in SKIP_DIRS for p in path.relative_to(ROOT).parts[:-1]):
            continue
        out.append(path)
    return sorted(out)


def snapshot(label: str, phase: str, *, note: str = "", readonly: bool = False) -> Path:
    target = OLD / label
    if target.exists():
        raise SystemExit(f"snapshot already exists (immutable): {target}")
    files_dir = target / "files"
    files_dir.mkdir(parents=True, exist_ok=True)

    manifest: dict[str, dict] = {}
    copied = hashed = 0
    for path in iter_files():
        mode = classify(path)
        if mode == "skip":
            continue
        rel = path.relative_to(ROOT).as_posix()
        digest = sha256_file(path)
        size = path.stat().st_size
        entry = {"sha256": digest, "size": size, "mode": mode}
        if mode == "copy":
            dest = files_dir / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, dest)
            copied += 1
        else:
            hashed += 1
        manifest[rel] = entry

    (target / "MANIFEST.json").write_text(
        json.dumps(manifest, indent=1, ensure_ascii=False), encoding="utf-8")
    meta = {
        "label": label,
        "phase": phase,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "note": note,
        "readonly": readonly,
        "root": str(ROOT),
        "copied_files": copied,
        "hash_only_files": hashed,
        "total_files": len(manifest),
        "policy": {
            "copy": f"content stored under files/, suffix in {sorted(COPY_SUFFIXES)[:8]}... or <= {SMALL_LIMIT} bytes",
            "hash": "content referenced in place (large immutable resource), SHA-256 recorded",
            "skip_dirs": sorted(SKIP_DIRS),
            "hash_only_dirs": sorted(HASH_ONLY_DIRS),
        },
        "vcs": "not a git repository — this snapshot IS the version control",
    }
    (target / "META.json").write_text(
        json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[snapshot] {label}: {copied} copied, {hashed} hash-only -> {target}")
    return target


def verify(label: str) -> tuple[bool, list[str]]:
    """Re-hash every manifest entry; report mismatches."""
    target = OLD / label
    manifest = json.loads((target / "MANIFEST.json").read_text(encoding="utf-8"))
    problems: list[str] = []
    for rel, entry in manifest.items():
        path = ROOT / rel
        if not path.exists():
            problems.append(f"missing: {rel}")
            continue
        if sha256_file(path) != entry["sha256"]:
            problems.append(f"sha256 mismatch: {rel}")
    return (not problems), problems


def verify_copies(label: str) -> tuple[bool, list[str]]:
    """Prove the snapshot's *stored copies* are pristine (read-only baseline check).

    `verify()` compares the live working tree against the manifest, which is the
    right check for "which files did this round change". This one instead hashes
    `files/` inside the snapshot, so a permanently-read-only baseline can be shown
    to be unmodified even after the working tree moved on.
    """
    target = OLD / label
    manifest = json.loads((target / "MANIFEST.json").read_text(encoding="utf-8"))
    problems: list[str] = []
    for rel, entry in manifest.items():
        if entry.get("mode") != "copy":
            continue
        path = target / "files" / rel
        if not path.exists():
            problems.append(f"missing copy: {rel}")
        elif sha256_file(path) != entry["sha256"]:
            problems.append(f"copy altered: {rel}")
    return (not problems), problems


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    ap.add_argument("--phase", default="")
    ap.add_argument("--note", default="")
    ap.add_argument("--readonly", action="store_true")
    ap.add_argument("--verify", action="store_true")
    ap.add_argument("--verify-copies", action="store_true")
    args = ap.parse_args()
    if args.verify_copies:
        ok, problems = verify_copies(args.label)
        print(json.dumps({"ok": ok, "problems": problems[:20]}, ensure_ascii=False))
        raise SystemExit(0 if ok else 1)
    if args.verify:
        ok, problems = verify(args.label)
        print(json.dumps({"ok": ok, "problems": problems[:20]}, ensure_ascii=False))
        raise SystemExit(0 if ok else 1)
    snapshot(args.label, args.phase or args.label, note=args.note, readonly=args.readonly)


if __name__ == "__main__":
    main()
