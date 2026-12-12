"""Offline evaluation harness — the measurement engine behind `eval_gate.py`.

Runs the *real* application (real WebSocket server, real pipeline, real ASR/LLM/TTS
client code) against loopback mocks, under the socket-level egress guard, and
emits one JSON document with everything the gate needs to judge a build.

What is real vs mocked
----------------------
real     FastAPI/uvicorn app, /ws endpoint, Session, VoicePipeline, turn_id
         isolation, StreamSentenceSplitter, DeepSeekClient SSE parsing,
         CloudASRClient TC3 signing + envelope parsing, GPTSovitsTTS WAV decode
         + resampling, Silero VAD ONNX inference, endpointer, barge-in state
mock     only the three network peers (ASR/LLM/TTS), served on 127.0.0.1

Metrics
-------
ttfa_ms        end of user speech -> first PCM handed to the playback sink
               (the exact instant a real audio device would start output;
               device latency is measured separately and reported)
gap_ms[]       for consecutive sentence audio: hole between predicted end of
               playback of chunk N-1 and arrival of chunk N (>0 = audible gap)
barge_stop_ms  moment enough speech existed for detection -> sink stopped
forced_stop_ms client {"type":"stop"} -> sink stopped (VAD-independent)
cloud calls    mock ASR/LLM/TTS call counters (would-be paid calls)
egress         netguard external attempts (must be 0) + OS socket-table sweep

Usage:  python ai_iteration/scripts/offline_eval.py --out <path.json>
Exit:   0 = harness ran to completion (verdict belongs to the gate)
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import gc
import json
import os
import random
import statistics
import sys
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


def _raise_timer_resolution() -> None:
    """Ask Windows for a 1 ms timer tick.

    Default resolution is 15.625 ms, which quantises `asyncio.sleep(0.032)` and
    every measured interval; on a ~1 s TTFA that is ±1.5 % of pure quantisation
    noise, i.e. the same order as the smallest optimisation worth shipping.
    """
    try:
        import ctypes

        ctypes.windll.winmm.timeBeginPeriod(1)
    except Exception:  # noqa: BLE001
        pass


_raise_timer_resolution()

FIX = ROOT / "ai_iteration" / "fixtures"
MOCK_PORT = 18080
APP_PORT = 18081
DEVICE_SUBMIT_MS = 4.5      # measured on this machine (winsound SND_ASYNC submit)
DEVICE_PURGE_MS = 17.1      # measured on this machine (winsound SND_PURGE)


# --------------------------------------------------------------------------- #
# audio helpers
# --------------------------------------------------------------------------- #
def load_pcm(name: str) -> bytes:
    path = FIX / "audio_samples" / name
    with wave.open(str(path), "rb") as wf:
        assert wf.getframerate() == 16000 and wf.getnchannels() == 1 and wf.getsampwidth() == 2
        return wf.readframes(wf.getnframes())


FRAME_BYTES = 1024          # 512 samples * 2 bytes = 32 ms


def frames(pcm: bytes) -> list[bytes]:
    n = len(pcm) // FRAME_BYTES
    return [pcm[i * FRAME_BYTES:(i + 1) * FRAME_BYTES] for i in range(n)]


# --------------------------------------------------------------------------- #
# playback sink: simulated device with a virtual clock
# --------------------------------------------------------------------------- #
class AudioSink:
    """Mirrors what a browser/OS audio device would do with the PCM it receives.

    `submit` is the moment audio becomes audible (device starts pulling samples),
    so TTFA is measured to this point — never to the TTS HTTP response.
    """

    def __init__(self) -> None:
        self.playing_until = 0.0
        self.first_submit: dict[int, float] = {}
        self.chunks: dict[int, list[tuple[float, float]]] = {}
        self.stop_at: float | None = None
        self.stop_turn: int | None = None
        self.stopped_strings: list[dict[str, Any]] = []
        self.submit_count = 0
        self.audible_bytes = 0

    def submit(self, turn_id: int, pcm: bytes, sample_rate: int) -> float:
        now = time.monotonic()
        duration = len(pcm) / (2.0 * sample_rate)
        self.playing_until = max(now, self.playing_until) + duration
        self.first_submit.setdefault(turn_id, now)
        self.chunks.setdefault(turn_id, []).append((now, duration))
        self.submit_count += 1
        self.audible_bytes += len(pcm)
        return now

    def stop(self, turn_id: int | None) -> float:
        now = time.monotonic()
        self.playing_until = 0.0
        self.stop_at = now
        self.stop_turn = turn_id
        return now

    def is_playing(self) -> bool:
        return time.monotonic() < self.playing_until

    async def wait_idle(self, timeout: float = 15.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self.is_playing():
                return True
            await asyncio.sleep(0.01)
        return False


# --------------------------------------------------------------------------- #
# state machine observer
# --------------------------------------------------------------------------- #
class Observer:
    """Derives the externally visible state machine from the WS event stream.

    IDLE -> THINKING -> SPEAKING -> IDLE, plus INTERRUPTED -> IDLE on stop.
    Only contract-visible events are used, so this holds for any client.
    """

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self.state = "IDLE"
        self.states: list[str] = ["IDLE"]
        self.turn_first_audio: dict[int, float] = {}
        self.turn_last_activity: dict[int, float] = {}
        self.turn_llm_done: set[int] = set()
        self.turn_stopped: set[int] = set()
        self.crosstalk: list[str] = []
        self.errors: list[str] = []
        self.uncaught: list[str] = []
        self.latest_turn = 0
        self.active_turn = 0
        self.asr_texts: list[str] = []
        self.subtitles: dict[int, list[str]] = {}
        self.subtitle_total = 0
        self._last_audio_b64: str | None = None
        self.turns_seen = 0
        self.idle_returns = 0
        self.expect_failures = False
        self.expected_errors: list[str] = []
        self._idle_counted: set[int] = set()
        self._turns_counted: set[int] = set()
        self._t0 = time.monotonic()
        self.barge_detect_at: float | None = None
        self.stop_at: float | None = None
        self.stop_reason: str | None = None

    def _transition(self, new: str) -> None:
        if new != self.state:
            self.state = new
            self.states.append(new)

    def note_idle(self, turn_id: int | None = None) -> None:
        """Record that a turn was observed returning to IDLE."""
        tid = turn_id if turn_id is not None else self.active_turn
        self._transition("IDLE")
        if tid and tid not in self._idle_counted:
            self._idle_counted.add(tid)
            self.idle_returns += 1

    def _count_turn(self, turn_id: int) -> None:
        if turn_id not in self._turns_counted:
            self._turns_counted.add(turn_id)
            self.turns_seen += 1

    def recompute_idle(self, sink: AudioSink) -> dict[str, Any]:
        """Authoritative IDLE accounting at the end of the run.

        A turn counts as returned-to-IDLE unless it is *still* producing audio at
        the end (pending playback) — superseded or interrupted turns are idle by
        definition, because the interrupt path removed their audio. The 30
        stability rounds are additionally verified one-by-one with `wait_settled`,
        which is the strict per-turn check; this is the whole-run sweep.
        """
        now = time.monotonic()
        pending: list[int] = []
        for tid, chunks in sink.chunks.items():
            if not chunks:
                continue
            end = max(t + d for t, d in chunks)
            if end > now and tid not in self.turn_stopped:
                pending.append(tid)
        self.idle_returns = max(0, self.turns_seen - len(pending))
        return {
            "turns_seen": self.turns_seen,
            "idle_returns": self.idle_returns,
            "pending_turns": sorted(pending),
            "ratio": round(self.idle_returns / self.turns_seen, 4) if self.turns_seen else 0.0,
        }

    def handle(self, event: dict[str, Any], sink: AudioSink) -> None:
        # Never retain audio payloads: 30 rounds x multi-sentence base64 PCM would
        # dominate the harness's own RSS and corrupt the memory metric. Decoding
        # still uses the original event.
        raw = event
        stored = event
        if "data" in event:
            stored = {k: v for k, v in event.items() if k != "data"}
            stored["data_chars"] = len(event.get("data") or "")
        stored["_t"] = round(time.monotonic() - self._t0, 3)
        self.events.append(stored)
        kind = event.get("type")
        turn_id = event.get("turn_id")

        if kind == "status" and event.get("state") == "barge-in":
            self.barge_detect_at = time.monotonic()
            self._transition("INTERRUPTED")
            return
        if kind == "status" and event.get("state") == "tts-failed":
            msg = f"tts-failed turn={turn_id}: {event.get('message')}"
            (self.expected_errors if self.expect_failures else self.errors).append(msg)
            return
        if kind == "error":
            msg = str(event.get("message"))
            (self.expected_errors if self.expect_failures else self.errors).append(msg)
            return
        if kind == "stop":
            self.stop_at = time.monotonic()
            self.stop_reason = event.get("reason")
            # The stop event carries the *new* turn_id (interrupt() bumps it).
            # The turn that was actually cut off is the one being played, so a
            # "new-turn" stop must not flag the fresh turn that follows it.
            if self.stop_reason in ("barge-in", "client-stop", "shutdown") and self.active_turn:
                self.turn_stopped.add(self.active_turn)
            self._transition("INTERRUPTED")
            return
        if kind == "asr_text":
            self.asr_texts.append(str(event.get("text", "")))
            self.latest_turn = max(self.latest_turn, int(turn_id or 0))
            self._transition("THINKING")
            return
        if kind == "subtitle":
            self.subtitle_total += 1
            if isinstance(turn_id, int):
                self.subtitles.setdefault(turn_id, []).append(str(event.get("text", "")))
                self.latest_turn = max(self.latest_turn, turn_id)
                self.active_turn = turn_id
                self.turn_last_activity[turn_id] = time.monotonic()
            self._transition("THINKING")
            return
        if kind == "llm_done":
            if isinstance(turn_id, int):
                self.turn_llm_done.add(turn_id)
                self.turn_last_activity[turn_id] = time.monotonic()
            return
        if kind == "audio":
            if not isinstance(turn_id, int):
                self.crosstalk.append(f"audio 缺少 turn_id: {event}")
                return
            pcm = base64.b64decode(raw.get("data") or "")
            sample_rate = int(event.get("sample_rate", 16000))
            if turn_id < self.latest_turn:
                self.crosstalk.append(
                    f"旧轮次音频在 turn {self.latest_turn} 之后下发: audio turn={turn_id}")
            if turn_id in self.turn_stopped:
                self.crosstalk.append(f"stop 之后仍下发 turn={turn_id} 的音频")
            if turn_id not in self.subtitles:
                self.crosstalk.append(f"音频无对应字幕: turn={turn_id}")
            now = sink.submit(turn_id, pcm, sample_rate)
            self.turn_first_audio.setdefault(turn_id, now)
            self.turn_last_activity[turn_id] = now
            self.active_turn = max(self.active_turn, turn_id)
            self._count_turn(turn_id)
            self._transition("SPEAKING")
            return

    def gaps(self, turn_id: int, sink: AudioSink) -> list[float]:
        """Signed hole between consecutive sentence chunks of one turn (ms).

        Negative = the next chunk arrived before the previous one finished
        playing (buffer headroom). Positive = an audible gap. Signed values are
        kept because the clamped quantity sits exactly on the 0 boundary and
        swings 30–50 % between identical runs, while the signed one is a
        continuous difference and is stable enough to judge.
        """
        chunks = sink.chunks.get(turn_id, [])
        out: list[float] = []
        for (t_prev, dur_prev), (t_next, _dur) in zip(chunks, chunks[1:]):
            out.append(round((t_next - (t_prev + dur_prev)) * 1000.0, 2))
        return out


def barge_trigger_frame(pcm: bytes, *, prefix_silence_frames: int = 80) -> int | None:
    """Index of the frame at which the *current* detector decides to interrupt.

    GATE DEFECT #2 fix: `t_enough` used to be derived from elapsed send time
    ("700 ms of frames have gone out"), which measures the fixture's audio
    density, not the system's decision. Because the fixture contains real speech
    with natural micro-pauses, the two can differ by >100 ms and would have
    charged the pipeline for the fixture's silence.

    This replays the fixture through the repository's own `VoiceActivityDetector`
    (deterministic, no network). The same silence prefix the scenario sends to
    drain the sliding window is replayed first, so the recurrent ONNX state
    matches the server's when the fixture starts — otherwise the replay triggers
    a few frames early and the measured response comes out negative.
    Returns None when the detector never fires.
    """
    try:
        from vad.silero import VoiceActivityDetector

        vad = VoiceActivityDetector()
        silence = b"\x00" * FRAME_BYTES
        for _ in range(prefix_silence_frames):
            vad.process_frame(silence, ai_playing=False)
        for idx, frame in enumerate(frames(pcm)):
            if vad.process_frame(frame, ai_playing=True).barge_in:
                return idx
    except Exception:  # noqa: BLE001
        return None
    return None


# --------------------------------------------------------------------------- #
# harness
# --------------------------------------------------------------------------- #
class Harness:
    def __init__(self) -> None:
        self.cfg = json.loads((FIX / "conversation_cases" / "cases.json").read_text(encoding="utf-8"))
        self.mock_cfg = json.loads((FIX / "mock_streams" / "mock_config.json").read_text(encoding="utf-8"))
        self.mock_server: uvicorn.Server | None = None
        self.app_server: uvicorn.Server | None = None
        self.ws = None
        self.pump: asyncio.Task | None = None
        self.observer = Observer()
        self.sink = AudioSink()
        self.loop = asyncio.get_running_loop()
        self.pump_turn_queue: asyncio.Queue = asyncio.Queue()
        self.fatal: list[str] = []
        self.closing = False

    # -- infrastructure ---------------------------------------------------- #
    async def _start_uvicorn(self, app, port: int) -> uvicorn.Server:
        cfg = uvicorn.Config(app, host="127.0.0.1", port=port,
                             log_level="warning", access_log=False, lifespan="on")
        server = uvicorn.Server(cfg)
        task = asyncio.create_task(server.serve(), name=f"uvicorn-{port}")
        for _ in range(600):
            if server.started:
                return server
            if task.done():
                raise RuntimeError(f"uvicorn on {port} died: {task.exception()}")
            await asyncio.sleep(0.01)
        raise RuntimeError(f"uvicorn on {port} did not start")

    async def setup(self) -> None:
        import mock_backend
        from config import config as gcfg

        self.mock_server = await self._start_uvicorn(mock_backend.build_app(), MOCK_PORT)

        # Point every production client at the loopback mocks. Nothing else about
        # the application is altered: this is configuration, not code.
        gcfg.llm.base_url = f"http://127.0.0.1:{MOCK_PORT}/v1"
        gcfg.llm.api_key = "mock-key-not-a-secret"
        gcfg.llm.model = self.mock_cfg["llm"]["model"]
        gcfg.llm.max_tokens = 256
        gcfg.asr.provider = "tencent_cloud"
        gcfg.asr.endpoint = f"http://127.0.0.1:{MOCK_PORT}/asr"
        gcfg.asr.secret_id = "AKID" + "0" * 32
        gcfg.asr.secret_key = "0" * 32
        gcfg.asr.region = "ap-guangzhou"
        gcfg.gpt_sovits.api_url = f"http://127.0.0.1:{MOCK_PORT}"
        gcfg.gpt_sovits.ref_audio_path = str(FIX / "audio_samples" / "speech_short_1_2s.wav")
        gcfg.gpt_sovits.prompt_text = "测试参考音频"
        gcfg.gpt_sovits.timeout_s = 15.0          # gate requirement: 15 s per sentence
        gcfg.gpt_sovits.streaming_mode = False
        gcfg.warmup = True

        import server as server_mod
        app = server_mod.create_app()
        self.app = app
        self.app_server = await self._start_uvicorn(app, APP_PORT)

    async def connect(self) -> None:
        import websockets

        self.ws = await websockets.connect(f"ws://127.0.0.1:{APP_PORT}/ws",
                                           max_size=None, open_timeout=15)
        first = json.loads(await asyncio.wait_for(self.ws.recv(), timeout=15))
        if first.get("type") != "status" or first.get("state") != "ready":
            raise RuntimeError(f"unexpected first event: {first}")
        self.pump = asyncio.create_task(self._pump(), name="ws-pump")

    async def _pump(self) -> None:
        try:
            async for raw in self.ws:
                event = json.loads(raw)
                self.observer.handle(event, self.sink)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            if not self.closing:
                self.fatal.append(f"pump: {type(exc).__name__}: {exc}")

    async def control(self, **payload: Any) -> dict[str, Any]:
        client = self._http_client()
        r = await client.post(f"http://127.0.0.1:{MOCK_PORT}/control", json=payload)
        return r.json()

    async def stats(self) -> dict[str, Any]:
        client = self._http_client()
        r = await client.get(f"http://127.0.0.1:{MOCK_PORT}/stats")
        return r.json()

    async def app_status(self) -> dict[str, Any]:
        """Read the app's own /api/status (TTS cache hit rate, ref audio metrics)."""
        client = self._http_client()
        r = await client.get(f"http://127.0.0.1:{APP_PORT}/api/status", timeout=10.0)
        return r.json()

    def _http_client(self):
        """One keep-alive client for all control calls.

        A fresh AsyncClient per call produced dozens of open/close cycles against
        the mock server, and on Windows those teardowns surface as
        ConnectionResetError inside asyncio's proactor callback — noise that has
        nothing to do with the pipeline but did trip the "no uncaught exception"
        check.
        """
        import httpx

        if getattr(self, "_http", None) is None:
            self._http = httpx.AsyncClient(timeout=5.0)
        return self._http

    # -- primitive actions -------------------------------------------------- #
    async def send_pcm(self, pcm: bytes, *, realtime: bool = False) -> float:
        """Push PCM frames; returns the timestamp right after the last frame.

        Real-time pacing uses an **absolute** schedule (`deadline += 32 ms`)
        instead of a bare `sleep(32 ms)` per frame. Repeated sleeps accumulate
        their overshoot — 56 frames of that drift shifted TTFA by up to 200 ms
        between identical runs, which is larger than the effects being measured.
        """
        if not realtime:
            for frame in frames(pcm):
                await self.ws.send(frame)
            return time.monotonic()
        deadline = time.monotonic()
        for frame in frames(pcm):
            await self.ws.send(frame)
            deadline += 0.032
            delay = deadline - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
        return time.monotonic()

    async def wait_settled(self, turn_id: int | None = None, *, timeout: float = 15.0,
                           quiet: float = 0.18) -> bool:
        """Wait until the sink is idle and no new event arrived for `quiet` s."""
        deadline = time.monotonic() + timeout
        last_len = len(self.observer.events)
        while time.monotonic() < deadline:
            stable = len(self.observer.events) == last_len
            if stable and not self.sink.is_playing():
                await asyncio.sleep(quiet)
                if len(self.observer.events) == last_len and not self.sink.is_playing():
                    self.observer.note_idle(turn_id)
                    return True
            last_len = len(self.observer.events)
            await asyncio.sleep(0.02)
        return False

    # -- scenarios ---------------------------------------------------------- #
    async def scenario_stability(self, n_rounds: int) -> dict[str, Any]:
        cases = self.cfg["stability"]
        utterance = load_pcm("utterance_1_2s.wav")
        await self.control(llm_response=cases["llm_response"])
        rounds: list[dict[str, Any]] = []
        crosstalk_before = len(self.observer.crosstalk)
        for i in range(n_rounds):
            user_text = cases["user_texts"][i % len(cases["user_texts"])]
            await self.control(next_asr_text=user_text)
            turn_expected = None
            subs_before = self.observer.subtitle_total
            t0 = time.monotonic()
            try:
                await self.send_pcm(utterance, realtime=False)
                trigger = time.monotonic()
                # wait for the server to open a new turn (subtitle carries the
                # *new* turn_id; asr_text is emitted before submit_user_text)
                for _ in range(600):
                    if self.observer.subtitle_total > subs_before:
                        turn_expected = self.observer.latest_turn
                        break
                    await asyncio.sleep(0.01)
                if turn_expected is None:
                    rounds.append({"i": i, "ok": False, "reason": "no subtitle within 6s"})
                    continue
                # wait for first audio of this turn
                got_audio = False
                for _ in range(600):
                    if turn_expected in self.observer.turn_first_audio:
                        got_audio = True
                        break
                    await asyncio.sleep(0.01)
                if not got_audio:
                    rounds.append({"i": i, "ok": False, "reason": "no audio within 6s"})
                    continue
                ttfa = (self.observer.turn_first_audio[turn_expected] - trigger) * 1000
                # wait for the turn to complete + playback to drain
                ok_idle = await self.wait_settled(turn_expected,
                                                  timeout=cases["settle_round_timeout_ms"] / 1000,
                                                  quiet=cases["quiet_ms"] / 1000)
                llm_done = turn_expected in self.observer.turn_llm_done
                state_after = self.observer.state
                if not ok_idle:
                    rounds.append({"i": i, "ok": False, "reason": "not settled (deadlock?)",
                                   "turn": turn_expected, "state": state_after})
                    continue
                if not llm_done:
                    rounds.append({"i": i, "ok": False, "reason": "llm_done missing",
                                   "turn": turn_expected, "state": state_after})
                    continue
                rounds.append({
                    "i": i, "ok": True, "turn": turn_expected,
                    "ttfa_ms": round(ttfa, 2),
                    "gaps_ms": self.observer.gaps(turn_expected, self.sink),
                    "state": self.observer.state,
                    "wall_ms": round((time.monotonic() - t0) * 1000, 1),
                })
                self.observer.note_idle(turn_expected)
                # let the server's playback window clear before the next utterance,
                # otherwise 1.2 s of speech would be a (legitimate) barge-in
                await asyncio.sleep(0.1)
            except Exception as exc:  # noqa: BLE001
                rounds.append({"i": i, "ok": False,
                               "reason": f"{type(exc).__name__}: {exc}"})
        ok = sum(1 for r in rounds if r["ok"])
        return {
            "rounds": rounds,
            "ok_rounds": ok,
            "total_rounds": n_rounds,
            "failed": [r for r in rounds if not r["ok"]],
            "crosstalk_delta": len(self.observer.crosstalk) - crosstalk_before,
            "final_state": self.observer.state,
        }

    async def scenario_performance(self, repeats: int) -> dict[str, Any]:
        perf = self.cfg["performance"]
        speech = load_pcm("speech_short_1_2s.wav")
        tail = load_pcm("silence_600ms.wav")
        await self.control(llm_response=perf["llm_response"])
        runs: list[dict[str, Any]] = []
        for i in range(repeats):
            await self.control(next_asr_text=f"性能测量第{i}次")
            await self.wait_settled(timeout=10)
            base_turn = self.observer.latest_turn
            # pace the speech in real time, then stop the clock at end of speech:
            # that is the user's trigger, and the 400 ms endpointer tail after it
            # is part of what the user actually waits for.
            await self.send_pcm(speech, realtime=True)
            trigger = time.monotonic()
            await self.send_pcm(tail, realtime=True)
            turn = None
            for _ in range(600):
                if self.observer.latest_turn > base_turn:
                    turn = self.observer.latest_turn
                    break
                await asyncio.sleep(0.01)
            if turn is None:
                runs.append({"i": i, "ok": False, "reason": "no turn"})
                continue
            for _ in range(900):
                if turn in self.observer.turn_first_audio:
                    break
                await asyncio.sleep(0.01)
            if turn not in self.observer.turn_first_audio:
                runs.append({"i": i, "ok": False, "reason": "no audio"})
                continue
            ttfa = (self.observer.turn_first_audio[turn] - trigger) * 1000
            # let the remaining sentences arrive so gaps can be measured
            for _ in range(900):
                if turn in self.observer.turn_llm_done:
                    break
                await asyncio.sleep(0.01)
            # TTS is sequential, so sentences keep arriving after llm_done; wait
            # for audio quiescence rather than a fixed sleep.
            last_n = -1
            stable_since = time.monotonic()
            deadline = time.monotonic() + 6.0
            while time.monotonic() < deadline:
                n = len(self.sink.chunks.get(turn, []))
                if n != last_n:
                    last_n = n
                    stable_since = time.monotonic()
                elif time.monotonic() - stable_since > 0.5:
                    break
                await asyncio.sleep(0.02)
            gaps = self.observer.gaps(turn, self.sink)
            chunks = self.sink.chunks.get(turn, [])
            t_first = self.observer.turn_first_audio.get(turn, 0.0)
            runs.append({
                "i": i, "ok": True, "turn": turn,
                "ttfa_ms": round(ttfa, 2),
                "gaps_ms": gaps,
                "gap_max_ms": round(max(gaps), 2) if gaps else 0.0,
                "gap_mean_ms": round(statistics.fmean(gaps), 2) if gaps else 0.0,
                "hole_mean_ms": round(statistics.fmean([g for g in gaps if g > 0]), 2)
                if any(g > 0 for g in gaps) else 0.0,
                "underrun": any(g > 0 for g in gaps),
                "chunks": len(chunks),
                "audio_s": round(sum(d for _, d in chunks), 3),
                "subtitles": len(self.observer.subtitles.get(turn, [])),
                "chunk_offsets_ms": [round((t - t_first) * 1000, 1) for t, _ in chunks],
                "events_tail": [
                    {k: e.get(k) for k in ("_t", "type", "turn_id", "state", "text", "data_chars")}
                    for e in self.observer.events[-12:]
                ],
            })
            self.observer._transition("IDLE")
            await self.wait_settled(timeout=10)
        ttfas = [r["ttfa_ms"] for r in runs if r["ok"]]
        gaps_all = [g for r in runs if r["ok"] for g in r["gaps_ms"]]
        holes = [g for g in gaps_all if g > 0]
        return {
            "runs": runs,
            "repeats": repeats,
            "ttfa": _stats(ttfas),
            "gap": _stats(gaps_all),
            "underrun_pct": round(len(holes) / len(gaps_all) * 100, 2) if gaps_all else 0.0,
            "hole_mean_ms": round(statistics.fmean(holes), 2) if holes else 0.0,
            "per_run_gap_max": [r.get("gap_max_ms") for r in runs if r["ok"]],
        }

    async def scenario_barge_in(self, count: int) -> dict[str, Any]:
        bi = self.cfg["barge_in"]
        rng = random.Random(self.cfg["barge_in_seed"])
        barge_pcm = load_pcm(bi.get("fixture", "barge_speech_2s.wav"))
        barge_frames = frames(barge_pcm)
        trigger_idx = barge_trigger_frame(barge_pcm)
        await self.control(llm_response=bi["llm_response"])
        trials: list[dict[str, Any]] = []
        silence_frame = b"\x00" * FRAME_BYTES
        for i in range(count):
            await self.control(next_asr_text=f"打断测试第{i}次")
            await self.wait_settled(timeout=10)
            # Drain the detector's sliding window with silence before each trial.
            # The window is frame-counted (not wall-clock), so leftover speech from
            # the previous trial would otherwise trigger the next one within a few
            # frames and make the response time look negative. Sent without pacing:
            # the detector advances per frame, not per millisecond.
            for _ in range(2 * 40):
                await self.ws.send(silence_frame)            # start a turn through the text channel (no ASR wait) so playback
            # begins quickly and the barge-in window is well defined
            await self.ws.send(json.dumps({"type": "text", "text": f"请讲一段话，第{i}次"}))
            delay = rng.uniform(bi["min_delay_ms"], bi["max_delay_ms"]) / 1000.0
            # wait until playback is actually running
            t_start = time.monotonic()
            while not self.sink.is_playing() and time.monotonic() - t_start < 8:
                await asyncio.sleep(0.01)
            if not self.sink.is_playing():
                trials.append({"i": i, "triggered": False, "reason": "playback never started"})
                continue
            await asyncio.sleep(delay)
            before_stop = self.observer.stop_at
            turn = max(self.observer.turn_first_audio) if self.observer.turn_first_audio else None
            t_onset = time.monotonic()
            t_enough = None
            deadline = t_onset
            for idx, frame in enumerate(barge_frames):
                await self.ws.send(frame)
                if t_enough is None and trigger_idx is not None and idx >= trigger_idx:
                    # timestamp on delivery, not after the pacing sleep: the
                    # extra 32 ms would otherwise be charged to the pipeline
                    t_enough = time.monotonic()
                deadline += 0.032
                delay = deadline - time.monotonic()
                if delay > 0:
                    await asyncio.sleep(delay)
            # allow the server to react; the budget is 100 ms, so 350 ms is
            # already "definitely missed" and there is no point waiting longer
            stopped = False
            for _ in range(70):
                if self.observer.stop_at is not None and self.observer.stop_at != before_stop:
                    stopped = True
                    break
                await asyncio.sleep(0.005)
            if not stopped:
                trials.append({
                    "i": i, "triggered": False, "reason": "no stop event",
                    "status": "barge_in_not_detected",
                })
                # user gives up: stop the playback so the next trial starts clean
                await self.ws.send(json.dumps({"type": "stop"}))
                await asyncio.sleep(0.15)
                self.sink.stop(None)
                continue
            t_stop = self.observer.stop_at
            self.sink.stop(self.sink.stop_turn)
            raw_ms = (t_stop - (t_enough or t_onset)) * 1000
            trials.append({
                "i": i, "triggered": True,
                "stop_reason": self.observer.stop_reason,
                "onset_to_stop_ms": round((t_stop - t_onset) * 1000, 2),
                # The trigger reference is a replay of the detector, resolution one
                # frame (32 ms); a slightly negative raw value means the server
                # decided one frame earlier than the replay, i.e. response ~= 0.
                "stop_response_raw_ms": round(raw_ms, 2),
                "stop_response_ms": round(max(0.0, raw_ms), 2),
                "device_stop_ms": round(max(0.0, raw_ms) + DEVICE_PURGE_MS, 2),
                "crosstalk_after": len(self.observer.crosstalk),
            })
            await self.wait_settled(timeout=10)
        resp = [t["stop_response_ms"] for t in trials if t.get("triggered")]
        return {
            "trials": trials,
            "count": count,
            "triggered": len(resp),
            "trigger_rate": round(len(resp) / count, 3),
            "stop_response": _stats(resp),
            "fixture": bi.get("fixture", "barge_speech_2s.wav"),
            "detector_trigger_frame": trigger_idx,
            "detector_trigger_ms": (trigger_idx + 1) * 32 if trigger_idx is not None else None,
        }

    async def scenario_forced_stop(self, count: int = 3) -> dict[str, Any]:
        """VAD-independent stop latency: client asks to stop while playing."""
        await self.control(llm_response=self.cfg["barge_in"]["llm_response"])
        out: list[float] = []
        for i in range(count):
            await self.wait_settled(timeout=10)
            await self.ws.send(json.dumps({"type": "text", "text": f"强制停止测试{i}"}))
            t0 = time.monotonic()
            while not self.sink.is_playing() and time.monotonic() - t0 < 8:
                await asyncio.sleep(0.01)
            if not self.sink.is_playing():
                continue
            before = self.observer.stop_at
            await asyncio.sleep(0.2)
            t_ask = time.monotonic()
            await self.ws.send(json.dumps({"type": "stop"}))
            got = False
            for _ in range(200):
                if self.observer.stop_at is not None and self.observer.stop_at != before:
                    got = True
                    break
                await asyncio.sleep(0.002)
            if got:
                out.append(round((self.observer.stop_at - t_ask) * 1000, 2))
            await self.wait_settled(timeout=10)
        return {"count": count, "samples_ms": out, "stats": _stats(out)}

    async def scenario_noise_rejection(self) -> dict[str, Any]:
        """Cost probe: inaudible / non-speech input must not reach the cloud ASR."""
        noise = load_pcm("noise_floor.wav")
        quiet = load_pcm("speech_quiet.wav")
        silence = load_pcm("silence_2s.wav")
        results: dict[str, Any] = {}
        for name, pcm, tail in (
            ("noise", noise, silence),
            ("quiet_speech", quiet, silence),
            ("silence", silence, silence),
        ):
            await self.control(next_asr_text="这段不该被送去云端识别")
            before = (await self.stats())["asr"]
            await self.wait_settled(timeout=10)
            await self.send_pcm(pcm + tail, realtime=False)
            await asyncio.sleep(1.0)
            after = (await self.stats())["asr"]
            results[name] = {"asr_calls": after - before}
            await self.ws.send(json.dumps({"type": "stop"}))
            await asyncio.sleep(0.1)
            self.sink.stop(None)
            await self.wait_settled(timeout=5)
        return results

    async def scenario_fast_path(self) -> dict[str, Any]:
        """Cost probe: short high-frequency local commands should skip the cloud."""
        phrases = self.cfg["fast_path"]["phrases"]
        utterance = load_pcm("utterance_1_2s.wav")
        await self.control(llm_response=self.cfg["fast_path"]["llm_response"])
        results: list[dict[str, Any]] = []
        for phrase in phrases:
            await self.wait_settled(timeout=10)
            await self.control(next_asr_text=phrase)
            before = await self.stats()
            await self.send_pcm(utterance, realtime=False)
            await asyncio.sleep(1.5)
            after = await self.stats()
            audio_seen = any(
                e.get("type") == "audio" for e in self.observer.events[-40:])
            results.append({
                "phrase": phrase,
                "llm_calls": after["llm"] - before["llm"],
                "tts_calls": after["tts"] - before["tts"],
                "audio": audio_seen,
            })
            await self.ws.send(json.dumps({"type": "stop"}))
            await asyncio.sleep(0.1)
            self.sink.stop(None)
            await self.wait_settled(timeout=5)
        return {
            "phrases": results,
            "llm_calls": sum(r["llm_calls"] for r in results),
            "tts_calls": sum(r["tts_calls"] for r in results),
            "audio_produced": sum(1 for r in results if r["audio"]),
        }

    async def scenario_tts_failure(self) -> dict[str, Any]:
        """Degradation: a failing TTS must produce a local fallback tone, not silence."""
        await self.control(llm_response="这一句会触发合成失败。", tts_fail=True)
        before = len(self.observer.events)
        self.observer.expect_failures = True
        await self.ws.send(json.dumps({"type": "text", "text": "测试合成失败降级"}))
        got_audio = False
        failed = False
        for _ in range(900):
            evs = self.observer.events[before:]
            if any(e.get("type") == "status" and e.get("state") == "tts-failed" for e in evs):
                failed = True
            if any(e.get("type") == "audio" for e in evs):
                got_audio = True
                break
            await asyncio.sleep(0.01)
        self.observer.expect_failures = False
        await self.control(tts_fail=False)
        await self.wait_settled(timeout=10)
        return {"tts_failed_status": failed, "fallback_audio": got_audio}

    # -- teardown ----------------------------------------------------------- #
    async def teardown(self) -> dict[str, Any]:
        info: dict[str, Any] = {}
        self.closing = True
        if getattr(self, "_http", None) is not None:
            try:
                await self._http.aclose()
            except Exception:  # noqa: BLE001
                pass
            self._http = None
        try:
            if self.ws is not None:
                await self.ws.send(json.dumps({"type": "close"}))
        except Exception:  # noqa: BLE001
            pass
        await asyncio.sleep(0.3)
        if self.pump is not None:
            self.pump.cancel()
            try:
                await self.pump
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        try:
            if self.ws is not None:
                await self.ws.close()
        except Exception:  # noqa: BLE001
            pass
        await asyncio.sleep(0.3)

        # residual tasks from the application itself
        leaked = []
        for task in asyncio.all_tasks():
            if task.done():
                continue
            name = task.get_name()
            if name.startswith(("llm-turn-", "tts-worker", "play-worker", "uvicorn-")):
                if name.startswith("uvicorn-"):
                    continue
                leaked.append(name)
        info["residual_tasks"] = sorted(leaked)
        info["total_tasks"] = len(asyncio.all_tasks())

        for server in (self.app_server, self.mock_server):
            if server is not None:
                server.should_exit = True
        await asyncio.sleep(0.5)
        return info


def _stats(values: list[float]) -> dict[str, Any]:
    if not values:
        return {"n": 0, "mean": None, "p50": None, "p95": None, "min": None, "max": None}
    s = sorted(values)

    def pct(p: float) -> float:
        k = (len(s) - 1) * p
        lo, hi = int(k), min(int(k) + 1, len(s) - 1)
        return round(s[lo] + (s[hi] - s[lo]) * (k - lo), 2)

    return {
        "n": len(s),
        "mean": round(statistics.fmean(s), 2),
        "p50": pct(0.50),
        "p95": pct(0.95),
        "min": round(s[0], 2),
        "max": round(s[-1], 2),
    }


def mem_snapshot() -> dict[str, Any]:
    """Process memory + Python heap, without tracemalloc.

    tracemalloc was removed from the RSS path deliberately: its own bookkeeping
    added ~45 MB of resident memory and moved the RSS delta by several percent,
    which is the same order as the leak threshold being judged. Python-level
    growth is tracked with `sys.getallocatedblocks()` instead (cheap, no tracer),
    so a real object leak still shows up even when RSS is dominated by native
    allocator behaviour.
    """
    import sys

    import psutil

    proc = psutil.Process()
    gc.collect()
    samples: list[float] = []
    for _ in range(5):
        samples.append(proc.memory_info().rss / (1024 * 1024))
        time.sleep(0.06)
    rss = statistics.median(samples)
    return {
        "rss_mb": round(rss, 2),
        "rss_samples_mb": [round(s, 2) for s in samples],
        "py_blocks": sys.getallocatedblocks(),
        "objects": len(gc.get_objects()),
    }


def gpu_snapshot() -> dict[str, Any]:
    import subprocess

    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5)
        if out.returncode != 0:
            return {"available": False, "error": out.stderr.strip()[:200]}
        used, total = (int(x) for x in out.stdout.strip().splitlines()[0].split(","))
        return {"available": True, "used_mb": used, "total_mb": total}
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "error": f"{type(exc).__name__}: {exc}"}


async def run(out_path: Path, only: list[str] | None = None) -> dict[str, Any]:
    only = only or []
    harness = Harness()
    report: dict[str, Any] = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "harness": "ai_iteration/scripts/offline_eval.py",
        "python": sys.version.split()[0],
        "fatal": [],
        "uncaught": [],
        "scenarios": {},
    }
    loop = asyncio.get_running_loop()
    uncaught: list[str] = []

    def excepthook(loop, context):  # noqa: A002
        msg = context.get("exception")
        text = f"{context.get('message')} :: {type(msg).__name__ if msg else ''}: {msg}"
        # Windows proactor noise (GATE DEFECT #5): when the client socket is torn
        # down, asyncio's `_ProactorBasePipeTransport._call_connection_lost`
        # reports ConnectionResetError from inside a loop callback. It is a
        # platform artefact of an abrupt close after the session has already been
        # shut down, not pipeline behaviour. Filtered ONLY when it happens during
        # teardown and only for that callback; every other uncaught exception
        # still fails the gate, and the filtered count is reported.
        if (getattr(harness, "closing", False)
                and isinstance(msg, ConnectionResetError)
                and "_call_connection_lost" in str(context.get("message"))):
            report.setdefault("teardown_noise", []).append(text)
            return
        uncaught.append(text)

    loop.set_exception_handler(excepthook)

    try:
        await harness.setup()
        await harness.connect()
        await asyncio.sleep(0.3)
        # warm-up calls happen during lifespan; reset so counts are scenario-only
        warmup_stats = await harness.stats()
        await harness.control(reset=True)
        await asyncio.sleep(0.2)

        async def run_warmup(n: int) -> None:
            if only or n <= 0:
                return
            await harness.scenario_stability(n)
            report["warmup_rounds"] = n

        # Warm-up: let lazy allocations (httpx pools, numpy/TTS decode buffers,
        # first VAD/ONNX arena growth, JSON decoder caches) settle before the
        # "before" snapshot, so the reported growth is steady-state growth and
        # not one-time startup cost.
        await run_warmup(int(harness.cfg["stability"].get("warmup_rounds", 3)))
        await harness.wait_settled(timeout=15)
        await asyncio.sleep(0.3)

        mem_before = mem_snapshot()
        gpu_before = gpu_snapshot()
        t_start = time.monotonic()
        timings: dict[str, float] = {}
        call_delta: dict[str, dict[str, int]] = {}

        async def run_one(name: str, coro_fn) -> None:
            if only and name not in only:
                return
            before_calls = await harness.stats()
            t0 = time.monotonic()
            report["scenarios"][name] = await coro_fn()
            timings[name] = round(time.monotonic() - t0, 2)
            after_calls = await harness.stats()
            call_delta[name] = {
                "asr": after_calls["asr"] - before_calls["asr"],
                "llm": after_calls["llm"] - before_calls["llm"],
                "tts": after_calls["tts"] - before_calls["tts"],
            }

        await run_one("stability", lambda: harness.scenario_stability(
            int(harness.cfg["stability"]["rounds"])))
        await run_one("performance", lambda: harness.scenario_performance(
            int(harness.cfg["performance"]["repeats"])))
        await run_one("barge_in", lambda: harness.scenario_barge_in(
            int(harness.cfg["barge_in"]["count"])))
        await run_one("forced_stop", lambda: harness.scenario_forced_stop())
        await run_one("noise_rejection", lambda: harness.scenario_noise_rejection())
        await run_one("fast_path", lambda: harness.scenario_fast_path())
        await run_one("tts_failure", lambda: harness.scenario_tts_failure())

        # Final settle: the last scenario's turn must also be observed returning
        # to IDLE, otherwise the idle-return ratio under-reports by one turn
        # (there is no following scenario to settle it).
        try:
            await harness.ws.send(json.dumps({"type": "stop"}))
        except Exception:  # noqa: BLE001
            pass
        harness.sink.stop(None)
        await harness.wait_settled(timeout=10)
        await asyncio.sleep(0.2)


        mem_after = mem_snapshot()
        gpu_after = gpu_snapshot()
        scenario_stats = await harness.stats()
        try:
            app_status = await harness.app_status()
        except Exception as exc:  # noqa: BLE001
            app_status = {"error": f"{type(exc).__name__}: {exc}"}
        idle_info = harness.observer.recompute_idle(harness.sink)
        elapsed = time.monotonic() - t_start
        teardown = await harness.teardown()
        await asyncio.sleep(0.5)

        sc = report["scenarios"]
        report["scenario_seconds"] = timings
        report["cloud_calls_by_scenario"] = call_delta
        # Conversation-normalised cost: only scenarios whose stimulus is identical
        # across every round. The barge-in scenario is excluded on purpose — once
        # interruption works, the user's barge utterance legitimately becomes the
        # next request and adds ASR/LLM calls unrelated to the cost profile of
        # normal conversation (GATE DEFECT #4).
        conv_scenarios = ("stability", "performance", "fast_path", "noise_rejection")
        conv_total = sum(
            sum(call_delta.get(name, {}).values()) for name in conv_scenarios)
        report["metrics"] = {
            "stability_rounds": sc.get("stability", {}).get("ok_rounds", 0),
            "stability_total": sc.get("stability", {}).get("total_rounds", 0),
            "ttfa_ms": sc.get("performance", {}).get("ttfa", _stats([])),
            "gap_ms": sc.get("performance", {}).get("gap", _stats([])),
            "underrun_pct": sc.get("performance", {}).get("underrun_pct", 0.0),
            "hole_mean_ms": sc.get("performance", {}).get("hole_mean_ms", 0.0),
            "barge_stop_response_ms": sc.get("barge_in", {}).get("stop_response", _stats([])),
            "barge_trigger_rate": sc.get("barge_in", {}).get("trigger_rate", 0.0),
            "barge_triggered": sc.get("barge_in", {}).get("triggered", 0),
            "forced_stop_ms": sc.get("forced_stop", {}).get("stats", _stats([])),
            "noise_rejection": sc.get("noise_rejection", {}),
            "fast_path": {k: v for k, v in sc.get("fast_path", {}).items() if k != "phrases"},
            "tts_failure": sc.get("tts_failure", {}),
            "tts_cache": (app_status or {}).get("tts_cache"),
            "cloud_calls": {
                "asr": scenario_stats["asr"],
                "llm": scenario_stats["llm"],
                "tts": scenario_stats["tts"],
                "total": scenario_stats["asr"] + scenario_stats["llm"] + scenario_stats["tts"],
                "conversation": conv_total,
                "conversation_scenarios": list(conv_scenarios),
                "by_scenario": call_delta,
            },
            "warmup_calls": {
                "asr": warmup_stats["asr"],
                "llm": warmup_stats["llm"],
                "tts": warmup_stats["tts"],
            },
            "crosstalk": harness.observer.crosstalk,
            "errors": harness.observer.errors,
            "expected_errors": harness.observer.expected_errors,
            "residual_tasks": teardown["residual_tasks"],
            "state_machine": {
                "transitions": harness.observer.states,
                "final": harness.observer.state,
                "idle_returns": idle_info["idle_returns"],
                "turns_seen": idle_info["turns_seen"],
                "pending_turns": idle_info["pending_turns"],
                "stability_per_round_idle": sc.get("stability", {}).get("ok_rounds", 0),
            },
            "memory": {
                "before": mem_before,
                "after": mem_after,
                "rss_delta_mb": round(mem_after["rss_mb"] - mem_before["rss_mb"], 2),
                "rss_delta_pct": round(
                    (mem_after["rss_mb"] - mem_before["rss_mb"]) / max(mem_before["rss_mb"], 1e-9) * 100, 3),
                "py_blocks_delta": mem_after["py_blocks"] - mem_before["py_blocks"],
                "objects_delta": mem_after["objects"] - mem_before["objects"],
                "gpu": {"before": gpu_before, "after": gpu_after,
                        "note": "offline harness uses no GPU (mocked TTS); GPU VRAM is measured in integration_eval"},
            },
            "elapsed_s": round(elapsed, 2),
            "device_offsets_ms": {"submit": DEVICE_SUBMIT_MS, "purge": DEVICE_PURGE_MS},
        }
        report["netguard"] = netguard.summary()
        report["socket_table_external"] = netguard.socket_table_external()
        report["uncaught"] = uncaught
        report["fatal"] = harness.fatal
    except Exception as exc:  # noqa: BLE001
        report["fatal"].append(f"{type(exc).__name__}: {exc}")
        report["traceback"] = traceback.format_exc()
        try:
            report["netguard"] = netguard.summary()
            report["socket_table_external"] = netguard.socket_table_external()
        except Exception:  # noqa: BLE001
            pass
        report["uncaught"] = uncaught

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({
        "out": str(out_path),
        "fatal": report["fatal"],
        "metrics": {k: report.get("metrics", {}).get(k) for k in
                    ("stability_rounds", "stability_total", "ttfa_ms",
                     "barge_trigger_rate", "barge_stop_response_ms", "cloud_calls",
                     "residual_tasks", "crosstalk")},
    }, ensure_ascii=False, default=str))
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--only", default="", help="comma separated scenario subset (debug)")
    args = ap.parse_args()
    asyncio.run(run(Path(args.out), only=[s for s in args.only.split(",") if s]))


if __name__ == "__main__":
    main()
