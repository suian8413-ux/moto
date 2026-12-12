"""Local integration evaluation: real 8000 + real 9880 + real audio device.

Unlike `offline_eval.py` (which mocks all three network peers), this stage uses:

  * the real FastAPI/WebSocket server on 127.0.0.1:8000 (production port),
  * the real gsv.cpp TTS engine on 127.0.0.1:9880 (Vulkan GPU, v5turbo+LoRA),
  * the real Windows audio output device (winsound) — the PCM is actually played,
    so TTFA is measured to the instant the device starts consuming samples,
  * a loopback mock LLM only (in-process stream) so no cloud API is called.

No microphone is available to an automated run, so utterances enter through the
server's `{"type":"text"}` channel and barge-in uses `{"type":"stop"}`. VAD-driven
barge-in is covered by `offline_eval.py` with real speech fixtures.

Optional `--fault` additionally kills the 9880 engine mid-run to verify that the
pipeline degrades to the local fallback tone and recovers after restart.

Exit 0 when the stage ran; verdict belongs to `eval_gate.py`.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import io
import json
import os
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import traceback
import wave
from pathlib import Path
from typing import Any

import numpy as np
import uvicorn

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "ai_iteration" / "scripts"))

import netguard  # noqa: E402

netguard.install()

try:  # 1 ms timer tick: see offline_eval._raise_timer_resolution
    import ctypes

    ctypes.windll.winmm.timeBeginPeriod(1)
except Exception:  # noqa: BLE001
    pass

APP_PORT = 8000
TTS_PORT = 9880
ENGINE = ROOT / "engines" / "gsv" / "gsv_server.exe"
MODELS = ROOT / "models" / "gsv"
SIDECAR = ROOT / "third_party" / "gsv_cpp"
SIDECAR_PY = Path("D:/miniconda3/envs/gptsovits/python.exe")
LOGDIR = ROOT / "logs"
GRACE_MS = 100


def port_open(port: int, host: str = "127.0.0.1", timeout: float = 0.6) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def gpu_used_mb(samples: int = 3) -> dict[str, Any]:
    vals: list[int] = []
    for _ in range(samples):
        try:
            out = subprocess.run(
                ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                capture_output=True, text=True, timeout=5)
            if out.returncode == 0:
                vals.append(int(out.stdout.strip().splitlines()[0]))
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.15)
    if not vals:
        return {"available": False}
    return {"available": True, "median_mb": int(statistics.median(vals)), "samples": vals}


def rss_mb() -> float:
    import psutil

    return round(psutil.Process().memory_info().rss / (1024 * 1024), 2)


class AudioDevice:
    """Real Windows audio output. PlaySound(SND_ASYNC) returns once the device has
    been handed the buffer, so `submit` timestamps are real audible-onset times."""

    def __init__(self) -> None:
        self.available = False
        self.submit_ms: list[float] = []
        self.purge_ms: list[float] = []
        self.first_submit: dict[int, float] = {}
        self.playing_until = 0.0
        self.chunks: dict[int, list[tuple[float, float]]] = {}
        self._wav_path = Path(tempfile.gettempdir()) / "voice_iter_play.wav"
        self._stop_wav_path = Path(tempfile.gettempdir()) / "voice_iter_silence.wav"
        try:
            import winsound

            self.winsound = winsound
            self.available = True
        except Exception:  # noqa: BLE001
            self.winsound = None
        self._write_silence()

    def _write_silence(self) -> None:
        import struct

        n = 320
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            wf.writeframes(struct.pack(f"<{n}h", *([0] * n)))
        self._stop_wav_path.write_bytes(buf.getvalue())

    def submit(self, turn_id: int, pcm: bytes, sample_rate: int) -> float:
        now = time.monotonic()
        duration = len(pcm) / (2.0 * sample_rate)
        self.playing_until = max(now, self.playing_until) + duration
        self.first_submit.setdefault(turn_id, now)
        self.chunks.setdefault(turn_id, []).append((now, duration))
        if self.available:
            try:
                with wave.open(str(self._wav_path), "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(2)
                    wf.setframerate(sample_rate)
                    wf.writeframes(pcm)
                t0 = time.perf_counter()
                self.winsound.PlaySound(str(self._wav_path),
                                        self.winsound.SND_FILENAME | self.winsound.SND_ASYNC)
                self.submit_ms.append(round((time.perf_counter() - t0) * 1000, 2))
            except Exception as exc:  # noqa: BLE001
                self.available = False
                self.device_error = f"{type(exc).__name__}: {exc}"
        return now

    def stop(self) -> float:
        now = time.monotonic()
        self.playing_until = 0.0
        if self.available:
            try:
                t0 = time.perf_counter()
                self.winsound.PlaySound(None, self.winsound.SND_PURGE)
                self.purge_ms.append(round((time.perf_counter() - t0) * 1000, 2))
            except Exception:  # noqa: BLE001
                pass
        return now

    def gaps(self, turn_id: int) -> list[float]:
        chunks = self.chunks.get(turn_id, [])
        return [round(max(0.0, t2 - (t1 + d1)) * 1000, 2)
                for (t1, d1), (t2, _d2) in zip(chunks, chunks[1:])]


def stats(values: list[float]) -> dict[str, Any]:
    if not values:
        return {"n": 0, "mean": None, "p50": None, "p95": None}
    s = sorted(values)

    def pct(p: float) -> float:
        k = (len(s) - 1) * p
        lo, hi = int(k), min(int(k) + 1, len(s) - 1)
        return round(s[lo] + (s[hi] - s[lo]) * (k - lo), 2)

    return {"n": len(s), "mean": round(statistics.fmean(s), 2),
            "p50": pct(0.5), "p95": pct(0.95), "min": round(s[0], 2), "max": round(s[-1], 2)}


# --------------------------------------------------------------------------- #
def ensure_engine() -> dict[str, Any]:
    """Start the sidecar + engine if 9880 is down. Returns how it was started."""
    info: dict[str, Any] = {"started": False}
    if port_open(TTS_PORT):
        info["already_running"] = True
        return info
    LOGDIR.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["GSV_G2PW_MODEL"] = str(ROOT / "models" / "g2pw")
    env["GSV_BERT_DIR"] = str(ROOT / "models" / "bert_tokenizer")
    if not port_open(9882):
        subprocess.Popen(
            [str(SIDECAR_PY), "tools/text_sidecar.py", "--port", "9882"],
            cwd=str(SIDECAR),
            stdout=open(LOGDIR / "iter_sidecar.out.log", "ab"),
            stderr=open(LOGDIR / "iter_sidecar.err.log", "ab"),
            env=env, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
    for _ in range(600):
        if port_open(9882):
            break
        time.sleep(0.2)
    subprocess.Popen(
        [str(ENGINE), "--models", str(MODELS), "--device", "vulkan:0",
         "--port", str(TTS_PORT), "--sidecar", "127.0.0.1:9882",
         "--allow-path", str(ROOT / "models"), "--log-dir", str(LOGDIR)],
        cwd=str(ENGINE.parent),
        stdout=open(LOGDIR / "iter_engine.out.log", "ab"),
        stderr=open(LOGDIR / "iter_engine.err.log", "ab"),
        env=env, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
    for _ in range(900):
        if port_open(TTS_PORT):
            info["started"] = True
            return info
        time.sleep(0.2)
    raise RuntimeError("9880 engine did not come up within 180s")


def engine_pid() -> int | None:
    """PID listening on 9880, via psutil with a netstat fallback (no admin needed)."""
    try:
        import psutil

        for conn in psutil.net_connections(kind="tcp"):
            if conn.laddr and conn.laddr.port == TTS_PORT and conn.status == "LISTEN" and conn.pid:
                return conn.pid
    except Exception:  # noqa: BLE001
        pass
    try:
        out = subprocess.run(["netstat", "-ano", "-p", "tcp"], capture_output=True, text=True, timeout=10)
        for line in out.stdout.splitlines():
            parts = line.split()
            if len(parts) >= 5 and parts[0].upper().startswith("TCP") \
                    and parts[1].endswith(f":{TTS_PORT}") and parts[3].upper() == "LISTENING":
                return int(parts[4])
    except Exception:  # noqa: BLE001
        pass
    return None


# --------------------------------------------------------------------------- #
class Observer:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self.errors: list[str] = []
        self.crosstalk: list[str] = []
        self.latest_turn = 0
        self.first_audio: dict[int, float] = {}
        self.turn_llm_done: set[int] = set()
        self.stop_at: float | None = None
        self.stop_reason: str | None = None
        self.expect_failures = False
        self.expected_errors: list[str] = []

    def handle(self, event: dict[str, Any], sink: AudioDevice) -> None:
        raw = event
        stored = {k: v for k, v in event.items() if k != "data"}
        if "data" in event:
            stored["data_chars"] = len(event.get("data") or "")
        self.events.append(stored)
        kind = event.get("type")
        tid = event.get("turn_id")
        if kind == "status" and event.get("state") == "tts-failed":
            msg = f"tts-failed turn={tid}: {event.get('message')}"
            (self.expected_errors if self.expect_failures else self.errors).append(msg)
        elif kind == "error":
            msg = str(event.get("message"))
            (self.expected_errors if self.expect_failures else self.errors).append(msg)
        elif kind == "stop":
            self.stop_at = time.monotonic()
            self.stop_reason = event.get("reason")
        elif kind == "subtitle":
            if isinstance(tid, int):
                self.latest_turn = max(self.latest_turn, tid)
        elif kind == "llm_done":
            if isinstance(tid, int):
                self.turn_llm_done.add(tid)
        elif kind == "audio":
            if not isinstance(tid, int):
                self.crosstalk.append("audio without turn_id")
                return
            if tid < self.latest_turn:
                self.crosstalk.append(f"stale audio turn={tid} after turn={self.latest_turn}")
            pcm = base64.b64decode(raw.get("data") or "")
            now = sink.submit(tid, pcm, int(event.get("sample_rate", 16000)))
            self.first_audio.setdefault(tid, now)


class Harness:
    def __init__(self, fault: bool) -> None:
        import itertools

        self.fault = fault
        self._llm_counter = itertools.count(1)
        self.obs = Observer()
        self.sink = AudioDevice()
        self.ws = None
        self.pump: asyncio.Task | None = None
        self.app_server: uvicorn.Server | None = None
        self.engine_info: dict[str, Any] = {}
        self.closing = False

    async def start_app(self) -> None:
        from config import config as gcfg

        # real TTS (9880), mock LLM in-process, ASR never used (text channel)
        gcfg.gpt_sovits.api_url = f"http://127.0.0.1:{TTS_PORT}"
        gcfg.gpt_sovits.timeout_s = 15.0
        if not gcfg.gpt_sovits.ref_audio_path:
            gcfg.gpt_sovits.ref_audio_path = str(ROOT / "models" / "ref_audio" / "ref_upload.16k.wav")
        if not gcfg.gpt_sovits.prompt_text:
            gcfg.gpt_sovits.prompt_text = "目前模型已开源在魔搭社区，大家可以前往下载"

        async def mock_llm(text: str, turn: object = None, history=None):
            # Unique text per call: the sentence cache must never satisfy the
            # 9880 fault turn from a previous turn, otherwise the degradation path
            # is never exercised (observed: fault test "passed" in 109 ms from cache).
            n = next(self._llm_counter)
            for ch in f"第{n}次回答，今天广州多云，气温大约二十四度。傍晚可能有阵雨。":
                await asyncio.sleep(0.02)
                yield ch

        import server as server_mod

        app = server_mod.create_app(llm_stream=mock_llm)
        self.app = app
        cfg = uvicorn.Config(app, host="127.0.0.1", port=APP_PORT,
                             log_level="warning", access_log=False, lifespan="on")
        self.app_server = uvicorn.Server(cfg)
        task = asyncio.create_task(self.app_server.serve(), name=f"uvicorn-{APP_PORT}")
        for _ in range(1200):
            if self.app_server.started:
                return
            if task.done():
                raise RuntimeError(f"app died: {task.exception()}")
            await asyncio.sleep(0.01)
        raise RuntimeError("8000 did not start")

    async def connect(self) -> None:
        import websockets

        self.ws = await websockets.connect(f"ws://127.0.0.1:{APP_PORT}/ws",
                                           max_size=None, open_timeout=20)
        first = json.loads(await asyncio.wait_for(self.ws.recv(), timeout=20))
        if first.get("state") != "ready":
            raise RuntimeError(f"unexpected first event {first}")
        self.pump = asyncio.create_task(self._pump(), name="ws-pump")

    async def _pump(self) -> None:
        try:
            async for raw in self.ws:
                self.obs.handle(json.loads(raw), self.sink)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            if not self.closing:
                self.obs.errors.append("ws-pump closed unexpectedly")

    async def wait_audio_quiet(self, turn: int, *, stable: float = 0.55, timeout: float = 12.0) -> None:
        last = -1
        since = time.monotonic()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            n = len(self.sink.chunks.get(turn, []))
            if n != last:
                last, since = n, time.monotonic()
            elif time.monotonic() - since > stable:
                return
            await asyncio.sleep(0.02)

    async def turn(self, text: str, idx: int) -> dict[str, Any]:
        base = self.obs.latest_turn
        t0 = time.monotonic()
        await self.ws.send(json.dumps({"type": "text", "text": text}))
        turn = None
        for _ in range(1200):
            if self.obs.latest_turn > base:
                turn = self.obs.latest_turn
                break
            await asyncio.sleep(0.01)
        if turn is None:
            return {"i": idx, "ok": False, "reason": "no subtitle"}
        for _ in range(1500):
            if turn in self.obs.first_audio:
                break
            await asyncio.sleep(0.01)
        if turn not in self.obs.first_audio:
            return {"i": idx, "ok": False, "reason": "no audio within 15s"}
        ttfa = (self.obs.first_audio[turn] - t0) * 1000
        await self.wait_audio_quiet(turn)
        chunks = self.sink.chunks.get(turn, [])
        return {
            "i": idx, "ok": True, "turn": turn,
            "ttfa_device_ms": round(ttfa, 2),
            "chunks": len(chunks),
            "audio_s": round(sum(d for _, d in chunks), 3),
            "gaps_ms": self.sink.gaps(turn),
            "device_submit_ms": self.sink.submit_ms[-1] if self.sink.submit_ms else None,
        }

    async def stop_latency(self) -> dict[str, Any]:
        base = self.obs.latest_turn
        await self.ws.send(json.dumps({"type": "text", "text": "再讲一段话用于测试打断"}))
        for _ in range(1200):
            if self.obs.latest_turn > base and self.sink.playing_until > time.monotonic():
                break
            await asyncio.sleep(0.01)
        turn = self.obs.latest_turn
        await asyncio.sleep(0.25)
        before = self.obs.stop_at
        t_ask = time.monotonic()
        await self.ws.send(json.dumps({"type": "stop"}))
        for _ in range(400):
            if self.obs.stop_at is not None and self.obs.stop_at != before:
                break
            await asyncio.sleep(0.002)
        if self.obs.stop_at is None or self.obs.stop_at == before:
            return {"ok": False, "reason": "no stop"}
        t_stop = self.obs.stop_at
        self.sink.stop()
        purge = self.sink.purge_ms[-1] if self.sink.purge_ms else 0.0
        return {
            "ok": True, "turn": turn,
            "stop_response_ms": round((t_stop - t_ask) * 1000, 2),
            "with_device_purge_ms": round((t_stop - t_ask) * 1000 + purge, 2),
            "device_purge_ms": purge,
        }

    async def fault_9880(self) -> dict[str, Any]:
        """Kill 9880, verify fallback tone + timeout, then restart and verify recovery."""
        result: dict[str, Any] = {}
        pid = engine_pid()
        result["engine_pid"] = pid
        if pid is None:
            result["ok"] = False
            result["reason"] = "cannot locate 9880 listener pid"
            return result
        import psutil

        psutil.Process(pid).terminate()
        for _ in range(200):
            if not port_open(TTS_PORT):
                break
            await asyncio.sleep(0.05)
        result["port_down"] = not port_open(TTS_PORT)

        self.obs.expect_failures = True
        before = len(self.obs.events)
        t0 = time.monotonic()
        await self.ws.send(json.dumps({"type": "text", "text": "引擎挂掉时的降级测试"}))
        got_status = got_audio = False
        fallback_at = None
        for _ in range(3000):          # up to 30 s, TTS timeout is 15 s per attempt
            evs = self.obs.events[before:]
            if any(e.get("type") == "status" and e.get("state") == "tts-failed" for e in evs):
                got_status = True
            if any(e.get("type") == "audio" for e in evs):
                got_audio = True
                fallback_at = (time.monotonic() - t0) * 1000
                break
            await asyncio.sleep(0.01)
        self.obs.expect_failures = False
        self.sink.stop()
        result.update({
            "tts_failed_status": got_status,
            "fallback_audio": got_audio,
            "fallback_after_ms": round(fallback_at, 1) if fallback_at else None,
        })

        restart = ensure_engine()
        result["restarted"] = True
        result["restart_info"] = restart
        # recovery: a normal turn must produce real TTS audio again
        self.obs.latest_turn = max(self.obs.latest_turn, 0)
        t_rec = time.monotonic()
        rec = await self.turn("引擎恢复后的第一句话", 99)
        result["recovered"] = bool(rec.get("ok"))
        result["recovery_ms"] = round((time.monotonic() - t_rec) * 1000, 1)
        result["recovery_turn"] = rec
        result["ok"] = bool(result["port_down"] and got_status and got_audio and rec.get("ok"))
        return result

    async def teardown(self) -> dict[str, Any]:
        self.closing = True
        try:
            if self.ws:
                await self.ws.send(json.dumps({"type": "close"}))
        except Exception:  # noqa: BLE001
            pass
        await asyncio.sleep(0.3)
        if self.pump:
            self.pump.cancel()
            try:
                await self.pump
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        try:
            if self.ws:
                await self.ws.close()
        except Exception:  # noqa: BLE001
            pass
        # The session's workers are cancelled inside the endpoint's `finally`
        # (session.close -> pipeline.stop); give it time to actually unwind
        # before judging leaks, otherwise we report our own impatience.
        await asyncio.sleep(0.6)
        leaked = [t.get_name() for t in asyncio.all_tasks()
                  if not t.done() and t.get_name().startswith(("llm-turn-", "tts-worker", "play-worker"))]
        if self.app_server:
            self.app_server.should_exit = True
        await asyncio.sleep(0.6)
        return {"residual_tasks": leaked}


async def run(out_path: Path, *, fault: bool, ensure: bool) -> dict[str, Any]:
    report: dict[str, Any] = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "stage": "integration",
        "app_port": APP_PORT,
        "tts_port": TTS_PORT,
        "fatal": [],
        "errors": [],
    }
    if port_open(APP_PORT):
        report["fatal"].append(f"port {APP_PORT} already in use — refusing to measure a foreign process")
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
        return report

    h = Harness(fault)
    t_start = time.monotonic()
    try:
        if ensure:
            report["engine"] = ensure_engine()
        if not port_open(TTS_PORT):
            report["fatal"].append("9880 offline; cannot run integration stage")
            raise RuntimeError("9880 offline")
        gpu_before = gpu_used_mb()
        mem_before = rss_mb()

        await h.start_app()
        await h.connect()
        report["device"] = {
            "audio_device_available": h.sink.available,
            "note": "TTFA is measured to the instant the Windows audio device is handed the PCM",
        }

        turns = []
        for i, text in enumerate(["你好，我是大肥鱼。", "今天天气怎么样？", "请用一句话介绍你自己。"]):
            turns.append(await h.turn(text, i))
        report["turns"] = turns
        report["stop"] = await h.stop_latency()
        if fault:
            report["fault"] = await h.fault_9880()

        gpu_after = gpu_used_mb()
        mem_after = rss_mb()
        teardown = await h.teardown()

        ok = [t["ttfa_device_ms"] for t in turns if t.get("ok")]
        report["metrics"] = {
            "ttfa_device_ms": stats(ok),
            "gap_ms": stats([g for t in turns if t.get("ok") for g in t["gaps_ms"]]),
            "device_submit_ms": stats(h.sink.submit_ms),
            "device_purge_ms": stats(h.sink.purge_ms),
            "stop_response_ms": h.obs.stop_at and report["stop"].get("stop_response_ms"),
            "audio_device_available": h.sink.available,
            "gpu_mb_before": gpu_before,
            "gpu_mb_after": gpu_after,
            "gpu_delta_mb": (gpu_after.get("median_mb", 0) - gpu_before.get("median_mb", 0))
            if gpu_before.get("available") and gpu_after.get("available") else None,
            "rss_mb_before": mem_before,
            "rss_mb_after": mem_after,
            "rss_delta_pct": round((mem_after - mem_before) / max(mem_before, 1e-9) * 100, 3),
            "crosstalk": h.obs.crosstalk,
            "errors": h.obs.errors,
            "expected_errors": h.obs.expected_errors,
            "residual_tasks": teardown["residual_tasks"],
            "elapsed_s": round(time.monotonic() - t_start, 2),
        }
        report["netguard"] = netguard.summary()
        report["socket_table_external"] = netguard.socket_table_external()
    except Exception as exc:  # noqa: BLE001
        report["fatal"].append(f"{type(exc).__name__}: {exc}")
        report["traceback"] = traceback.format_exc()
        try:
            report["netguard"] = netguard.summary()
            report["socket_table_external"] = netguard.socket_table_external()
        except Exception:  # noqa: BLE001
            pass

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"out": str(out_path), "fatal": report["fatal"],
                      "ttfa": report.get("metrics", {}).get("ttfa_device_ms"),
                      "audio_device": report.get("device", {}).get("audio_device_available")},
                     ensure_ascii=False))
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--fault", action="store_true")
    ap.add_argument("--no-ensure", action="store_true")
    args = ap.parse_args()
    asyncio.run(run(Path(args.out), fault=args.fault, ensure=not args.no_ensure))


if __name__ == "__main__":
    main()
