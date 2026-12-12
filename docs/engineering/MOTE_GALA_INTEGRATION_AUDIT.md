# Mote × GalaGame 联合架构审计与接入方案（2026-12-12）

> 产品定位校准后的第一份联合审计。**Mote = 知识资源中心**（搜索引擎、个人资料库、主题管理）；**GalaGame = AI 学习模块**（知识拆解、循序讲解、互动、个性化节奏）。两者独立可用，可共享 Mote 的主题与资料库；不是强制前后流程。

## 1. 架构现状

### Mote（知识资源中心）
- **主题** = `workspaces`（用户原话目标 `need_text`/`information_goal_text` + `intent_revision`/`decision_revision` 修订权威）
- **资料库** = `resources`（canonical_url 全局身份）→ `snapshots`（真实取得正文；`material_kind: page_text|structured`；(content_id, fingerprint) 唯一去重）→ `workspace_resources`（主题内状态：bookmarked/hidden/readAt/首发序）
- **评价** = `assessments`（Explorer 逐资源 accept/reject/uncertain + whyUseful/novelty/limitations）
- **探索** = pg-boss worker + Explorer（Search/Read/Explore/Track 工具）；获取依赖 `DEEPSEEK_SEARCH_API_KEY`/`DEEPSEEK_FETCH_API_URL`（**当前未配置**）
- **界面** = 发现流 workbench、资源视图、只读 Inspector
- **数据库实测**：`workspaces=1`，`resources=0`，`snapshots=0` —— 资料库实际为空

### GalaGame（AI 学习模块，R2）
- 独立导入：本地目录（`gala_projects.root_path` 唯一身份）→ scanner/classify → 解析（TS AST / md / html / DOCX / EPUB 抽取；PDF 诚实降级）→ GIN+BM25 检索 → 确定性大纲（orientation/structure/flow/…）→ 讲解/追问 + fail-closed 引用（sha256+行号+locator；`gala_texts` 双轨坐标系统）
- 快照 `v2-r2`（tree `cc9ccbe6ddc80979`）`--verify` 0 代码差异；93 项单测（本轮后）、真实验收 PASS=25 FAIL=0

## 2. 重复建设与可复用能力

| 模块 | Mote | GalaGame | 判定 |
|---|---|---|---|
| 内容快照 | `snapshots`（URL 正文+指纹） | `gala_texts`（抽取文本） | **可复用**：Mote 快照正文 = GalaGame 语料（本轮已接通） |
| 读证据 | read-evidence（读了哪个快照） | evidence（sha256+行号+locator） | **互补**：Mote 证明读过 → GalaGame 证明教了哪几行 |
| 检索 | 外部搜索（DeepSeek） | 本地 BM25 | 语料域不同，**不合并** |
| 动作记录 | `action_records` | `gala_actions` | 接受的小重复（不同生命周期域），不合并 |
| 评价 | `assessments`（资源价值） | `gala_units`（教学大纲） | 用途不同，**不合并** |
| LLM | `llm/provider.ts` | 已共用 | 已复用 |
| 版本快照 | content fingerprint | workspace 文件快照 | 不同层，不合并 |

**结论：无大规模重复建设；缺口是两者此前零连接。**

## 3. 目标架构与数据关系（已实现 Phase A）

```
Mote (资料权威源)                        GalaGame (派生索引 + 学习记录)
├─ workspaces (主题) ──────只读引用──→  ├─ gala_projects.source_kind='mote_workspace'
├─ resources/contents/snapshots ──只读→ │   root_path='mote-workspace:<workspaceId>'（幂等重建身份）
└─ assessments/workspace_resources      ├─ gala_files/texts/chunks/docs/units（物化副本，可重建）
                                        └─ gala_conversations/messages/lessons（GalaGame 独有）
```

**所有权与隔离规则**
- GalaGame 对 Mote 表**只读**；唯一访问函数 = `operations/library.ts:readWorkspaceMaterials`（按 `workspace_resources.snapshot_id` 取该主题实际收到的最新可读快照，跨主题共享资源不串版本）
- 删 GalaGame 学习项目只删 gala_*；Mote 资料真身不动
- 删 Mote 主题 → 已导入学习项目按物化副本继续可用；重导入报错明确
- GalaGame 独立目录导入路径（`source_kind='directory'`）完全不变

**引用与陈旧性**
- 虚拟文件：`mote/<resourceId>/<标题slug>.md`；资源标题合成为文档一级标题（大纲获得真实标题）
- sha256 覆盖被索引的合成文本（即引用坐标系统本身）；Mote 快照内容更新 → 重导入 → 新 sha256 → 旧引用诚实 `hash_changed`/`missing`，绝不静默重绑
- 证据模型新增 `virtual` 标记：mote 语料无磁盘根，`gala_texts` 即内容权威；`extractedTextsFor` 按 project.sourceKind 自动注入

## 4. R2 能力保留 / 调整 / 停止

- **保留全部**：抽取/索引/大纲/教学/证据双轨/验收体系（GalaGame 专注教学的本体）
- **调整**：`gala_projects.source_kind`（迁移 0009）；导入管线抽出共享 `importFileSet`；证据 `virtual`
- **不做**：知识图谱、第二套 Agent 基建、pgvector、跨产品重复搜索、合并两套动作/评价表（无对应学习体验收益）
- **顺延**：PDF 抽取归入 Mote 收录能力建设期（C 阶段），避免在 GalaGame 重复造资料获取

## 5. 分阶段路线与验收

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| **A** | Mote 语料接入（迁移 0009 + library 只读访问器 + mote-source 合成 + importMoteWorkspace + API union + virtual 证据 + A20） | 93/93 单测；A20（资料库空时诚实 SKIP）；PASS=25 FAIL=0 | ✅ 2026-12-12 |
| B | 教学引用打通 mote 文件 locator 展示；learn 视图标注来源主题 | 真实资料讲解引用可回读 | 待做 |
| C | Mote 收录本地文件（PDF/DOCX）→ GalaGame 复用抽取器；双向「开始学习」入口 | 真实 PDF 从收录到教学全链路 | 待做 |
| D | 工作台 UI 集成（主题页一键进入学习） | 浏览器交互验收 | 待做 |

**当前阻塞（需用户决定）**
1. `DEEPSEEK_SEARCH_API_KEY` 空 → Mote 无法产生真实阅读快照，A20 真实数据路径 BLOCKED（设计上诚实 SKIP）
2. `MOTE_LLM_API_KEY` 空 → 真实模型教学质量持续 BLOCKED（不伪造）
3. 工作区无 git 仓库与远程配置 → 「提交并推送 GitHub」无法执行

## 6. 数据丢失复盘（只读核查结论）

- 12-11 22:09–22:11，R1 版 verify 脚本 A15 `delete from gala_projects` 级联删除用户 1 条会话 + 2 篇讲解；无 DB 备份，**不可恢复**。R2 已根治（A15 隔离化 + A20/A15 均自带清理且零接触用户项目）
- 当前 `gala_conversations=3` 为 12-12 验收运行（A16）的 fixture 残留，非用户数据，可清理
