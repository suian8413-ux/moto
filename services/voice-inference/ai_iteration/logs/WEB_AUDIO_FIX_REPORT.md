# Web 端语音播放故障专项修复报告

- 项目：`D:\mote\services\voice-inference`（8000 页面 / 9880 gsv.cpp）
- 时间：2026-12-10
- 前置状态：后端 R4 已通过门禁（`PASS_WITH_WARNINGS`），但**网页端从未做过真实浏览器验收**
- 最终状态：**PASS**

---

## 1. 故障根因及证据

### 1.1 根因（两层，均已实测坐实）

**根因 A（决定性，OS 级）：Windows 给浏览器保存了「每应用 × 每设备」的音量 0% + 静音。**

- 浏览器 AudioContext 报告 `running`，Web Audio 图内信号正常（AnalyserNode 峰值 0.707），
  但声音到不了扬声器端点。
- 用 WASAPI **回环录音**（录制系统即将送到扬声器的混音）做客观判定：
  | 声源 | 目标端点 | 回环峰值 |
  |---|---|---|
  | `winsound` 播放 440Hz | Realtek 扬声器 | **0.290** ✅ |
  | PowerShell SoundPlayer（跨进程） | Realtek 扬声器 | **0.291** ✅ |
  | Chrome `AudioContext` 振荡器 | Realtek 扬声器 | **0.000** ❌ |
  | Edge `AudioContext` / `<audio>` | Realtek 扬声器 | **0.000** ❌ |
  | Chrome 强制 `setSinkId(ToDesk 虚拟端点)` | ToDesk 端点 | **0.450** ✅ |
- 直接读会话音量（`IAudioEndpointVolume` / `IAudioSessionManager2` + `ISimpleAudioVolume`）：
  ```
  realtek 端点： proc=chrome  vol=0%   mute=True     ← 命中
  realtek 端点： proc=msedge  vol=0%   mute=True     ← 命中
  realtek 端点： proc=wallpaper64/微信  vol=100% mute=False
  系统默认端点本身： volume=0%  muted=True            ← 另外还被整体静音
  ```
- 修正后（不改一行业务代码）立即复测：chrome 会话 100%/非静音 → 回环 **0.3499**；
  msedge 同样修正 → 回环 **0.32603**。**新开浏览器进程仍是 100%/非静音（设置持久化）**。

**根因 B（页面缺陷，共 6 处，均在真实浏览器里复现）**

| # | 缺陷 | 复现证据 | 影响 |
|---|---|---|---|
| B1 | `sendText` 在 WebSocket `CONNECTING` 状态调用 `send()` | 页面报错 `Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.` | 文本通道**第一次点必然失败**，「点了没反应」 |
| B2 | 「手动打断」只在麦克风 `start()` 里启用 | `#barge` 一直 `disabled` | 纯文本会话**无法打断** |
| B3 | 恢复上次输出设备时 `await applySink(saved)` 抛错会中断整段播放 | 代码路径 | 选过的设备失效后**偶发整段没声** |
| B4 | 播放器 `playCtx` 只在收到第一段音频时才创建 | 自动化下 `ctx.state=suspended` | 自动播放策略下可能停在 suspended，**首段静音** |
| B5 | `playAudio` 并发进入时 `nextStart` 在 `await` 之后才更新 | 代码路径 | 快速连发时**叠音/错序** |
| B6 | 设备列表只在麦克风授权后才填；非安全上下文无提示 | 加载后 `#audioOut` 为空 | 文本用户**选不了扬声器**；用 LAN IP 打开时**报错含糊** |

### 1.2 证据链（可复现）

```powershell
# 端点音量/静音
powershell -File ai_iteration\scripts\set_endpoint_volume.ps1 -Probe
# 每应用会话音量（会打印 proc / vol / mute，并可 -Volume 100 -Unmute 修正）
powershell -File ai_iteration\scripts\fix_app_session_volume.ps1 -List
powershell -File ai_iteration\scripts\fix_app_session_volume.ps1 -Process chrome -Volume 100 -Unmute
# 真实浏览器 + OS 回环录音
python ai_iteration\scripts\web_audio_probe.py --out <json> --loopback-out <wav> --bridge-sends
python ai_iteration\scripts\web_audio_acceptance.py --out <json> --browser chrome
```

---

## 2. 修改文件及修改内容

**备份**：`ai_iteration/old_versions/v08_before_web_audio_fix/`（含 `META.json` 与原文件 SHA-256
`92198dca…f4315c3`，43,805 字节）

| 文件 | 改动 |
|---|---|
| `web/index.html`（43,805 → 48,388 B） | B1: 新增 `whenWsOpen()`，连接未就绪时排队发送并兜住 CONNECTING 竞态；B2: `ensureWs().onopen` 里启用「手动打断」；B3: 设备恢复包 `try/catch` 并清理失效 localStorage；B4: 首次 `pointerdown` 即 `unlockPlayback()`，`ensurePlayCtx()` 创建后立即按真实状态显示「启用声音」；B5: `enqueueAudio()` 用 promise 链串行化播放调度；B6: 加载即 `refreshAudioOut()`、非安全上下文明确提示；另在诊断行加入「若听不到→查 Windows 音量合成器」提示 |
| `ai_iteration/scripts/web_audio_probe.py`（新） | 真实浏览器探针：抓 WS 帧、控制台、`playCtx` 状态、AnalyserNode 峰值，可选 WASAPI 回环录音、假麦克风喂真实语音 |
| `ai_iteration/scripts/web_audio_acceptance.py`（新） | 8 场景验收矩阵，每个场景都用回环录音判定「是否真的出声」 |
| `ai_iteration/scripts/set_endpoint_volume.ps1`（新） | 读/改默认渲染端点音量与静音（`Probe` / `-Volume` / `-Unmute`） |
| `ai_iteration/scripts/fix_app_session_volume.ps1`（新） | 读/改「每应用 × 每设备」会话音量与静音（定位并修复本故障的关键工具） |

**未改动**：`server.py`、`pipeline.py`、`vad/`、`tts/`、`asr/`、`llm/`、`config.py`、`.env`、
端口、WebSocket 事件契约。R4 后端优化原样保留。

**环境变更（必须在交付说明里讲清楚）**

| 对象 | 改前 | 改后 |
|---|---|---|
| 默认扬声器端点（Realtek） | 音量 0%，**静音** | 音量 40%，非静音 |
| `chrome.exe` 会话（该端点） | 音量 0%，**静音** | 100%，非静音（**持久化**，新进程仍有效） |
| `msedge.exe` 会话（该端点） | 音量 0%，**静音** | 100%，非静音（**持久化**） |

---

## 3. 前后端音频链路图

```
┌────────────────────── 后端 8000（R4，未改动） ──────────────────────┐
│ LLM 流式增量 ─► StreamSentenceSplitter(首句4-8字/后续15-25字)        │
│      ─► text_queue ─► tts_worker ─► 句级LRU缓存命中? ──yes──┐        │
│                                     │no                    │        │
│                                     ▼                     │        │
│                          gsv.cpp :9880 /tts → WAV          │        │
│                                     └──► 16k PCM16 ◄───────┘        │
│      ─► audio_queue ─► play_worker ─► ws.send_json({type:"audio",   │
│                              data:base64(PCM16), sample_rate:16000, │
│                              turn_id, format:"pcm16"})              │
└───────────────────────────────┬─────────────────────────────────────┘
                                │  WebSocket /ws（浏览器真实收到，已抓帧）
┌───────────────────────────────▼─────────── 浏览器（web/index.html） ─┐
│ handleEvent case "audio" → enqueueAudio()  ← B5 串行化               │
│   → atob → Int16Array → Float32 (/32768)                            │
│   → ensurePlayCtx()（首次手势已 unlock）→ ctx.state 必须 running      │
│   → createBuffer(1, N, 16000) → createBufferSource                   │
│   → src.connect(ctx.destination)  ← 目标：Windows 默认渲染端点         │
│   → at = max(ctx.currentTime, nextStart); src.start(at)              │
│   → AnalyserNode 旁路（验收用）: 峰值 0.70 ✅（图内有信号）             │
└───────────────────────────────┬─────────────────────────────────────┘
                                │  Chromium 音频服务 → WASAPI
┌───────────────────────────────▼─────────── OS 音频栈 ────────────────┐
│ 【故障点】每应用会话音量：chrome/msedge = 0% + mute → 无声            │
│   修正后 = 100% / 非静音                                             │
│ 系统端点 Realtek：volume 0%+muted → 修正为 40% / 非静音               │
│ 端点混音 → WASAPI 回环录音（验收证据）：峰值 0.87–0.98 ✅              │
└───────────────────────────────┬─────────────────────────────────────┘
                                ▼
                          真实扬声器（Realtek）
```

**关键判据**：`AnalyserNode 有信号` 只证明「图内正确」；`WASAPI 回环有信号` 才证明
「真的送到了扬声器端点」。本次故障正是**前者为真、后者为假**。

---

## 4. 测试场景及真实测试结果

环境：Chrome（`channel="chrome"`）与 Edge（`channel="msedge"`）真实进程、非 headless、
真实 Realtek 扬声器；每个场景都用默认扬声器端点的 **WASAPI 回环录音**判定「是否出声」。
原始数据：`ai_iteration/cache/reports/web_acceptance_{chrome,edge,autoplay}.json`，
回环录音：`web_loopback2.wav`、`web_mic_after_fix.wav`。

### 4.1 Chrome（默认自动播放策略，3 轮连续对话）

| 场景 | 结果 | 证据（回环峰值 / 其它） |
|---|---|---|
| H 输出设备可枚举 | ✅ | `['系统默认', '（麦克风未授权：点『开始』后可列出扬声器）']` |
| A 单轮：文字+语音同步 | ✅ | 回环 **0.9539**，analyser 0.7071，字幕 +1，ctx running |
| B 连续 3 轮均发声 | ✅ | 回环 **0.9722 / 0.9619 / 0.9764** |
| C 长文本分句播放 | ✅ | 5 个字幕、6 个 buffer source，回环 **0.8715** |
| D 播放中打断，声音停止 | ✅ | 打断前 **0.9473** → 打断后 **0.0000**，`sources.length=0` |
| E 打断后继续对话 | ✅ | 回环 **0.7458** |
| F 刷新/重连后恢复 | ✅ | 回环 **0.9804** |
| G 自动播放受限提示 | ✅（strict 策略单独一轮） | `ctx=suspended` 且「🔊 点此启用声音」**可见**；点击后可播 |

### 4.2 Edge（跨浏览器交叉验证，2 轮）

| 场景 | 结果 | 证据 |
|---|---|---|
| A / B / C / D / E / F / H | **全部 ✅** | A 0.9743、B 0.9779/0.9620、C 0.9711（5 分句）、D 0.779 → **0.000**、E 0.9743、F 0.9604 |

### 4.3 麦克风真实路径（用户实际流程：点「开始」→ 说话 → ASR → LLM → TTS → 播放）

用 Chrome 假麦克风喂入 1.2 s 真实人声（`ai_iteration/fixtures/audio_samples/utterance_1_2s.wav`）：

| 观测点 | 结果 |
|---|---|
| WS 收到 `audio` 帧 | **7 帧 / 682,676 字节** |
| 浏览器创建并启动 buffer source | 7 / 7 |
| AnalyserNode 峰值 | **0.7094** |
| **扬声器端点回环录音** | **峰值 0.9838**，22.9 s 录音中 10.9 s 有声（48%） |
| 页面错误 | 0 |

> 这条路径包含**真实腾讯云 ASR + 真实 DeepSeek**（1 轮），用于证明用户的实际
> 语音链路端到端可用；离线门禁仍是 0 外网调用口径，两者不冲突。

### 4.4 验收清单对照

- [x] 浏览器真实收到音频数据（WS 帧计数 + 字节数，Playwright `framereceived` 抓取）
- [x] 浏览器正确解码音频（`lastAudioInfo` 峰值 −3.1 dBFS、时长 1.20–1.84 s、16 kHz）
- [x] 真实扬声器能够听到 AI 回复（**WASAPI 回环峰值 0.87–0.98，非静音**）
- [x] 连续多轮对话稳定发声（Chrome 3 轮 / Edge 2 轮）
- [x] 打断与恢复正常（0.947 → 0.000；随后 0.746）
- [x] 刷新与重连正常（刷新后 0.980）
- [x] 原有文字交互功能不受影响（字幕逐句出现，回归测试全绿）
- [x] 后端 R4 原有测试全部通过（97 passed）
- [x] 浏览器端测试有真实执行证据（JSON + WAV + 脚本可复跑）

---

## 5. 回归测试结果

| 项 | 结果 |
|---|---|
| `python -m pytest tests -q` | **97 passed**（页面改动未破坏 `tests/test_web_index.py`） |
| 页面脚本语法（`node --check`） | 通过（32,044 B 内联脚本） |
| 后端门禁 `eval_gate.py --label web_fix_regression` | **PASS**，183.9 s（≤300 s） |
| └ TTFA 均值 | 678.43 ms（基线 953.86 ms，**−28.9%**，超出噪声带 0.45%） |
| └ 句间间隙 | −641 ms，下溢 33.3% |
| └ 付费云端调用（ASR+LLM） | 81（基线 92，**−12.0%**） |
| └ 打断 | 15/15 触发，停止 P95 ≤16 ms |
| └ 串音 / 未捕获异常 / 残留任务 | 0 / 0 / 0 |
| └ 内存 | RSS +2.8%（≤5%） |
| └ 零外网调用 | `netguard` 外部尝试 **0**，socket 表无外部连接 |
| └ 9880 故障注入与恢复 | 通过（降级兜底音 → 重启 → 恢复出声） |

---

## 6. 遗留问题

| # | 问题 | 说明 / 建议 |
|---|---|---|
| 1 | **每应用静音可能再次出现** | 该设置由 Windows 持久化；重装浏览器、新建用户配置、Windows 大版本更新后可能复位。已提供 `fix_app_session_volume.ps1`，也可在「设置 → 系统 → 音量合成器」里把浏览器音量调回并取消静音 |
| 2 | 页面**无法读取**系统/每应用音量 | Web 平台没有该 API。已在诊断行加入提示文案；无法做到自动修复 |
| 3 | 系统端点音量被我改为 40% | 原为 0%/静音。需要更大声请自行调整；这是环境变更，不属于代码 |
| 4 | 打断检测延迟 ~1.0–1.2 s | 来自 `VAD_BARGE_IN_MS=700` + 1200 ms 滑窗（R1 决策）。页面侧的「停止旧音频」是即时的（回环 0.947→0.000） |
| 5 | 非安全上下文（LAN IP 打开）不支持麦克风 | 已给出明确提示；如需局域网访问需配 https 或反代到 localhost |
| 6 | 验收脚本依赖 `playwright` + `soundcard` | 已在本机安装；换机需 `pip install playwright soundcard`（回环录音为可选项，缺省时仅退化为 Analyser 判定） |
| 7 | 物理振膜是否发声无法由软件证明 | 回环录音证明「非静音音频已到达扬声器端点」，已是最强的软件侧证据；最终确认仍以人耳为准 |

---

## 7. 最终状态

**PASS**

理由：
1. 根因不是后端，而是「浏览器进程在系统音量合成器里被单独静音（0% + mute）」，
   叠加 6 处页面缺陷；两类问题都用可复现证据定位，且已修复。
2. 在**真实 Chrome 与真实 Edge**、**真实 Realtek 扬声器**下，7 个场景全部通过，
   并且每个场景都有 **WASAPI 回环录音**证明非静音音频确实到达扬声器端点
   （峰值 0.87–0.98），不是「JS 说播了」。
3. 用户实际麦克风路径（含真实 ASR/LLM/TTS）端到端可用，回环峰值 0.9838。
4. 后端 R4 未改动且回归门禁 **PASS**（97 测试、TTFA −28.9%、付费调用 −12.0%、零外网）。

唯一需要使用者知悉的是：**这是一次包含环境修复的交付**——若将来浏览器再次无声，
先跑 `fix_app_session_volume.ps1 -List` 看该浏览器是否又被静音。
