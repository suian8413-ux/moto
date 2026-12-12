# TTS 延迟治理：<1s 目标的本机实测与全网方案调研

> 状态：调研 + 本机实测完成，**待选型决策**。本机现有 GPT-SoVITS 链路在修复前不可用于实时语音。
> 实测环境：RTX 5060 Laptop 8GB（sm_120）/ 驱动 573.01 / Windows 11 26H2 build 26300 / torch 2.11.0+cu128 / cuDNN 9.19 / Python 3.11（conda `gptsovits`）
> 音色：dfy（`models/dfy_origin`，v5turbo LoRA，5 epoch / 690 iter / lora_rank 32）

## 0. 结论

1. **当前不是模型慢，是执行环境坏。** 同一份 v5turbo 权重，社区在 RTX 5070 Ti Laptop 12GB 上跑 dfy 音色、30 字、暖机后中位数 **1.72 s / RTF 0.28**；本机实测 **RTF 45–61**（1.8 s 音频要 84–105 s），相差 **160–220 倍**。
2. **调参救不回来。** 已实测的常规手段收益上限约 1.9 倍：进程优先级 High 使 135 s → 72.5 s；`cudnn.benchmark=True` 仅 1.4 倍；同文本重复请求无任何加速（101 / 84 / 105 s）。
3. **病灶在 GPU 持续执行层，且是 Windows 26H2 预览版特有。** 同一卷积 shape 在隔离环境 **0.12–2.48 ms**，进入模型后 **p50 = 0.6 ms 但 p90 = 1.89 s**——非确定性的约 1000 倍停顿。与上游 issue #2278（Win 24H2 下 GPT-SoVITS 掉速、GPU 利用率 <30%）同族；本机 GPU 利用率实测长期只有 **22–25%**。
4. **「本地 + 大肥鱼音色 + 首音 <1s」三者不可兼得。** 本地方案最现实的落点是 1.0–1.7 s 量级；真正稳定 <1 s 只有云流式。

## 1. 本机实测证据

| 测试 | 结果 | 判读 |
|---|---|---|
| 基线（`/tts`，文本「你好，我是大肥鱼。」） | **135.0 s**，输出 184 KB | 起点 |
| 进程优先级 → High | **72.5 s**（1.86×） | 有效但远不够；GPU 利用率仅升到 22–57% |
| 同进程同文本跑 3 次 | 101.0 / 83.8 / 105.1 s（RTF 53.7 / 45.5 / 61.1） | **排除 cuDNN 计划缓存**能被复用 |
| 算子归因（319 次 conv1d） | conv1d 161.6 s = **89.2%** 总时长；conv_transpose 0.12 s；pad/leaky_relu/interpolate 各 <0.1 s | 瓶颈锁定在解码器卷积 |
| warmup 前后 | 首次推理 77–107 s，无改善 | 排除冷启动 |
| 单次调用耗时分布 | min 0.1 / **p50 0.6** / **p90 1892.8** / max 2562.5 ms | 一半调用正常，10% 卡 2 秒 |
| 隔离微基准（7 组真实慢 shape，fp16+fp32） | **0.12–2.48 ms**，最高 16.3 TFLOPS | 算子、dtype、shape 全部无辜 |

补充事实：`torch.cuda.get_arch_list()` 含 `sm_120`，`compute_cap=(12,0)`，`num_alloc_retries=0`、峰值显存 2.08 GiB（8 GB 充裕）。因此不是「PTX 回退」也不是 OOM。

**结论：模型、算子、精度、显存、cuDNN 计划全部排除；剩余唯一变量是「Windows 26H2 预览版 + 573.01 驱动 + Blackwell」上 GPU 长时执行的非确定性停顿。**

## 2. 全网方案对比（数据均标注来源）

| 方案 | 首包 / 总耗时 | 音色 | 依赖与代价 | 来源 |
|---|---|---|---|---|
| **gsv.cpp**（ggml/Vulkan，仅 V5） | 3.4 s 音频全流程 **945 ms**（torch 同机参照 3142 ms，≈3.3×） | 支持用 `tools/export_gguf` 转换**自有微调权重** | 纯 C++，不经 torch/cuDNN；需另建模型（GGUF）与文本侧车；MIT | [GSV.CPP benchmark](https://huggingface.co/KakaruHayate/GSV.CPP/blob/main/docs/benchmark.md) |
| 大肥鱼语音全能包（PyTorch 参照组） | **1.72 s / RTF 0.28**（5070 Ti Laptop 12 GB，30 字，dfy 音色，暖机中位数） | 同一音色 | 需要正常的 torch 栈 | [npm 包说明](https://npmjs.com/package/@wocwang/cortico-world-gpt-sovits-for-coopanion) |
| GPT-SoVITS V5turbo（第三方 GPU 实测） | RTF **0.74–0.82**（GPU），CPU 3.19–3.60 | 同 | 同上 | [KurisuMakiseTTS benchmark](https://huggingface.co/FishelKET/KurisuMakiseTTS/blob/main/docs/benchmark.md) |
| Voicebox（安卓端，反证 V5turbo 天生偏慢） | V5 Turbo RTF 1.81–2.04（纯 GPU）/ 1.31（GPU+NPU）；V2ProPlus 仅 0.51–0.61 | 同 | 端侧参考，说明短文本固定开销高 | [Voicebox 实测](https://github.com/Renakoni/Voicebox) |
| **CosyVoice2-0.5B**（流式） | 宣传 120–300 ms；第三方实测首包 **1420 ms**、RTF 0.19 | 零样本克隆，音色不同 | 需约 3.2 GB 显存常驻；同样走 torch | [实测对比](https://agent.csdn.net/6a4e6330662f9a54cb8bed39.html) |
| IndexTTS-2（1.0B） | 宣传首包 300 ms | 强克隆 | **CC BY-NC，商用受限** | [模型对比表](https://devpress.csdn.net/v1/article/detail/162107781) |
| **豆包声音复刻 2.0**（云，WebSocket 流式） | 首包 **300–400 ms**；5 秒克隆、相似度 **97.5%** | 可复刻 dfy | 需联网 + 声音外发；官方 **3 元/万字符**（推理调用），资源包 2.8 元/万字符 | [火山开发者实测](https://developer.volcengine.com/articles/7678551306785964051)、[官方价格](https://docs.volcengine.com/docs/6561/1359370) |

## 3. 四条路线与预期

| 路线 | 做法 | 预期延迟 | 音色 | 成本/风险 |
|---|---|---|---|---|
| **R1 换引擎** | 装 gsv.cpp（Windows 预编译包 / 或 `--device vulkan`），用 `export_gguf` 把 `yu_kaiyuan3_e5_s690_l32.pth` + `yu_kaiyuan3-e15.ckpt` 转成 GGUF | **0.8–1.3 s** | 完全一致（同一权重） | 3.2 GB 下载；LoRA 需先合并再导出，**该步骤未验证** |
| **R2 换环境** | 同一份权重换到 Linux/WSL2，或把系统降到非预览版 / 换 torch 2.7.1+cu128 | 1.7–2.0 s | 完全一致 | 零下载；**这是验证「本机硬件本来能跑」的最短路径**。WSL 可用性未确认（命令被沙箱拦截） |
| **R3 云流式** | 豆包声音复刻 2.0 WebSocket | **300–400 ms（唯一稳定达标）** | 97.5% 相似度，非逐样本一致 | 需 API Key、联网、声音外发；约 3 元/万字 |
| **R4 换轻量模型** | CosyVoice2-0.5B / IndexTTS-2 | 0.3–1.5 s | 不同音色 | 同样跑 torch，**本机大概率重蹈当前故障**，不建议先做 |

## 4. 建议顺序

1. **先做 R2 的验证（半天内）**：确认这台机器的 GPU 能不能跑到 1.7 s。若 R2 就把问题解决了，R1/R3 都不必付代价。
2. **需要 <1 s 就选 R3**：这是唯一不依赖本机栈的达标方案；且它可作为 R1/R2 失败时的兜底，产品侧 `/api/tts` 已经支持换 Base URL。
3. **要「本地 + 原音色 + 尽量低」选 R1**：目标 1 s 量级，需先验证 LoRA→GGUF 导出。
4. R2 失败且不接受云，则必须承认当前机器上这套 torch 栈不可用，不要继续在参数层面投入。

## 4.1 追加实测：换 v2ProPlus 底模（结论：无效）

按要求下载并配置 v2ProPlus（`s2Gv2ProPlus.pth` 190.8 MiB + SV 模型 `pretrained_eres2netv2w24s4ep4.ckpt` 102.5 MiB，`configs/tts_infer_v2proplus.yaml`，cuda + half），同文本「你好，我是大肥鱼。」跑三次：

| 轮次 | 耗时 | 音频 | RTF |
|---|---|---|---|
| RUN#1 | 40.44 s | 2.62 s | 15.4 |
| RUN#2 | 54.73 s | 1.86 s | 29.4 |
| RUN#3 | 103.41 s | 1.70 s | 60.8 |
| 长句 | 96.41 s | 6.22 s | 15.5 |

对照 v5turbo：101 / 84 / 105 s（RTF 45–61）。

**判读：**
1. v2ProPlus **没有绕开**故障，RTF 仍为 15–61，慢的形态一模一样。
2. 同进程、同文本、同权重，三次相差 **2.5 倍**（40 → 103 s）—— 再次证明是**非确定性停顿**，与模型架构、采样步数、decoder 结构都无关。
3. 因此**换底模这条路走不通，也不应删除 v5 底模与 dfy 微调权重**：删掉只会丧失唯一能还原训练音色的资产，换不来任何速度。
4. 另注：v2ProPlus 的 dfy 音色只能是**零样本克隆**（参考音频 4.81 s），相似度低于 v5turbo LoRA 微调版。

## 4.2 再追加：三个杠杆的实测结果

| 尝试 | 结果 | 结论 |
|---|---|---|
| 锁 GPU 高频 `nvidia-smi -lgc 2100,3090` | **执行不了**：当前会话非管理员；且安全策略禁止脚本提权 | 需用户手动以管理员执行 |
| `CUDA_MODULE_LOADING=EAGER`（预加载全部 kernel） | **更慢**：20 分钟未完成一轮（对照组 5 分 45 秒），已中止 | 排除「kernel 懒加载」假设 |
| 逐次打印同形状卷积（7 组 × 4 次） | 第 1 次 1.3–81.6 ms，**后续平均 0.14 ms** | 首次开销只有毫秒级，**远不足 2 秒** → 排除「首次 plan 创建 / 冷加载」 |

**至此已排除：** 模型架构（v5turbo / v2ProPlus 都慢）、精度（fp16/fp32/autocast 均正常）、单算子与全部真实 shape（0.1–2.5 ms）、cuDNN 计划缓存、首次加载、kernel 懒加载、进程优先级（仅 1.86×）、`cudnn.benchmark` 自动调优（仅 1.4×）。

**剩余唯一解释：** Windows 26H2 build 26300 + 驱动 573.01 + sm_120 组合下，**GPU 提交/调度层的非确定性停顿**（合成期 GPU 利用率仅 22–25%，与上游 issue #2278 同族）。这一层在 Python 侧没有可控接口。



- gsv.cpp、CosyVoice2、豆包 API 中，**gsv.cpp 已于 2026-12-09 本机实测通过**（见 5.3）；CosyVoice2、豆包 API 仍未实测，数字来自公开 benchmark 与厂商文档。
- `export_gguf` 对 v5turbo **LoRA 权重**的支持**已验证可行**：需先按 PEFT 规则（α/r=1.0）合并进底模再导出，见 5.3。
- 未确认本机 WSL2 是否可用（`wsl.exe` 调用被环境安全策略拒绝）。
- 上游 #2278 的「降级到 23H2 / 换 torch」是他人结论，本机是 26H2 预览版，比该 issue 更靠前，**不保证同样的 workaround 有效**。

## 5.1 只剩三个杠杆（前两个未试完，因为需要提权/重启）

| 杠杆 | 状态 | 说明 |
|---|---|---|
| 锁定 GPU 高频 `nvidia-smi -lgc 2100,3090` | **未试**，当前用户无权限 | 空闲实测 352 / 上限 3090 MHz。若推理期被压在低 P-state，锁频可能直接消除 2 s 停顿。需管理员执行；恢复用 `nvidia-smi -rgc` |
| 关闭 HAGS / 改「高性能」电源计划 | **未试**，需重启 | 注册表 `HwSchMode` 本机未设置；26H2 预览版的 GPU 调度行为无官方文档 |
| 换执行栈 | 可选 | `gsv.cpp`（Vulkan，完全绕开 torch/cuDNN）或云流式 300–400 ms |

## 5.2 锁频结论：驱动层拒绝，此路不通（2026-12-09 用户实测）

用户以 PowerShell 执行 `nvidia-smi -lgc 2100,3090` 与 `-rgc`，两条均返回：

```
The current user does not have permission to change clocks for GPU 00000000:01:00.0
Terminating early due to previous errors.
```

判读：这是 **GeForce + WDDM 不开放时钟控制**的产品级限制（仅 Tesla/Quadro 支持），与驱动是否安装、是否管理员无关。`-lgc` 未生效，故无需 `-rgc` 恢复，GPU 时钟仍为原始状态。**该杠杆作废。**

另：`CUDA_MODULE_LOADING=EAGER` 实测更慢（20 分钟未完成第一轮，正常配置 5 分 45 秒跑完三轮），kernel 懒加载假设排除；逐次打印卷积显示首次调用仅 1.3–81.6 ms，cuDNN plan 冷创建亦排除。

## 5.3 gsv.cpp 落地实测：目标达成（2026-12-09）

torch 栈所有杠杆全部否定后，转入 gsv.cpp（C++/ggml，Vulkan 后端，完全不经 torch/cuDNN）。**本机实测成功。**

### 转换链路（全部在本机完成，无云端依赖）

| 步骤 | 做法 | 结果 |
|---|---|---|
| LoRA 合并 | 底模 `s2Gv5turbo.pth`(681 张量) + `yu_kaiyuan3_e5_s690_l32.pth`(r=32, α=32, 系数 1.0) | 88/88 目标全部合并，平均 \|Δ\|=0.000606；另覆盖 82 个直训张量 |
| AR | `yu_kaiyuan3-e15.ckpt` → `gsv-ar-q8.gguf` / `gsv-ar-f16.gguf` | self-test 295 张量 ✅ |
| cond / dit / refcode | 合并后的 checkpoint | 298 / 365 / 4 张量 ✅ |
| vocoder / bert / hubert | 本地 `gsv-v5-pretrained/vocoder.pth`、`chinese-roberta-wwm-ext-large`、`chinese-hubert-base` | 全部导出成功 |

坑位记录：
- LoRA 文件前 2 字节是自定义标记（非 `PK`），必须按 `load_sovits_new` 规则丢弃后补 `PK` 才能 `torch.load`。
- BERT 目录缺 `vocab.txt`（只有 `tokenizer.json`），需用 `BertTokenizerFast.save_pretrained()` 生成（21128 行）。
- 引擎默认音色硬编码读 `gsv-ar-q8.gguf`；只导出 f16 会启动失败。
- `export.py` 统一入口对 bert 传 `--ckpt`、对 hubert 传目录，均与其子脚本参数不符，需直接调 `convert_bert.py --model` / `convert_hubert.py --ckpt <pytorch_model.bin>`。

### 实测速度（RTX 5060 Laptop，Vulkan，`sample_steps=4`）

| 文本 | 音频时长 | 耗时（三次/两次） | RTF |
|---|---|---|---|
| 你好，我是大肥鱼。 | 1.48–1.60 s | **0.460 / 0.470 / 0.681 s** | 0.30–0.43 |
| 37 字长句 | 9.66–10.02 s | **1.550 / 2.444 s** | 0.16–0.25 |

对照 torch 栈同一句：**101–135 秒**。提升约 **200–290 倍**，且**音色为合并后的 dfy 微调版**（非零样本克隆）。

- 冷启动：引擎加载 **2437 ms**；首个请求约 6.3 s（含 G2P 预热），之后稳定在亚秒级。
- 音频参数：48 kHz / 单声道 / peak 0.708 / rms 0.055–0.087，无静音、无削波。
- HTTP 接口与上游 `api_v2.py` 兼容（`/tts` 字段一致），产品侧 `tts/gpt_sovits.py` 无需改代码。

### 遗留

- 首次请求 6.3 s 需在服务启动后预热一次。
- 文本前端（sidecar）为独立进程，需同时启动并设置 `GSV_G2PW_MODEL` / `GSV_BERT_DIR`。
- ~~尚未接入 Mote 面板与 `config.py` 默认端口~~ → 已于同日完成，见 5.5。
- 尚未做长稳与并发压测。

## 5.4 继续优化的调研与实测（2026-12-09）

### 本机实测的四个杠杆

| 杠杆 | 做法 | 结果 | 判定 |
|---|---|---|---|
| **流式 `stream:true`** | 引擎按句切分（≥4 字、≤60 字），chunked 传输 | 长句**首段音频 355–503 ms**；t=0.5 s 时已收 1.6 s 音频；t=1.0 s 时已收 4.7–5.0 s | ✅ **唯一大收益** |
| `dbcache`（cache-dit） | off / f8 / f4 / auto 四档 | off 1.53–1.60 s，开启 1.67–1.91 s | ❌ 对 4 步 v5turbo 反而更慢（只对 32 步 v5dev 有效） |
| 降采样步数 | 1 / 2 / 3 / 4 步 | 1.21 / 1.23 / 1.36 / 1.50 s（长句） | ⚠️ 最多省 0.15–0.29 s，且在噪声内；音质有风险 |
| f16 AR 替代 q8 | 切 `gsv-ar-f16.gguf` | **加载失败** | ❌ 引擎要求 `text_emb/audio_emb/bert_proj` 必须 F32，`--f16` 会把 emb 也量化 |
| DiT 量化 | `convert_dit --spec` | 只支持 f16 / f32，无 q8 | ❌ 导出器不支持 |

### 流式实测明细（长句 37 字 / 音频 9.34–9.90 s）

| steps | 首音 | 总时长 |
|---|---|---|
| 2 | **355 ms** | 1752 ms |
| 3 | 414 ms | 1937 ms |
| 4 | 503 ms | 2181 ms |

短句（「你好，我是大肥鱼。」1.5 s 音频）：0.45–0.57 s，流式与非流式相同（只有一段）。

### 外部调研：引擎作者自己的结论

gsv.cpp 的 `docs/benchmark.md` 里有专门的 AR 加速章节，作者已实测三条投机解码路线：

- **n-gram / prompt lookup**：命中 0 个 draft，无效。
- **Lookahead Decoding**：验收率受限于 `p(top1)`，本模型 top_k=15/temp=1.0 时 **仅 0.211**（top-5 质量 0.591），实测 **比朴素解码更慢**。
- **自投机（跳层）**：draft 是串行的，恒慢于朴素解码。
- 根因：「投机把置信度换成速度，而这个分布没有置信度可换」。**只有 greedy（top_k=1）能让投机可行（~2.9×），但会丢失韵律变化。**
- 宽度批处理（B=8）实测 AR 吞吐 **3.8×**，但**只在跨请求生效**（`kMaxBatch=8` + 20 ms grace），不降低单条延迟。
- 作者原话结论：**单请求延迟的唯一剩余杠杆是「更便宜的 AR」（蒸馏或更低精度）**，不是调度技巧。

### 外部调研：业界通用做法（与本机结论一致）

多篇生产实践的共同点是「延迟分级压缩」，而非单点突破：

1. **句级流式切分**（最小 8–12 字，遇句号/问号优先切）→ 首包从 2 s+ 降到 0.6 s 级
2. **播放侧双缓冲**：起播水位 0.5–1 s，单次缓冲 2–4 s，合成端直接出目标采样率（避免客户端重采样 20–50 ms）
3. **预合成固定话术**（欢迎语/思考提示/错误播报）→ 零延迟
4. 验收指标：首包 <500 ms、单句合成 < 播放时长×0.5、断流率 <0.5%

本机已达到其中「首包 <500 ms」与「合成快于播放（RTF 0.16–0.25）」两项。

### 结论：还能降多少

- **感知延迟**：已到 **0.36–0.50 s**，继续压的空间很小（剩下的是一次句级生成的时间）。
- **总时长**：有硬下限 ≈ **AR 480–565 ms + cond 212–247 ms + DiT 570–656 ms + vocoder 224–234 ms**。这是模型与硬件的固有成本，调参挤不出来。
- 真要再降一个量级，只有 **重训更小的 AR（蒸馏）** 或 **换 TensorRT/ONNX 栈**；后者（GPT-SoVITS-cpp / minimal_inference，首包 0.46–0.50 s、RTF 0.10）**只支持 v2/v2ProPlus，不支持 v5turbo**，会丢掉当前 LoRA 音色。

## 5.5 接入 Mote：落地结果与端到端实测（2026-12-09）

### 关键决策：不启用服务端 `stream:true`

5.4 证明 `stream:true` 能把首音压到 355–503 ms，但**在 Mote 的架构里它是错的**，原因有三条，都实测确认：

1. **重复切分**：Mote 已经在客户端分句（`llm/splitter.py`，首句 8–12 字、后续 16–30 字），
   服务端再按「≥4 字、≤60 字」切一遍，等于把一句话拆成两半各自生成，韵律反而断裂。
2. **流式 WAV 解析不了**：流式响应把 RIFF/data 长度写成 `0xFFFFFFFF`，客户端 `wave.open()`
   直接抛 `wave.Error`；要支持就得改成「边收边攒、关连接才解码」，等于放弃逐句可播。
3. **流式更慢**：官方文档明确写了 streamed requests bypass the AR batching scheduler,
   so total time can be higher than non-streaming for the same text。

结论：**流式的收益已经被「客户端分句 + 每句同步合成」拿到了**，并且分句还能顺带做字幕和打断。
服务端 stream 在这个架构里是负收益。

### 目录迁移（正式位置，非 `.tmp_probe`）

| 内容 | 新位置 | 体积 |
|---|---|---|
| GGUF 权重（ar-q8 / cond / dit / refcode / vocoder / bert / hubert / resampy） | `services/voice-inference/models/gsv/` | 2.6 GB |
| 音色清单 | `.../models/gsv/voices/dfy/manifest.json` | — |
| G2PW 前端模型 | `.../models/g2pw/`（`g2pW.onnx` 605.8 MB） | 607.8 MB |
| BERT tokenizer（含生成的 `vocab.txt`） | `.../models/bert_tokenizer/` | 381 KB |
| 引擎二进制 + ggml DLL | `.../engines/gsv/` | 46 MB |
| 上游源码（sidecar / frontend / export_gguf） | `.../third_party/gsv_cpp/` | 67 MB（已剔 `.git`） |

以上均在 `.gitignore` 中忽略。**项目已不依赖 `D:\GPT-SoVITS`**（G2PW 与 BERT 已收进项目内），
只剩重新导出权重时才需要那边的底模。

`manifest.json` 里 `ar` 原先指向 `gsv-ar-f16.gguf`（加载必失败），已改为 `gsv-ar-q8.gguf`；
修正后 `/set_gpt_weights?weights_path=dfy` 返回 `{"load_ms":2725,"voice":"dfy"}`，切换成功。

### 配置链路上的一个真实错误

根 `.env` 长期写着 `MOTE_TTS_BASE_URL` / `MOTE_TTS_REF_AUDIO` / `MOTE_TTS_PROMPT_TEXT`，
但**全仓没有任何代码读这三个键**——`config.py` 只读 `GPT_SOVITS_*`。也就是说
「参考音频为空 → TTS 必失败」这条一直没有被真正修掉，只是被改了没人读的键。
真实生效的文件是 `services/voice-inference/.env`（`config.ROOT` 指向服务目录）。

已处理：
- 根 `.env` 改为 `GPT_SOVITS_API_URL / REF_AUDIO / PROMPT_TEXT / TIMEOUT`，并注明服务实际读哪份；
- 服务的 `.env` 把 `GPT_SOVITS_TIMEOUT` 由 `300` 下调为 `60`（旧值只为掩盖 torch 的 100–180 s，
  现在只会让「引擎挂了」变成「卡五分钟」）；
- 参考音频经 md5 校验确认 `models/ref_audio/ref_upload.16k.wav` 与
  `models/distilled_dfy/ref_best.wav` 是同一份（`382ca030…`），无需改路径。

### 端到端实测（真实链路，非 mock）

`tools/verify_gsv_integration.py`（客户端直连，走 `GPTSovitsTTS.synthesize` 本身）：

| 文本 | 耗时 | 音频 | RTF |
|---|---|---|---|
| 你好，我是大肥鱼。 | **586 ms** | 1.40 s | 0.42 |
| 这句话稍微长一点，用来看看第二句还会不会慢下来。 | **718 ms** | 4.08 s | 0.18 |

`tools/verify_e2e_ws.py`（WebSocket → LLM → 分句 → TTS → 音频帧）：

```
[0.551s] 首句字幕     [0.631s] 第二句   [0.645s] llm_done
[1.183s] 首个音频帧（2.28s 的 pcm16）
结果：首音 1183 ms，3 段音频共 12.37 s，整轮 5.59 s
```

**首音 1.18 s = LLM 首句 0.55 s + TTS 0.63 s。** 生成速度是播放速度的 2.2 倍（12.37 s 音频用 5.59 s 生成），
所以后续不会断流。对照同一句话在 torch 栈上的 **101–135 s**，这是 85–114 倍的差距。

`POST /api/test-tts-synth`（面板「试听合成测试」）：**424 / 435 ms**。
`GET /api/status`：`tts=在线`、`ready=true`、参考音频 4.81 s / peak -13.8 dBFS / 非静音。

回归：`pytest tests -q` → **66 passed**（既有功能未受影响）。

### 启动方式

`tools/start_gsv.cmd`：检查 6 项依赖 → 起 sidecar（9882，等就绪，最多 60 s）→ 起引擎（9880）→
引擎退出时清理 sidecar 窗口。`check_env.py` 改为优先读 `/health`，能区分「端口开着」与「模型真就绪」：

```
gsv.cpp 引擎 127.0.0.1:9880  就绪（voice=dfy, sidecar=True, queue=0）
```

### 遗留

- 未做并发与长稳压测（多用户时 AR 批处理 B=8 有 3.8× 吞吐收益，但只对并发有效）。
- 首句仍 0.55 s 才切出（受 LLM 首 token + 8–12 字窗口限制）；若要再压，需调小
  `SPLIT_FIRST_MAX_CHARS`，代价是首句更碎。

## 6. 附带修复

- **更正一条此前的错误结论**：曾记录「`D:\mote\.env` 的 `MOTE_TTS_REF_AUDIO` / `MOTE_TTS_PROMPT_TEXT`
  填上就能让 TTS 工作」。实际上全仓**没有任何代码读取 `MOTE_TTS_*`**，`config.py` 只读
  `GPT_SOVITS_*`，且服务读的是 `services/voice-inference/.env` 而非根 `.env`；产品出口是
  WebSocket `/ws`，不存在 `/api/tts`。这条已于 2026-12-09 真正修掉，详见 5.5「配置链路上的一个真实错误」。
