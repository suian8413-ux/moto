"""Real-browser probe for the web audio path (Playwright + installed Chrome/Edge).

Why this exists
---------------
Backend tests cannot answer "does the user hear the AI in the browser". This
probe drives the actual page in a real browser, captures the real WebSocket
frames the browser receives, and taps the Web Audio graph with an AnalyserNode
to measure whether non-silent samples are actually leaving the graph towards the
operating system's audio device.

Evidence collected
------------------
* every WebSocket frame the browser received (type + byte size) — proves the
  `audio` events really arrive;
* console lines and page errors from the page's own logger;
* `playCtx.state/sampleRate/baseLatency`, `sources.length`, `nextStart`,
  `lastAudioInfo` — the page's own playback state;
* analyser RMS/peak over time — non-zero means the audio graph is producing
  sound (it is not a "the queue advanced" claim).

Usage:
  python ai_iteration/scripts/web_audio_probe.py --out <json> [--browser chrome|msedge]
        [--text "你好，测试网页播放"] [--seconds 12] [--headless]
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

BASE = "http://127.0.0.1:8000"

TAP_JS = r"""
(() => {
  if (window.__probeInstalled) return "already";
  window.__probeInstalled = true;
  window.__probe = { rms: [], peak: 0, taps: 0, sources: 0, started: 0, errors: [] };
  const ctxProto = (window.AudioContext || window.webkitAudioContext).prototype;
  const origCreate = ctxProto.createBufferSource;
  ctxProto.createBufferSource = function () {
    const src = origCreate.call(this);
    try {
      window.__probe.sources++;
      if (!window.__probeAnalyser) {
        window.__probeAnalyser = this.createAnalyser();
        window.__probeAnalyser.fftSize = 2048;
        window.__probeCtx = this;
      }
      const a = window.__probeAnalyser;
      src.connect(a);
      const origStart = src.start.bind(src);
      src.start = function (when) {
        window.__probe.started++;
        if (!window.__probeTimer) {
          window.__probeTimer = setInterval(() => {
            try {
              const buf = new Float32Array(a.fftSize);
              a.getFloatTimeDomainData(buf);
              let s = 0, p = 0;
              for (let i = 0; i < buf.length; i++) {
                const v = buf[i];
                s += v * v;
                const av = v < 0 ? -v : v;
                if (av > p) p = av;
              }
              const rms = Math.sqrt(s / buf.length);
              window.__probe.rms.push(+rms.toFixed(6));
              if (p > window.__probe.peak) window.__probe.peak = p;
              window.__probe.taps++;
            } catch (e) {
              window.__probe.errors.push(String(e));
            }
          }, 40);
        }
        return origStart(when);
      };
    } catch (e) {
      window.__probe.errors.push(String(e));
    }
    return src;
  };
  return "installed";
})()
"""

STATE_JS = r"""(() => {
  const t = v => v === undefined ? null : v;
  const logEl = document.getElementById("log");
  return {
    probe: window.__probe || null,
    ctx: (typeof playCtx !== "undefined" && playCtx) ? {
      state: playCtx.state,
      sampleRate: playCtx.sampleRate,
      baseLatency: t(playCtx.baseLatency),
      outputLatency: t(playCtx.outputLatency),
      sinkId: t(playCtx.sinkId),
      destChannels: playCtx.destination ? playCtx.destination.channelCount : null,
      destMax: playCtx.destination ? playCtx.destination.maxChannelCount : null,
      currentTime: t(playCtx.currentTime),
    } : "叫 playCtx 未创建",
    nextStart: t(typeof nextStart !== "undefined" ? nextStart : undefined),
    sources: (typeof sources !== "undefined" && sources) ? sources.length : null,
    segments: (typeof segments !== "undefined" && segments) ? segments.length : null,
    lastAudioInfo: t(typeof lastAudioInfo !== "undefined" ? lastAudioInfo : undefined),
    statusText: document.getElementById("status") ? document.getElementById("status").textContent : null,
    playState: document.getElementById("playState") ? document.getElementById("playState").textContent : null,
    playInfo: document.getElementById("playInfo") ? document.getElementById("playInfo").textContent : null,
    audioDiag: document.getElementById("audioDiag") ? document.getElementById("audioDiag").textContent : null,
    enableAudioVisible: document.getElementById("enableAudio")
      ? getComputedStyle(document.getElementById("enableAudio")).display !== "none" : null,
    logTail: logEl ? logEl.textContent.slice(-2500) : null,
  };
})()
"""


BRIDGE_JS = r"""
(() => {
  // 探针用：把「WS 还没 open 就 send」缓冲到 open 之后，避免诊断被页面发送缺陷挡住。
  // 这是探针侧的桥接，不修改页面文件。
  const Orig = window.WebSocket;
  function Patched(url, protocols) {
    const s = new Orig(url, protocols);
    const pending = [];
    const origSend = s.send.bind(s);
    s.send = function (d) {
      if (s.readyState === 1) return origSend(d);
      pending.push(d);
      return undefined;
    };
    s.addEventListener("open", function () {
      while (pending.length) {
        try { origSend(pending.shift()); } catch (e) { console.error("bridge send failed", e); }
      }
    });
    return s;
  }
  Patched.prototype = Orig.prototype;
  Patched.CONNECTING = 0; Patched.OPEN = 1; Patched.CLOSING = 2; Patched.CLOSED = 3;
  window.WebSocket = Patched;
  return "bridged";
})()
"""


def start_loopback_capture(path: str) -> dict:
    """Record the default speaker via WASAPI loopback in a background thread.

    Loopback captures what the OS is *about to play* on that endpoint, after the
    system volume/mute stage — so silence here means a human would hear silence
    too, which is exactly the question backend tests cannot answer.
    """
    import threading

    import numpy as np
    import soundcard as sc

    state: dict = {"stop": False, "error": None, "chunks": [], "samplerate": 48000,
                   "speaker": None, "thread": None}

    def run() -> None:
        try:
            speaker = sc.default_speaker()
            state["speaker"] = str(speaker)
            mic = sc.get_microphone(str(speaker.name), include_loopback=True)
            with mic.recorder(samplerate=state["samplerate"], channels=2) as rec:
                while not state["stop"]:
                    state["chunks"].append(rec.record(numframes=4800))  # 100 ms
        except Exception as exc:  # noqa: BLE001
            state["error"] = f"{type(exc).__name__}: {exc}"

    t = threading.Thread(target=run, daemon=True)
    state["thread"] = t
    t.start()
    return state


def stop_loopback_capture(state: dict, path: str) -> dict:
    import wave

    import numpy as np

    state["stop"] = True
    thread = state.get("thread")
    if thread is not None:
        thread.join(timeout=5)
    chunks = [c for c in state.get("chunks", []) if c is not None and len(c)]
    if not chunks:
        return {"ok": False, "error": state.get("error") or "no audio captured"}
    data = np.concatenate(chunks, axis=0)
    pcm = np.clip(data * 32767.0, -32768, 32767).astype("<i2")
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(out), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(int(state["samplerate"]))
        wf.writeframes(pcm.tobytes())

    mono = data.mean(axis=1) if data.ndim > 1 else data
    sr = int(state["samplerate"])
    win = max(1, sr // 100)
    rms_frames = []
    for i in range(0, max(1, len(mono) - win + 1), win):
        seg = mono[i:i + win]
        rms_frames.append(float(np.sqrt((seg * seg).mean())) if len(seg) else 0.0)
    rms_arr = np.array(rms_frames) if rms_frames else np.zeros(1)
    active = rms_arr[rms_arr > 1e-4]
    return {
        "ok": True,
        "wav": str(out),
        "speaker": state.get("speaker"),
        "seconds": round(len(mono) / sr, 2),
        "peak": round(float(np.abs(mono).max()), 5),
        "rms": round(float(np.sqrt((mono * mono).mean())), 6),
        "active_seconds": round(len(active) * 0.01, 2),
        "active_ratio": round(float((rms_arr > 1e-4).mean()), 3),
        "dominant_hz": _dominant_hz(mono, sr),
    }


def _dominant_hz(mono, sr: int) -> float | None:
    import numpy as np

    if len(mono) < sr // 2:
        return None
    seg = mono[: sr * 2] if len(mono) > sr * 2 else mono
    spec = np.abs(np.fft.rfft(seg * np.hanning(len(seg))))
    if not len(spec):
        return None
    freqs = np.fft.rfftfreq(len(seg), 1.0 / sr)
    return round(float(freqs[int(np.argmax(spec))]), 1)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--browser", default="chrome", choices=["chrome", "msedge", "chromium"])
    ap.add_argument("--text", default="你好，请用一句话介绍广州今天的天气。")
    ap.add_argument("--seconds", type=float, default=14.0)
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--bridge-sends", action="store_true",
                    help="probe-side: buffer ws.send until open (page bug workaround for diagnosis)")
    ap.add_argument("--click-start", action="store_true",
                    help="click the mic start button first (grant permission via fake device)")
    ap.add_argument("--no-gesture", action="store_true",
                    help="drive the turn without any click, to expose autoplay blocking")
    ap.add_argument("--no-autoplay-override", action="store_true",
                    help="keep Playwright's default (autoplay allowed) instead of the real policy")
    ap.add_argument("--fake-mic-file", default="",
                    help="WAV file fed to Chrome as the microphone (real user path)")
    ap.add_argument("--loopback-out", default="",
                    help="record the OS speaker endpoint (WASAPI loopback) to this wav "
                         "while the browser plays — proves sound left the audio stack")
    ap.add_argument("--url", default=BASE)
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    report: dict = {
        "url": args.url,
        "browser": args.browser,
        "headless": args.headless,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "ws_frames": [],
        "console": [],
        "page_errors": [],
        "samples": [],
        "fatal": [],
    }

    with sync_playwright() as p:
        loopback = start_loopback_capture(args.loopback_out) if args.loopback_out else None
        launch_kwargs = {"headless": args.headless,
                         "args": ["--no-first-run", "--no-default-browser-check",
                                  # Playwright 默认注入 no-user-gesture-required，会掩盖
                                  # 真实用户的自动播放限制；显式改回真实策略
                                  "--autoplay-policy=document-user-activation-required"]}
        if args.no_autoplay_override:
            launch_kwargs["args"] = [a for a in launch_kwargs["args"] if "autoplay-policy" not in a]
        if args.click_start:
            # 假麦克风 + 自动授权，用来复现「真实用户点了开始」之后的播放路径
            launch_kwargs["args"] += ["--use-fake-ui-for-media-stream",
                                      "--use-fake-device-for-media-stream"]
        if args.fake_mic_file:
            launch_kwargs["args"] += ["--use-fake-ui-for-media-stream",
                                      "--use-fake-device-for-media-stream",
                                      f"--use-file-for-fake-audio-capture={args.fake_mic_file}"]
        if args.browser == "chromium":
            browser = p.chromium.launch(**launch_kwargs)
        elif args.browser == "msedge":
            browser = p.chromium.launch(channel="msedge", **launch_kwargs)
        else:
            browser = p.chromium.launch(channel="chrome", **launch_kwargs)

        ctx = browser.new_context(permissions=[], viewport={"width": 1280, "height": 900})
        page = ctx.new_page()
        page.on("console", lambda m: report["console"].append(f"{m.type}: {m.text}"[:500]))
        page.on("pageerror", lambda e: report["page_errors"].append(str(e)[:500]))

        def on_ws(ws):
            frames = {"url": ws.url, "received": [], "sent": []}

            def recv(payload):
                if isinstance(payload, str):
                    try:
                        obj = json.loads(payload)
                        frames["received"].append({"type": obj.get("type"),
                                                   "turn_id": obj.get("turn_id"),
                                                   "data_bytes": len(obj.get("data") or "")})
                    except Exception:  # noqa: BLE001
                        frames["received"].append({"raw": payload[:80]})
                else:
                    frames["received"].append({"binary_bytes": len(payload)})

            ws.on("framereceived", recv)
            ws.on("framesent", lambda payload: frames["sent"].append(
                {"bytes": len(payload) if not isinstance(payload, str) else len(payload)}))
            report["ws_frames"].append(frames)

        page.on("websocket", on_ws)

        try:
            page.goto(args.url, wait_until="load", timeout=30000)
            page.wait_for_timeout(1200)
            if args.bridge_sends:
                report["bridge"] = page.evaluate(BRIDGE_JS)
            page.evaluate(TAP_JS)
            report["tap_installed"] = True

            if args.click_start:
                page.click("#start")
                page.wait_for_timeout(2500)
                report["after_start"] = page.evaluate(STATE_JS)

            if args.no_gesture:
                # 无手势：直接用 JS 发一轮文本，模拟「用户没点过任何按钮/点了很久以前」，
                # 用来暴露自动播放策略对 AudioContext 的真实限制
                page.evaluate("""(text) => {
                    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
                    const s = new WebSocket(proto + '//' + location.host + '/ws');
                    s.onmessage = e => { try { handleEvent(JSON.parse(e.data)); } catch (err) {} };
                    s.onopen = () => s.send(JSON.stringify({ type: 'text', text }));
                    window.__probeWs = s;
                }""", args.text)
                report["sent_text"] = args.text + " (no-gesture)"
            else:
                # 文本通道：不需要麦克风权限，直接驱动一轮完整 LLM→TTS→播放
                page.fill("#textInput", args.text)
                page.click("#sendText")
                report["sent_text"] = args.text

            t0 = time.monotonic()
            while time.monotonic() - t0 < args.seconds:
                page.wait_for_timeout(400)
                try:
                    report["samples"].append(page.evaluate(STATE_JS))
                except Exception as exc:  # noqa: BLE001
                    report["fatal"].append(f"evaluate failed: {exc}")
                    break
        except Exception as exc:  # noqa: BLE001
            report["fatal"].append(f"{type(exc).__name__}: {exc}")
        finally:
            try:
                browser.close()
            except Exception:  # noqa: BLE001
                pass

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    if loopback is not None:
        report["loopback"] = stop_loopback_capture(loopback, args.loopback_out)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    last = report["samples"][-1] if report["samples"] else {}
    probe = last.get("probe") or {}
    audio_frames = [f for w in report["ws_frames"] for f in w["received"] if f.get("type") == "audio"]
    print(json.dumps({
        "out": str(out),
        "ws_audio_frames": len(audio_frames),
        "ws_audio_bytes": sum(f.get("data_bytes") or 0 for f in audio_frames),
        "ctx_state": (last.get("ctx") or {}).get("state") if isinstance(last.get("ctx"), dict) else last.get("ctx"),
        "buffer_sources_created": probe.get("sources"),
        "buffer_sources_started": probe.get("started"),
        "analyser_peak": probe.get("peak"),
        "analyser_taps": probe.get("taps"),
        "loopback": report.get("loopback"),
        "page_errors": report["page_errors"][:3],
        "fatal": report["fatal"],
    }, ensure_ascii=False))
    sys.exit(0 if not report["fatal"] else 1)


if __name__ == "__main__":
    main()
