"""Real-browser acceptance for the web voice path, with OS-level audio evidence.

Every scenario records the WASAPI loopback of the *actual speaker endpoint* while
the browser plays, so "it played" is not inferred from JS state: we capture what
the operating system was about to render, after the system volume/mute stage.

Scenarios (matching the delivery gate):
  A text turn            — subtitle + audio frames + analyser + loopback
  B 3 consecutive turns  — every round audible
  C long reply           — multiple sentence chunks, all audible
  D barge-in             — energy drops right after the stop
  E resume after barge   — next turn audible again
  F refresh / reconnect  — audible again without any manual step
  G autoplay blocked     — the page shows a clear enable-sound affordance
  H device list          — output endpoints are enumerable
"""
from __future__ import annotations

import argparse
import json
import threading
import time
from pathlib import Path

import numpy as np
import soundcard as sc
from playwright.sync_api import sync_playwright

SR = 48000
URL = "http://127.0.0.1:8000/"

TAP_JS = r"""
(() => {
  if (window.__accept) return "already";
  window.__accept = { analyserPeaks: [], sources: 0, lastLog: "" };
  const proto = (window.AudioContext || window.webkitAudioContext).prototype;
  const origCreate = proto.createBufferSource;
  proto.createBufferSource = function () {
    const src = origCreate.call(this);
    try {
      window.__accept.sources++;
      if (!window.__acceptAnalyser) {
        window.__acceptAnalyser = this.createAnalyser();
        window.__acceptAnalyser.fftSize = 2048;
      }
      const a = window.__acceptAnalyser;
      src.connect(a);
      const origStart = src.start.bind(src);
      src.start = function (when) {
        if (window.__acceptTimer === undefined) {
          window.__acceptTimer = setInterval(() => {
            const buf = new Float32Array(a.fftSize);
            a.getFloatTimeDomainData(buf);
            let p = 0;
            for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > p) p = v; }
            window.__accept.analyserPeaks.push(+p.toFixed(4));
          }, 40);
        }
        return origStart(when);
      };
    } catch (e) {}
    return src;
  };
  return "installed";
})()
"""

STATE_JS = r"""
(() => ({
  ctxState: (typeof playCtx !== "undefined" && playCtx) ? playCtx.state : null,
  enableAudioVisible: document.getElementById("enableAudio")
      ? getComputedStyle(document.getElementById("enableAudio")).display !== "none" : null,
  audioOutOptions: document.getElementById("audioOut")
      ? [...document.getElementById("audioOut").options].map(o => o.text) : null,
  analyserPeaks: (window.__accept && window.__accept.analyserPeaks) || [],
  sources: (window.__accept && window.__accept.sources) || 0,
  subtitles: [...document.querySelectorAll("#transcript .ai")].map(e => e.textContent),
  lastAudioInfo: (typeof lastAudioInfo !== "undefined" && lastAudioInfo) ? lastAudioInfo : null,
  audioDiag: document.getElementById("audioDiag") ? document.getElementById("audioDiag").textContent : null,
  logTail: document.getElementById("log") ? document.getElementById("log").textContent.slice(-1200) : null,
}))()
"""


class Recorder:
    """Timestamped WASAPI loopback of the default speaker."""

    def __init__(self) -> None:
        self.chunks: list[tuple[float, np.ndarray]] = []
        self.stop = False
        self.error: str | None = None
        speaker = sc.default_speaker()
        self.speaker = str(speaker)
        mic = sc.get_microphone(str(speaker.name), include_loopback=True)
        self._mic = mic
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        try:
            with self._mic.recorder(samplerate=SR, channels=2) as rec:
                while not self.stop:
                    self.chunks.append((time.monotonic(), rec.record(numframes=2400)))
        except Exception as exc:  # noqa: BLE001
            self.error = f"{type(exc).__name__}: {exc}"

    def peak_between(self, t0: float, t1: float) -> float:
        peak = 0.0
        for t, arr in self.chunks:
            if t0 <= t <= t1 and len(arr):
                peak = max(peak, float(np.abs(arr.mean(axis=1)).max()))
        return round(peak, 5)

    def rms_between(self, t0: float, t1: float) -> float:
        segs = [a.mean(axis=1) for t, a in self.chunks if t0 <= t <= t1 and len(a)]
        if not segs:
            return 0.0
        mono = np.concatenate(segs)
        return round(float(np.sqrt((mono * mono).mean())), 6)

    def close(self) -> None:
        self.stop = True
        self._thread.join(timeout=5)


def _new_page(b, rec_pages: list) -> object:
    ctx = b.new_context(viewport={"width": 1280, "height": 900})
    page = ctx.new_page()
    rec_pages.append(page)
    return page


def run(args) -> dict:
    report: dict = {"url": URL, "browser": args.browser, "scenarios": [],
                    "fatal": [], "console": []}
    rec = Recorder()
    report["recorder"] = {"speaker": rec.speaker, "error": rec.error}

    with sync_playwright() as p:
        kwargs = {"headless": False,
                  "args": ["--no-first-run", "--no-default-browser-check"],
                  "ignore_default_args": ["--mute-audio"]}
        if args.browser == "edge":
            kwargs["channel"] = "msedge"
        elif args.browser == "chrome":
            kwargs["channel"] = "chrome"
        if args.autoplay_blocked:
            kwargs["args"].append("--autoplay-policy=document-user-activation-required")
        b = p.chromium.launch(**kwargs)
        pages: list = []
        page = _new_page(b, pages)
        page.on("console", lambda m: report["console"].append(f"{m.type}: {m.text}"[:300]))
        page.on("pageerror", lambda e: report["fatal"].append(f"pageerror: {e}"[:300]))

        def turn(text: str, wait_s: float = 15.0) -> dict:
            """Send one text turn and measure what the OS actually rendered."""
            before_subs = len(page.query_selector_all("#transcript .ai"))
            page.fill("#textInput", text)
            t0 = time.monotonic()
            page.click("#sendText")
            got_audio = False
            deadline = t0 + wait_s
            while time.monotonic() < deadline:
                page.wait_for_timeout(250)
                st = page.evaluate(STATE_JS)
                if len(st["subtitles"]) > before_subs and st["sources"] > 0:
                    got_audio = True
                    # 播完一轮，等待尾音进入回环
                    page.wait_for_timeout(int(args.tail_ms))
                    break
            t1 = time.monotonic()
            st = page.evaluate(STATE_JS)
            return {
                "text": text,
                "seconds": round(t1 - t0, 2),
                "subtitles_added": len(st["subtitles"]) - before_subs,
                "sources": st["sources"],
                "ctx": st["ctxState"],
                "analyser_peak": max(st["analyserPeaks"] or [0]),
                "loopback_peak": rec.peak_between(t0, t1 + 0.2),
                "loopback_rms": rec.rms_between(t0, t1 + 0.2),
                "got_audio": got_audio,
                "audio_diag": st["audioDiag"],
            }

        page.goto(URL, wait_until="load", timeout=30000)
        page.wait_for_timeout(1200)
        page.evaluate(TAP_JS)

        # ---- H: device enumeration ----
        st = page.evaluate(STATE_JS)
        report["scenarios"].append({
            "id": "H_output_devices",
            "ok": bool(st["audioOutOptions"]) and len(st["audioOutOptions"]) >= 1,
            "detail": st["audioOutOptions"],
        })

        # ---- G: autoplay affordance (only when the policy blocks) ----
        if args.autoplay_blocked:
            report["scenarios"].append({
                "id": "G_autoplay_affordance",
                "ok": bool(st["enableAudioVisible"]) or st["ctxState"] == "running",
                "detail": {"ctx": st["ctxState"], "enableButton": st["enableAudioVisible"]},
            })
            # 点一下「启用声音」后应当能播放
            if st["enableAudioVisible"]:
                page.click("#enableAudio")
                page.wait_for_timeout(400)

        # ---- A: single text turn ----
        a = turn("你好，请用一句话说明你现在能听到我说话。")
        report["scenarios"].append({"id": "A_single_turn", "ok": a["got_audio"] and a["loopback_peak"] > 0.01,
                                    "detail": a})

        # ---- B: three consecutive turns ----
        rounds = []
        for i in range(args.rounds):
            rounds.append(turn(f"第{i + 1}轮：请用一句话回答，数字{i + 1}。"))
        report["scenarios"].append({
            "id": "B_multi_turn",
            "ok": all(r["got_audio"] and r["loopback_peak"] > 0.01 for r in rounds),
            "detail": rounds,
        })

        # ---- C: long reply -> multiple sentence chunks ----
        c = turn("请用四句话介绍广州今天的天气和出行建议。", wait_s=25)
        report["scenarios"].append({
            "id": "C_long_reply_multi_chunk",
            "ok": c["got_audio"] and c["loopback_peak"] > 0.01 and c["sources"] >= 2,
            "detail": c,
        })

        # ---- D: barge-in during playback ----
        subs_before = len(page.query_selector_all("#transcript .ai"))
        page.fill("#textInput", "请用四句话介绍杭州。")
        page.click("#sendText")
        t_start = time.monotonic()
        # 先等这一轮的字幕出现，再把「有声」限定在字幕之后的时间窗里：
        # 否则容易把上一轮的尾音误判成这一轮已经开始播放。
        t_reply = None
        while time.monotonic() - t_start < 25:
            page.wait_for_timeout(120)
            if len(page.query_selector_all("#transcript .ai")) > subs_before:
                t_reply = time.monotonic()
                break
        playing = False
        if t_reply is not None:
            while time.monotonic() - t_reply < 25:
                page.wait_for_timeout(150)
                now = time.monotonic()
                if now - t_reply > 0.6 and rec.peak_between(t_reply, now) > 0.02:
                    playing = True
                    break
        pre_peak = rec.peak_between(t_reply or t_start, time.monotonic())
        page.wait_for_timeout(250)
        t_stop = time.monotonic()
        page.click("#barge")
        page.wait_for_timeout(500)
        post = rec.peak_between(t_stop + 0.45, t_stop + 1.2)
        d = {"playing_before": playing, "pre_stop_peak": pre_peak,
             "post_stop_peak": post, "sources_after": page.evaluate("() => sources.length")}
        report["scenarios"].append({
            "id": "D_barge_in",
            "ok": playing and pre_peak > 0.01 and post <= max(0.02, pre_peak * 0.35),
            "detail": d,
        })
        page.wait_for_timeout(400)

        # ---- E: resume after barge ----
        e = turn("继续，请说一句话确认你还在。")
        report["scenarios"].append({"id": "E_resume_after_barge",
                                    "ok": e["got_audio"] and e["loopback_peak"] > 0.01, "detail": e})

        # ---- F: refresh / reconnect ----
        page.reload(wait_until="load", timeout=30000)
        page.wait_for_timeout(1200)
        page.evaluate(TAP_JS)
        f = turn("刷新之后，请说一句话确认还能听到。")
        report["scenarios"].append({"id": "F_refresh_reconnect",
                                    "ok": f["got_audio"] and f["loopback_peak"] > 0.01, "detail": f})

        report["final_state"] = page.evaluate(STATE_JS)
        b.close()

    rec.close()
    report["recorder"]["error"] = rec.error
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--browser", default="chrome", choices=["chrome", "edge", "chromium"])
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--tail-ms", type=int, default=1200)
    ap.add_argument("--autoplay-blocked", action="store_true",
                    help="run the autoplay-affordance scenario with the real policy")
    args = ap.parse_args()

    report = run(args)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    summary = {
        "out": str(out),
        "recorder": report["recorder"],
        "fatal": report["fatal"][:3],
        "scenarios": [{"id": s["id"], "ok": s["ok"],
                       "peak": (s["detail"] or {}).get("loopback_peak")
                       if isinstance(s["detail"], dict) else None} for s in report["scenarios"]],
        "all_ok": all(s["ok"] for s in report["scenarios"]),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
