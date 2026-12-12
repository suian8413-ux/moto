> **迁移说明（2026-12-08）**：本报告原属独立项目 `D:\mote的声音\voice-agent`，现整体迁入  
> `D:\mote\services\voice-inference`（外部 Python 推理服务），报告正文保持当时的事实与复现输出。  
> 文中相对路径一律相对新目录解析：
>
> - `server.py` → `services/voice-inference/server.py`
> - `pipeline.py` → `services/voice-inference/pipeline.py`
> - `config.py` / `vad/` / `asr/` / `tts/` / `llm/` / `tools/` 同理
> - 文中提到的 Mote 缺口（ASR 供应商、V2Pro、TS 侧集成）以 `services/voice-inference/README.md` 为准

# 审计报告 · mote 的声音 / voice-agent

- 审计时间：2026-12-08 20:2x（Asia/Shanghai）
- 审计对象：`D:\mote的声音`（`voice-agent/` 全套代码 + `D:\GPT-SoVITS` 部署状态 + 本机运行环境）
- 审计方式：逐文件通读 + 实跑测试/自检工具 + 服务冒烟 + 3 个独立复现脚本 + 对照 GPT-SoVITS 源码验证配置解析链路

---

## 0. 一句话结论

**代码骨架完成度约 70%，离线 Mock 链路能跑、能演示；但"真正发出 mote 的声音"这一步落地度为 0。**  
GPT-SoVITS 服务目前**根本起不来**（缺运行环境 + 缺两个必需权重 + 生成的配置被静默忽略），  
且流水线存在**两个可复现的串音/打断时序 bug**，对话还**没有多轮记忆**。

当前状态：可演示的 Demo ≠ 可日常对话的系统。距离"能用"还差 **1 个决定性阻塞链 + 2 个真 bug + 4 项产品能力**；距离"好用"还差延迟实测与工程化。

---

## 1. 我实际验证了什么（证据链）

| 动作                                          | 结果                                                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `python -m unittest discover -s tests -t .` | **38/38 通过**，9.9 s（README 声称的 38 个测试属实）                                                                                          |
| uvicorn 启动 + `GET /health` + `GET /`        | **200**，`/` 返回 8309 bytes；无 `.env` 也能启动                                                                                          |
| `tools/check_env.py`                        | `.env` 缺失、无 LLM/ASR 密钥、9880 未启动、参考音频未填 → 4 项阻塞（工具判断正确，标签有一处错）                                                                    |
| `tools/setup_gpt_sovits.py`                 | `[--] Chinese-HuBERT`、`[--] Chinese-RoBERTa`、`[--] v5dev` 缺失；其余 OK                                                               |
| 磁盘权重实测                                      | `s2Gv5turbo.pth` = 766,406,144 B **与预期字节数精确一致**（权重是好的）                                                                           |
| `pip list` 查 GPT-SoVITS 依赖                  | 仅 `psutil`/`PyYAML` 命中；`transformers/librosa/pytorch_lightning/jieba_fast/g2p_en/funasr/cn2an/pypinyin/pyopenjtalk...` **全部未安装** |
| 复现脚本 A（配置解析）                                | 生成的两个 v5 yaml **顶层是 `tts_config:`，而 GPT-SoVITS 只认 `custom:`** → 实际加载 `version=v2`、`device=cpu`                                   |
| 复现脚本 B（播放时间窗）                               | 连续推入 2 段共 0.6 s 音频，0.35 s 后 `_is_playing()==False` → **打断窗口偏短**                                                                  |
| 复现脚本 C（turn_id 复用）                          | 上一轮 LLM 已结束、TTS 仍排队时再次说话 → **新一轮拿到同一个 turn_id 0**，上一轮残留句在下一轮之后被合成播放                                                              |
| 环境探测                                        | **conda 26.9.1 装在 `D:\miniconda3`（未加入 PATH）**，base 是 Python 3.14；无 ffmpeg、`D:\GPT-SoVITS` 无 venv                                 |

---

## 2. 缺口总览

| 级别     | 含义          | 数量 | 条目                                                   |
| ------ | ----------- | -- | ---------------------------------------------------- |
| **P0** | 不解决就完全不可用   | 5  | 运行环境、必需权重、配置 key、`.env`、`requirements.txt` 缺 `httpx` |
| **P1** | 能用但会出错/体验崩坏 | 6  | 播放时间窗 bug、turn_id 串音、无多轮记忆、无最长语音上限、失败静默、无限流/背压       |
| **P2** | 产品级能力缺失     | 10 | 见 §5                                                 |
| **P3** | 工程化/交付缺失    | 8  | 见 §6                                                 |

严重度定义：P0 = 阻断（今天之内必须做）；P1 = 功能正确性（用户能感知到）；P2 = 体验与场景；P3 = 长期可维护性。

---

## 3. P0 · 硬阻塞

### P0-1 GPT-SoVITS 的运行环境不存在（conda 有，但没有任何环境装了它的依赖）

**证据**

- `D:\GPT-SoVITS` 下没有任何 `venv`/`runtime`/conda 环境。
- conda 确实装了（`D:\miniconda3`，conda 26.9.1），但**不在 PATH**、base 是 **Python 3.14**，不满足 GPT-SoVITS 的依赖（`numpy<2`、`pydantic<=2.10.6`、`pyopenjtalk`）。
- 系统 Python 3.11 里 GPT-SoVITS 依赖**一个都没装**。`api_v2.py` 第 150-155 行就 `from starlette...`、`from GPT_SoVITS.TTS_infer_pack.TTS import TTS`，import 阶段就会 `ModuleNotFoundError: transformers`。

**影响**：9880 端口的 TTS 永远不会出现，整条真实链路断在第一环。这也是为什么目前只能跑 Mock。

**怎么完成（两条路，选一条）**

路径 A —— 新建 conda 3.10 环境（**推荐**，最贴近官方推荐版本）：

```powershell
$env:Path = "D:\miniconda3;D:\miniconda3\Scripts;D:\miniconda3\Library\bin;" + $env:Path
conda create -n gptsovits python=3.10 -y
# 不依赖 conda activate（未 init 的 PowerShell 会报错）：直接把环境目录放到 PATH 最前
$env:Path = "D:\miniconda3\envs\gptsovits;D:\miniconda3\envs\gptsovits\Scripts;D:\miniconda3\envs\gptsovits\Library\bin;" + $env:Path
python -V                                                  # 必须显示 3.10.x
cd D:\GPT-SoVITS
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128
pip install -r requirements.txt
python "D:\mote的声音\voice-agent\tools\download_fast.py" --turbo-only   # 补 Bert/HuBERT（见 P0-2）
```

路径 B —— 用已有系统 Python 3.11 建 venv（下载少，但 3.11 偏离官方推荐版本）：

```powershell
C:\Users\岁安\AppData\Local\Programs\Python\Python311\python.exe -m venv D:\GPT-SoVITS\.venv
D:\GPT-SoVITS\.venv\Scripts\python.exe -m pip install --upgrade pip
D:\GPT-SoVITS\.venv\Scripts\pip.exe install torch torchaudio --index-url https://download.pytorch.org/whl/cu128
D:\GPT-SoVITS\.venv\Scripts\pip.exe install -r D:\GPT-SoVITS\requirements.txt
```

> 也可以直接跑官方 `install.ps1 -Device CU128 -Source HF-Mirror`（在上述任一环境里、conda 在 PATH 上时），  
> 它会额外下载 `pretrained_models.zip`（含 `sv/`、Bert、HuBERT，约 1 GB+）并顺手装 ffmpeg/cmake。  
> 已在 `D:\GPT-SoVITS` 的权重不会被删，只会同名覆盖；介意的话先把 `gsv-v5-pretrained/`（786 MB）备份一份。

**必须知道的三个坑**

1. `numpy<2.0`、`pydantic<=2.10.6` 是 GPT-SoVITS 的硬约束，和本项目 `numpy>=2.0` **冲突** → 绝对不能装进同一个解释器，独立环境是硬要求。
2. 缺 `ffmpeg`：TTS 走 WAV 通常不需要，但部分工具链要；用 `conda install -c conda-forge ffmpeg` 或 `winget install Gyan.FFmpeg`。
3. `pyopenjtalk` 可能需要 C++ 编译工具（VS Build Tools）；装失败就先跳过日文，只保中文不影响 v5 推理。

**验收标准**：在目标环境里 `python api_v2.py -h` 能打印帮助且无 ImportError。

---

### P0-2 缺两个必需权重：Chinese-HuBERT、Chinese-RoBERTa

**证据**：`GPT_SoVITS\pretrained_models\` 只有 `s1v3.ckpt`、`gsv-v5-pretrained/{s2Gv5turbo.pth, vocoder.pth}`。`chinese-hubert-base/`、`chinese-roberta-wwm-ext-large/` **目录都不存在**。

**影响**：`TTS.__init__` → `init_bert_weights()` / `init_cnhuhbert_weights()` 直接失败。  
关键点：`GPT_SoVITS/text/chinese2.py:36` 把 `chinese-roberta-wwm-ext-large` 当**本地路径字符串**传给 `AutoTokenizer.from_pretrained()`，路径不存在时会当成 HF repo id 联网找 → 必然报错。这不是"可选优化"，是**中文推理的硬依赖**。

**怎么完成**：项目里已有现成工具，且**内置了这两个文件的 URL 与期望字节数**（`tools/download_fast.py:39-52`）：

```powershell
python tools\download_fast.py --turbo-only              # 补齐 HuBERT + RoBERTa（约 800 MiB）
```



| 文件                                                | 期望字节        | 说明          |
| ------------------------------------------------- | ----------- | ----------- |
| `chinese-hubert-base/pytorch_model.bin`           | 188,811,417 | ~180 MiB    |
| `chinese-roberta-wwm-ext-large/pytorch_model.bin` | 651,225,145 | ~621 MiB    |
| 两个 `config.json`、`tokenizer.json`                 | 小文件         | 一并在 AUX 列表里 |

若 `AutoTokenizer.from_pretrained` 之后报缺 `vocab.txt` / `special_tokens_map.json`，补下即可（`tokenizer.json` 一般够用）。

**另外**：首次启动 `chinese2.py` 会在 import 期自动从 modelscope 下载 `G2PWModel`（多音字注音），**首次启动必须联网**，别误判成卡死。

**验收标准**：`tools/setup_gpt_sovits.py` 输出全部 `[OK]`（v5dev 可选，可保持 `--`）。

---

### P0-3 v5 配置顶层 key 写错 → 服务静默回落到 v2 + CPU（**最隐蔽、最容易白折腾一晚**）

**证据**

`tools/make_v5_config.py` 生成的 `D:\GPT-SoVITS\configs\tts_infer_v5turbo.yaml` 顶层是 `tts_config:`：

```yaml
tts_config:
  bert_base_path: ...
  version: v5turbo
```

但 `GPT_SoVITS/TTS_infer_pack/TTS.py` 第 451-460 行 `_load_configs()` 只是 `yaml.load`，第 403 行取配置用的是：

```python
self.configs: dict = configs_.get("custom", configs_["v2"])
```

→ 没有 `custom:` 就**静默回落到 v2 内置默认值**。我用脚本复刻了这段逻辑，实测输出：

```
top-level keys: ['tts_config']
TTS_Config would load version = v2
TTS_Config would set device = cpu
has 'custom' key: False
```

**影响**：即使你把权重、venv 全部备齐，`api_v2.py -c configs/tts_infer_v5turbo.yaml` 仍会去加载**从未下载的 v2 权重**并崩溃；若碰巧有 v2 权重，则会用**错的模型 + CPU + fp32** 跑，慢十倍还听不出原因。

**怎么完成（3 处修复，都是一行级）**

1. 改 `tools/make_v5_config.py` 的模板，把顶层键改为 `custom:`：

```python
TEMPLATE = """custom:
  bert_base_path: {pretrained}/chinese-roberta-wwm-ext-large
  cnhuhbert_base_path: {pretrained}/chinese-hubert-base
  device: cuda
  is_half: true
  t2s_weights_path: {pretrained}/s1v3.ckpt
  version: {version}
  vits_weights_path: {pretrained}/{vits}
"""
```

1. 重新生成并**自检**（顺手加一条断言，防止以后再写错）：

```python
import yaml
doc = yaml.safe_load(path.read_text(encoding="utf-8"))
assert "custom" in doc, "顶层必须是 custom:，否则会被 GPT-SoVITS 静默忽略"
assert doc["custom"]["vits_weights_path"].endswith(f"s2G{version}.pth")
```

1. 手动也可以直接写这两个文件（`configs/tts_infer_v5dev.yaml` 同理，`vits` 换 `s2Gv5dev.pth`）：

```yaml
custom:
  bert_base_path: GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large
  cnhuhbert_base_path: GPT_SoVITS/pretrained_models/chinese-hubert-base
  device: cuda
  is_half: true
  t2s_weights_path: GPT_SoVITS/pretrained_models/s1v3.ckpt
  version: v5turbo
  vits_weights_path: GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2Gv5turbo.pth
```

**验收标准**：启动日志里 `TTS_Config` 打印的 `version` 必须是 **v5turbo**、`device` 必须是 **cuda**。看到 `v2` / `cpu` 就是没生效。

---

### P0-4 `.env` 不存在 → 三条真实链路全断

**证据**：`check_env.py` 输出 `.env 缺失`，`LLM_API_KEY / ASR_SECRET_ID / ASR_SECRET_KEY / GPT_SOVITS_REF_AUDIO / GPT_SOVITS_PROMPT_TEXT` 全部未配置。

**怎么完成**

```powershell
cd D:\mote的声音\voice-agent
Copy-Item .env.example .env
notepad .env
```

必填 5 个键：

| 键                                  | 值                                       | 说明                                    |
| ---------------------------------- | --------------------------------------- | ------------------------------------- |
| `LLM_API_KEY`                      | DeepSeek Key                            | platform.deepseek.com                 |
| `ASR_SECRET_ID` / `ASR_SECRET_KEY` | 腾讯云子账号密钥                                | 只需「语音识别」权限，别用主账号                      |
| `GPT_SOVITS_REF_AUDIO`             | 绝对路径，如 `D:/GPT-SoVITS/ref/mote_ref.wav` | **给 GPT-SoVITS 进程用的本地路径**，不是给本项目的 URL |
| `GPT_SOVITS_PROMPT_TEXT`           | 参考音频的**逐字**文本                           | 少一个字、多一个标点都会让音色跑偏                     |

**参考音频的硬要求**（v5 不支持无参考文本模式）：

- 时长 **3–10 秒**（太短学不到音色，太长会被截断/爆显存）
- 单人、无背景音乐、无回声、安静房间、正常语速
- 导出 **wav 单声道**，采样率 ≥ 16 kHz（44.1/48 kHz 都行，服务端会重采样）
- `PROMPT_TEXT` 必须是这段音频里**一字不差的全部文字**

**验收**：`python tools\test_tts.py --real` 能拿到非空 PCM，且 9880 日志无 400。

---

### P0-5 `requirements.txt` 缺 `httpx`（干净环境装不上）

**证据**：`llm/client.py`、`asr/cloud.py`、`tts/gpt_sovits.py` 全部 `import httpx`，但 `requirements.txt` 里没有 `httpx`——本机只是因为 `huggingface_hub` 之类把它带进来了，**换台机器或新 venv 会直接崩**。

**怎么完成**：`requirements.txt` 增加 `httpx>=0.27`；同时把 `torch/torchaudio/soundfile` 这类只在工具链用的重型依赖挪到 `requirements-dev.txt`（服务运行本身不需要 torch，`onnxruntime` + `scipy` 就够），让"跑服务"和"跑实验脚本"的依赖分开。

**验收**：新建空 venv 后 `pip install -r requirements.txt`，再 `python -c "import httpx, fastapi, onnxruntime, scipy"` 通过。

---

## 4. P1 · 已复现的真 bug 与功能硬伤

### P1-1 播放时间窗被覆盖 → barge-in 窗口偏短（已复现）

**位置**：`server.py:53-64`

```python
duration = len(pcm) / (2 * sample_rate)
self._play_until = time.monotonic() + duration   # ← 每来一包就覆盖，而不是累加排队
```

后端连续推送多句音频时（TTS 远快于实时播放），`_play_until` 只覆盖到最后一句的"现在+这一句时长"，**忽略了前端还在排队播放的音频**。AI 明明还在说话，后端已认为播完 → `ai_playing=False` → barge-in 计数不累积 → **用户插话打不断，或要等更久才打断**。

**复现输出**（2 段 × 0.3 s = 0.6 s 音频，0.35 s 后）：

```
两句话共 0.6s 音频，0.35s 后 _is_playing() = False | _play_until 剩余 = -0.044 s
```

**为什么 38 个测试没抓到**：`tests/test_server.py` 的 barge-in 用例只推了**一包**音频（`tts` 返回固定 3200 样本），不存在排队累积，天然掩盖了这个 bug。

**修法（1 行）**：

```python
self._play_until = max(time.monotonic(), self._play_until) + duration
```

**应补测试**：连续推 2 包音频后，`0.35 s` 时 `_is_playing()` 必须为 `True`。

---


### P1-2 turn_id 复用 → 跨轮串音（已复现）

**位置**：`pipeline.py:164-175`

```python
if self._llm_task is not None and not self._llm_task.done():
    await self.interrupt(reason="new-turn")     # ← 只有 LLM 还在跑才打断
turn = Turn(id=self.turn_id)                    # ← 否则复用同一个 turn_id
```

**复现输出**：上一轮 LLM 结束后（TTS 仍有 1 句在队列），用户再说一句：

```
A llm_task done: True | turn_id = 0 | 待 TTS 句数 = 1
B turn.id = 0 | pipeline.turn_id = 0 | A turn.id = 0 | 触发打断了吗: False
subtitle 序列: [(0,'A第一句。'), (0,'A第二句。'), (0,'A第三句。'), (0,'B第一句。'), ...]
```

新一轮和上一轮**共用一个 turn_id**，`_tts_worker` 的 `turn_id != self.turn_id` 判重完全失效 → 上一轮的残留句会在新一轮之后被合成、下发、播放，表现为"AI 把上一句没说完的话插在回答里"，并且延迟打点记在错误的 turn 上。

**修法**：**每一轮都强制递增 turn_id**（打断只是"清理现场"，不应该兼任"开新轮"）：

```python
async def submit_user_text(self, text, *, vad_ms=None, asr_ms=None):
    ...
    self.turn_id += 1                              # 新轮次一律换号，杜绝串音
    if self._llm_task is not None and not self._llm_task.done():
        await self.interrupt(reason="new-turn")    # interrupt 内部再 +1 也无害
    turn = Turn(id=self.turn_id, text=text)
```

**应补测试**：LLM 任务已 done 但 `text_queue` 非空时再次提交，断言 `turn2.id != turn1.id`，且无任何 audio 事件早于新轮次。

---

### P1-3 没有多轮上下文 —— "对话系统"的核心能力缺失

**证据**：`llm/client.py:62-73` 的 `_payload()` 只拼 `system + 当前 user`，`history` 参数存在但**全链路没有任何地方传值**；`pipeline.py` 也没有 history 容器。

**影响**：这是最容易被用户第一时间发现的问题——"我刚才说的那个呢？"AI 完全失忆。当前实际是**单轮问答机**，不是对话系统。

**怎么完成**（改动集中在 pipeline，客户端 `stream(history=...)` 已经现成）：

1. `VoicePipeline` 增加 `self.history: list[dict]`，上限 `HISTORY_TURNS`（建议 6 轮 / 约 2000 字，超了从头部删）。
2. `_llm_worker` 调用改成 `self._llm_stream(turn.text, turn=turn, history=self.history)`；注意 `LLMStream` 类型与 `server.py` 的注入签名要一起放开（`Callable[..., AsyncIterator[str]]`）。
3. LLM 流正常结束后，把 `({"role":"user","content":turn.text}, {"role":"assistant","content":answer})` 追加进 history；**被打断的轮次只记 user 不记 assistant**（或者整轮丢弃，二选一，要定死）。
4. `.env` 加 `HISTORY_TURNS=6`，并加一条"新会话"指令（前端按钮 → `{"type":"reset"}` → 清空 history）。

**验收**：连续问"我叫什么？"→"我名字是什么？"，第二轮能正确回忆；连问 10 轮不爆 token、延迟不增长。

---

### P1-4 没有最长语音上限 → 长独白必然 400

**证据**：`vad/silero.py` 的 `_buffer` 只要 `is_speech` 就无限累积，唯一出口是静音 400 ms。`asr/cloud.py` 直接整段上传腾讯云一句话识别，而该接口限制 **≤ 60 秒 / ≤ 3 MB**。

**影响**：用户对着麦克风讲 1–2 分钟（很常见的倾诉/描述场景）→ 上传超限 → `ASRError` → 只发一条 error，AI 没有任何语音反馈，用户以为坏了。

**怎么完成**：双保险

1. `VoiceActivityDetector` 加 `max_speech_ms`（建议 30000）：超过就**强制切段**并 `reset()`，把前半段交出去（相当于自动断句）。
2. `server._handle_utterance` 入口再截断一次 `segment[: 16000*2*30]`，防注入路径绕过。

**验收**：构造 90 秒连续语音，能切成 ≤3 段、每段都能识别出文本、无 error 事件。

---

### P1-5 失败静默：TTS 挂了用户只看到一行红字

**证据**：`pipeline._tts_worker` / `_llm_worker` 出错只 `send_json({"type":"error"})`；`_handle_utterance` 中 ASR 空结果只发 `status: empty-asr`。前端 `case "error"` 只是 `log()` + 变红。

**影响**：语音产品的用户不看屏幕。TTS 400/LLM 超时/空识别，在耳机里都是**彻底静音**，用户唯一的感受是"卡住了"，然后反复开口，进一步触发 barge-in 和更多失败。

**怎么完成**

- TTS 失败：重试 1 次；仍失败则用**本地保底音**（预生成一句"我这边出了点问题，你再说一遍？"的 PCM，或用系统 TTS/短提示音）播出来。
- ASR 空结果：前端给一声轻提示音 + 状态灯；不要只改文字。
- LLM 超时（建议 20 s）：发一条口语化降级话术。
- 统一加一条 `{"type":"status","state":"tts-failed"}` 之类的事件，前端有对应 UI。

---

### P1-6 无限流 / 无背压：多语句 + 多会话会顶爆 8 GB 显存

**证据**：三级队列全是无界 `asyncio.Queue()`；`create_app()` 只创建**一个** `GPTSovitsTTS` 实例并被所有 WebSocket 会话共享；每个会话各有自己的 TTS worker → 多个会话可**并发**打同一个 9880。

**影响**：单用户快速连说、或局域网两人同时用（以及未来加第二个客户端），并发 TTS → 8 GB 显存 OOM 或排队雪崩；前端播放队列也没有上限。

**怎么完成**：加一个**全局 `asyncio.Semaphore(1)`** 包住 TTS 调用（跨会话串行，和 `pipeline` 内"单协程"的假设一致）；队列设 `maxsize`（如 text 8 / audio 16），满了就丢最旧或直接返回"慢一点"；前端 `sources.length` 超过 N 时丢弃新包。

---

## 5. P2 · 产品级能力缺口

| #  | 能力               | 现状                                      | 影响                                    | 怎么补                                                                                 |
| -- | ---------------- | --------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------- |
| 1  | 连续聆听（免按键）        | 需要点"开始通话"，一次会话内可连续                      | 基本够用，但刷新即断                            | 加会话保活 + 自动重连                                                                        |
| 2  | 唤醒词              | 无                                       | 无法做常驻助手                               | 后续可接 openWakeWord / Porcupine                                                       |
| 3  | 文本输入通道           | **无**（WS 只认 `{"type":"stop"}`）          | 无麦克风/无密钥时无法调试对话质量，只能写脚本               | 后端加 `{"type":"text","text":...}` → 直连 `submit_user_text`；前端加输入框。**成本极低、收益极大，建议最先做** |
| 4  | 字幕按轮合并           | 前端每句一个 `<div>`                          | 一句回复被拆成 5 行，阅读体验差                     | 按 `turn_id` 合并到同一个气泡，流式追加                                                           |
| 5  | 断线重连 / 心跳        | 无（`ws.onclose` 只打日志）                    | 网络抖动后麦克风还开着但没输出，用户只能刷新                | 心跳 ping/pong + 指数退避重连 + 重连后 `reset` 会话                                              |
| 6  | 延迟面板 / 指标落盘      | 只 `print` 到控制台                          | 无法回答"到底慢在哪、P50 多少"                    | `/metrics` 汇总 + 每轮 JSONL 落盘（turn_id、各段耗时、文本长度）                                      |
| 7  | 打断反馈             | 仅状态变化                                   | 用户不确定"打没打断成功"                         | 打断瞬间播一声短提示音（前端 WebAudio 合成即可，零成本）                                                   |
| 8  | 音色/语速切换          | 只能改 `.env` 重启                           | 无法在 UI 里试音色                           | `/api/voices` 列出参考音频，运行时改 `GPT_SOVITS_REF_AUDIO`；配合 `set_sovits_weights` 接口         |
| 9  | 前端采集方案           | `ScriptProcessorNode`（已废弃）+ **线性插值重采样** | 48k→16k 无抗混叠滤波，VAD/ASR 输入质量下降；iOS 上不稳 | 迁到 `AudioWorklet` + 带低通的抽取；或用 `OfflineAudioContext` 重采样                             |
| 10 | 鉴权 / HTTPS / 多用户 | 无；默认只绑 127.0.0.1                        | 只能本机；一旦开局域网就是裸奔                       | 局域网部署前加 token 校验（`?token=`）+ 反代 TLS；`getUserMedia` 需要 HTTPS                         |

---

## 6. P3 · 工程化与交付缺口

| # | 缺口                           | 证据                                                            | 建议                                                                                  |
| - | ---------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1 | **没有 git 仓库 / `.gitignore`** | `D:\mote的声音\.git` 不存在                                         | `git init`；`.gitignore` 必须忽略 `.env`、`models/` 下两个 1.83 MB 测试 wav、`__pycache__`      |
| 2 | 无 CI                         | 无 `.github/`                                                  | GitHub Actions 跑 `unittest`（38 个测试 10 秒，成本极低，价值极高）                                  |
| 3 | 无 lint / 格式化 / 类型检查          | 无 `pyproject.toml`、ruff/mypy 配置                               | `ruff check` + `ruff format` + `mypy --strict`（已有大量类型注解，迁移成本低）                      |
| 4 | 无覆盖率度量                       | —                                                             | `coverage run -m unittest`；当前 server/pipeline 的错误分支基本没覆盖                            |
| 5 | 无日志系统                        | 全项目只用 `print(..., flush=True)`；`config.log_level` **读了但从未使用** | 换 `logging` + `RotatingFileHandler`；按 `LOG_LEVEL` 生效                                |
| 6 | 无 Docker/部署脚本                | 只有 `start.bat/sh`（硬编码 8000，忽略 `SERVER_PORT`）                  | 加 `Dockerfile`（CPU 版跑服务）+ `docker-compose`（含 GPT-SoVITS，可选）                         |
| 7 | 配置项死值多                       | 见 §7 附录                                                       | 要么接上，要么从 `.env.example` 删掉，否则运维会误以为改了就生效                                            |
| 8 | 隐私与合规                        | 音频整段上传腾讯云 ASR，文本上传 DeepSeek                                   | README 明确写"语音会离开本机"；提供纯本地 ASR 选项（faster-whisper / FunASR，GPT-SoVITS 仓库已带 FunASR 依赖） |

---

## 7. 附录 A · 死配置与工具瑕疵清单

**读了但没有任何代码使用的配置**（改了不起作用）：

| 配置                                                         | 位置                  | 实际情况                                                                                     |
| ---------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| `TTS_PROVIDER` / `TTS_VOICE` / `TTS_RATE` / `TTS_VOLUME`   | `config.py:198-203` | `server.py` **永远** `GPTSovitsTTS()`；且默认值还是 `"edge"`，与 `.env.example` 的 `gpt_sovits` 自相矛盾 |
| `VAD_PROVIDER`                                             | `config.py:221`     | 永远 Silero                                                                                |
| `ASR_DEVICE` / `ASR_LANGUAGE`                              | `config.py:232-233` | 云端方案用不到                                                                                  |
| `AUDIO_FRAME_MS` / `AUDIO_CHANNELS` / `AUDIO_SAMPLE_WIDTH` | `config.py:65-67`   | 帧长写死 512（`vad/silero.py:21`）                                                             |
| `SERVER_HOST` / `SERVER_PORT`                              | `config.py:72-73`   | `start.bat/sh` 硬编码 8000                                                                  |
| `LOG_LEVEL`                                                | `config.py:167,242` | 无 `logging`，纯 `print`                                                                    |
| `RVC_ENABLED` / `RVC_API_URL` / `RVC_VOICE`                | `config.py:124-127` | **RVC 模块完全不存在**（已确认：全项目无 rvc 实现代码）                                                       |

**工具瑕疵**

1. `tools/check_env.py:50-51` 两行标签写成 `VAD 参考音频 / VAD 参考文本`，实际检查的是 `GPT_SOVITS_REF_AUDIO / PROMPT_TEXT` → 误导排查。
2. `tools/check_env.py` 只查 key 是否存在，**不查 GPT-SoVITS 依赖是否装、配置 key 是否被识别**（本次三个 P0 它一个都没报出来）。
3. `tools/download_fast.py` 成功后本应 `rmtree(parts_dir)`，但当前磁盘上残留 **`.parts_s2Gv5turbo.pth`（730.9 MB）** 和 HF `.lock` 文件 → 白白多占 731 MB，且下次运行会误判续传状态。清理：`Remove-Item "D:\GPT-SoVITS\GPT_SoVITS\pretrained_models\gsv-v5-pretrained\.parts_s2Gv5turbo.pth" -Recurse -Force`。
4. `server._warmup()` 里 `deps["vad_factory"]()` 会**新建一个 VAD 实例**（加载一次 ONNX）然后丢弃；每个 WebSocket 连接又会再建一个。40 ms 级别，不致命，但预热应复用同一实例。
5. `tools/setup_gpt_sovits.py` 不检查 Python 环境依赖（P0-1），所以会给出"仓库 OK、模型 OK"的假安心。

---

## 8. 延迟预算（估算，**待实测**）

当前是严格串行链路，首响 = 各段之和：

| 阶段           | 当前参数下的典型值                                                             | 可压缩手段                                                                                                                                  |
| ------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| VAD 断句       | **400 ms**（`VAD_MIN_SILENCE_MS`）                                      | 降到 250–300 ms（换句错误率上升，需实测权衡）                                                                                                           |
| 云端 ASR       | 300–600 ms（腾讯云，含 RTT + 签名 + 上传）                                       | 换流式 ASR（边说边出字）可省掉整段等待                                                                                                                  |
| LLM 首 token  | 300–800 ms（DeepSeek）                                                  | 缩短 system prompt；首句极短；开 KV cache                                                                                                       |
| 切句等到首句可播     | 200–500 ms（攒够 8 字 + 标点）                                               | `SPLIT_FIRST_MIN_CHARS` 降到 5–6                                                                                                         |
| **TTS 首句合成** | **最大变量**：README 引用的 v5turbo RTF 0.74–0.82 意味着 **2 s 语音要合成 1.5–1.6 s** | ①首句更短（4–6 字）②`gpt_streaming: true` + `streaming_mode: 3` + `media_type: raw`，音频边生成边回流 ③备选 v2ProPlus（README 声称 RTF 0.014，但 24 kHz、音色稍弱） |
| 网络回传 + 浏览器起播 | 50–150 ms                                                             | 音频块再切小；预建 AudioContext                                                                                                                 |

**结论**：按上表相加，首响很可能落在 **2.5–3.5 s**，对"实时对话"体感偏慢，且**瓶颈在 TTS 而不是网络**。  
所以路线图里"**先实测每段耗时、再决定压哪一段**"必须排在优化之前——现在 README 里的 4 ms 首响是 Mock 数字，不能作为依据。

---

## 9. 完成路线图（按依赖排序，可直接执行）

### 阶段 0 · 让 9880 真正出声（0.5–1 天，取决于网速）

1. 建 GPT-SoVITS 独立环境（P0-1：优先路径 A 的 conda 3.10 环境，其次路径 B 的 3.11 venv）
2. `python tools\download_fast.py --turbo-only` 补齐 HuBERT + RoBERTa（P0-2）
3. 修 `make_v5_config.py` 顶层 key 并重新生成（P0-3）
4. 启动（用阶段 0 建好的那个环境里的 python）：`cd D:\GPT-SoVITS` 后  
   `python api_v2.py -a 127.0.0.1 -p 9880 -c configs/tts_infer_v5turbo.yaml`
5. **DoD**：启动日志 `version: v5turbo` / `device: cuda`；`curl` 一次 `/tts` 返回可播放 wav；`python tools\test_tts.py --real` 成功

### 阶段 1 · 打通真实链路（0.5–1 小时，只缺你的凭据）

1. `Copy-Item .env.example .env`，填 6 项（P0-4）
2. 录参考音频 3–10 s、写逐字文本
3. `python tools\check_env.py` → 全部 OK
4. `python tools\test_asr_real.py`、`python tools\test_llm_stream.py --real`、`python tools\test_tts.py --real`
5. 开 `http://127.0.0.1:8000` 真人对话，**记录真实首响**
6. **DoD**：说一句话 → 听到 mote 的声音回答；控制台 6 个打点齐全

### 阶段 2 · 修正确性 bug（0.5 天）

1. P1-1 播放时间窗累加（1 行）+ 补测试
2. P1-2 turn_id 强制递增（2 行）+ 补测试
3. P1-4 最长语音上限（VAD + server 双保险）
4. P1-5 失败降级（TTS 保底音 + 状态事件）
5. P1-6 TTS 全局信号量 + 队列上限
6. **DoD**：38+ 测试全绿；真人测试"连续三轮快速插话"无串音、无静音黑洞

### 阶段 3 · 压延迟（1–2 天，**数据驱动**）

1. 给每轮打点加"音频时长 / 文本长度"，算出真实 RTF
2. 依次调：`SPLIT_FIRST_MIN_CHARS` → `VAD_MIN_SILENCE_MS` → 开 `gpt_streaming` → 试 v2ProPlus 对比
3. 每次只改一个变量，记录 P50/P90
4. **DoD**：首响 P50 ≤ 1.5 s（若 TTS 是瓶颈且压不下去，就明确写下"受模型限制"的结论，而不是继续盲调）

### 阶段 4 · 可用性与工程化（2–3 天）

1. 多轮记忆（P1-3）
2. 文本输入通道（P2-3，成本最低）
3. 字幕合并 + 重连 + 打断提示音 + 延迟面板（P2-4/5/6/7）
4. git + `.gitignore` + CI + ruff（P3-1/2/3）
5. 日志系统 + dead config 清理（P3-5/7）
6. **DoD**：新人照 README 从零到出声 ≤ 30 分钟；`ruff`/`mypy` 干净；CI 绿

---

## 10. 验收总清单（可勾选）

**必须（不做就不算"完成"）**

- [ ] 9880 启动日志显示 `version: v5turbo` + `device: cuda`
- [ ] `setup_gpt_sovits.py` 全 `[OK]`（HuBERT / RoBERTa / s1v3 / s2Gv5turbo / vocoder）
- [ ] `.env` 5 个键齐全，`check_env.py` 无阻塞
- [ ] 真人说一句 → 听到 mote 音色回答
- [ ] 播放中插话 → 立刻停播并切到新问题（不是等 1 秒）
- [ ] 快速连说两轮 → 无上一轮残留句
- [ ] 讲 90 秒长句 → 不报错、能分段识别
- [ ] `requirements.txt` 在干净 venv 装得上

**应该**

- [ ] 多轮记忆（"我刚才说了什么"能答对）
- [ ] TTS 挂掉时用户能听到提示音而不是静音
- [ ] 首响 P50 ≤ 1.5 s（或写清受模型限制的实测结论）
- [ ] 断网重连后不用刷新页面

**加分**

- [ ] 文本输入调试通道
- [ ] 延迟面板 / JSONL 指标
- [ ] CI + ruff + mypy
- [ ] Docker 一键起

---


## 11. 我没有验证的部分（诚实边界）

1. **真实 DeepSeek / 腾讯云**：无密钥，仅用 MockTransport 验证了协议结构与签名格式。
2. **GPT-SoVITS 真实合成与音色相似度**：服务无法启动（P0-1/2/3），一切音质结论均来自项目 README 的调研数字，**不是本机实测**。
3. **显存峰值与 RTF**：未跑模型；8 GB 显存下 v5turbo + `is_half` 是否稳，需阶段 0 实测。
4. **浏览器端真实时延/回声**：无自动化 GUI，`echoCancellation` 效果与 ScriptProcessor 在目标浏览器上的行为未实测。
5. **RTF 0.74 这类数字**：来自之前的网络调研与 README，来源可靠性未二次核验，**优化决策必须以阶段 3 的实测为准**。

---

## 12. 建议的下一步（今天就能做的三件事）

1. **修 P0-3**（配置 key）+ **建独立环境** + **下两个权重** → 这是唯一一条能让 9880 出声的路径，其他优化都排在它后面。
2. **建 `.env` 填 5 个必填键** → 真实链路 10 分钟可通。
3. **应用 P1-1/P1-2 的两个小补丁**（合计 3 行）→ 消掉最影响体感的串音与打断失灵。

其中 P0-3、P1-1、P1-2 都是**一行级、已验证、可立即应用**的修复；如果你要，我可以直接改代码并同步补上对应的回归测试（当前 38 个测试的基线已确认全绿，改动风险可控）。

