"""全局配置：从 .env / 环境变量读取，仅依赖标准库。

设计原则：
1. 不引入 python-dotenv，避免为骨架增加额外依赖；
2. 真实环境变量优先于 .env 文件，方便临时覆盖；
3. 所有可调参数集中在此，后续模块只读 config 单例。
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, TypeVar

ROOT = Path(__file__).resolve().parent


def _load_dotenv(path: Path, *, override: bool = False) -> dict[str, str]:
    """极简 .env 解析器：key=value，支持 # 注释与成对引号。

    返回本次从文件读到的键值对（供热重载与配置面板使用）。
    override=False 时遵循「真实环境变量优先」；override=True 时文件值覆盖环境变量。
    """
    loaded: dict[str, str] = {}
    if not path.exists():
        return loaded
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        loaded[key] = value
        if override or key not in os.environ:
            os.environ[key] = value
    return loaded


_load_dotenv(ROOT / ".env")

T = TypeVar("T")


def _get(key: str, default: T, cast: Callable[[str], T] | None = None) -> T:
    raw = os.getenv(key)
    if raw is None or not raw.strip():
        # 默认值同样是字符串时（如 "false"），必须过 cast，否则布尔默认值会变成
        # 非空字符串而被 Python 判为 True（曾导致 RVC_ENABLED=false 实际开启）
        if cast is not None and isinstance(default, str):
            try:
                return cast(default)
            except (TypeError, ValueError):
                return default
        return default
    raw = raw.strip()
    if cast is None:
        return raw  # type: ignore[return-value]
    try:
        return cast(raw)
    except (TypeError, ValueError):
        return default


def _as_bool(raw: str) -> bool:
    return raw.strip().lower() in {"1", "true", "yes", "on", "y"}


@dataclass
class AudioConfig:
    sample_rate: int = 16000
    sample_width: int = 2          # 16-bit PCM
    channels: int = 1
    frame_ms: int = 20             # 每帧 320 samples / 640 bytes


@dataclass
class ServerConfig:
    host: str = "127.0.0.1"
    port: int = 8000


@dataclass
class SplitterConfig:
    """动态句长：首句短（4-8 字）压 TTFA，后续句 15-25 字保语调连贯。

    语音体验的核心矛盾是「首句越短首响越快，但整段越长语调越连贯」。
    分级策略把两者分开：第一句只等 4-8 字就开始合成，后续句放宽到 15-25 字，
    既压低 TTFA，又不让整段变成一串碎句。
    """

    first_min_chars: int = 4       # 首句：攒够 4 字且遇标点即切
    first_max_chars: int = 8       # 首句：无标点的硬切上限
    later_min_chars: int = 15      # 后续句：攒够 15 字按句末标点切
    later_max_chars: int = 25      # 后续句：硬切上限
    min_fragment_chars: int = 4    # 小于 4 字的片段并入下一句，避免碎句


@dataclass
class LLMConfig:
    provider: str = "deepseek"     # 步骤 2 选型后确定
    model: str = "deepseek-chat"
    api_key: str = ""
    base_url: str = ""
    temperature: float = 0.7
    max_tokens: int = 256
    system_prompt: str = (
        "你是一个语音对话助手。用自然、口语化的中文回答，每次只说 1-3 句话，"
        "直接给出结论。禁止使用列表、Markdown、括号旁白或任何格式符号，"
        "不要复述用户的问题。"
    )


@dataclass
class HistoryConfig:
    """多轮记忆配置（P1-3）：保留最近 N 轮问答。"""

    turns: int = 6                 # 保留最近 6 轮（12 条消息）


@dataclass
class TTSConfig:
    provider: str = "edge"         # 步骤 3 选型后确定
    voice: str = "zh-CN-XiaoxiaoNeural"
    rate: str = "+0%"
    volume: str = "+0%"


@dataclass
class GPTSovitsConfig:
    """本地 GPT-SoVITS api_v2.py 接入参数。"""

    api_url: str = "http://127.0.0.1:9880"
    ref_audio_path: str = ""       # 音色参考音频（必填，除非服务端启动指定了默认参考）
    prompt_text: str = ""          # 参考音频的文字内容
    prompt_lang: str = "zh"
    text_lang: str = "zh"
    speed_factor: float = 1.0
    streaming_mode: bool = False   # 我们已按句流式，服务端保持整句返回更稳
    timeout_s: float = 300.0       # 单句合成 HTTP 超时：v5turbo+LoRA 冷启动实测可达 ~178s
                                   # （8GB 卡 + LoRA merge + 首次 G2PW），旧值 60s 会把「慢」误判成「连不上」
    gpt_weights: str = ""          # 可选：启动时切换 GPT 权重
    sovits_weights: str = ""       # 可选：启动时切换 SoVITS 权重
    cache_enabled: bool = True     # 句级 TTS LRU 缓存：同一句话只合成一次
    cache_dir: str = ""            # 留空则用 <项目>/ai_iteration/cache/tts_phrases
    cache_max_mb: int = 64         # 缓存上限（超出按 LRU 淘汰）


@dataclass
class RVCConfig:
    enabled: bool = False          # 步骤 3 选型后确定
    api_url: str = "http://127.0.0.1:7801/api/v1/convert"
    voice: str = "yu01"


@dataclass
class VADConfig:
    provider: str = "silero_onnx"  # 步骤 4 选型后确定
    model_path: str = ""           # 留空则使用项目 models/silero_vad.onnx
    threshold: float = 0.3           # 真实样本扫描：0.5 命中仅 15.6%，0.3 命中 32% 且误报 1.7%
    threshold_off: float = 0.20      # 滞回下限：语句内概率/能量还高于此值就不算静音
                                   # （0.12 时噪声里约 25% 的帧会保持语句，端点 P95 被拖到 700~1400 ms）
    min_silence_ms: int = 240      # 静音超过该时长视为断句（实测语料句内停顿最长 256 ms）
    prob_hold_max_ms: int = 240    # 「纯滞回保持」的最长连续时长（硬上限）
    strong_frames: int = 1          # 连续过阈值多少帧才算「明确语音」并重置保持计数
                                   # （2 以上实测会误伤安静语音的句内停顿：漏检 0→1~5、截断 0→10~27）
    speech_pad_ms: int = 160       # 断点前后保留的语音垫（缩短静音后补回，防截断）
    pre_roll_ms: int = 1200        # 语音起始回溯窗：补回 Silero 漏掉的起始段
                                   # （640 ms 不够：噪声下 Silero 起振可晚 1 s 以上，句首丢失达 30% 能量）
    pre_roll_margin_db: float = 3.0  # 回溯起点判据：帧能量高于噪声底这么多即认为语音已起
    min_speech_ms: int = 250       # 过短的语音片段丢弃
    barge_in_ms: int = 350         # 播放期间累计开口多久触发打断（原 700，打断 P95 目标 ≤500ms）
    barge_window_ms: int = 800     # 打断判定滑窗长度（原 1200）
    noise_gate_margin_db: float = 8.0  # 帧能量至少高于噪声底 8 dB 才算有声，用于打断快速通道
    noise_floor_percentile: float = 20.0  # 噪声底取最近静音帧电平的低分位（抗突发干扰）
    energy_gate_min_dbfs: float = -60.0   # 能量门绝对下限：低于此电平一律不算有声
    start_energy_gate: bool = True        # 语音起始是否必须同时过能量门（压 Silero 噪声误判）
    min_rms_dbfs: float = -48.0    # 送云端 ASR 前的能量门限：整段 RMS 低于此值直接丢弃
                                   # 实测真实人声段 -19.5~-27.4 dBFS，-47.6 dBFS 的
                                   # 轻声（峰值仅 -30）能被 Silero 判成语音，白送一次云调用
    max_speech_ms: int = 30000     # 连续语音超过该时长强制切段（P1-4：腾讯云一句话识别 ≤60s）


@dataclass
class EnhanceConfig:
    """非模型音频增强（audio/enhance.py）的开关与参数。

    **DSP 字段名必须与 `audio.enhance.EnhancementConfig` 完全一致**：
    `audio.enhance.build_enhancer()` 按名字逐个搬，tests/test_enhance.py 会校验
    两边默认值相等，避免这里改了默认、那边悄悄用旧值。
    `vad_input` 是本侧独有的链路开关（不属于 DSP 参数），`build_enhancer()`
    按字段名搬运时会自然忽略它。

    `ENHANCE_ENABLED=false` 是唯一的回退开关：关掉后链路逐帧原样透传，
    与优化前完全一致（AudioEnhancer.process_frame 在 disabled 时直接 return pcm）。
    """

    enabled: bool = True
    highpass_hz: float = 80.0
    # --- 噪声估计（语音感知最小统计）---
    psd_smooth: float = 0.85
    min_window_blocks: int = 48
    bootstrap_blocks: int = 12
    speech_margin_db: float = 6.0
    noise_bias: float = 1.8
    noise_freq_smooth: int = 9
    noise_floor: float = 1e-10
    # --- 增益 ---
    wiener_alpha: float = 0.96
    gain_floor: float = 0.06
    over_subtraction: float = 1.0
    # --- 时域去敲击 ---
    declick_enabled: bool = True
    declick_hot_db: float = 6.0
    declick_isolate_db: float = 11.0
    declick_gain: float = 0.08
    # --- 链路位置（仅 config 侧字段，不参与 DSP 参数搬运）---
    # 降噪只喂 ASR，VAD 吃原始音频（默认）。实测把降噪放在 VAD 之前是**负收益**：
    # 真实麦克风环境音上误触发 0 → 2.24 次/10min、端点 P95 341 → 919 ms、
    # 打断 P95 510 → 1548 ms。原因是降噪残差电平跨度 21 dB（p50 -66.6 /
    # p90 -47.4 dBFS），VAD 的 20 分位噪声底被学到 -70.8 dBFS，+8 dB 的能量门
    # 形同虚设；且残差在 Silero 眼里比原始噪声更像语音（过阈值帧 218 → 260）。
    # 降噪对 ASR 仍是正收益（噪声场景平均 SNR +6.40 dB），所以保留在 ASR 前。
    # 置 true 即回到「VAD 与 ASR 都吃降噪音频」的旧行为，用于对照与回退。
    vad_input: bool = False
    # --- AGC（默认关闭，开启会拉低噪声场景 SNR 增益）---
    agc_enabled: bool = False
    agc_target_dbfs: float = -22.0
    agc_max_gain_db: float = 12.0
    agc_attack: float = 0.25
    agc_release: float = 0.08


@dataclass
class ASRConfig:
    provider: str = "tencent_cloud"  # 步骤 4 选型后确定
    model: str = "16k_zh"            # 腾讯云引擎模型：16k_zh / 16k_zh_dialect
    device: str = "cuda"             # 云端方案不使用
    language: str = "zh"
    secret_id: str = ""
    secret_key: str = ""
    region: str = "ap-guangzhou"
    endpoint: str = "https://asr.tencentcloudapi.com"
    custom_url: str = ""             # provider=custom 时完整 URL
    custom_response_path: str = "data.result"

    def credential_issue(self) -> str | None:
        """校验腾讯云凭证**形态**，返回问题描述；None 表示形态合法。

        只查形态，不查真伪（真伪只能靠真实调用）。加这一步是因为一类真实事故：
        从控制台 API 密钥页复制到的遮罩显示值 `AKID******61jD` 能通过「非空」
        检查，首页徽章因此报「已配置」，但每次说话都必然
        `AuthFailure.SecretIdNotFound`，用户看到的是「连不上」，不是「密钥抄错了」。
        """
        if (self.provider or "").lower() not in {"tencent_cloud", "tencent", "tencentcloud"}:
            return None  # custom 端点的鉴权方式由对端定义，这里不做假设
        sid = (self.secret_id or "").strip()
        skey = (self.secret_key or "").strip()
        if not sid or not skey:
            return "未配置 ASR_SECRET_ID / ASR_SECRET_KEY"
        for label, value in (("ASR_SECRET_ID", sid), ("ASR_SECRET_KEY", skey)):
            if "*" in value or "\u2026" in value:
                return f"{label} 含遮罩字符（* 或 …），是从控制台复制的显示值而非真实密钥"
        if not sid.startswith("AKID") or len(sid) != 36:
            return f"ASR_SECRET_ID 形态不符：应为 AKID+32 位共 36 字符，实际 {len(sid)} 字符"
        if len(skey) != 32:
            return f"ASR_SECRET_KEY 形态不符：应为 32 字符，实际 {len(skey)} 字符"
        return None


@dataclass
class Config:
    audio: AudioConfig = field(default_factory=AudioConfig)
    server: ServerConfig = field(default_factory=ServerConfig)
    splitter: SplitterConfig = field(default_factory=SplitterConfig)
    llm: LLMConfig = field(default_factory=LLMConfig)
    history: HistoryConfig = field(default_factory=HistoryConfig)
    tts: TTSConfig = field(default_factory=TTSConfig)
    gpt_sovits: GPTSovitsConfig = field(default_factory=GPTSovitsConfig)
    rvc: RVCConfig = field(default_factory=RVCConfig)
    vad: VADConfig = field(default_factory=VADConfig)
    enhance: EnhanceConfig = field(default_factory=EnhanceConfig)
    asr: ASRConfig = field(default_factory=ASRConfig)
    warmup: bool = True
    log_level: str = "INFO"

    @classmethod
    def from_env(cls) -> "Config":
        return cls(
            audio=AudioConfig(
                sample_rate=_get("AUDIO_SAMPLE_RATE", 16000, int),
                sample_width=_get("AUDIO_SAMPLE_WIDTH", 2, int),
                channels=_get("AUDIO_CHANNELS", 1, int),
                frame_ms=_get("AUDIO_FRAME_MS", 20, int),
            ),
            server=ServerConfig(
                host=_get("SERVER_HOST", "127.0.0.1"),
                port=_get("SERVER_PORT", 8000, int),
            ),
            splitter=SplitterConfig(
                first_min_chars=_get("SPLIT_FIRST_MIN_CHARS", 4, int),
                first_max_chars=_get("SPLIT_FIRST_MAX_CHARS", 8, int),
                later_min_chars=_get("SPLIT_LATER_MIN_CHARS", 15, int),
                later_max_chars=_get("SPLIT_LATER_MAX_CHARS", 25, int),
                min_fragment_chars=_get("SPLIT_MIN_FRAGMENT_CHARS", 4, int),
            ),
            llm=LLMConfig(
                provider=_get("LLM_PROVIDER", "deepseek"),
                model=_get("LLM_MODEL", "deepseek-chat"),
                api_key=_get("LLM_API_KEY", ""),
                base_url=_get("LLM_BASE_URL", ""),
                temperature=_get("LLM_TEMPERATURE", 0.7, float),
                max_tokens=_get("LLM_MAX_TOKENS", 256, int),
                system_prompt=_get("LLM_SYSTEM_PROMPT", LLMConfig.system_prompt),
            ),
            history=HistoryConfig(
                turns=_get("HISTORY_TURNS", 6, int),
            ),
            tts=TTSConfig(
                provider=_get("TTS_PROVIDER", "edge"),
                voice=_get("TTS_VOICE", "zh-CN-XiaoxiaoNeural"),
                rate=_get("TTS_RATE", "+0%"),
                volume=_get("TTS_VOLUME", "+0%"),
            ),
            gpt_sovits=GPTSovitsConfig(
                api_url=_get("GPT_SOVITS_API_URL", "http://127.0.0.1:9880"),
                ref_audio_path=_get("GPT_SOVITS_REF_AUDIO", ""),
                prompt_text=_get("GPT_SOVITS_PROMPT_TEXT", ""),
                prompt_lang=_get("GPT_SOVITS_PROMPT_LANG", "zh"),
                text_lang=_get("GPT_SOVITS_TEXT_LANG", "zh"),
                speed_factor=_get("GPT_SOVITS_SPEED_FACTOR", 1.0, float),
                streaming_mode=_get("GPT_SOVITS_STREAMING_MODE", "false", _as_bool),
                timeout_s=_get("GPT_SOVITS_TIMEOUT", 300.0, float),
                gpt_weights=_get("GPT_SOVITS_GPT_WEIGHTS", ""),
                sovits_weights=_get("GPT_SOVITS_SOVITS_WEIGHTS", ""),
                cache_enabled=_get("TTS_CACHE_ENABLED", "true", _as_bool),
                cache_dir=_get("TTS_CACHE_DIR", ""),
                cache_max_mb=_get("TTS_CACHE_MAX_MB", 64, int),
            ),
            rvc=RVCConfig(
                enabled=_get("RVC_ENABLED", "false", _as_bool),
                api_url=_get("RVC_API_URL", "http://127.0.0.1:7801/api/v1/convert"),
                voice=_get("RVC_VOICE", "yu01"),
            ),
            vad=VADConfig(
                provider=_get("VAD_PROVIDER", "silero_onnx"),
                model_path=_get("VAD_MODEL_PATH", ""),
                threshold=_get("VAD_THRESHOLD", 0.3, float),
                threshold_off=_get("VAD_THRESHOLD_OFF", 0.20, float),
                min_silence_ms=_get("VAD_MIN_SILENCE_MS", 240, int),
                prob_hold_max_ms=_get("VAD_PROB_HOLD_MAX_MS", 240, int),
                strong_frames=_get("VAD_STRONG_FRAMES", 1, int),
                speech_pad_ms=_get("VAD_SPEECH_PAD_MS", 160, int),
                pre_roll_ms=_get("VAD_PRE_ROLL_MS", 1200, int),
                pre_roll_margin_db=_get("VAD_PRE_ROLL_MARGIN_DB", 3.0, float),
                min_speech_ms=_get("VAD_MIN_SPEECH_MS", 250, int),
                barge_in_ms=_get("VAD_BARGE_IN_MS", 350, int),
                barge_window_ms=_get("VAD_BARGE_WINDOW_MS", 800, int),
                noise_gate_margin_db=_get("VAD_NOISE_GATE_MARGIN_DB", 8.0, float),
                noise_floor_percentile=_get("VAD_NOISE_FLOOR_PERCENTILE", 20.0, float),
                energy_gate_min_dbfs=_get("VAD_ENERGY_GATE_MIN_DBFS", -60.0, float),
                start_energy_gate=_get("VAD_START_ENERGY_GATE", "true", _as_bool),
                min_rms_dbfs=_get("VAD_MIN_RMS_DBFS", -48.0, float),
                max_speech_ms=_get("VAD_MAX_SPEECH_MS", 30000, int),
            ),
            enhance=EnhanceConfig(
                enabled=_get("ENHANCE_ENABLED", "true", _as_bool),
                highpass_hz=_get("ENHANCE_HIGHPASS_HZ", 80.0, float),
                psd_smooth=_get("ENHANCE_PSD_SMOOTH", 0.85, float),
                min_window_blocks=_get("ENHANCE_MIN_WINDOW_BLOCKS", 48, int),
                bootstrap_blocks=_get("ENHANCE_BOOTSTRAP_BLOCKS", 12, int),
                speech_margin_db=_get("ENHANCE_SPEECH_MARGIN_DB", 6.0, float),
                noise_bias=_get("ENHANCE_NOISE_BIAS", 1.8, float),
                noise_freq_smooth=_get("ENHANCE_NOISE_FREQ_SMOOTH", 9, int),
                noise_floor=_get("ENHANCE_NOISE_FLOOR", 1e-10, float),
                wiener_alpha=_get("ENHANCE_WIENER_ALPHA", 0.96, float),
                gain_floor=_get("ENHANCE_GAIN_FLOOR", 0.06, float),
                over_subtraction=_get("ENHANCE_OVER_SUBTRACTION", 1.0, float),
                declick_enabled=_get("ENHANCE_DECLICK_ENABLED", "true", _as_bool),
                declick_hot_db=_get("ENHANCE_DECLICK_HOT_DB", 6.0, float),
                declick_isolate_db=_get("ENHANCE_DECLICK_ISOLATE_DB", 11.0, float),
                declick_gain=_get("ENHANCE_DECLICK_GAIN", 0.08, float),
                vad_input=_get("ENHANCE_VAD_INPUT", "false", _as_bool),
                agc_enabled=_get("ENHANCE_AGC_ENABLED", "false", _as_bool),
                agc_target_dbfs=_get("ENHANCE_AGC_TARGET_DBFS", -22.0, float),
                agc_max_gain_db=_get("ENHANCE_AGC_MAX_GAIN_DB", 12.0, float),
                agc_attack=_get("ENHANCE_AGC_ATTACK", 0.25, float),
                agc_release=_get("ENHANCE_AGC_RELEASE", 0.08, float),
            ),
            asr=ASRConfig(
                provider=_get("ASR_PROVIDER", "tencent_cloud"),
                model=_get("ASR_MODEL", "16k_zh"),
                device=_get("ASR_DEVICE", "cuda"),
                language=_get("ASR_LANGUAGE", "zh"),
                secret_id=_get("ASR_SECRET_ID", ""),
                secret_key=_get("ASR_SECRET_KEY", ""),
                region=_get("ASR_REGION", "ap-guangzhou"),
                endpoint=_get("ASR_ENDPOINT", "https://asr.tencentcloudapi.com"),
                custom_url=_get("ASR_CUSTOM_URL", ""),
                custom_response_path=_get("ASR_CUSTOM_RESPONSE_PATH", "data.result"),
            ),
            warmup=_get("WARMUP_ENABLED", "true", _as_bool),
            log_level=_get("LOG_LEVEL", "INFO"),
        )


# 可配置面板写入的键（白名单：防止任意环境变量注入）
EDITABLE_KEYS = {
    "LLM_API_KEY",
    "LLM_MODEL",
    "LLM_BASE_URL",
    "ASR_SECRET_ID",
    "ASR_SECRET_KEY",
    "GPT_SOVITS_API_URL",
    "GPT_SOVITS_REF_AUDIO",
    "GPT_SOVITS_PROMPT_TEXT",
    "GPT_SOVITS_PROMPT_LANG",
    "GPT_SOVITS_TEXT_LANG",
    "GPT_SOVITS_SPEED_FACTOR",
}

# 敏感键：GET /api/config 只返回掩码
SENSITIVE_KEYS = {"LLM_API_KEY", "ASR_SECRET_KEY"}


def reload_config() -> Config:
    """热重载：重新读取 .env（文件值覆盖旧值）并原地更新全局 config 单例。

    config 是模块级单例，所有模块都 `from config import config` 拿同一个对象，
    因此这里用 dataclass 原地替换各子配置，而不是重建对象，引用方能同步生效。
    """
    _load_dotenv(ROOT / ".env", override=True)
    fresh = Config.from_env()
    for dc_name in (
        "audio", "server", "splitter", "llm", "history", "tts",
        "gpt_sovits", "rvc", "vad", "enhance", "asr",
    ):
        setattr(config, dc_name, getattr(fresh, dc_name))
    config.warmup = fresh.warmup
    config.log_level = fresh.log_level
    return config


config = Config.from_env()
