import asyncio
import base64
import unittest

from pipeline import MARK_E2E_FIRST, MARK_LLM_FIRST, VoicePipeline, Turn


class PipelineTest(unittest.IsolatedAsyncioTestCase):
    async def test_turn_id_interrupt_drops_stale_audio(self):
        events = []

        async def send(event):
            events.append(event)

        async def slow_llm(prompt: str, turn: Turn):
            for ch in "一二三四，五六七八，九十甲乙，丙丁戊己。":
                await asyncio.sleep(0.01)
                yield ch

        async def slow_tts(text: str, turn: Turn):
            await asyncio.sleep(0.08)  # 故意让 TTS 推理跨过打断时刻
            return text.encode("utf-8")

        pipe = VoicePipeline(send_json=send, llm_stream=slow_llm, tts_fn=slow_tts)
        await pipe.start()
        first = await pipe.submit_user_text("第一轮")
        await asyncio.sleep(0.12)  # 首句已进入 TTS，但尚未产出音频
        await pipe.interrupt("barge-in")
        audio_before = len([e for e in events if e["type"] == "audio"])
        await asyncio.sleep(0.4)  # 旧 TTS 会在这个窗口内完成

        self.assertGreater(pipe.turn_id, first.id)
        stops = [e for e in events if e["type"] == "stop"]
        self.assertEqual(len(stops), 1)
        self.assertEqual(stops[0]["reason"], "barge-in")

        audio_events = [e for e in events if e["type"] == "audio"]
        self.assertEqual(len(audio_events), audio_before, "打断后旧轮次音频不得播出")
        for e in audio_events:
            self.assertEqual(e["turn_id"], first.id)
            self.assertTrue(base64.b64decode(e["data"]), "音频数据不应为空")

        await pipe.stop()

    async def test_stale_llm_result_never_reaches_audio(self):
        events = []

        async def send(event):
            events.append(event)

        async def instant_llm(prompt: str, turn: Turn):
            yield prompt * 10

        async def instant_tts(text: str, turn: Turn):
            return b"abc"

        pipe = VoicePipeline(send_json=send, llm_stream=instant_llm, tts_fn=instant_tts)
        await pipe.start()
        await pipe.submit_user_text("旧")
        await asyncio.sleep(0.02)
        await pipe.interrupt("test")
        marker = len(events)
        await asyncio.sleep(0.05)
        audio_events = [e for e in events[marker:] if e["type"] == "audio"]
        self.assertEqual(audio_events, [], "打断后不得有旧轮次音频")

        await pipe.stop()

    async def test_new_turn_gets_fresh_turn_id_even_when_llm_done(self):
        """回归（P1-2）：上一轮 LLM 已结束但 TTS 队列仍有残留时，新一轮必须拿到新 turn_id，
        否则残留句会串进新一轮（曾复现 subtitle 序列里 A/B 两轮共用 id=0）。"""
        events = []

        async def send(event):
            events.append(event)

        async def fast_llm(prompt: str, turn: Turn, history=None):
            yield "第一句。第二句。第三句。"  # 立即结束，但多句会积压在 TTS 队列

        async def slow_tts(text: str, turn: Turn):
            await asyncio.sleep(0.1)  # TTS 慢，保证提交 B 时 A 的句还在队列里
            return text.encode("utf-8")

        pipe = VoicePipeline(send_json=send, llm_stream=fast_llm, tts_fn=slow_tts)
        await pipe.start()
        turn_a = await pipe.submit_user_text("A 的话")
        await asyncio.sleep(0.05)  # LLM 已结束、句子已入队，TTS 还没消费完
        turn_b = await pipe.submit_user_text("B 的话")
        self.assertNotEqual(turn_a.id, turn_b.id, "新一轮必须使用新的 turn_id")
        self.assertEqual(turn_b.id, pipe.turn_id)
        await asyncio.sleep(0.5)

        # A 轮的残留句不得在 B 轮开始之后才作为 audio 下发
        b_subtitles = [i for i, e in enumerate(events) if e["type"] == "subtitle" and e["turn_id"] == turn_b.id]
        self.assertTrue(b_subtitles, "B 轮应有 subtitle 事件")
        b_start_idx = b_subtitles[0]
        late_a_audio = [
            e for e in events[b_start_idx:]
            if e["type"] == "audio" and e["turn_id"] == turn_a.id
        ]
        self.assertEqual(late_a_audio, [], "上一轮残留句不得串入新一轮之后播放")

        await pipe.stop()

    async def test_history_records_completed_turns(self):
        """回归（P1-3）：完整轮次写入 history，被打断的轮次不写。"""
        events = []

        async def send(event):
            events.append(event)

        seen_histories: list[list[dict]] = []

        async def recording_llm(prompt: str, turn: Turn, history=None):
            seen_histories.append([dict(m) for m in (history or [])])
            yield f"回答：{prompt}"

        async def instant_tts(text: str, turn: Turn):
            return b"\x00\x00" * 32

        pipe = VoicePipeline(send_json=send, llm_stream=recording_llm, tts_fn=instant_tts)
        await pipe.start()
        await pipe.submit_user_text("第一问")
        await asyncio.sleep(0.15)
        await pipe.submit_user_text("第二问")
        await asyncio.sleep(0.15)
        await pipe.stop()

        self.assertEqual(len(seen_histories), 2)
        self.assertEqual(seen_histories[0], [], "第一轮不应有历史")
        # 第二轮应看到第一轮的 user+assistant
        self.assertEqual(
            seen_histories[1],
            [
                {"role": "user", "content": "第一问"},
                {"role": "assistant", "content": "回答：第一问"},
            ],
        )
        self.assertEqual(len(pipe.history), 4, "两轮共 4 条消息")

    async def test_interrupted_turn_not_recorded(self):
        """回归（P1-3）：被打断的轮次只丢弃，不写入 history。"""
        events = []

        async def send(event):
            events.append(event)

        async def slow_llm(prompt: str, turn: Turn, history=None):
            for ch in "这句话很长，会被打断的。":
                await asyncio.sleep(0.02)
                yield ch

        async def instant_tts(text: str, turn: Turn):
            return b"\x00\x00" * 32

        pipe = VoicePipeline(send_json=send, llm_stream=slow_llm, tts_fn=instant_tts)
        await pipe.start()
        await pipe.submit_user_text("会被打断的一问")
        await asyncio.sleep(0.05)
        await pipe.interrupt("barge-in")
        await asyncio.sleep(0.1)
        self.assertEqual(pipe.history, [], "被打断的轮次不得写入 history")
        await pipe.stop()

    async def test_history_trimmed_to_limit(self):
        """回归（P1-3）：history 超过 HISTORY_TURNS 上限时从头部删除。"""
        from config import Config, HistoryConfig

        async def send(event):
            pass

        async def instant_llm(prompt: str, turn: Turn, history=None):
            yield "好。"

        async def instant_tts(text: str, turn: Turn):
            return b"\x00\x00" * 32

        cfg = Config(history=HistoryConfig(turns=2))
        pipe = VoicePipeline(cfg=cfg, send_json=send, llm_stream=instant_llm, tts_fn=instant_tts)
        await pipe.start()
        for i in range(4):
            await pipe.submit_user_text(f"第{i}问")
            await asyncio.sleep(0.05)
        await pipe.stop()
        self.assertEqual(len(pipe.history), 4, "保留最近 2 轮 = 4 条消息")
        self.assertEqual(pipe.history[0]["content"], "第2问", "最早的轮次应被裁掉")

    async def test_tts_failure_sends_status_and_fallback_tone(self):
        """回归（P1-5）：TTS 失败重试 1 次后，发 status=tts-failed 并播保底提示音，不再静默。"""
        events = []

        async def send(event):
            events.append(event)

        calls = {"n": 0}

        async def failing_tts(text: str, turn: Turn):
            calls["n"] += 1
            raise RuntimeError("9880 不可用")

        async def instant_llm(prompt: str, turn: Turn, history=None):
            yield "一句话。"

        pipe = VoicePipeline(send_json=send, llm_stream=instant_llm, tts_fn=failing_tts)
        await pipe.start()
        await pipe.submit_user_text("测试失败降级")
        await asyncio.sleep(0.3)
        await pipe.stop()

        statuses = [e for e in events if e["type"] == "status" and e.get("state") == "tts-failed"]
        self.assertEqual(len(statuses), 1, "应发一条 tts-failed 状态事件")
        self.assertEqual(calls["n"], 2, "TTS 应重试 1 次（共 2 次调用）")
        audio_events = [e for e in events if e["type"] == "audio"]
        self.assertEqual(len(audio_events), 1, "应下发一条保底提示音")
        self.assertGreater(len(audio_events[0]["data"]), 0, "保底音不应为空")

    async def test_text_queue_drop_oldest_when_full(self):
        """回归（P1-6）：text_queue 满时丢最旧，不阻塞 LLM 流。"""
        from config import Config

        async def send(event):
            pass

        async def many_sentence_llm(prompt: str, turn: Turn, history=None):
            yield "一。二。三。四。五。六。七。八。九。十。十一。十二。"

        async def slow_tts(text: str, turn: Turn):
            await asyncio.sleep(0.05)
            return b"\x00\x00" * 32

        pipe = VoicePipeline(send_json=send, llm_stream=many_sentence_llm, tts_fn=slow_tts)
        await pipe.start()
        await pipe.submit_user_text("长回复")
        await asyncio.sleep(1.0)
        await pipe.stop()
        self.assertLessEqual(pipe.text_queue.maxsize, 8)

    async def test_latency_marks(self):
        pipe = VoicePipeline()
        await pipe.start()
        turn = await pipe.submit_user_text("你好，测试延迟打点", vad_ms=5.0, asr_ms=30.0)
        await asyncio.sleep(1.5)
        await pipe.stop()
        marks = turn.report()
        self.assertIn("VAD 断句完成", marks)
        self.assertIn("ASR 耗时", marks)
        self.assertIn(MARK_LLM_FIRST, marks)
        self.assertIn(MARK_E2E_FIRST, marks)
        self.assertGreater(marks[MARK_E2E_FIRST], marks[MARK_LLM_FIRST])

    async def test_interrupted_tts_does_not_report_failure(self):
        """回归（P0）：被打断的 TTS 不得下发 tts-failed，也不得播保底音。

        旧实现先报 tts-failed 再判 turn_id，用户主动打断时会看到一条「合成失败」，
        并可能听到提示音。
        """
        events = []

        async def send(event):
            events.append(event)

        async def slow_llm(prompt: str, turn: Turn, history=None):
            yield "第一句。第二句。"

        async def failing_slow_tts(text: str, turn: Turn):
            await asyncio.sleep(0.08)      # 跨过打断时刻
            raise RuntimeError("9880 不可用")

        pipe = VoicePipeline(send_json=send, llm_stream=slow_llm, tts_fn=failing_slow_tts)
        await pipe.start()
        await pipe.submit_user_text("测试打断失败")
        await asyncio.sleep(0.04)
        await pipe.interrupt("barge-in")
        marker = len(events)
        await asyncio.sleep(0.4)
        after = events[marker:]
        self.assertFalse(
            [e for e in after if e["type"] == "status" and e.get("state") == "tts-failed"],
            "打断后不得把旧轮次的合成失败报给用户")
        self.assertFalse([e for e in after if e["type"] == "audio"], "打断后不得播放任何音频")
        await pipe.stop()

    async def test_stop_releases_workers_without_a_live_socket(self):
        """回归（P0 资源泄漏）：stop() 必须先回收协程，再尽力发送 stop 事件。

        连接已断开时发送会抛异常；旧顺序会让 task.cancel() 永远执行不到，
        两个消费者协程变成永久残留任务。
        """
        async def broken_send(event):
            raise RuntimeError("socket closed")

        async def instant_llm(prompt: str, turn: Turn, history=None):
            yield "一句话。"

        async def instant_tts(text: str, turn: Turn):
            return b"\x00\x00" * 32

        pipe = VoicePipeline(send_json=broken_send, llm_stream=instant_llm, tts_fn=instant_tts)
        await pipe.start()
        await pipe.submit_user_text("测试关闭")
        await asyncio.sleep(0.05)
        await pipe.stop()
        self.assertFalse(pipe.started)
        self.assertEqual(pipe._workers, [], "stop() 后不得残留消费者任务")
        self.assertFalse([t for t in asyncio.all_tasks()
                          if t.get_name() in ("tts-worker", "play-worker") and not t.done()])


if __name__ == "__main__":
    unittest.main()
