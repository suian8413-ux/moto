"""Independent evaluation gate for the voice-stack autonomous iteration.

This file is the judge. It is hashed into `GATE_LOCK.json` at creation time and
verifies itself on every run; if the gate, the thresholds, the fixtures or the
baseline reports have been altered, it refuses to run and reports
`GATE_INTEGRITY_FAIL` instead of producing a score.

It runs three stages as child processes (each killable as a whole process tree),
under a hard 300 s budget and with the socket-level egress guard pre-installed
via `PYTHONPATH=ai_iteration/gates/netguard_site`:

  1. pytest                — unit/regression suite, must be 100 % green
  2. offline_eval.py       — 30 conversation rounds, 15 VAD barge-ins, state
                             machine, crosstalk, leaks, memory, perf (5 repeats)
  3. integration_eval.py   — real 8000 + real 9880 + real audio device, plus
                             9880 fault injection and recovery

Verdict: PASS / PASS_WITH_WARNINGS / FAIL, with a per-check table.
Exit code: 0 PASS, 2 PASS_WITH_WARNINGS, 1 FAIL.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]          # .../voice-inference
AITER = ROOT / "ai_iteration"
GATES = AITER / "gates"
SCRIPTS = AITER / "scripts"
REPORTS = AITER / "cache" / "reports"
BASELINE_DIR = REPORTS / "baseline"
LOCK_PATH = GATES / "GATE_LOCK.json"
THRESHOLDS_PATH = GATES / "thresholds.json"
NETGUARD_SITE = GATES / "netguard_site"


# --------------------------------------------------------------------------- #
# integrity
# --------------------------------------------------------------------------- #
def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def verify_lock() -> dict[str, Any]:
    """Return {"ok": bool, "problems": [...], "lock": {...}}."""
    if not LOCK_PATH.exists():
        return {"ok": False, "problems": ["GATE_LOCK.json missing"], "lock": {}}
    lock = json.loads(LOCK_PATH.read_text(encoding="utf-8"))
    problems: list[str] = []
    for rel, expected in lock.get("files", {}).items():
        path = ROOT / rel
        if not path.exists():
            problems.append(f"missing: {rel}")
            continue
        actual = sha256(path)
        if actual != expected:
            problems.append(f"MODIFIED: {rel}")
    return {"ok": not problems, "problems": problems, "lock": lock}


# --------------------------------------------------------------------------- #
# process-tree subprocess with hard timeout
# --------------------------------------------------------------------------- #
def run_tree(cmd: list[str], *, timeout: float, env_extra: dict[str, str] | None = None,
             label: str = "") -> dict[str, Any]:
    """Run a command; on timeout kill the whole process tree. Never raises."""
    env = dict(os.environ)
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(NETGUARD_SITE) + (os.pathsep + existing if existing else "")
    env["PYTHONIOENCODING"] = "utf-8"
    if env_extra:
        env.update(env_extra)

    t0 = time.monotonic()
    log_dir = AITER / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in label)[:40]
    log_path = log_dir / f"gate_{safe}_{time.strftime('%Y%m%d_%H%M%S')}.log"
    try:
        proc = subprocess.Popen(
            cmd, cwd=str(ROOT), env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace",
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
        )
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "returncode": -1, "elapsed_s": 0.0, "timeout": False,
                "output": "", "log": "", "error": f"{type(exc).__name__}: {exc}"}

    timed_out = False
    try:
        out, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        out = ""
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                           capture_output=True, text=True)
        else:
            proc.kill()
        try:
            out, _ = proc.communicate(timeout=15)
        except Exception:  # noqa: BLE001
            out = ""
    elapsed = round(time.monotonic() - t0, 2)
    out = out or ""
    try:
        log_path.write_text(out, encoding="utf-8")
    except OSError:
        pass
    return {"ok": (not timed_out) and proc.returncode == 0, "returncode": proc.returncode,
            "elapsed_s": elapsed, "timeout": timed_out, "output": out,
            "log": str(log_path), "error": ""}


# --------------------------------------------------------------------------- #
# checks
# --------------------------------------------------------------------------- #
class Checks:
    def __init__(self) -> None:
        self.items: list[dict[str, Any]] = []

    def add(self, name: str, ok: bool, detail: str, *, blocking: bool = True,
            value: Any = None, budget: Any = None) -> bool:
        self.items.append({"check": name, "ok": bool(ok), "detail": detail,
                           "blocking": blocking, "value": value, "budget": budget})
        return bool(ok)

    def failed(self) -> list[dict[str, Any]]:
        return [c for c in self.items if not c["ok"] and c["blocking"]]

    def warnings(self) -> list[dict[str, Any]]:
        return [c for c in self.items if not c["ok"] and not c["blocking"]]


def _get(d: Any, *keys: str, default: Any = None) -> Any:
    cur = d
    for k in keys:
        if not isinstance(cur, dict) or k not in cur:
            return default
        cur = cur[k]
    return cur


def _pct_change(new: float, base: float) -> float:
    """Relative change with |base| as denominator.

    Using the signed denominator would invert the meaning of metrics whose
    baseline is negative (the signed sentence gap: more negative = more playback
    headroom = better), so a widening gap would have read as an improvement.
    """
    if base in (None, 0):
        return float("nan")
    return (new - base) / abs(base) * 100.0


def core_metrics(report: dict[str, Any]) -> dict[str, float | None]:
    m = report.get("metrics", {})
    cc = m.get("cloud_calls", {}) or {}
    conv = cc.get("conversation_scenarios") or ["stability", "performance", "fast_path", "noise_rejection"]
    by = cc.get("by_scenario") or {}
    # Paid calls only: Tencent ASR + DeepSeek LLM. TTS runs locally on 9880 and
    # costs nothing per call, so counting it as "cloud cost" distorted the number
    # (GATE DEFECT #7) — a shorter-sentence pipeline emits more TTS chunks while
    # spending exactly the same money.
    paid = sum(int(v.get("asr", 0)) + int(v.get("llm", 0))
               for k, v in by.items() if k in conv) if by else None
    return {
        "ttfa_mean": _get(m, "ttfa_ms", "mean"),
        "ttfa_p95": _get(m, "ttfa_ms", "p95"),
        "gap_mean": _get(m, "gap_ms", "mean"),
        "gap_p95": _get(m, "gap_ms", "p95"),
        "underrun_pct": m.get("underrun_pct"),
        "barge_stop_p95": _get(m, "barge_stop_response_ms", "p95"),
        "barge_stop_mean": _get(m, "barge_stop_response_ms", "mean"),
        "cloud_calls_total": cc.get("total"),
        "cloud_calls_conversation": cc.get("conversation"),
        "cloud_calls_paid": paid,
    }


def evaluate(offline: dict[str, Any], integration: dict[str, Any],
             baseline: dict[str, Any], th: dict[str, Any],
             pytest_info: dict[str, Any], netguard_ok: dict[str, Any]) -> Checks:
    c = Checks()
    m = offline.get("metrics", {})
    off_th = th["offline"]
    perf_th = th["perf"]

    # ---- pytest ----
    if pytest_info:
        passed = pytest_info.get("passed", 0)
        failed = pytest_info.get("failed", 0)
        c.add("pytest.all_green", pytest_info.get("ok", False) and failed == 0,
              f"{passed} passed, {failed} failed, rc={pytest_info.get('returncode')}",
              value={"passed": passed, "failed": failed})
        c.add("pytest.min_tests", passed >= th["pytest"]["min_tests"],
              f"{passed} >= {th['pytest']['min_tests']}", blocking=True,
              value=passed, budget=th["pytest"]["min_tests"])

    # ---- stage health ----
    c.add("offline.no_fatal", not offline.get("fatal"),
          f"fatal={offline.get('fatal')}", value=offline.get("fatal"))
    c.add("offline.no_uncaught", len(offline.get("uncaught") or []) <= off_th["uncaught_max"],
          f"uncaught={len(offline.get('uncaught') or [])}", value=len(offline.get("uncaught") or []))
    c.add("integration.no_fatal", not integration.get("fatal"),
          f"fatal={integration.get('fatal')}", value=integration.get("fatal"))

    stab = m.get("stability_rounds", 0)
    c.add("offline.stability_rounds", stab >= off_th["stability_rounds_min"],
          f"{stab}/{m.get('stability_total')} rounds completed",
          value=stab, budget=off_th["stability_rounds_min"])

    trials = _get(offline, "scenarios", "barge_in", "count", default=0) or 0
    c.add("offline.barge_in_trials", trials >= off_th["barge_in_trials_min"],
          f"{trials} trials", value=trials, budget=off_th["barge_in_trials_min"])
    trig = m.get("barge_triggered", 0)
    rate = m.get("barge_trigger_rate", 0.0)
    c.add("offline.barge_in_trigger_rate", rate >= off_th["barge_in_trigger_rate_min"],
          f"{trig}/{trials} triggered (rate {rate})", value=rate,
          budget=off_th["barge_in_trigger_rate_min"])

    turns_seen = _get(m, "state_machine", "turns_seen", default=0) or 0
    idle = _get(m, "state_machine", "idle_returns", default=0) or 0
    ratio = (idle / turns_seen) if turns_seen else 0.0
    c.add("offline.state_idle_return", ratio >= off_th["idle_return_ratio_min"],
          f"{idle}/{turns_seen} turns returned to IDLE ({ratio:.3f})",
          value=round(ratio, 4), budget=off_th["idle_return_ratio_min"])

    crosstalk = m.get("crosstalk") or []
    c.add("offline.crosstalk", len(crosstalk) <= off_th["crosstalk_max"],
          f"{len(crosstalk)} crosstalk events", value=len(crosstalk),
          budget=off_th["crosstalk_max"])
    errors = m.get("errors") or []
    c.add("offline.unexpected_errors", len(errors) <= off_th["errors_max"],
          f"{len(errors)} unexpected error events", value=len(errors),
          budget=off_th["errors_max"])
    residual = m.get("residual_tasks") or []
    c.add("offline.residual_tasks", len(residual) <= off_th["residual_tasks_max"],
          f"{len(residual)} residual tasks {residual[:4]}", value=len(residual),
          budget=off_th["residual_tasks_max"])

    rss_pct = _get(m, "memory", "rss_delta_pct", default=999.0)
    c.add("offline.memory_growth", rss_pct <= off_th["rss_growth_pct_max"],
          f"RSS {_get(m, 'memory', 'before', 'rss_mb')} -> {_get(m, 'memory', 'after', 'rss_mb')} MB "
          f"({rss_pct:+.3f}%)", value=rss_pct, budget=off_th["rss_growth_pct_max"])

    ext = _get(offline, "netguard", "external_attempts", default=999)
    c.add("offline.zero_cloud_calls", ext <= off_th["external_calls_max"],
          f"netguard external attempts={ext}; socket table={offline.get('socket_table_external')}",
          value=ext, budget=off_th["external_calls_max"])
    c.add("offline.socket_table_clean", not offline.get("socket_table_external"),
          f"external sockets={offline.get('socket_table_external')}",
          value=offline.get("socket_table_external"))

    tts_fail = m.get("tts_failure") or {}
    c.add("offline.tts_failure_fallback",
          bool(tts_fail.get("tts_failed_status")) and bool(tts_fail.get("fallback_audio")),
          f"status={tts_fail.get('tts_failed_status')} fallback_audio={tts_fail.get('fallback_audio')}",
          value=tts_fail)

    # ---- barge-in response budget ----
    bp95 = _get(m, "barge_stop_response_ms", "p95")
    if bp95 is None:
        c.add("barge_in.stop_p95_ms", False, "no barge-in stop samples (never triggered)",
              value=None, budget=th["barge_in"]["stop_p95_ms_max"])
    else:
        c.add("barge_in.stop_p95_ms", bp95 <= th["barge_in"]["stop_p95_ms_max"],
              f"p95={bp95} ms <= {th['barge_in']['stop_p95_ms_max']} ms",
              value=bp95, budget=th["barge_in"]["stop_p95_ms_max"])

    # ---- gate integrity ----
    c.add("gate.integrity", netguard_ok.get("ok", False),
          "gate/thresholds/fixtures/baseline hashes match GATE_LOCK.json"
          if netguard_ok.get("ok") else f"tampered: {netguard_ok.get('problems')[:5]}",
          value=netguard_ok.get("problems"))

    # ---- integration ----
    im = integration.get("metrics", {})
    int_th = th["integration"]
    ittfa = _get(im, "ttfa_device_ms", "n", default=0) or 0
    c.add("integration.ttfa_samples", ittfa >= int_th["ttfa_samples_min"],
          f"{ittfa} device-measured TTFA samples", value=ittfa,
          budget=int_th["ttfa_samples_min"])
    if int_th.get("require_audio_device"):
        c.add("integration.audio_device", bool(im.get("audio_device_available")),
              f"audio device available={im.get('audio_device_available')}",
              value=im.get("audio_device_available"))
    stop_ms = _get(integration, "stop", "with_device_purge_ms")
    c.add("integration.stop_with_purge_ms",
          stop_ms is not None and stop_ms <= int_th["stop_with_purge_ms_max"],
          f"{stop_ms} ms <= {int_th['stop_with_purge_ms_max']} ms", value=stop_ms,
          budget=int_th["stop_with_purge_ms_max"])
    iext = _get(integration, "netguard", "external_attempts", default=999)
    c.add("integration.zero_cloud_calls", iext <= int_th["external_calls_max"],
          f"netguard external attempts={iext}; socket table={integration.get('socket_table_external')}",
          value=iext, budget=int_th["external_calls_max"])
    c.add("integration.crosstalk", not (im.get("crosstalk") or []),
          f"crosstalk={im.get('crosstalk')}", value=im.get("crosstalk"))
    c.add("integration.unexpected_errors", not (im.get("errors") or []),
          f"errors={im.get('errors')}", value=im.get("errors"))
    c.add("integration.residual_tasks", not (im.get("residual_tasks") or []),
          f"residual={im.get('residual_tasks')}", value=im.get("residual_tasks"))
    if int_th.get("fault_recovery_required"):
        fault = integration.get("fault") or {}
        c.add("integration.9880_fault_recovery",
              bool(fault.get("ok")),
              f"port_down={fault.get('port_down')} fallback={fault.get('fallback_audio')} "
              f"recovered={fault.get('recovered')}")
        c.add("integration.gpu_memory_measured", im.get("gpu_delta_mb") is not None,
              f"GPU VRAM delta={im.get('gpu_delta_mb')} MB", value=im.get("gpu_delta_mb"))

    # ---- performance vs baseline ----
    # `baseline_runs` holds N identical pre-iteration runs; `spread_pct` is their
    # observed max-min relative spread. A change must clear the 5% floor AND that
    # spread, so measurement noise can never be presented as an improvement.
    base_m = baseline.get("mean") or core_metrics(baseline)
    spread = baseline.get("spread_pct") or {}
    new_m = core_metrics(offline)
    improvements: list[dict[str, Any]] = []
    regressions: list[dict[str, Any]] = []
    for key in perf_th["core_metrics"]:
        b, n = base_m.get(key), new_m.get(key)
        if n is None:
            continue
        noise = abs(float(spread.get(key) or 0.0))
        if b in (None, 0):
            # A metric that the baseline could not even measure (e.g. barge-in
            # response when the interrupt never triggered) becomes an
            # improvement the moment it becomes measurable and within budget.
            budget = th.get("barge_in", {}).get("stop_p95_ms_max") if key == "barge_stop_p95" else None
            if budget is not None and n <= budget:
                improvements.append({"metric": key, "baseline": None, "current": n,
                                     "change_pct": None, "baseline_spread_pct": None,
                                     "note": "baseline unmeasurable -> now within budget"})
            continue
        pct = _pct_change(n, b)
        entry = {"metric": key, "baseline": b, "current": n,
                 "change_pct": round(pct, 2), "baseline_spread_pct": noise}
        if pct <= -perf_th["improve_min_pct"] and abs(pct) > noise:
            improvements.append(entry)
        elif pct >= perf_th["regress_max_pct"] and pct > noise:
            regressions.append(entry)
    imp_txt = [f"{i['metric']} {i['change_pct']:+.2f}% (noise {i['baseline_spread_pct']}%)"
               if i.get("change_pct") is not None else f"{i['metric']} newly measurable {i['current']}"
               for i in improvements]
    reg_txt = [f"{i['metric']} {i['change_pct']:+.2f}% (noise {i['baseline_spread_pct']}%)"
               for i in regressions]
    c.add("perf.any_core_metric_improved", bool(improvements),
          f"improved beyond noise: {imp_txt}", value=improvements,
          budget=perf_th["improve_min_pct"])
    c.add("perf.no_core_metric_regressed", not regressions,
          f"regressed beyond noise: {reg_txt} (max {perf_th['regress_max_pct']}%)",
          value=regressions, budget=perf_th["regress_max_pct"])
    reps = _get(offline, "scenarios", "performance", "repeats", default=0) or 0
    c.add("perf.repeats", reps >= perf_th["repeats_min"],
          f"{reps} repeats >= {perf_th['repeats_min']}", value=reps,
          budget=perf_th["repeats_min"])

    # ---- non-blocking observations ----
    for name, metric in (("ttfa", _get(m, "ttfa_ms", "mean")),
                         ("gap", _get(m, "gap_ms", "mean"))):
        c.add(f"info.{name}_mean_ms", True, f"{metric}", blocking=False, value=metric)
    c.add("info.cloud_calls", True,
          json.dumps(m.get("cloud_calls"), ensure_ascii=False), blocking=False,
          value=m.get("cloud_calls"))
    gpu_note = _get(m, "memory", "gpu", "note", default="")
    c.add("info.gpu_offline", True, gpu_note, blocking=False)
    return c


# --------------------------------------------------------------------------- #
# stage runners
# --------------------------------------------------------------------------- #
def run_pytest(timeout: float) -> tuple[dict[str, Any], dict[str, Any]]:
    r = run_tree([sys.executable, "-m", "pytest", "tests", "-q", "--no-header"],
                 timeout=timeout, label="pytest")
    out = r.get("output", "")
    passed = failed = 0
    for line in out.splitlines():
        low = line.lower()
        if " passed" in low and ("failed" in low or "error" in low or "warning" in low or low.strip().startswith(("=", "1", "2", "3", "4", "5", "6", "7", "8", "9"))):
            import re

            mp = re.search(r"(\d+) passed", low)
            mf = re.search(r"(\d+) failed", low)
            if mp:
                passed = int(mp.group(1))
            if mf:
                failed = int(mf.group(1))
            break
    if passed == 0:
        import re

        mp = re.search(r"(\d+) passed", out)
        if mp:
            passed = int(mp.group(1))
    info = {"ok": r["ok"], "returncode": r["returncode"], "passed": passed,
            "failed": failed, "timeout": r["timeout"], "elapsed_s": r["elapsed_s"],
            "log": r["log"]}
    return info, {"stage": "pytest", **info, "tail": out[-2000:]}


def _clear_tts_cache() -> None:
    """Start every stage from a cold phrase cache.

    The sentence cache persists on disk. Leaving it warm between gate runs would
    make the second run measure a different (much faster) system than the first —
    the cache would silently become a test fixture instead of a property of the
    build under test.
    """
    cache_dir = AITER / "cache" / "tts_phrases"
    if not cache_dir.exists():
        return
    for path in cache_dir.glob("*.pcm"):
        try:
            path.unlink()
        except OSError:
            pass
    for name in ("index.json", "index.tmp"):
        try:
            (cache_dir / name).unlink()
        except OSError:
            pass


def run_offline(timeout: float, label: str) -> tuple[dict[str, Any], dict[str, Any]]:
    _clear_tts_cache()
    out_path = REPORTS / f"offline_{label}.json"
    ng_log = AITER / "logs" / f"netguard_offline_{label}.jsonl"
    r = run_tree([sys.executable, str(SCRIPTS / "offline_eval.py"), "--out", str(out_path)],
                 timeout=timeout, label=f"offline_{label}",
                 env_extra={"NETGUARD_LOG": str(ng_log)})
    data = _load(out_path)
    data.setdefault("stage_process", {k: r[k] for k in ("ok", "returncode", "elapsed_s", "timeout")})
    if r["timeout"]:
        data.setdefault("fatal", []).append("offline stage exceeded its timeout")
    return data, r


def run_integration(timeout: float, label: str) -> tuple[dict[str, Any], dict[str, Any]]:
    _clear_tts_cache()
    out_path = REPORTS / f"integration_{label}.json"
    ng_log = AITER / "logs" / f"netguard_integration_{label}.jsonl"
    r = run_tree([sys.executable, str(SCRIPTS / "integration_eval.py"),
                  "--out", str(out_path), "--fault"],
                 timeout=timeout, label=f"integration_{label}",
                 env_extra={"NETGUARD_LOG": str(ng_log)})
    data = _load(out_path)
    data.setdefault("stage_process", {k: r[k] for k in ("ok", "returncode", "elapsed_s", "timeout")})
    if r["timeout"]:
        data.setdefault("fatal", []).append("integration stage exceeded its timeout")
    return data, r


def _load(path: Path) -> dict[str, Any]:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default=time.strftime("%Y%m%d_%H%M%S"))
    ap.add_argument("--skip-integration", action="store_true")
    ap.add_argument("--baseline-dir", default=str(BASELINE_DIR))
    args = ap.parse_args()
    label = args.label
    t_start = time.monotonic()

    th = json.loads(THRESHOLDS_PATH.read_text(encoding="utf-8"))
    budget_total = float(th["budget"]["total_s"])
    integrity = verify_lock()

    stage_reports: dict[str, Any] = {}
    stage_health: list[dict[str, Any]] = []

    def remaining() -> float:
        return max(0.0, budget_total - (time.monotonic() - t_start))

    pytest_info: dict[str, Any] = {}
    offline: dict[str, Any] = {}
    integration: dict[str, Any] = {}

    if integrity["ok"]:
        t = min(120.0, remaining() - 10)
        if t > 20:
            pytest_info, rep = run_pytest(t)
            stage_health.append({"stage": "pytest", "timeout": t,
                                 "elapsed_s": rep.get("elapsed_s"), "ok": pytest_info.get("ok")})
        else:
            pytest_info = {"ok": False, "passed": 0, "failed": 0, "note": "budget exhausted before pytest"}
            stage_health.append({"stage": "pytest", "ok": False, "note": "budget"})

        t = min(200.0, remaining() - 8)
        if t > 30:
            offline, rep = run_offline(t, label)
            stage_health.append({"stage": "offline", "timeout": t,
                                 "elapsed_s": rep.get("elapsed_s"), "ok": rep.get("ok")})
        else:
            offline = {"fatal": ["budget exhausted before the offline stage"]}
            stage_health.append({"stage": "offline", "ok": False, "note": "budget"})

        if not args.skip_integration:
            t = min(160.0, remaining() - 5)
            if t > 25:
                integration, rep = run_integration(t, label)
                stage_health.append({"stage": "integration", "timeout": t,
                                     "elapsed_s": rep.get("elapsed_s"), "ok": rep.get("ok")})
            else:
                integration = {"fatal": ["budget exhausted before the integration stage"]}
                stage_health.append({"stage": "integration", "ok": False, "note": "budget"})

        baseline = _load(Path(args.baseline_dir) / "offline_baseline_runs.json")
        if not baseline:
            baseline = _load(Path(args.baseline_dir) / "offline_baseline.json")
    else:
        baseline = {}

    checks = evaluate(offline, integration, baseline, th, pytest_info, integrity)
    failed = checks.failed()
    warns = checks.warnings()
    verdict = "FAIL" if failed or not integrity["ok"] else ("PASS_WITH_WARNINGS" if warns else "PASS")

    result = {
        "label": label,
        "verdict": verdict,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "total_elapsed_s": round(time.monotonic() - t_start, 2),
        "budget_s": budget_total,
        "integrity": integrity,
        "checks": checks.items,
        "failed": [f["check"] for f in failed],
        "warnings": [w["check"] for w in warns],
        "stages": stage_health,
        "metrics": core_metrics(offline),
        "baseline_metrics": core_metrics(baseline) if baseline else {},
        "offline_summary": {
            "stability": _get(offline, "scenarios", "stability", "ok_rounds"),
            "barge_triggered": _get(offline, "metrics", "barge_triggered"),
            "barge_stop": _get(offline, "metrics", "barge_stop_response_ms"),
            "cloud_calls": _get(offline, "metrics", "cloud_calls"),
            "memory": _get(offline, "metrics", "memory"),
            "scenarios_s": offline.get("scenario_seconds"),
        },
        "integration_summary": {
            "ttfa_device_ms": _get(integration, "metrics", "ttfa_device_ms"),
            "stop": _get(integration, "stop"),
            "device": integration.get("device"),
            "gpu_delta_mb": _get(integration, "metrics", "gpu_delta_mb"),
            "fault": integration.get("fault"),
        },
        "reports": {
            "offline": str(REPORTS / f"offline_{label}.json"),
            "integration": str(REPORTS / f"integration_{label}.json"),
        },
    }
    out_path = REPORTS / f"gate_{label}.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    (REPORTS / "gate_latest.json").write_text(
        json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")

    # ---- console table ----
    print("=" * 78)
    print(f"EVAL GATE  label={label}  verdict={verdict}  "
          f"elapsed={result['total_elapsed_s']}s / {budget_total}s")
    print("=" * 78)
    for item in checks.items:
        mark = "OK  " if item["ok"] else ("WARN" if not item["blocking"] else "FAIL")
        print(f"[{mark}] {item['check']:<34} {item['detail']}")
    print("-" * 78)
    print(f"stages: {json.dumps(stage_health, ensure_ascii=False)}")
    if result["failed"]:
        print(f"FAILED CHECKS: {result['failed']}")
    print(f"report: {out_path}")
    sys.exit(0 if verdict == "PASS" else (2 if verdict == "PASS_WITH_WARNINGS" else 1))


if __name__ == "__main__":
    main()
