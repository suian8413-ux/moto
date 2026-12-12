# 模型清单与重新获取方式

`models/` **整体不入库**（权重可公开下载、体积 3.44 GB，且含第三方非商用授权音色）。
本文件与 `tools/model_manifest.json` 一起保留「来源 / 版本 / 下载地址 / 完整性校验」，
使克隆后的项目可以重新获得全部模型。

## 一键校验与获取

```powershell
python tools\verify_models.py            # 校验本地 models/ 是否与清单一致（只读）
python tools\fetch_models.py --dry-run   # 列出将要下载的 public 条目
python tools\fetch_models.py             # 下载缺失的 public 条目并逐个校验 SHA-256
python tools\fetch_models.py --only models/silero_vad.onnx   # 只取指定文件
```

- 清单：`tools/model_manifest.json`（39 条，含 `path` / `size` / `sha256` / `availability` / `url` / `license`）
- 校验算法：SHA-256。**每个 public 条目都已在 2026-12-11 实际下载官方文件比对过哈希**，不是照抄文档。
- `derived` / `unknown-source` 条目不会被自动获取，脚本会逐条说明原因。

## 模型分类

### 1. 可公开下载（23 个文件，`availability=public`）

| 路径 | 来源 | 许可 |
|---|---|---|
| `models/silero_vad.onnx` | `raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx` | MIT |
| `models/vad_real_speech_16k.wav`、`vad_real_speech_raw.wav` | `.../snakers4/silero-vad/master/tests/data/test.wav`（两文件字节相同） | MIT |
| `models/g2pw/*`（7 个，含 635 MB `g2pW.onnx`） | `huggingface.co/KakaruHayate/GSV.CPP` → `frontend/g2pw/` | MIT |
| `models/gsv/gsv-refcode.gguf`、`gsv-vocoder-f32.gguf`、`resampy_kaiser_best.bin` | 同上仓库根目录（上游基础权重，未做音色定制） | MIT |
| `models/dfy_origin/*`（10 个） | ModelScope `seed200/MYSIR_DFY_YU1` | **CC BY-NC-SA 4.0（非商用）** |

核对证据（2026-12-11）：

- Silero 两个文件：实际下载官方地址，SHA-256 与本地完全一致。
- g2pw：`g2pW.onnx` 的上游 LFS oid 与本地 SHA-256 一致；其余 6 个小文件逐个下载比对一致。
- gsv 基础权重：`gsv-refcode.gguf` / `gsv-vocoder-f32.gguf` / `resampy_kaiser_best.bin` 与上游 LFS oid 一致。
- dfy_origin：ModelScope 仓库 API 返回的 `Sha256` 与本地 10 个文件全部一致（仓库中另有一个 3.9 GB 的
  `YuVoice-Studio-1.3.0-win64.zip`，本项目未下载，也不需要）。

### 2. 本机派生，公开网络无法下载（11 个文件，`availability=derived`）

| 路径 | 说明 |
|---|---|
| `models/gsv/gsv-ar-q8.gguf`、`gsv-bert-f16.gguf`、`gsv-cond-f16.gguf`、`gsv-dit-f16all.gguf`、`gsv-hubert-f16.gguf` | 由 `s2Gv5turbo.pth` + dfy LoRA 合并后本机导出。上游 `KakaruHayate/GSV.CPP` 提供的是**未含本音色**的基础权重，哈希与本地均不同。重建步骤见 `README.md`「重新导出音色」 |
| `models/gsv/voices/dfy/manifest.json` | 音色装配清单，指向上述本机导出文件 |
| `models/distilled_dfy/ref_best.wav` | ModelScope 参考音频 mp3 的转码副本 |
| `models/distilled_dfy/test_synth*.wav` | 本服务 TTS 合成样例 |
| `models/ref_audio/ref_upload*.wav` | 与 `ref_best.wav` **字节相同**（面板上传副本），非用户本人录音 |

> 这些文件**没有被删除，也没有被上传**。它们无法从公开网络直接下载，只能按 README 的导出流程在本机重建；
> 其中音色相关产物继续受 CC BY-NC-SA 4.0 约束，不得商用。

### 3. 来源待确认（5 个文件，`availability=unknown-source`）

`models/bert_tokenizer/*`（`config.json` / `special_tokens_map.json` / `tokenizer.json` /
`tokenizer_config.json` / `vocab.txt`）。

- 本机由某个 `tokenizer.json` 经 `BertTokenizerFast(...).save_pretrained()` 生成（README「重新导出音色」第 5 步）。
- 与上游 `KakaruHayate/GSV.CPP` 的 `frontend/bert_tokenizer/` 逐文件比对：`config.json`、
  `tokenizer_config.json`、`vocab.txt` **均不相同**，且上游没有 `tokenizer.json` / `special_tokens_map.json`。
- 因此原始 `tokenizer.json` 的确切来源无法从现有材料判定，**需要人工确认**后再补全清单。

## 许可与署名义务

- 音色模型 **yu1大肥鱼** by **@铭言sir**（https://space.bilibili.com/386992101），
  依 **CC BY-NC-SA 4.0** 仅用于非商业研究与演示；来源仓库 `seed200/MYSIR_DFY_YU1`（ModelScope）。
- 任何基于该音色的再生成 / 微调产物须继续以 CC BY-NC-SA 4.0（或兼容协议）授权，保留署名，**不得商用**。
- Silero VAD 与 gsv.cpp 为 MIT。

## 与运行的关系

- `tests/test_vad.py` 中的真实人声用例依赖 `models/vad_real_speech_16k.wav`，缺失时该用例会 skip。
- `tools/check_env.py` 会检查 `silero_vad.onnx` 与 `vad_real_speech_16k.wav` 是否就位。
- TTS 引擎（`engines/gsv/gsv_server.exe`）与 `third_party/gsv_cpp/` 同样不入库：
  前者是可重建的编译产物，后者是上游 `KakaruHayate/gsv.cpp`（MIT）的 vendored 源码。
