"""Create `gates/GATE_LOCK.json` — the tamper-evident anchor for the gate.

Hashes every artefact that defines the acceptance standard:

  * the gate itself            (gates/eval_gate.py)
  * the thresholds             (gates/thresholds.json)
  * the measurement harnesses  (scripts/offline_eval.py, integration_eval.py, ...)
  * every fixture              (fixtures/**)
  * the baseline reports       (cache/reports/baseline/*.json)

Run once, immediately after the baseline reports are produced. After that the
optimisation agent must not modify any listed file; `eval_gate.py` verifies the
hashes on every run and refuses to score a tampered standard.

Usage:
  python ai_iteration/scripts/lock_gate.py --label v00_baseline
"""
from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
AITER = ROOT / "ai_iteration"
GATES = AITER / "gates"

LOCKED = [
    "ai_iteration/gates/eval_gate.py",
    "ai_iteration/gates/thresholds.json",
    "ai_iteration/scripts/offline_eval.py",
    "ai_iteration/scripts/integration_eval.py",
    "ai_iteration/scripts/mock_backend.py",
    "ai_iteration/scripts/netguard.py",
    "ai_iteration/scripts/netguard_selftest.py",
    "ai_iteration/scripts/build_fixtures.py",
    "ai_iteration/scripts/baseline_runs.py",
    "ai_iteration/gates/netguard_site/sitecustomize.py",
    "ai_iteration/cache/reports/baseline/offline_baseline.json",
    "ai_iteration/cache/reports/baseline/offline_baseline_runs.json",
    "ai_iteration/cache/reports/baseline/integration_baseline.json",
]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="baseline")
    args = ap.parse_args()

    files: dict[str, str] = {}
    missing: list[str] = []
    for rel in LOCKED:
        path = ROOT / rel
        if not path.exists():
            missing.append(rel)
            continue
        files[rel] = sha256(path)

    fixtures = AITER / "fixtures"
    for path in sorted(fixtures.rglob("*")):
        if path.is_file():
            files[path.relative_to(ROOT).as_posix()] = sha256(path)

    if missing:
        raise SystemExit(f"cannot lock, missing artefacts: {missing}")

    lock = {
        "label": args.label,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "note": ("Acceptance standard frozen before the first optimisation round. "
                 "Any change to these files invalidates comparability; a gate defect "
                 "must be logged and audited separately, never silently patched."),
        "n_files": len(files),
        "files": files,
    }
    out = GATES / "GATE_LOCK.json"
    out.write_text(json.dumps(lock, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"[lock] {len(files)} files hashed -> {out}")


if __name__ == "__main__":
    main()
