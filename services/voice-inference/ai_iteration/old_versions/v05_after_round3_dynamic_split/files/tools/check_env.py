"""上线前配置自检：检查密钥、模型、服务与端口，密钥只显示状态不打印明文。

用法：
    python tools/check_env.py
"""
from __future__ import annotations

import socket
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from config import config  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]


def port_open(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def engine_health(base_url: str, timeout: float = 2.0) -> dict | None:
    """gsv.cpp 的 GET /health。比端口探活强：能区分「端口开着但模型没加载好」。

    返回 None 表示不是 gsv.cpp（例如回滚到 api_v2.py 时没有该端点）。
    """
    import json
    import urllib.request

    try:
        with urllib.request.urlopen(base_url.rstrip("/") + "/health", timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:  # noqa: BLE001
        return None


def status(ok: bool) -> str:
    return "OK" if ok else "缺失"


def main() -> None:
    print("=== 语音交互系统配置自检 ===\n")

    print("[文件]")
    env_file = ROOT / ".env"
    print(f"  .env                    {status(env_file.exists())}")
    for name in ("silero_vad.onnx", "vad_real_speech_16k.wav"):
        path = ROOT / "models" / name
        print(f"  models/{name:<18} {status(path.exists())}")

    print("\n[凭据] （只显示是否已配置，不打印内容）")
    print(f"  LLM_API_KEY             {status(bool(config.llm.api_key))}")
    asr_issue = config.asr.credential_issue()
    print(f"  ASR_SECRET_ID / KEY     {status(asr_issue is None)}")
    if asr_issue:
        print(f"      → {asr_issue}")

    print("\n[服务]")
    from urllib.parse import urlparse
    tts_url = urlparse(config.gpt_sovits.api_url)
    tts_ok = port_open(tts_url.hostname or "127.0.0.1", tts_url.port or 80)
    health = engine_health(config.gpt_sovits.api_url) if tts_ok else None
    if health is not None:
        label = f"gsv.cpp 引擎 {tts_url.hostname}:{tts_url.port}"
        print(f"  {label:<24} {'就绪' if health.get('ok') else '未就绪'}"
              f"（voice={health.get('voice')}, sidecar={health.get('sidecar')}, queue={health.get('queue')}）")
        tts_ok = bool(health.get("ok"))
    else:
        print(f"  {'TTS 引擎':<24} {tts_url.hostname}:{tts_url.port}  {'运行中' if tts_ok else '未启动'}")
    print(f"  TTS 参考音频             {status(bool(config.gpt_sovits.ref_audio_path))}")
    print(f"  TTS 参考文本             {status(bool(config.gpt_sovits.prompt_text))}")

    print("\n[参数]")
    print(f"  音频格式                {config.audio.sample_rate}Hz / "
          f"{config.audio.sample_width * 8}bit / {config.audio.channels}ch")
    print(f"  VAD 阈值                {config.vad.threshold}")
    print(f"  首句字数窗口            {config.splitter.first_min_chars}-{config.splitter.first_max_chars}")
    print(f"  RVC                     {'启用' if config.rvc.enabled else '跳过'}")

    blockers = []
    if not config.llm.api_key:
        blockers.append("填 LLM_API_KEY")
    if not (config.asr.credential_issue() is None):
        blockers.append(f"修正 ASR 密钥（{config.asr.credential_issue()}）")
    if not tts_ok:
        blockers.append("启动 TTS 引擎（tools/start_gsv.cmd，9880）")
    if not config.gpt_sovits.ref_audio_path or not config.gpt_sovits.prompt_text:
        blockers.append("填 GPT_SOVITS_REF_AUDIO / PROMPT_TEXT")

    print("\n=== 结论 ===")
    if blockers:
        print("真实链路尚不可用，待办：")
        for i, item in enumerate(blockers, 1):
            print(f"  {i}. {item}")
        print("\n离线 Mock 链路仍可用：tools/test_llm_stream.py --mock / tools/test_tts.py")
    else:
        print("全部配置就绪，可启动：uvicorn server:app --host 127.0.0.1 --port 8000")


if __name__ == "__main__":
    main()
