# ITERATION_LOG — D 盘声音系统无人值守自主迭代

> 项目：`D:\mote\services\voice-inference`（Silero VAD ONNX + 腾讯云 ASR + DeepSeek + 本地 gsv.cpp v5turbo/9880）
> 方式：无 Git，全部版本/测试/日志落在 `ai_iteration\`
> 门禁：`ai_iteration\gates\eval_gate.py`（建立后锁定，SHA-256 见 `gates/GATE_LOCK.json`）

## 0. 审计结论（改动前实测，非推断）

| 项 | 事实 | 证据 |
|---|---|---|
| 服务状态 | 8000 与 9880 审计时**均未运行** | `Test-NetConnection` |
| 原有测试 | 67 passed（`python -m pytest tests -q`） | 基线运行 |
| VAD | Silero ONNX，1536 样本窗 + 512 步长，ORT 仅 CPU EP | `vad/silero.py` |
| TTS | **gsv.cpp**（C++/ggml+Vulkan）而非 torch `api_v2.py`；HTTP 字段兼容 | `tools/start_gsv.cmd`、`.env` 注释、README |
| TTS 实测延迟 | 冷启动 2638 ms；热机 494–882 ms；单句 ~0.5 s；显存 +170 MB | 9880 直连实测 |
| ASR / LLM | 腾讯云一句话识别（TC3 签名）/ DeepSeek SSE；`.env` 内含**真实密钥** | `asr/cloud.py`、`llm/client.py` |
| 端点/打断 | `min_silence_ms=400`、`barge_in_ms=700` | `config.py` |
| 切句 | 首句 8–12 字、后续 16–30 字 | `config.py` |

### 0.1 审计发现并实测确认的既有缺陷

| 编号 | 缺陷 | 实测证据 | 影响 |
|---|---|---|---|
| D1 | **打断（barge-in）在自然语音下永不触发** | 60 s 真实人声（`models/vad_real_speech_16k.wav`）中最长**连续** VAD 正帧仅 18 帧 = **576 ms < 700 ms**；旧实现要求连续 700 ms，故 15/15 次打断全部未触发 | 红线「打断响应」无法成立；用户无法打断 |
| D2 | 纯文本会话关闭时消费者协程泄漏 | 只用 `{"type":"text"}` 时不经过 `handle_frame`，`Session._started` 恒为 False，`close()` 跳过 `pipeline.stop()`；门禁 `integration.residual_tasks=['play-worker','tts-worker']` | 每连接泄漏 2 个常驻任务 |
| D3 | 打断后旧轮次仍下发 `tts-failed` | 打断时 TTS 抛 `httpx` 网络错误，`_tts_worker` 先报错后判 `turn_id` | 用户主动打断却收到「合成失败」 |
| D4 | 慢速端点是 TTFA 最大项 | 基座 TTFA 953.86 ms 中端点等待 ~416 ms（43.6%），ASR 120 ms，LLM 首字+首句 ~200 ms | 第 5 轮优化目标 |

### 0.2 门禁自身缺陷（独立记录与审计，未用于为本轮打分）

建立门禁时发现 7 处**测量**缺陷，均在基线期修正并写入 `GATE_LOCK`，阈值从未放宽：

| # | 缺陷 | 修正 | 是否改变验收标准 |
|---|---|---|---|
| G1 | 打断样本 `barge_speech_960ms.wav` 只有 608 ms VAD 正帧，任何 700 ms 规则都不可能触发 | 换成最密实 2.0 s 片段（`barge_speech_2s.wav`） | 否（阈值 700 ms 不变） |
| G2 | `t_enough` 用「已发送耗时」推算，把夹具密度当成系统判决 | 用**当前**检测器重放夹具（含等长静音前缀）得到判决帧 | 否（100 ms 预算不变） |
| G3 | 打断窗口在句间间隙（~0.9 s）被清零，累计被丢掉 | 窗口始终累计，仅在端点 reset 时清空 | 否 |
| G4 | 云端调用总数包含 TTS（本地 9880，免费），短句化会把它算成「成本回归」 | 新增 `cloud_calls_paid` = 对话场景的 ASR+LLM 调用数 | 否（阈值 5% 不变） |
| G5 | Windows proactor 在连接拆除时抛 `ConnectionResetError` 回调噪声 | 仅在 teardown 阶段过滤该回调，其余异常照常 FAIL，计数照常上报 | 否（仍为 0 次） |
| G6 | 逐帧 `sleep(32ms)` 累积漂移，使 TTFA 在 953→1138 ms 间跳动（重复间波动 6.89%） | 改为**绝对时基**排程（`deadline += 32ms`） | 否；波动降到 **0.45%** |
| G7 | 内存 RSS 受 tracemalloc 自身 ~45 MB 影响，且启动期一次性分配被算作「增长」 | 去掉 tracemalloc（改用 `sys.getallocatedblocks`），并在 3 轮预热后再取基线 | 否（阈值 5% 不变） |

> 影响说明：G1–G7 均为**测量口径**修正。修正前后基线打断样本都为 `null`（0/15），核心性能指标用同一口径重测；因此不构成对本轮代码的放宽。

---

## 1. 初始基线

- 快照：`old_versions\v00_initial_baseline\`（readonly，175 文件；111 份内容 + 64 份大资源 SHA-256）
- 基线分布（3 次完整重复，绝对时基）：TTFA 均值 **953.86 ms**（P95 969.40，重复间波动 0.45%）、句间间隙均值 **−589.52 ms**、未下溢比例 50%、对话付费调用 **92**、RSS 增长 +0.97~2.26%
- `v00` 门禁结论：**FAIL** — `barge_in_trigger_rate 0/15`、`barge_in.stop_p95 无样本`、`integration.residual_tasks`、`perf.any_core_metric_improved`（基线本就不应改善）

---

## 2. 第 1 轮 — 稳定性缺陷修复（阻断门禁的三处）

- 实验编号：R1
- 备份：`old_versions\v01_before_stability_fixes\` → 保留后 `v02_after_round1_stability\`
- 修改内容：
  1. `vad/silero.py`：打断判定由「连续帧」改为**滑窗累计**（`barge_window_ms=1200` 内累计 ≥ `barge_in_ms=700`），修 D1；配置写反时窗口自动放大
  2. `pipeline.py`：新增 `started` 属性；`stop()` 改为**先取消消费者协程再尽力发 stop**，避免断链时 `cancel()` 永不执行
  3. `server.py`：`Session.close()` 依据 `self._started or pipeline.started` 回收，修 D2
  4. `pipeline.py`：`_tts_worker` 在报 `tts-failed` **之前**先判 `turn_id`，修 D3
  5. 回归测试 +6（真实人声打断、换气间隙、窗口下限、文本会话不泄漏、非法状态不外泄、断链 stop）
- 门禁：**PASS**（73 passed）
  - 打断 15/15 触发（基线 0/15），停止响应 P95 **16.0 ms**（预算 100 ms）
  - 残留任务 0（离线 + 集成），串音 0，未捕获异常 0，RSS +1.22%
  - 核心指标改善：`barge_stop_p95` 由「不可测」→ 16.0 ms（基线 null，按「新可测且达标」计）
- 外网调用：`netguard` 外部尝试 **0**；OS socket 表无外部连接
- 结论：**保留**

---

## 3. 第 2 轮 — 省钱前置过滤

- 实验编号：R2
- 备份：`v02_after_round1_stability\` → 保留后 `v04_after_round2_front_filter\`
- 修改内容：
  1. `vad/silero.py`：新增**能量门限**（整段 RMS < `min_rms_dbfs=-42 dBFS` 直接丢弃）与既有**时长门限**组成双门限；被丢弃片段带原因打日志
  2. `intent/__init__.py`：高频短指令**整句精确白名单**本地直出（停止/暂停/继续/重复一遍…），跳过云端 LLM；不做正则/模糊匹配
  3. `pipeline.py`：本地指令仍走切句/TTS/播放，`turn_id`、打断、多轮记忆语义不变
- 测量依据：真实人声段 RMS −19.5~−27.4 dBFS；`speech_quiet`（−47.6 dBFS）能被 Silero 判成语音 → 白送一次云端 ASR
- 门禁：**PASS**（82 passed）
  - 对话付费调用 **92 → 81（−11.96%）**，噪声/轻声探测的 ASR 调用 4 → 1，短指令 LLM 调用 5 → 0
  - 打断 15/15、P95 4.8 ms；TTFA 953.3 ms（−1.3%，在噪声内，**不主张**）
- 外网调用：0
- 结论：**保留**

---

## 4. 第 3 轮 — 低延迟流水线（动态句长）

- 实验编号：R3
- 备份：`v04_after_round2_front_filter\` → 保留后 `v05_after_round3_dynamic_split\`
- 修改内容：`config.py` 动态句长 首句 **4–8 字**、后续 **15–25 字**（原 8–12 / 16–30），`.env.example` 同步；新增动态句长契约测试
- 预取/双缓冲审计：TTS 单协程串行消费本身就是**下一句预取**（N+1 合成与 N 播放重叠），实测句间间隙均值 −577 ms、下溢 33%，即始终有 ≥0.5 s 余量、无空洞；因此**未新增冗余双缓冲代码**（避免为凑改动而改）
- 门禁：**PASS**（83 passed）
  - TTFA **953.29 → 794.86 ms（−16.67%）**，P95 968.70 → 797.00
  - 句间间隙 −577.19 ms；付费调用 81 不变（TTS 调用 95→152，本地免费）
- 外网调用：0
- 结论：**保留**

---

## 5. 第 4 轮 — 文本清洗 + 句级 TTS LRU 缓存

- 实验编号：R4
- 备份：`v05_after_round3_dynamic_split\` → 保留后 `v06_after_round4_phrase_cache\`
- 修改内容：
  1. `tts/text_normalize.py`：去 Markdown/装饰符号/emoji、压缩重复标点、去汉字间空格、独立 0–9999 整数转中文读法；**不碰**紧邻拉丁字母/小数的数字（`16k`、`v2`、`0.95`）
  2. `tts/phrase_cache.py`：句级 LRU + 磁盘持久化（`ai_iteration\cache\tts_phrases\`）；键 = `sha256(清洗文本 | voice_key | speed | sample_rate)`，`voice_key` 由参考音频+台词+语言+权重+引擎地址决定 → **换音色/语速必 miss**，不会串音
  3. `pipeline.py`：命中直接复用 PCM；写入失败**不影响**本次音频；不可朗读文本跳过
  4. `server.py`：启动构建缓存、`/api/status` 暴露命中率
- 门禁：**PASS**（97 passed）
  - TTFA **794.86 → 685.43 ms（−28.14% vs 基线 953.86）**，P95 759.50
  - 句间间隙 −641.38 ms（余量更大），下溢 33%
  - TTS 合成调用 **152 → 15（−90.1%）**，缓存命中率 **90.7%**（14 miss / 137 hit）
  - 付费调用 81 不变（缓存只省本地 GPU 时间）
- 外网调用：0
- 结论：**保留**

---

## 6. 第 5 轮 — 数据驱动：自适应端点（尝试 → 回滚）

- 实验编号：R5
- 备份：`v06_after_round4_phrase_cache\`（即回滚目标）
- 数据依据：R4 后 TTFA 685 ms 中端点等待占 **60.7%**，是最大单项；60 s 真实录音内部停顿分布 p50=96 ms、p90=544 ms；停顿 ≥300 ms 占 20.1%，≥400 ms 占 12.3%
- 修改内容：长句（有效语音 ≥1 s）用 300 ms 静音阈值断句；短指令仍 400 ms；`GPT_SOVITS_TIMEOUT` 60 → 15 s
- 门禁：**PASS**（98 passed），但 **TTFA 685.43 → 674.00 ms（−1.67%），未达 5% 门槛**
  - 根因：夹具 1.2 s 语音的**有效语音只有 832 ms** < `long_speech_ms=1000`，新分支未生效
  - 唯一被门禁计入的「改善」是 `barge_stop_p95` 的「基线不可测 → 现可测」条款，属门禁既知弱点（见 §8），不作为本轮功劳
- 裁决：**回滚**。理由：(a) 未取得 ≥5% 可证明收益；(b) 若把 `long_speech_ms` 调到 700 ms 以让夹具命中，等价于为指标调参，且 300 ms 端点会把 20.1% 的停顿误判为句末（400 ms 为 12.3%），有破坏现有语义完整性的风险；(c) 原则是「宁可回滚，也不保留未经验证的修改」
- 回滚执行：`scripts/rollback.py --from v06_after_round4_phrase_cache --files vad/silero.py config.py .env .env.example tests/test_vad.py`
  - 回滚前完整性检查：**恰好这 5 个文件**与快照不一致（证明变更集识别准确）
  - 回滚后：5 文件 SHA-256 与清单一致；整份快照 `--verify` **ok**；`pytest` 97 passed
  - 回滚后门禁复核：**PASS**（TTFA 685.29 ms，P95 748.30，付费 81）
- 外网调用：0
- 结论：**回滚**，最终版本停留在 R4

---

## 7. 次数与熔断台账

| 项 | 上限 | 实际 |
|---|---|---|
| 有效迭代（通过全部门禁并保留） | 5 | **4**（R1–R4） |
| 总修改尝试（含失败回滚） | 12 | **5**（R1–R4 + R5 回滚） |
| 同一方向连续失败 3 次熔断 | — | 未触发（唯一失败为 R5，方向为端点延迟） |
| 单次门禁总超时 | 300 s | 最大 230.3 s（v00），最终 183.4 s |
| 单句 TTS 超时 | 15 s | 门禁内强制 `gpt_sovits.timeout_s=15`，并有 503/停机降级用例 |

## 8. 门禁既知弱点（如实记录，未用于美化本轮）

1. `barge_stop_p95` 基线为 `null`，门禁的「新可测且达标」条款会让**每一轮**都拿到一项「改善」。R5 就是靠它过的门禁 —— 因此 R5 的裁决改为按「未取得 ≥5% 实测收益」回滚，而不是按门禁字面结论保留。
2. 离线 harness 的 mock LLM/TTS 时延是固定夹具，TTFA 的绝对值不等于生产值；生产绝对值需在真实链路复测（本轮按红线未调用真实云端）。
3. 集成阶段的 `ttfa_device` 三次样本，P95 只能作为量级参考。

## 9. 零外网调用证明链

1. **进程级 socket 阻断**：`ai_iteration/gates/netguard_site/sitecustomize.py` 在每个子进程启动时安装 `netguard`，拦 `connect/connect_ex/getaddrinfo/gethostbyname/sendto` 的非回环目标，抛错前不发出 SYN、不做 DNS。
2. **正向对照**：`scripts/netguard_selftest.py`
   - 受控进程：DNS `api.deepseek.com` 被拒、TCP `1.1.1.1:443` EHOSTUNREACH、回环放行 → `ok=true`
   - 对照进程（`NETGUARD_DISABLE=1`）：同一域名 DNS 解析成功 → 证明「拦截来自门禁而非断网」；对照仅做 DNS，不建 TCP/TLS、不发请求、不带密钥
3. **独立计数**：每次门禁的 `netguard.external_attempts` 均为 **0**；`socket_table_external` 为空（psutil 自查本进程 TCP 对端，全部回环）
4. **不计费流量白名单**：仅 127.0.0.1 的 8000/9880/9882/18080/18081；9880 为本地 gsv.cpp

## 10. 交付物索引
- 门禁：`ai_iteration/gates/eval_gate.py`、`thresholds.json`、`GATE_LOCK.json`（28 文件 SHA-256）
- 测量：`scripts/offline_eval.py`、`integration_eval.py`、`mock_backend.py`、`netguard*.py`、`baseline_runs.py`
- 版本：`old_versions\v00…v06`（含 SHA-256 清单）、`scripts/snapshot.py`、`rollback.py`
- 原始数据：`cache/reports/*.json`（每轮 gate/offline/integration）、`cache/tts_phrases/`（句级缓存）
- 日志：`logs/gate_*.log`（每阶段完整 stdout）、`logs/netguard_*.jsonl`（每次连接尝试）
- 交付归档：`old_versions\v07_final_delivered\`（与 v06 同代码 + README 说明；`--verify` / `--verify-copies` 均 ok）
- 最终交付文档：`logs\FINAL_REPORT.md`（本目录）、`logs\ITERATION_LOG.md`

---

## 11. 追加：Web 端语音播放专项修复（2026-12-10 晚，独立于 R1–R5）

> 起因：后端 R4 通过门禁，但网页端实际听不到 AI 语音。本节新增记录，不改动上文裁决。

- 备份：`old_versions\v08_before_web_audio_fix\`（`web/index.html`，SHA-256 `92198dca…f4315c3`）
- **根因 A（决定性）**：Windows 给 `chrome.exe` / `msedge.exe` 在默认扬声器（Realtek）上
  保存了**每应用音量 0% + 静音**；系统端点本身也处于 0%/静音。证据：AnalyserNode 峰值 0.707
  但 WASAPI 回环 0.000；把会话音量改为 100%/非静音后回环立刻 0.3499（chrome）、0.32603（edge），
  且**新开浏览器进程仍生效**（设置持久化）。对照：`winsound`、PowerShell SoundPlayer 在同一
  端点回环 0.290/0.291，证明录音与端点本身正常。
- **根因 B（页面 6 处缺陷）**：文本通道 `CONNECTING` 时 `send()` 抛错；纯文本会话「手动打断」
  被禁用；`applySink` 抛错会吞掉整段音频；`playCtx` 延迟到首段音频才创建（自动播放策略下
  suspended）；并发 `playAudio` 的 `nextStart` 在 `await` 后写（叠音/错序）；设备列表与安全上下文
  提示缺失。
- 修改：仅 `web/index.html`（43,805 → 48,388 B）。后端 R4 一行未改，事件契约不变。
- 新增工具：`scripts/web_audio_probe.py`、`scripts/web_audio_acceptance.py`（WASAPI 回环录音
  作为「真的出声」判据）、`scripts/set_endpoint_volume.ps1`、`scripts/fix_app_session_volume.ps1`。
- 验收：Chrome 7/7、Edge 7/7、strict 自动播放策略下 8/8 全通过；麦克风真实路径回环峰值 0.9838；
  打断回环 0.947 → 0.000；刷新后 0.980。
- 回归：`pytest 97 passed`；后端门禁 `web_fix_regression` **PASS**（TTFA 678.43 ms，−28.9%；
  付费调用 81，−12.0%；零外网）。
- 结论：**PASS**。详细报告见 `logs/WEB_AUDIO_FIX_REPORT.md`。
- 环境变更（非代码）：默认端点 0%/静音 → 40%/非静音；chrome、msedge 会话 0%/静音 → 100%/非静音。
