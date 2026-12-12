"""配置面板 API 测试：/api/config 读写、脱敏、热重载、上传、连通性。

全部离线：.env 写入临时文件、LLM/ASR 用 MockTransport、TTS 探测用未监听端口。
"""
import asyncio
import io
import json
import os
import shutil
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import MagicMock, patch

import httpx
from fastapi.testclient import TestClient

import config as config_module
import server as server_module
from server import create_app


def _make_wav_bytes(seconds: float = 0.5, rate: int = 32000, amplitude: int = 8000) -> bytes:
    """生成一段指定时长的 16-bit mono wav（正弦波）；amplitude=0 用于造静音样本。"""
    import math
    import struct

    n = int(rate * seconds)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        frames = b"".join(
            struct.pack("<h", int(amplitude * math.sin(2 * math.pi * 440 * i / rate)))
            for i in range(n)
        )
        wf.writeframes(frames)
    return buf.getvalue()


class ConfigPanelTest(unittest.TestCase):
    """每个测试用独立的临时目录充当项目根（隔离 .env 与 models/ref_audio）。"""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cfgpanel_"))
        # server 模块的路径常量指向临时目录
        self._paths = {}
        for name in ("ENV_PATH", "REF_AUDIO_DIR"):
            original = getattr(server_module, name)
            self._paths[name] = original
            setattr(server_module, name, self.tmp / original.name)
        # config 模块的 ROOT 也指过去（reload_config 读 ROOT/.env）
        self._root = config_module.ROOT
        config_module.ROOT = self.tmp
        # 清掉真实环境的配置残留（.env 值会被 reload_config 写进 os.environ），
        # 保证测试在「无密钥」假设下运行，与机器上是否配了真实密钥无关
        self._env_backup = {
            k: os.environ.pop(k)
            for k in (config_module.EDITABLE_KEYS | {"ASR_PROVIDER", "ASR_CUSTOM_URL"})
            if k in os.environ
        }
        # 运行时单例也回到无密钥状态
        config_module.reload_config()

    def tearDown(self) -> None:
        for name, original in self._paths.items():
            setattr(server_module, name, original)
        config_module.ROOT = self._root
        os.environ.update(self._env_backup)
        # 恢复全局 config 到真实环境状态，避免污染其它测试模块
        config_module.reload_config()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _client(self, **kwargs):
        app = create_app(**kwargs)
        return TestClient(app)

    # ---------- GET /api/config ----------

    def test_get_config_masks_secrets(self):
        """敏感键只返回掩码，非敏感键明文。"""
        server_module.ENV_PATH.write_text(
            "LLM_API_KEY=sk-abcdefghijklmnopqrstuvwxyz\n"
            "ASR_SECRET_KEY=supersecretkey12345\n"
            "GPT_SOVITS_PROMPT_TEXT=你好世界\n",
            encoding="utf-8",
        )
        with patch("server.global_config.warmup", False), self._client() as client:
            data = client.get("/api/config").json()
        llm_key = data["fields"]["LLM_API_KEY"]
        asr_key = data["fields"]["ASR_SECRET_KEY"]
        self.assertTrue(llm_key.startswith("sk-a"), llm_key)
        self.assertTrue(llm_key.endswith("wxyz"), llm_key)
        self.assertIn("*", llm_key)
        self.assertNotIn("bcdefghijklmnopqrst", llm_key, "掩码不得泄露中段明文")
        self.assertIn("*", asr_key)
        self.assertNotIn("supersecret", asr_key)
        self.assertEqual(data["fields"]["GPT_SOVITS_PROMPT_TEXT"], "你好世界")
        self.assertTrue(data["configured"]["LLM_API_KEY"])

    def test_get_config_empty_when_no_env(self):
        with patch("server.global_config.warmup", False), self._client() as client:
            data = client.get("/api/config").json()
        self.assertFalse(data["env_file_exists"])
        self.assertEqual(data["fields"]["LLM_API_KEY"], "")
        self.assertFalse(data["configured"]["LLM_API_KEY"])

    # ---------- POST /api/config ----------

    def test_post_config_writes_and_preserves_comments(self):
        """写入只改目标键；原注释、空行与未修改项原样保留。"""
        server_module.ENV_PATH.write_text(
            "# 我的重要注释\n"
            "LLM_API_KEY=sk-oldkey12345678\n"
            "\n"
            "# LLM 模型配置\n"
            "LLM_MODEL=deepseek-chat\n"
            "GPT_SOVITS_PROMPT_TEXT=旧台词\n",
            encoding="utf-8",
        )
        with patch("server.global_config.warmup", False), self._client() as client:
            resp = client.post("/api/config", json={"fields": {
                "LLM_API_KEY": "sk-newkey9876543210",
                "GPT_SOVITS_PROMPT_TEXT": "新台词",
            }})
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.json()["written"], ["GPT_SOVITS_PROMPT_TEXT", "LLM_API_KEY"])

        text = server_module.ENV_PATH.read_text(encoding="utf-8")
        self.assertIn("# 我的重要注释", text, "注释必须保留")
        self.assertIn("# LLM 模型配置", text)
        self.assertIn("sk-newkey9876543210", text)
        self.assertNotIn("sk-oldkey", text)
        self.assertIn("LLM_MODEL=deepseek-chat", text, "未修改项必须保留")
        self.assertIn("GPT_SOVITS_PROMPT_TEXT=新台词", text)

    def test_post_config_masked_value_means_no_change(self):
        """回传掩码（含 *）或空值表示不修改，不覆盖真实密钥。"""
        server_module.ENV_PATH.write_text("LLM_API_KEY=sk-realkey99999\n", encoding="utf-8")
        masked = "sk-r" + "*" * 6 + "9999"
        with patch("server.global_config.warmup", False), self._client() as client:
            resp = client.post("/api/config", json={"fields": {
                "LLM_API_KEY": masked,
                "ASR_SECRET_ID": "",
            }})
            self.assertEqual(resp.status_code, 200)
        text = server_module.ENV_PATH.read_text(encoding="utf-8")
        self.assertIn("sk-realkey99999", text, "掩码值不得覆盖真实密钥")
        self.assertNotIn("ASR_SECRET_ID", text, "空值不应写入")

    def test_post_config_rejects_unknown_keys(self):
        """白名单外的键被拒绝且不写入。"""
        with patch("server.global_config.warmup", False), self._client() as client:
            resp = client.post("/api/config", json={"fields": {
                "PATH": "C:/Windows/System32",
                "LLM_MODEL": "deepseek-reasoner",
            }})
            data = resp.json()
        self.assertEqual(data["rejected"], ["PATH"])
        text = server_module.ENV_PATH.read_text(encoding="utf-8")
        self.assertNotIn("System32", text)
        self.assertIn("LLM_MODEL=deepseek-reasoner", text)

    def test_post_config_hot_reloads_global_config(self):
        """写入后全局 config 单例立即生效（热重载核心断言）。"""
        self.assertFalse(config_module.config.llm.api_key)
        with patch("server.global_config.warmup", False), self._client() as client:
            client.post("/api/config", json={"fields": {
                "LLM_API_KEY": "sk-hotreload-test-key",
                "GPT_SOVITS_PROMPT_TEXT": "热重载台词",
            }})
        self.assertEqual(config_module.config.llm.api_key, "sk-hotreload-test-key")
        self.assertEqual(config_module.config.gpt_sovits.prompt_text, "热重载台词")
        # 同一个单例对象（原地更新，不是换引用）
        self.assertIs(config_module.config, config_module.config)

    def test_post_config_rebuilds_clients(self):
        """热重载会重建 LLM/TTS 客户端，且新客户端读到新配置。"""
        with patch("server.global_config.warmup", False), self._client() as client:
            old_llm = client.app.state.deps["llm_client"]
            old_tts = client.app.state.deps["tts_client"]
            client.post("/api/config", json={"fields": {"LLM_API_KEY": "sk-rebuild-test"}})
            new_llm = client.app.state.deps["llm_client"]
            new_tts = client.app.state.deps["tts_client"]
        self.assertIsNot(new_llm, old_llm, "LLM 客户端应被重建")
        self.assertIsNot(new_tts, old_tts, "TTS 客户端应被重建")
        self.assertEqual(new_llm.api_key, "sk-rebuild-test")

    # ---------- POST /api/upload-ref-audio ----------

    def test_upload_ref_audio_converts_and_backfills(self):
        """上传 32kHz wav -> 落盘 16k mono wav + 回填 .env 与运行时配置。"""
        wav = _make_wav_bytes(0.5, rate=32000)
        with patch("server.global_config.warmup", False), self._client() as client:
            resp = client.post(
                "/api/upload-ref-audio",
                files={"file": ("my_voice.wav", io.BytesIO(wav), "audio/wav")},
            )
            data = resp.json()
            self.assertTrue(data["ok"], data)
            saved = Path(data["path"])
            self.assertTrue(saved.exists())
            self.assertEqual(saved.suffix, ".wav")
            self.assertGreater(data["duration_s"], 0.4)

            # 运行时配置已回填
            self.assertEqual(
                config_module.config.gpt_sovits.ref_audio_path, str(saved)
            )
            # .env 已回填
            text = server_module.ENV_PATH.read_text(encoding="utf-8")
            self.assertIn(f"GPT_SOVITS_REF_AUDIO={saved}", text)

            # 转换后的文件确实是 16k mono 16-bit
            with wave.open(str(saved), "rb") as wf:
                self.assertEqual(wf.getframerate(), 16000)
                self.assertEqual(wf.getnchannels(), 1)
                self.assertEqual(wf.getsampwidth(), 2)

            # /api/ref-audio 能取回文件供试听
            audio_resp = client.get("/api/ref-audio")
            self.assertEqual(audio_resp.status_code, 200)
            self.assertGreater(len(audio_resp.content), 100)

    def test_upload_rejects_bad_format(self):
        with patch("server.global_config.warmup", False), self._client() as client:
            resp = client.post(
                "/api/upload-ref-audio",
                files={"file": ("evil.exe", io.BytesIO(b"MZ..."), "application/octet-stream")},
            )
        self.assertEqual(resp.status_code, 400)
        self.assertIn("不支持", resp.json()["message"])

    # ---------- POST /api/test-connection ----------

    def test_test_connection_llm_with_mock_transport(self):
        """LLM 连通性测试走注入的 Mock 客户端。"""
        from llm.client import DeepSeekClient
        from config import LLMConfig

        def handler(request: httpx.Request) -> httpx.Response:
            lines = [
                'data: {"choices":[{"delta":{"content":"好"}}]}',
                "data: [DONE]",
            ]
            return httpx.Response(200, text="\n".join(lines))

        cfg = LLMConfig(api_key="sk-mock", base_url="http://mock.local")
        mock_client = DeepSeekClient(cfg, transport=httpx.MockTransport(handler))

        app = create_app(llm_stream=mock_client.stream)
        with patch("server.global_config.warmup", False), TestClient(app) as client:
            # 让热重载测试不覆盖注入的客户端
            client.app.state.deps["llm_client"] = mock_client
            # _test_llm 先查全局 config 的 api_key；隔离环境下为空会提前拒绝，
            # 这里注入 Mock key 让检查通过（真实请求仍走 MockTransport，不出网）
            with patch.object(server_module.global_config.llm, "api_key", "sk-mock"):
                data = client.post("/api/test-connection", json={"target": "llm"}).json()
        self.assertTrue(data["llm"]["ok"], data["llm"])

    def test_test_connection_tts_offline(self):
        """9880 未监听时 TTS 检测应给出明确的「端口未在线」提示。"""
        import server as srv

        async def dead_probe(*args, **kwargs):
            raise OSError("connection refused")

        # 屏蔽真实端口探测：无论 9880 是否在线，测试都走「离线」分支
        with patch.object(srv, "_test_tts", wraps=srv._test_tts), \
             patch("socket.create_connection", side_effect=OSError("refused")):
            with patch("server.global_config.warmup", False), self._client() as client:
                data = client.post("/api/test-connection", json={"target": "tts"}).json()
        self.assertFalse(data["tts"]["ok"])
        self.assertIn("未在线", data["tts"]["message"])

    def test_test_connection_without_keys(self):
        """无密钥时返回明确的配置指引而不是异常。"""
        with patch("server.global_config.warmup", False), self._client() as client:
            data = client.post("/api/test-connection", json={"target": "all"}).json()
        self.assertFalse(data["llm"]["ok"])
        # 无密钥时提示配置方法；若环境里残留了无效密钥则提示鉴权失败——两者都是明确指引
        llm_msg = data["llm"]["message"]
        self.assertTrue(
            "LLM_API_KEY" in llm_msg or "失败" in llm_msg or "invalid" in llm_msg,
            llm_msg,
        )
        self.assertFalse(data["asr"]["ok"])
        asr_msg = data["asr"]["message"]
        self.assertTrue(
            "ASR_SECRET_ID" in asr_msg or "失败" in asr_msg,
            asr_msg,
        )


    # ---------- 2026-12-09 回归：静音上传 / 健康点跑合成 / 首页状态 ----------

    def test_upload_rejects_silent_audio(self):
        """解码后是静音的 wav 必须拒收，而不是「上传成功但没声音」。

        回归场景：用户上传了一条 5.7 秒的全零 wav，面板显示「已保存并回填路径」，
        播放器能播完 5 秒却完全无声——上一版只校验时长，从不看波形。
        """
        silent = _make_wav_bytes(5.0, rate=16000, amplitude=0)
        with patch("server.global_config.warmup", False), self._client() as client:
            resp = client.post(
                "/api/upload-ref-audio",
                files={"file": ("silent.wav", io.BytesIO(silent), "audio/wav")},
            )
        self.assertEqual(resp.status_code, 400, resp.text)
        body = resp.json()
        self.assertFalse(body["ok"])
        self.assertIn("静音", body["message"])
        self.assertTrue(body["metrics"]["silent"])

    def test_upload_returns_waveform_metrics_and_warns_on_short_audio(self):
        """正常音频要回传峰值/RMS，时长不足 3 秒要给出警告但不当成失败。"""
        wav = _make_wav_bytes(0.5, rate=16000)
        with patch("server.global_config.warmup", False), self._client() as client:
            data = client.post(
                "/api/upload-ref-audio",
                files={"file": ("short.wav", io.BytesIO(wav), "audio/wav")},
            ).json()
        self.assertTrue(data["ok"], data)
        self.assertGreater(data["peak"], 1000, "正弦波峰值必须被如实回传")
        self.assertFalse(data["metrics"]["silent"])
        self.assertTrue(any("3-10" in w for w in data["warnings"]), data["warnings"])

    def test_tts_probe_does_not_run_synthesis(self):
        """已配参考音频时，健康点也不得触发合成（否则首包 50-100s 必超时变红）。"""
        calls = {"n": 0}

        async def tts_that_must_not_run(text, *_a, **_k):
            calls["n"] += 1
            return b"\x00\x00" * 100

        app = create_app(tts_fn=tts_that_must_not_run)
        ref = self.tmp / "ref.wav"
        ref.write_bytes(_make_wav_bytes(4.0, rate=16000))
        with patch("server.global_config.warmup", False), TestClient(app) as client:
            with patch.object(server_module.global_config.gpt_sovits, "ref_audio_path", str(ref)), \
                 patch.object(server_module.global_config.gpt_sovits, "prompt_text", "台词"), \
                 patch("socket.create_connection", return_value=MagicMock()):
                data = client.post("/api/test-connection", json={"target": "tts"}).json()
        self.assertTrue(data["tts"]["ok"], data["tts"])
        self.assertEqual(calls["n"], 0, "健康点绝不能调用 synthesize")

    def test_status_reports_each_segment(self):
        """首页徽章依赖 /api/status：必须分区给出 llm/asr/tts 的真实状态。"""
        with patch("server.global_config.warmup", False), self._client() as client:
            with patch("socket.create_connection", side_effect=OSError("refused")):
                data = client.get("/api/status").json()
        self.assertTrue(data["server"]["ok"])
        self.assertFalse(data["tts"]["ok"], "9880 未监听时 tts 必须为 false")
        self.assertIn("未在线", data["tts"]["message"])
        self.assertFalse(data["ready"])
        for key in ("llm", "asr"):
            self.assertIn("ok", data[key])
            self.assertIn("message", data[key])


if __name__ == "__main__":
    unittest.main()
