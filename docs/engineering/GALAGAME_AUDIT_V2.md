# GalaGame 第二轮审计：能力矩阵与迭代路线（v2 起点）

> 审计时间：2026-12-11 22:05 (+08:00)
> 审计对象：当前工作区 `D:\mote`（v1-mvp 交付态，快照 `v2-baseline`，tree `983f37b9418c3b75`，160 文件）
> 审计方法：逐文件阅读后端实现 + 真实数据库状态 + 真实文件系统探针 + 全量单测基线
> 本文不是交付报告，是**后续自主迭代的依据**：每轮完成后追加"轮次记录"。

---

## 0. 审计基线（已实测）

| 项 | 结果 |
|---|---|
| 工作区快照 | `v2-baseline`，160 文件 / 2,687,239 字节 / tree `983f37b9418c3b75`，`--verify` 0 changed 0 missing 0 added |
| 离线单测 | `pnpm test` → **59/59 pass**，2.5s（无 DB / 无网络 / 无模型） |
| 真实 PG | 5432 在跑，`gala_projects` 2 行：`mote`（233 文件 / 16 单元 / 1412 chunk）、`mote-main`（316 / 16 / 2766） |
| 真实用户数据 | 1 条会话、2 篇讲解，均在 `gala_*` 表；迁移 0007 已应用 |
| 模型凭证 | `MOTE_LLM_API_KEY` **为空** → 真实模型链路仍 **BLOCKED**（不得伪造） |
| 可用扩展 | `pg_trgm` 可用，**无 pgvector** |

## 1. 实现地图（实际代码，不是设计图）

```
ingest/   scanner（只读遍历/忽略/指纹/二进制判定） → classify（role/language）
parse/    registry → typescript(AST) / markdown / package-json / python-lite
analyze/  modules / entrypoints / import-graph / profile / outline（确定性、无 LLM）
knowledge/tokens / chunker / search(BM25+GIN) / evidence(hash 校验)
teach/    prompts / citations / lesson / qa / fake-model
llm.ts    惰性 provider + 可用性 + 验证模式假模型 + 工具预算护栏
api.ts    11 条 /api/galagame/* + store.ts（唯一 gala_* 访问层）
```

依赖方向单向，无循环。数据落 10 张 `gala_*` 表，全部 `project_id` 级联。

## 2. 能力矩阵（对照最终交付标准）

图例：✅ 完成且实测 · 🟡 部分完成 · ❌ 未实现 · ⚠️ 有缺陷

| # | 最终目标能力 | 状态 | 证据 / 缺口（具体到代码与实测） |
|---|---|---|---|
| 1 | 多种资料导入解析 | ⚠️ | 仅 TS/JS/MD/package.json/python-lite。`.txt/.rst/.html` 归为 `unknown/other`；`.pdf/.docx/.xlsx/.pptx` 在 `ingest/ignore.ts:81-86` 被直接忽略。**PDF/书籍完全不可导入** |
| 2 | 文档型知识库可教 | ❌ **P0** | 实测：只含 `01-intro.md / 02-advanced.md / notes.txt / chapters/03-appendix.md` 的语料 → `buildOutline` 返回 **0 个单元**（orientation 的 `push` 因无 README/package.json 证据被丢弃）。后果：**任何纯文档/书籍项目都无讲解入口** |
| 3 | 增量更新 / 变更检测 | ❌ **P1** | `import.ts:122-124` 每次全量 delete+insert；scan 已算 sha256 却从不与库中比较；无 added/changed/removed 统计 |
| 4 | 删除 / 重新索引 | 🟡 | 全量重建可用（A15 实测可复现）；但重建**显式删除 `gala_conversations`（import.ts:124）** → 用户追问历史丢失（P0 数据安全，见 §3.1） |
| 5 | 重复/无效/超大/异常输入 | 🟡 | 超大：2MB 上限、512KB 解析上限、二进制判定；无效：解析错误按文件隔离。重复内容无 sha256 去重；`.txt` 等文本格式未纳入 |
| 6 | 知识大纲（层次清晰） | 🟡 | 代码类大纲 16 单元、证据 32 条全部可校验；**文档类 0 单元**；单文件大文档只取前 1200 字符进检索（`chunker.ts:23-33`），跨章节不可检索 |
| 7 | 知识点/章节/跨文件关系 | 🟡 | 符号 + 文档章节 + 导入图（TS/JS）。文档与代码之间、文档与文档之间无关联；无「引用/依赖/上下游」边 |
| 8 | 语义检索 + 关键词检索 | 🟡 | 关键词 BM25 + 字段权重 + 符号名加权，命中可解释（A4b 实测 top1 正确）。**无语义/向量能力**（PG 无 pgvector，且无模型凭证）。结构邻近（导入图）未参与召回 |
| 9 | 多步骤检索与上下文 | 🟡 | QA Agent 3 工具（search_code / get_symbol / get_file_slice）+ 6 次预算 + 预算耗尽诚实提示。讲解（lesson）为一次性提示，**不检索**，只用单元证据 |
| 10 | 讲解准确完整 | 🟡 | 引用 fail-closed（逐条回读原文比对 sha256），无效引用降级为证据清单。真实模型质量因无 key **BLOCKED** |
| 11 | 连续追问保留上下文 | 🟡 | 最近 8 条消息进 prompt（截断 300 字/条）。无摘要压缩、无 topic 记忆；未知：长对话 token 溢出行为 |
| 12 | 理解上下游知识 | ❌ **P1** | 讲解不注入导入图邻居（调用者/被调用者）、不注入相邻章节，深度上限被钉死在单元证据 |
| 13 | 引用真实准确 | ✅ | `knowledge/evidence.ts` + `teach/citations.ts`；改文件后 `stale=true`；A12 实测 0 伪造路径 |
| 14 | 过期索引/失效引用提示 | 🟡 | 证据接口返回 `stale`；但**重建索引后旧消息中的引用无提示**（消息只存 citations，ui/后端都不重校验）；项目 `status=importing` 时教学端点不拦截 |
| 15 | Agent 自主组织步骤 | 🟡 | 单 Agent + 工具循环；无显式 plan、无多阶段（先大纲后深读）、无失败重规划；工具调用可追踪（toolCalls 落库） |
| 16 | 数据安全 / 崩溃恢复 | ⚠️ | 导入事务原子；`gala_actions` 记录运行/失败。**无并发锁**：两个并发导入同一目录会在 `(project_id, rel_path)`/`(project_id, order)` 唯一约束上互相踩踏；reindex 失败时 `status` 可能永久停留 `importing` |
| 17 | API 契约稳定 | 🟡 | 10/11 端点有 Zod 契约；`/api/galagame/status` 无契约（前端本地宽容 schema）；`galaUnitKind/galaLanguage/galaChunkKind` 为闭集，扩展需同步 |
| 18 | 前端可继续使用 | ✅ | 学习视图 10/10 浏览器验收（v1）；本次仅做增量契约扩展，默认行为不变 |
| 19 | 测试分层 | 🟡 | 59 离线单测 + 真库脚本 + 浏览器 e2e + 真实验收脚本（21 项）。缺：文档语料回归、并发回归、重建保数据回归 |
| 20 | 版本/变更/恢复记录 | 🟡 | v0/v1 快照与手册在；本轮起每轮独立快照 + 变更记录 |

## 3. 最影响最终效果的三项问题（本轮排序）

### 3.1 P0-A：纯文档知识库无法教学（核心链路不可用）

- 实测：4 文件文档语料 → 0 单元；`.txt` 未解析；`.pdf/.docx` 被忽略。
- 最终目标第 1/2 条（多资料、书籍）直接不成立。这是"能不能用"而不是"好不好用"。
- 方案：文本/HTML 抽取 + 章节启发式解析 + 文档型大纲 + 长文窗口切片；PDF/DOCX 需先扩展证据模型（二进制资料的行号语义），单独立项。

### 3.2 P0-B：重建索引删除用户对话（数据安全）

- `import.ts:124` `delete(galaConversations)`；`gala_messages` 级联删除。用户每次点「重建索引」都会**永久丢失全部追问历史**。
- 方案：不删除会话；`gala_conversations.unit_id` 已是 `ON DELETE SET NULL`，重建后会话保留、单元引用自动置空；讲解（派生数据）随单元级联失效是正确的。

### 3.3 P0-C：导入/重建无并发保护（数据一致性）

- 两个并发导入同一 `rootPath` → 唯一约束冲突、状态竞态；reindex 抛错后 `status` 卡在 `importing`。
- 方案：事务级 advisory lock（按 rootPath 哈希）串行化重建；reindex 失败显式落 `failed` + error；教学端点对 `status != ready` 返回明确 409 而不是 500。

> P1（下一轮）：增量重建（sha256 比较 + 复用未变文件的解析结果 + added/changed/removed 统计）、长文档窗口检索已在本轮（P0-A）顺带落地。
> P2（后续）：PDF/DOCX 抽取与二进制证据模型、跨文件上下文（导入图邻居进讲解）、语义/结构混合召回、SSE 流式、测验与掌握度。

## 4. 本轮（R1）范围与验收

| 项 | 内容 | 验收 |
|---|---|---|
| R1-1 | 文本/HTML 摄取：`.txt/.rst/.adoc/.org/.html/.htm` 归 doc，新增 language `text/html` | 单测：分类、行号、章节 |
| R1-2 | 文档型大纲：orientation + 资料清单 + 章节单元（≤20），依赖有序、证据可校验 | 单测 + 真实导入文档语料 |
| R1-3 | 长文窗口切片：单节 >80 行切窗，覆盖全文；HTML 去掉标签后建 token | 单测：窗口覆盖行范围 |
| R1-4 | 重建保留会话/消息 | 真库验收 A16 |
| R1-5 | advisory lock + 失败状态回收 + `project_not_ready` 409 | 真库验收 A17 + 单测错误体 |
| R1-6 | 快照 `v2-r1` + 变更记录 | `--verify v2-r1` 0 差异 |

## 5. 轮次记录

### R1（完成，2026-12-11 14:1x UTC）

- 起点快照：`v2-baseline`（tree `983f37b9418c3b75`）
- 变更与实测：见 `GALAGAME_CHANGELOG.md` R1 条目
- 单测：70/70 pass（新增 11 项文档语料测试）
- 真实验收：`pnpm verify:galagame` → **PASS=24 FAIL=0 SKIP=0**（新增 A16 会话保留 / A17 并发重建 / A18 纯文档语料真实导入）
- 修复 P0：文档语料 0 单元、重建删会话、无并发锁
- 仍 BLOCKED：真实模型（无 API Key）；PDF/DOCX 未实现
- 终点快照：`v2-r1`

### R2（完成，2026-12-12 10:5x +08:00）

- 接管发现：R1 之后上一轮 AI 已开始容器文档抽取（22:14-22:19 落盘 14 处修改 + 6 个新文件），未写变更记录、未建快照、无测试；接管后以 `v2-r2-wip` 快照固化现场，在其基础上完成而非重写。
- 对抗性核查击穿的半成品缺陷：EPUB `<title>` 泄漏进正文（标题重复 + 空章节不可识别）、块边界空行稀释检索、PDF 标 `extracted` 却无抽取器（假装理解）、api.ts 缺 import、A15 验收脚本删除用户项目（12-11 验收运行实际清空了用户会话/讲解）。
- 修复与完成：EPUB 抽取纠正、PDF 诚实降级（`analysisLevel=file` + 明确 parseError）、证据双轨（哈希=原始字节 / 行号=抽取文本 / locator=抽取器页标签）、17 项离线单测、A19 真实导入验收、A15 隔离化重写。
- 单测：**87/87**（70→87）；真实验收：**PASS=25 FAIL=0 SKIP=0**（新增 A19）。
- 真实材料：《Alice's Adventures in Wonderland》真实 EPUB 全链路（导入→大纲→检索→证据带章节定位）；规范构造的真实 DOCX fixture。
- 仍 BLOCKED：真实模型（无 API Key）；PDF 抽取（下一轮，用成熟库）。
- 终点快照：`v2-r2`

### R3-B / Phase B（完成，2026-12-12）

- 引用可读性：mote 引用带 resourceTitle+sourceWorkspace；learn 视图证据面板与角标 hover 展示资料身份
- 真实论文验证（ar5iv《Attention Is All You Need》）暴露并修复 R1 HTML 证据=标签缺陷：HTML 加入双轨模型
- 单测 96/96；验收 PASS=25 FAIL=0 SKIP=1；Git 首提交 `7c1bba4`，快照 `v3-b`
- 阻塞不变：两把密钥空（讲解 llm_unavailable 诚实拒绝）；git 无远程

### R3 候选（按价值排序）

| 优先级 | 事项 | 理由 |
|---|---|---|
| P0 | PDF 文本抽取：引成熟库（pdfjs-dist 或 unpdf），页标签作 locator，真实中文 PDF 验证 | 最终目标明确列出 PDF/书籍；当前 PDF 被诚实标记为未抽取 |
| P1 | 增量重建（sha256 比较，复用未变文件解析结果，记录 added/changed/removed） | 大仓库重扫成本；「内容变更检测」交付项 |
| P1 | 跨文件上下文（导入图 1 跳邻居 + 相邻章节进入讲解证据） | 「理解上下游知识」缺口 |
| P1 | 真实 Word 生成的复杂 DOCX 验证（脚注/批注/图文混排） | 本轮 fixture 为最小合法 DOCX |
| P2 | 混合语料大纲（代码 + 文档同时存在时也给出资料章节单元） | 文档分支只在纯文档语料触发 |
| P2 | 重复内容去重（同 sha256 只解析一次） | 书籍/资料库常见副本 |
| P2 | SSE 流式讲解/追问 | 30-60s 一次性返回体验差 |

