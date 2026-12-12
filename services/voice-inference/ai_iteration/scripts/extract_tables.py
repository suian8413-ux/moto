"""Extract the comparison table used by the final report (read-only)."""
import json
import os

CONV = ("stability", "performance", "fast_path", "noise_rejection")
NAMES = [
    "gate_v00_baseline", "gate_r1_stability", "gate_r2_front_filter",
    "gate_r3_dynamic_split", "gate_r4_phrase_cache",
    "gate_r5_adaptive_endpoint", "gate_r5_rolled_back",
]


def paid_from(report):
    cc = (report.get("metrics") or {}).get("cloud_calls") or {}
    by = cc.get("by_scenario") or {}
    if by:
        return sum(int(v.get("asr", 0)) + int(v.get("llm", 0))
                   for k, v in by.items() if k in CONV)
    return None


def main():
    rows = []
    for name in NAMES:
        path = f"ai_iteration/cache/reports/{name}.json"
        if not os.path.exists(path):
            continue
        d = json.load(open(path, encoding="utf-8"))
        m = d.get("metrics", {})
        off_path = f"ai_iteration/cache/reports/offline_{name[5:]}.json"
        off = json.load(open(off_path, encoding="utf-8")) if os.path.exists(off_path) else {}
        om = off.get("metrics", {})
        paid = m.get("cloud_calls_paid")
        if paid is None:
            paid = paid_from(off) or paid_from(d)
        rows.append({
            "label": name,
            "verdict": d.get("verdict"),
            "ttfa_mean": m.get("ttfa_mean"),
            "ttfa_p95": m.get("ttfa_p95"),
            "gap_mean": m.get("gap_mean"),
            "paid": paid,
            "barge_p95": m.get("barge_stop_p95"),
            "tts_calls": (om.get("cloud_calls") or {}).get("tts"),
            "cache_hit": (om.get("tts_cache") or {}).get("hit_rate"),
            "underrun": om.get("underrun_pct"),
            "rss_pct": (om.get("memory") or {}).get("rss_delta_pct"),
            "int_ttfa": ((d.get("integration_summary") or {}).get("ttfa_device_ms") or {}).get("mean"),
            "gpu_delta": (d.get("integration_summary") or {}).get("gpu_delta_mb"),
            "elapsed": d.get("total_elapsed_s"),
            "failed": d.get("failed"),
        })
    print(f"{'label':30}{'verdict':6}{'ttfa':>8}{'p95':>8}{'gap':>9}{'paid':>6}"
          f"{'barge95':>9}{'tts':>6}{'cache':>7}{'underrun':>9}{'rss%':>7}{'intTTFA':>9}{'gpu':>6}")
    for r in rows:
        def f(v, fmt="{:.2f}"):
            return fmt.format(v) if isinstance(v, (int, float)) else str(v)
        print(f"{r['label']:30}{r['verdict']:6}{f(r['ttfa_mean']):>8}{f(r['ttfa_p95']):>8}"
              f"{f(r['gap_mean']):>9}{f(r['paid'], '{:.0f}'):>6}{f(r['barge_p95']):>9}"
              f"{f(r['tts_calls'], '{:.0f}'):>6}{f(r['cache_hit']):>7}{f(r['underrun']):>9}"
              f"{f(r['rss_pct']):>7}{f(r['int_ttfa']):>9}{f(r['gpu_delta'], '{:.0f}'):>6}")
    print()
    for r in rows:
        if r["failed"]:
            print(r["label"], "FAILED:", r["failed"])


if __name__ == "__main__":
    main()
