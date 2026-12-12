# services/voice-inference

Mote 之外的独立 Python 语音推理与语音链路 PoC。落地依据：`docs/DEVELOPMENT.md` §2
「GPT-SoVITS 的 Python 语音进程是**外部推理，不进入应用业务内核**」、§3 仓库结构、§6.3
语音最小方案。

## 边界（先读这一段）

- 本服务**只**负责两件事：① 调本地 TTS 引擎合成语音（WAV → 16 kHz PCM）；引擎已从
  GPT-SoVITS `api_v2.py`（torch）换成 **gsv.cpp**（C++/ggml+Vulkan），HTTP 字段兼容，
  见下方「用大肥鱼音色启动 9880」一节；
  ② 保留一条可运行的 VAD→ASR→LLM→分句→TTS→播放 的参考雏形，用来实测延迟、打断与音频连续性。
- 它**不**持有 Mote 的 Workspace / Resource / Task / Conversation 身份，不写 Mote 数据库，
  不知道 `runId/workspaceId/turnId` 的业务语义。
- 产品内的语音 TS 侧（`apps/server` 的 `TtsProvider`、`apps/web` 的音频队列与 Mote 小球）
  按 `DEVELOPMENT.md` §6.2/§6.3 另行实现；本目录的 `web/` + `server.py` 是**独立 Demo**，
  不是产品界面，不要把它当第二套语音架构接进 `apps/`。

## 与 Mote 权威文档的偏差（已知且需在实测后收敛）

| 项 | Mote 决策（`DEVELOPMENT.md`） | 本服务现状 | 处理方式 |
|---|---|---|---|
| ASR | 火山引擎**豆包**流式识别（§2 表格） | 腾讯云一句话识别 `asr/cloud.py` | 仅作 PoC 调试；产品 ASR 需在 `apps/server` 重新实现 |
| TTS 模型 | GPT-SoVITS **V2Pro**（V2Pro/V2ProPlus） | **v5turbo**（2026-10 底模，48 kHz），LoRA 合并后导出为 GGUF | 两套配置并存；音色/首包延迟须在目标机器实测后再定 |
| 分句 | 服务端按自然语义分句（§6.3） | `llm/splitter.py` 分级切句器 | 纯逻辑，可移植到 TS 侧复用 |
| 播放/打断 | 浏览器有序队列 + `generationId` 作废旧音频 | `web/index.html` 队列 + `stop` | 机制可直接移植；页面本身不移植 |

偏差不是"已通过"：以上任一项都未在 Mote 产品路径里完成集成验收。

## 目录

```text
services/voice-inference/
  config.py              # 本服务自己的配置（.env / 环境变量），与 Mote .env 互不影响
  tts/gpt_sovits.py      # TTS 客户端：按句 POST /tts，WAV→16k mono PCM（api_v2.py 与 gsv.cpp 通用）
  vad/silero.py          # Silero VAD ONNX：1536 样本窗口 + 512 步长，端点断句与 barge-in
  asr/cloud.py           # 腾讯云一句话识别（TC3 签名）+ 自定义 HTTP 端点
  llm/client.py          # DeepSeek 流式客户端（OpenAI 兼容 SSE）
  llm/splitter.py        # 分级流式切句器
  pipeline.py            # turn_id 打断、三级队列、单协程 TTS、延迟打点
  server.py              # 独立 PoC：FastAPI + WebSocket + 静态页
  web/index.html         # 独立 PoC 页面
  models/                # silero_vad.onnx（2.1 MB）+ 两段真实人声测试 wav + ref_audio/（上传的参考音频）
                         # + gsv/（GGUF 权重）、g2pw/、bert_tokenizer/（文本前端）——后三者不入库
  engines/gsv/           # gsv_server.exe + ggml DLL（Vulkan 后端，不入库）
  third_party/gsv_cpp/   # 上游 C++ 源码：tools/text_sidecar.py + frontend/ + tools/export_gguf/（不入库）
  logs/                  # 引擎与 sidecar 日志（不入库）
  tests/                 # 66 个离线测试（Mock 注入，不需要密钥）
  tools/                 # 自检、下载、VAD 调参、真实服务测试、gsv 接入验收
  env_io.py              # 配置面板专用 .env 读写与脱敏
  docs/WORKLOG-2026-12-08.md
```

## 运行

```powershell
# 1. TTS 引擎（一条命令起 sidecar + 引擎；推荐直接双击这个文件）
D:\mote\services\voice-inference\tools\start_gsv.cmd

# 2. 本服务（可用系统 Python 3.11）
cd D:\mote\services\voice-inference
Copy-Item .env.example .env      # 填 LLM_API_KEY / ASR_SECRET_ID / ASR_SECRET_KEY / GPT_SOVITS_REF_AUDIO / GPT_SOVITS_PROMPT_TEXT
python tools\check_env.py
Get-Content start.bat            # 或直接 python -m uvicorn server:app --host 127.0.0.1 --port 8000
```

端口：本服务 PoC 用 `8000`，Mote 自身用 `8787`（API）/`5173`（web）/`5174`（inspector），当前不冲突。
TTS 引擎占 `9880`（HTTP）+ `9882`（文本前端 sidecar，仅本机回环）。

## 验证

```powershell
python -m pytest tests -q                     # 66 个测试，全部 Mock，约 12 s
python tools\check_env.py                     # 密钥/模型/服务/参数逐项检查（密钥脱敏）
python tools\verify_gsv_integration.py        # TTS 直连：配置是否生效 + 单句延迟 + 音频质量
python tools\verify_e2e_ws.py                 # 端到端：WebSocket → LLM → 分句 → TTS → 首个音频帧
python tools\tune_vad.py                      # 真实人声扫描 VAD 阈值
```

## 网页配置面板（免手编 .env）

打开 `http://127.0.0.1:8000` → 右上角「⚙️ 系统配置」：

- 🧠 大脑：DeepSeek API Key + 一键测试连通性
- 👂 耳朵：腾讯云 SecretId/SecretKey + 一键测试鉴权
- 👄 嘴巴：TTS 引擎 9880 在线指示灯 + 参考音频拖拽上传（网页试听）+ 逐字台词 + 试听合成

「保存并生效」写入 `.env`（保留注释与未修改项）并热重载配置与客户端，无需重启服务。
密钥在页面只显示掩码（前4后4）；对应接口：`GET/POST /api/config`、
`POST /api/upload-ref-audio`、`GET /api/ref-audio`、`POST /api/test-connection`。

## 已实现的关键机制（2026-12-08 审计修复后）

- turn_id 每轮强制递增，跨轮不串音；打断只清理现场
- 播放时间窗按排队累加，barge-in 窗口正确
- 多轮记忆（`HISTORY_TURNS`，默认 6 轮）；`{"type":"reset"}` 清空；被打断的轮次不记
- 连续语音超 30s 强制切段（VAD + server 双保险），适配云端 ASR ≤60s 限制
- TTS 失败重试 1 次 → `status=tts-failed` + 保底提示音，不再静默
- 全局 TTS 信号量跨会话串行；text/audio 队列有界，满时丢最旧
- 文本输入调试通道：`{"type":"text","text":...}` 或页面输入框，无需麦克风
- `{"type":"close"}` 应用层优雅退出（测试与受控关闭用）

## 自主迭代（2026-12-10）后的新增机制

完整过程、门禁口径与实测数据见 `ai_iteration/logs/ITERATION_LOG.md` 与 `FINAL_REPORT.md`。
反向兼容：以下开关都有默认值，老 `.env` 不配置即可运行。

- **打断改成滑窗累计**（`VAD_BARGE_WINDOW_MS=1200`）：旧实现要求连续 700ms 语音，
  而 60s 真实录音里最长连续语音段只有 576ms，自然说话**永远打不断**。
- **VAD 能量门限**（`VAD_MIN_RMS_DBFS=-42`）：整段 RMS 低于门限（识别不了的轻声）
  在本地丢弃，不送云端 ASR；丢弃原因打日志。
- **高频短指令本地直出**（`intent/`）：停止/暂停/继续/重复一遍等整句精确命中白名单时
  跳过 LLM，仍走正常切句/TTS/播放，`turn_id` 与打断语义不变。
- **动态句长**：首句 4–8 字（压 TTFA），后续 15–25 字（保语调连贯）。
- **文本清洗**（`tts/text_normalize.py`）：去 Markdown/装饰符号/emoji，压缩重复标点，
  独立整数转中文读法（紧邻 `16k`/`v2`/`0.95` 的数字保持原样）。
- **句级 TTS LRU 缓存**（`tts/phrase_cache.py`，落在 `ai_iteration/cache/tts_phrases/`）：
  键含音色/语速/引擎地址，换音色必 miss；命中率可在 `GET /api/status` 的 `tts_cache` 查看。
- **会话资源回收修复**：只用文本通道的会话关闭时也会停掉 `tts-worker`/`play-worker`；
  连接已断开时 `pipeline.stop()` 先回收协程再尽力发 stop。
- **打断后不再误报**：被打断的轮次不会再下发 `tts-failed` 或提示音。

## 已知缺口

完整审计（5 个 P0、6 项 P1、复现脚本输出、分阶段路线图）见
[`docs/engineering/VOICE_STACK_AUDIT.md`](../../docs/engineering/VOICE_STACK_AUDIT.md)。
2026-12-08 晚已修复：P0-5 与全部 P1（1–6）、P2-3 文本输入通道（见 `docs/WORKLOG-2026-12-08.md`）。
2026-12-09 已完成：TTS 引擎换 gsv.cpp 并接入（首音 1.18 s），详见
`docs/engineering/TTS_LATENCY_RESEARCH.md` §5.3/§5.5。
剩余：并发与长稳压测、多用户下的 AR 批处理收益评估。

## 网页没声音时的排查顺序（2026-12-10 专项修复）

真实故障排查出来最常见的一条：**浏览器进程被 Windows 音量合成器单独静音**。
此时页面里波形在走、`AudioContext=running`、音频数据非零，但扬声器一声不响。

```powershell
# 1) 系统默认端点是否被静音/音量 0
powershell -File ai_iteration\scripts\set_endpoint_volume.ps1 -Probe
# 2) 浏览器（chrome/msedge）在该端点上的会话音量/静音
powershell -File ai_iteration\scripts\fix_app_session_volume.ps1 -List
# 3) 一键修回 100% / 非静音（Windows 会持久化）
powershell -File ai_iteration\scripts\fix_app_session_volume.ps1 -Process chrome -Volume 100 -Unmute
powershell -File ai_iteration\scripts\fix_app_session_volume.ps1 -Process msedge -Volume 100 -Unmute
```

页面诊断行（波形下方）会显示 `ctx=… · 输出=… · 末段峰值 …`，并提示去查音量合成器。
真实浏览器 + 真实扬声器的验收（含 WASAPI 回环录音证据）：

```powershell
python ai_iteration\scripts\web_audio_acceptance.py --out ai_iteration\cache\reports\web_acceptance_chrome.json --browser chrome
```

## 声音模型致谢与衍生说明（大肥鱼 · dfy）

本服务当前挂载的专属音色来自以下社区模型，按许可要求署名与声明：

> 声音模型：**yu1大肥鱼** by **@铭言sir**（https://space.bilibili.com/386992101），
> 依 **CC BY-NC-SA 4.0**（https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans）
> 仅用于非商业研究与演示。

- 来源仓库：`seed200/MYSIR_DFY_YU1`（魔搭 ModelScope），原始模型为 **RVC v2**（`yu01.pth` + `.index`）。
- 仓库内另含作者训练的 **GPT-SoVITS v5turbo 微调权重**：`yu_kaiyuan3-e15.ckpt`（GPT/T2S）与
  `yu_kaiyuan3_e5_s690_l32.pth`（SoVITS，LoRA rank=32，5epoch/690iteration）。本服务采用这条原生路径，
  未做二次训练。
- 原始权重与参考音频存放于 `models/dfy_origin/`，参考音频转码副本为 `models/distilled_dfy/ref_best.wav`
  （逐字文本：`目前模型已开源在魔搭社区，大家可以前往下载`）。以上目录均已在 `.gitignore` 中忽略。
- **衍生义务**：本音色及任何基于它的再生成/微调产物，均须继续以 **CC BY-NC-SA 4.0**（或兼容协议）
  授权，保留作者署名与本协议链接，**不得用于商业用途**。

## 用大肥鱼音色启动 9880（2026-12-09 起改用 gsv.cpp）

**推荐直接双击 `tools/start_gsv.cmd`**——它同时起两个进程（文本前端 sidecar + 引擎），
等 sidecar 就绪后把引擎留在前台窗口；关掉引擎窗口时脚本会一并清理 sidecar。

为什么换掉 `api_v2.py`：同一句话在 torch 栈上要 **101–135 s**，在 gsv.cpp 上只要
**0.46–0.68 s**（本机 RTX 5060 Laptop）。根因是 Win11 26H2 + sm_120 下 GPU 提交层的
非确定性停顿，与模型、算子、精度、显存、cuDNN 计划缓存均无关；完整诊断链与排除证据见
`docs/engineering/TTS_LATENCY_RESEARCH.md`。

`tools/start_gpt_sovits.cmd` 保留，仅用于对照或回滚到 torch 栈（`tts_infer_dfy.yaml`）。

面板另开一个窗口：`tools/start_panel.cmd`（或 `uvicorn server:app --host 127.0.0.1 --port 8000`）。

- 实测（gsv.cpp / Vulkan / 4 步）：单句 **0.46–0.72 s**，RTF 0.18–0.42；
  `POST /tts` 返回 48 kHz 单声道 WAV，客户端统一重采样为 16 kHz PCM16。
  端到端（LLM 首句 → 首个音频帧）**1.18 s**，首句切出 0.55 s。
  超时已从 300 s 下调为 **`GPT_SOVITS_TIMEOUT=60`**——旧值只会把「引擎挂了」变成「卡五分钟」。
- 流水线仍是**客户端分句**（`llm/splitter.py`，每 8–30 字切一句），每句同步请求一次。
  服务端 `stream:true` 在这里**没有收益**：会被二次切分；流式 WAV 把 RIFF/data 长度写成
  `0xFFFFFFFF`，`wave.open()` 直接失败；且流式请求绕开 AR 批处理调度器，总时长反而更长。
- 验收脚本：`tools/verify_gsv_integration.py`（客户端直连延迟）、
  `tools/verify_e2e_ws.py`（真实 WebSocket 链路首音延迟）。
- 试听样本：`models/distilled_dfy/test_synth.wav`（文本「你好，我是大肥鱼」）。

### 重新导出音色（换音色或换底模时）

GGUF 由 `s2Gv5turbo.pth` + LoRA 合并后导出，全链路在本机完成，不依赖 torch 推理：

1. 按 `load_sovits_new` 的规则读 LoRA：该 `.pth` **前 2 字节不是 `PK`**，需丢弃后补回，
   否则 `torch.load` 报 `unpickling stack underflow`。
2. LoRA（r=32、α=32）按 PEFT 合进 `s2Gv5turbo.pth`（本机实测 88/88 目标命中，平均 |Δ|=0.000606），
   另有 82 个直训张量覆盖 `ref_enc/quantizer/bridge/wns1/linear_mel`。
3. `tools/export_gguf/export.py --kind {ar,cond,dit,refcode}` 导出，`--self-test` 校验张量数
   （ar 295 / cond 298 / dit 365 / refcode 4）。
4. `ar` 必须用 `--q8`：引擎要求 `text_emb/audio_emb/bert_proj` 保持 F32，`--f16` 会把 emb 一起量化，
   加载时报错。
5. `bert` 目录需要 `vocab.txt`（只给 `tokenizer.json` 时用
   `BertTokenizerFast(tokenizer_file=...).save_pretrained()` 生成）。
6. `export.py` 对 bert/hubert 的传参与子脚本不一致：直接调
   `convert_bert.py --model <dir>` / `convert_hubert.py --ckpt <pytorch_model.bin>`。

## 面板自检口径（2026-12-09 修正）

- **首页徽章** 由 `GET /api/status` 驱动，页面加载即探活；不再永远显示静态的「未连接」。
- **嘴巴绿点** 只做 1.5 s 端口探活，**不再顺手跑一次合成**——否则健康点会跟着推理超时变红。
- **真正出声** 走 `POST /api/test-tts-synth`（抽屉里的「试听合成测试」），返回耗时/峰值并直接播放。
- **上传参考音频** 会解码校验 `peak/rms/duration`：静音直接拒收并说明原因，时长不在 3–10 s 给警告，
  并在页面上画出实测波形——「有没有声音」不再靠猜。
