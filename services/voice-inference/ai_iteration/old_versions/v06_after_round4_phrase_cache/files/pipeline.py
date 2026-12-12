"""异步流水线骨架：text_queue -> audio_queue -> 前端播放队列。

核心机制：
- 全局递增 turn_id 标识每一轮对话；
- interrupt() 会递增 turn_id、取消 LLM 任务、清空所有队列、向前端发 stop；
- 所有消费端检查 turn_id，旧轮次结果直接丢弃；
- TTS/RVC 由单协程顺序消费，避免并发推理打爆显存或导致音频乱序。

本文件中的 demo_llm_stream / demo_tts 仅为占位实现，后续步骤会被真实模型替换。
"""
from __future__ import annotations

import asyncio
import base64
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Awaitable, Callable

from config import Config, config as global_config

MARK_VAD = "VAD 断句完成"
MARK_ASR = "ASR 耗时"
MARK_LLM_FIRST = "LLM 首字耗时"
MARK_FIRST_SENTENCE = "首句切出耗时"
MARK_TTS_FIRST = "TTS/RVC 首句完成耗时"
MARK_E2E_FIRST = "端到端首响总耗时"


@dataclass
class Turn:
    id: int
    text: str = ""
    started: float = field(default_factory=time.perf_counter)
    marks: dict[str, float] = field(default_factory=dict)
    tts_first_done: bool = False
    played_first: bool = False

    def mark(self, name: str, duration_ms: float | None = None) -> None:
        """duration_ms 为 None 时按 turn 起点计算相对耗时。"""
        ms = (time.perf_counter() - self.started) * 1000 if duration_ms is None else duration_ms
        self.marks[name] = ms
        print(f"[turn #{self.id}] {name:<22} {ms:8.1f} ms", flush=True)

    def report(self) -> dict[str, float]:
        return dict(self.marks)


def _drain_queue(q: asyncio.Queue) -> int:
    dropped = 0
    while True:
        try:
            q.get_nowait()
            dropped += 1
        except asyncio.QueueEmpty:
            return dropped


# 全局 TTS 信号量（P1-6）：跨会话串行化 TTS 推理，防止多个 WebSocket 会话
# 并发打同一个 GPT-SoVITS 服务导致 8GB 显存 OOM
TTS_SEMAPHORE = asyncio.Semaphore(1)

# 队列上限（P1-6）：满了丢最旧，防止快速连说把内存顶爆
TEXT_QUEUE_MAX = 8
AUDIO_QUEUE_MAX = 16


async def demo_llm_stream(prompt: str, turn: Turn, *, history: list[dict[str, str]] | None = None) -> AsyncIterator[str]:
    """占位 LLM：逐字吐出一段口语化回答。"""
    demo = "嗯，我明白了。这个方案的整体思路是对的，我们可以先做一个最小可用的版本，再逐步把延迟压下来。"
    for ch in demo:
        await asyncio.sleep(0.01)
        yield ch


async def demo_tts(text: str, turn: Turn) -> bytes:
    """占位 TTS：20ms 静音 PCM16，用于验证流水线时序。"""
    await asyncio.sleep(0.05)
    return b"\x00\x00" * 320


class VoicePipeline:
    def __init__(
        self,
        *,
        cfg: Config | None = None,
        send_json: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        llm_stream: Callable[[str, Turn], AsyncIterator[str]] | None = None,
        tts_fn: Callable[[str, Turn], Awaitable[bytes]] | None = None,
        phrase_cache: Any | None = None,
    ) -> None:
        self.cfg = cfg or global_config
        self.text_queue: asyncio.Queue[tuple[int, str]] = asyncio.Queue(maxsize=TEXT_QUEUE_MAX)
        self.audio_queue: asyncio.Queue[tuple[int, bytes]] = asyncio.Queue(maxsize=AUDIO_QUEUE_MAX)
        self.play_queue: asyncio.Queue[tuple[int, bytes]] = asyncio.Queue()
        self.turn_id = 0
        self.current: Turn | None = None
        self.interrupt_count = 0
        self.history: list[dict[str, str]] = []   # 多轮记忆（P1-3）
        self.local_command_hits = 0               # 本地直出次数（省下的云端 LLM 调用）
        self.phrase_cache = phrase_cache          # 句级 TTS LRU 缓存（可注入）
        self.tts_cache_hits = 0
        self.tts_synth_count = 0
        self._llm_task: asyncio.Task | None = None
        self._active_gen: AsyncIterator[str] | None = None
        self._workers: list[asyncio.Task] = []
        self._started = False
        self._send_json = send_json or self._default_send
        self._llm_stream = llm_stream or demo_llm_stream
        self._tts_fn = tts_fn or demo_tts

    @staticmethod
    async def _default_send(event: dict[str, Any]) -> None:
        print(f"[ws] {event['type']} turn_id={event.get('turn_id')}", flush=True)

    def _is_stale(self, turn: Turn) -> bool:
        return turn.id != self.turn_id

    @property
    def started(self) -> bool:
        """消费者协程是否已启动（供 Session 在关闭时正确回收）。"""
        return self._started

    async def start(self) -> None:
        if self._started:
            return
        self._started = True
        self._workers = [
            asyncio.create_task(self._tts_worker(), name="tts-worker"),
            asyncio.create_task(self._play_worker(), name="play-worker"),
        ]

    async def stop(self) -> None:
        """关闭流水线：先杀消费者协程，再尽力通知前端。

        顺序很关键（P0 资源泄漏修复）：旧实现先 `interrupt()` 发 stop 事件再取消
        协程；一旦 WebSocket 已断开，发事件会抛异常，`await` 直接中断，
        后面的 `task.cancel()` 永远执行不到，两个协程变成永久残留任务。
        """
        workers, self._workers = self._workers, []
        for task in workers:
            task.cancel()
        if workers:
            await asyncio.gather(*workers, return_exceptions=True)
        try:
            await self.interrupt(reason="shutdown")
        except Exception as exc:  # noqa: BLE001 - 连接已断开时发不出 stop 属正常
            print(f"[pipeline] stop 通知失败（连接可能已断开）: {exc}", flush=True)
        self._started = False

    async def interrupt(self, reason: str = "barge-in") -> int:
        """打断：递增 turn_id、取消 LLM 流、清空队列、通知前端停播。"""
        self.turn_id += 1
        self.interrupt_count += 1
        print(f"[interrupt] reason={reason} -> turn_id={self.turn_id}", flush=True)

        task = self._llm_task
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        self._llm_task = None

        gen = self._active_gen
        if gen is not None and hasattr(gen, "aclose"):
            try:
                await gen.aclose()
            except Exception:
                pass
        self._active_gen = None

        dropped = sum(_drain_queue(q) for q in (self.text_queue, self.audio_queue, self.play_queue))
        if dropped:
            print(f"[interrupt] 丢弃待处理项 {dropped}", flush=True)

        await self._send_json({"type": "stop", "turn_id": self.turn_id, "reason": reason})
        return self.turn_id

    async def submit_user_text(
        self,
        text: str,
        *,
        vad_ms: float | None = None,
        asr_ms: float | None = None,
    ) -> Turn:
        """收到一句用户转写：必要时先打断上一轮，再开启新一轮。"""
        if not self._started:
            await self.start()
        text = text.strip()
        if not text:
            raise ValueError("submit_user_text: 空文本")

        # 新一轮一律换新 turn_id（P1-2：打断只是清理现场，不承担开新轮的职责；
        # 复用旧号会让 _tts_worker 的判重失效，上一轮残留句串进新一轮）
        self.turn_id += 1
        if self._llm_task is not None and not self._llm_task.done():
            await self.interrupt(reason="new-turn")

        turn = Turn(id=self.turn_id, text=text)
        self.current = turn
        if vad_ms is not None:
            turn.mark(MARK_VAD, vad_ms)
        if asr_ms is not None:
            turn.mark(MARK_ASR, asr_ms)
        print(f"[turn #{turn.id}] 用户: {text}", flush=True)
        self._llm_task = asyncio.create_task(self._llm_worker(turn), name=f"llm-turn-{turn.id}")
        return turn

    async def _llm_worker(self, turn: Turn) -> None:
        from intent import match_local_command
        from llm.splitter import StreamSentenceSplitter

        splitter = StreamSentenceSplitter(self.cfg.splitter)
        first_token = True
        first_sentence = True

        async def emit(sentence: str) -> None:
            nonlocal first_sentence
            if not sentence:
                return
            if first_sentence:
                first_sentence = False
                turn.mark(MARK_FIRST_SENTENCE)
            # 队列满时丢最旧（P1-6）：保持新句子可入队
            if self.text_queue.full():
                try:
                    self.text_queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            await self.text_queue.put((turn.id, sentence))
            await self._send_json({"type": "subtitle", "turn_id": turn.id, "text": sentence})

        def record_history(answer: str) -> None:
            # 完整走完的轮次才写入多轮记忆；被打断的轮次不记（P1-3）
            self.history.append({"role": "user", "content": turn.text})
            self.history.append({"role": "assistant", "content": answer})
            max_msgs = self.cfg.history.turns * 2
            if max_msgs > 0 and len(self.history) > max_msgs:
                del self.history[: len(self.history) - max_msgs]

        try:
            # 前置过滤（省钱）：高频短指令整句精确命中时本地直出，跳过云端 LLM。
            # 未命中返回 None，下面照常走 LLM，语义与打断行为完全不变。
            local = match_local_command(turn.text)
            if local is not None:
                self.local_command_hits += 1
                turn.mark(MARK_LLM_FIRST, 0.0)
                print(f"[turn #{turn.id}] 本地直出指令: {local.command}", flush=True)
                await self._send_json({
                    "type": "status", "turn_id": turn.id,
                    "state": "local-command", "command": local.command,
                })
                for sentence in splitter.feed(local.text):
                    if self._is_stale(turn):
                        return
                    await emit(sentence)
                for sentence in splitter.flush():
                    if self._is_stale(turn):
                        return
                    await emit(sentence)
                record_history(local.text)
                await self._send_json({"type": "llm_done", "turn_id": turn.id})
                return

            gen = self._llm_stream(turn.text, turn=turn, history=self.history)
            self._active_gen = gen
            answer_parts: list[str] = []
            async for delta in gen:
                if self._is_stale(turn):
                    return
                if first_token:
                    first_token = False
                    turn.mark(MARK_LLM_FIRST)
                answer_parts.append(delta)
                for sentence in splitter.feed(delta):
                    if self._is_stale(turn):
                        return
                    await emit(sentence)
            for sentence in splitter.flush():
                if self._is_stale(turn):
                    return
                await emit(sentence)
            record_history("".join(answer_parts))
            await self._send_json({"type": "llm_done", "turn_id": turn.id})
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            print(f"[turn #{turn.id}] LLM 错误: {exc}", flush=True)
            await self._send_json({"type": "error", "turn_id": turn.id, "message": str(exc)})
        finally:
            self._active_gen = None

    async def _tts_worker(self) -> None:
        """单协程顺序推理：TTS ->（可选）RVC，避免显存并发与音频乱序。

        失败降级（P1-5）：重试 1 次；仍失败发 status=tts-failed 事件并播保底提示音，
        用户在耳机里能听到反馈而不是静默。
        """
        while True:
            turn_id, sentence = await self.text_queue.get()
            if turn_id != self.turn_id or self.current is None or self.current.id != turn_id:
                continue
            turn = self.current
            # 文本清洗：把「适合阅读的文本」变成「适合朗读的文本」，同时让
            # 缓存键对同一句话稳定（否则标点差异会造成无谓的 miss）。
            from tts.text_normalize import is_speakable, normalize_for_tts

            spoken = normalize_for_tts(sentence)
            if not is_speakable(spoken):
                continue
            audio: bytes | None = None
            last_exc: Exception | None = None
            cache_hit = False
            if self.phrase_cache is not None:
                # 命中即 0 延迟；未命中照常合成并回填
                cached = self.phrase_cache.get(spoken)
                if cached:
                    audio = cached
                    cache_hit = True
                    self.tts_cache_hits += 1
            if not cache_hit:
                for attempt in (1, 2):
                    try:
                        # 全局信号量：跨会话串行 TTS 推理（P1-6）
                        async with TTS_SEMAPHORE:
                            audio = await self._tts_fn(spoken, turn)
                            self.tts_synth_count += 1
                        break
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        last_exc = exc
                        print(f"[turn #{turn_id}] TTS 错误（第 {attempt} 次）: {exc}", flush=True)
                # 缓存写入放在合成成功之后、且不影响本次音频：写盘失败只是下次 miss，
                # 绝不能让一次坏写把已经合成好的音频变成 tts-failed。
                if audio is not None and self.phrase_cache is not None:
                    try:
                        self.phrase_cache.put(spoken, audio)
                    except Exception as exc:  # noqa: BLE001
                        print(f"[turn #{turn_id}] TTS 缓存写入失败（忽略）: {exc}", flush=True)
            if audio is None:
                # 旧轮次在合成过程中被打断：保持沉默，不要给用户发 tts-failed，
                # 也不要排保底音（用户是主动打断，不是系统故障）。旧实现先报错
                # 再判 turn_id，打断后会多出一条 tts-failed 状态事件。
                if turn_id != self.turn_id:
                    continue
                await self._send_json({
                    "type": "status",
                    "turn_id": turn_id,
                    "state": "tts-failed",
                    "message": str(last_exc),
                })
                # 保底提示音：0.18s 的 440Hz 正弦波（16kHz PCM16），让用户听到"出错了"
                await self.audio_queue.put((turn_id, _fallback_tone()))
                continue
            if turn_id != self.turn_id:
                continue
            if not turn.tts_first_done:
                turn.tts_first_done = True
                turn.mark(MARK_TTS_FIRST)
            # 队列满时丢最旧（P1-6）：保持新音频可入队
            if self.audio_queue.full():
                try:
                    self.audio_queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            await self.audio_queue.put((turn_id, audio))

    async def _play_worker(self) -> None:
        while True:
            turn_id, audio = await self.audio_queue.get()
            if turn_id != self.turn_id:
                continue
            await self.play_queue.put((turn_id, audio))
            turn = self.current
            if turn is not None and turn.id == turn_id and not turn.played_first:
                turn.played_first = True
                turn.mark(MARK_E2E_FIRST)
            await self._send_json({
                "type": "audio",
                "turn_id": turn_id,
                "data": base64.b64encode(audio).decode("ascii"),
                "format": "pcm16",
                "sample_rate": self.cfg.audio.sample_rate,
            })


def _fallback_tone(duration_ms: int = 180, freq: int = 440, sample_rate: int = 16000) -> bytes:
    """保底提示音：短促的 440Hz 正弦波 PCM16，TTS 失败时让用户听到反馈。"""
    import math
    import struct

    n = int(sample_rate * duration_ms / 1000)
    fade = max(1, n // 10)  # 首尾 10% 淡入淡出，避免爆音
    samples: list[int] = []
    for i in range(n):
        amp = min(1.0, i / fade, (n - 1 - i) / fade)
        samples.append(int(amp * 12000 * math.sin(2 * math.pi * freq * i / sample_rate)))
    return struct.pack(f"<{n}h", *samples)


async def _demo() -> None:
    events: list[dict[str, Any]] = []

    async def collect(event: dict[str, Any]) -> None:
        events.append(event)

    pipe = VoicePipeline(send_json=collect)
    await pipe.start()
    turn = await pipe.submit_user_text("你好，测试一下打断", vad_ms=12.0, asr_ms=80.0)
    await asyncio.sleep(0.35)
    await pipe.interrupt("barge-in-demo")
    await asyncio.sleep(0.1)
    await pipe.stop()
    print(f"[demo] events={len(events)} stop={sum(e['type'] == 'stop' for e in events)}", flush=True)
    print(f"[demo] turn report={turn.report()}", flush=True)


if __name__ == "__main__":
    asyncio.run(_demo())
