"""Establish the performance baseline as a *distribution*, not a single run.

Why: a single baseline run cannot distinguish a real 5 % win from measurement
noise. Empirically the sentence-gap metric moved 37–59 ms between identical runs
(~36 % spread), which would let a no-op "pass" the improvement check. This tool
runs the offline harness N times, and writes:

  cache/reports/baseline/offline_baseline.json       canonical report (run 0)
  cache/reports/baseline/offline_baseline_runs.json  {runs, mean, spread_pct, n}

`eval_gate.py` then requires an improvement to clear BOTH the 5 % floor and the
baseline's own observed spread, and treats a regression the same way.

Usage: python ai_iteration/scripts/baseline_runs.py --n 3 --label baseline
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
AITER = ROOT / "ai_iteration"
SCRIPTS = AITER / "scripts"
OUTDIR = AITER / "cache" / "reports" / "baseline"
NETGUARD = AITER / "gates" / "netguard_site"

KEYS = ["ttfa_mean", "ttfa_p95", "gap_mean", "gap_p95", "underrun_pct",
        "barge_stop_p95", "barge_stop_mean", "cloud_calls_paid"]


def collect(report: dict) -> dict[str, float | None]:
    m = report.get("metrics", {})
    return {
        "ttfa_mean": m.get("ttfa_ms", {}).get("mean"),
        "ttfa_p95": m.get("ttfa_ms", {}).get("p95"),
        "gap_mean": m.get("gap_ms", {}).get("mean"),
        "gap_p95": m.get("gap_ms", {}).get("p95"),
        "underrun_pct": m.get("underrun_pct"),
        "barge_stop_p95": m.get("barge_stop_response_ms", {}).get("p95"),
        "barge_stop_mean": m.get("barge_stop_response_ms", {}).get("mean"),
        "cloud_calls_paid": sum(int(v.get("asr", 0)) + int(v.get("llm", 0))
                                for k, v in (m.get("cloud_calls", {}).get("by_scenario") or {}).items()
                                if k in ("stability", "performance", "fast_path", "noise_rejection")),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=3)
    ap.add_argument("--label", default="baseline")
    args = ap.parse_args()
    OUTDIR.mkdir(parents=True, exist_ok=True)

    runs: list[dict] = []
    for i in range(args.n):
        out = OUTDIR / f"offline_baseline_run{i}.json"
        env = dict(os.environ)
        env["PYTHONPATH"] = str(NETGUARD) + os.pathsep + env.get("PYTHONPATH", "")
        env["NETGUARD_LOG"] = str(AITER / "logs" / f"netguard_baseline_run{i}.jsonl")
        env["PYTHONIOENCODING"] = "utf-8"
        print(f"[baseline] run {i + 1}/{args.n} ...", flush=True)
        t0 = time.monotonic()
        proc = subprocess.run([sys.executable, str(SCRIPTS / "offline_eval.py"), "--out", str(out)],
                              cwd=str(ROOT), env=env, capture_output=True, text=True,
                              encoding="utf-8", errors="replace")
        elapsed = round(time.monotonic() - t0, 1)
        if proc.returncode != 0:
            print(proc.stdout[-2000:])
            print(proc.stderr[-2000:])
            raise SystemExit(f"baseline run {i} failed rc={proc.returncode}")
        report = json.loads(out.read_text(encoding="utf-8"))
        metrics = collect(report)
        metrics["elapsed_s"] = elapsed
        metrics["barge_trigger_rate"] = report.get("metrics", {}).get("barge_trigger_rate")
        metrics["stability_rounds"] = report.get("metrics", {}).get("stability_rounds")
        metrics["rss_delta_pct"] = report.get("metrics", {}).get("memory", {}).get("rss_delta_pct")
        runs.append(metrics)
        print(f"[baseline]   {json.dumps(metrics, ensure_ascii=False)}", flush=True)

    mean: dict[str, float | None] = {}
    spread: dict[str, float | None] = {}
    for key in KEYS:
        vals = [r[key] for r in runs if isinstance(r.get(key), (int, float))]
        if not vals:
            mean[key] = None
            spread[key] = None
            continue
        mu = sum(vals) / len(vals)
        mean[key] = round(mu, 2)
        spread[key] = round((max(vals) - min(vals)) / mu * 100.0, 2) if mu else None

    canonical = OUTDIR / "offline_baseline.json"
    first = OUTDIR / "offline_baseline_run0.json"
    canonical.write_text(first.read_text(encoding="utf-8"), encoding="utf-8")
    payload = {
        "generated_by": "ai_iteration/scripts/baseline_runs.py",
        "label": args.label,
        "n": len(runs),
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "runs": runs,
        "mean": mean,
        "spread_pct": spread,
        "note": ("Improvement must clear the 5% floor AND the baseline spread; "
                 "spread is (max-min)/mean over these identical runs."),
    }
    (OUTDIR / "offline_baseline_runs.json").write_text(
        json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"mean": mean, "spread_pct": spread}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
