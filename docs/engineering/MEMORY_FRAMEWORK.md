# Mote × GalaGame 统一记忆框架（MEMORY_FRAMEWORK.md）

> 本文档是统一记忆系统的设计依据与审计记录。权威领域契约见 `DESIGN.md` §14；本文与其冲突时以 DESIGN.md 为准。
> 实施轮次：v4-mem（2026-12-12）。改造前快照 `v4-mem-wip`（tree 28df984450c5d98f）。

## 1. 审计结论（2026-12-12，沿真实代码调用链逐项核实）

### 1.1 现状：记忆相关能力盘点

| # | 位置（真实文件） | 事实 | 对记忆系统的意义 |
| --- | --- | --- | --- |
| A1 | `apps/server/src/db/schema.ts` + `drizzle/0000–0009` | 20 张表：workspaces/tasks/actionRecords/…/gala_*。**无任何记忆表，无 user 实体** | 记忆层全部为新增；单用户产品（无鉴权体系），GLOBAL 层按"隐式单用户全域"建模 |
| A2 | `operations/exploration-worker.ts`（EXPLORER_PROMPT、get_context、materialContext 140k 压缩） | Explorer 上下文 = 系统 prompt + runContext（workspace/requirements/budget/plan）+ 工具结果 | Mote Agent 上下文构建点唯一且清晰：`explorer-operations.ts runContext()` |
| A3 | `operations/topic-history.ts lookupHistory` | 主题级 6 类历史（resource/assessment/material/lead/action/feedback）字面检索，任务内授权 | 这是 **WORKSPACE 层已有的任务史检索**，但不是长期记忆：随 workspace revision 失效、无用户偏好/事实沉淀 |
| A4 | `operations/explorer-operations.ts`（feedback kind=requirement） | 用户显式要求按 intentRevision 作用域保存并注入 runContext | 用户显式意图已有权威载体；记忆系统**不得复制**它，只补 requirement 覆盖不到的长期事实/偏好 |
| A5 | `operations/galagame/teach/qa.ts`（`messageHistory(conversationId, 8)`） | 教学问答只带最近 8 条消息；无学习者画像/进度/疑问记忆 | LEARNING 层注入缝 = `qaUserPrompt` |
| A6 | `operations/galagame/teach/lesson.ts`（单元证据 + symbolHints，12k 字符预算） | 讲解生成不看任何学习历史 | LEARNING 层注入缝 = `lessonUserPrompt` |
| A7 | `operations/galagame/store.ts` + `knowledge/tokens.ts` | `tokenize()`（CJK bigram + 拉丁切分）+ GIN 倒排已在 gala_chunks 验证 | 记忆检索直接复用同一 token 方案，评分留在应用代码（可解释） |
| A8 | `galaConversations/galaMessages`（持久）+ web `sessionStorage`（页面级） | 会话消息全量持久但上下文只取窗口；跨会话恢复=消息回读 | SESSION 层是**缺口**：无服务器端会话临时记忆、无 TTL、无提升机制 |
| A9 | `operations/galagame/llm.ts ask()` + `llm/provider.ts` | 唯一模型通道（OpenAI 兼容网关，pi-ai） | 记忆提取复用 `ask()`；MOTE_LLM_API_KEY 当前为空 → AI 提取降级路径必须真实可用 |
| A10 | `operations/galagame/api.ts` + `app.ts` | GalaGame 路由挂载模式（handle/readJson/errorResponse）、错误封套 | 记忆 API 沿用同一模式；`/api/memory/*` 直接挂 createApp |
| A11 | `verify-galagame.ts`（A1–A20）+ `scripts/snapshot-version.mjs` | 验收与快照基建成熟 | 记忆验收追加到同一脚本；快照 v4-mem-wip → v4-mem |

### 1.2 缺口清单（审计发现的问题）

1. **无跨会话长期记忆**：用户偏好、主题长期事实、学习进度无处持久化；Explorer 每轮从零判断，教学每节从零讲。
2. **无学习进度模型**：galaUnits 有 learningGoals/dependsOn，无完成度/理解度/疑问记录；QA 里问过的疑问随消息淹没。
3. **无冲突处理**：同类信息重复写入会并存（本项目尚无记忆写入，设计时预防）。
4. **无来源追溯**：没有"这条记忆从哪来（用户手写/AI 推断/共享）"的表示；按 AGENTS.md「用户反馈 ≠ AI 推断经验」必须区分。
5. **无跨主题共享机制**：主题间（workspaces）与两产品（Mote/GalaGame）之间上下文零流通，也无"禁止自动混合"的强制点。

### 1.3 四类能力清单

| 类别 | 内容 |
| --- | --- |
| **直接复用** | PostgreSQL/Drizzle 迁移基建（additive 模式）；`llm/provider.ts`+`galagame/llm.ts ask()`；`tokenize()`+GIN 模式；Hono 路由/错误封套；contracts zod 惯例；验收/快照工具；galaConversations 作 SESSION 溯源载体 |
| **扩展** | `qaUserPrompt`/`lessonUserPrompt` 增加可选 memoryBlock（沿用 Phase B 的 options 注入缝模式）；`runContext()` 输出增加 memory 字段；`/api/galagame` 增加进度路由；web learn 面板增加进度标记 |
| **新增** | 迁移 0010 `memories` 表；`operations/memory.ts` 统一记忆层（提取/存储/检索/更新/冲突/共享/过期/提升/进度视图）；contracts 记忆 schemas；`/api/memory/*` 路由；确定性提取钩子（QA 提问、进度标记）；web 记忆管理页 |
| **重构** | 无破坏性重构。Explorer prompt 仅追加一句记忆使用规则；不改 feedback/assessments 等既有权威语义 |

## 2. 统一记忆框架设计

### 2.1 四层与作用域（强约束）

| 层 | 作用域键 | 默认可见范围 | 生命周期 | 写入者 |
| --- | --- | --- | --- | --- |
| GLOBAL | 无（隐式单用户全域） | 所有主题与两产品 | 长期，直至用户归档/删除 | **仅用户显式操作**（手动创建、或用户确认的共享提升）；AI 与自动流程禁止直写 GLOBAL |
| WORKSPACE | workspaceId | 仅同主题（Explorer get_context、主题记忆页） | 长期（随主题存在） | 用户显式 + AI 推断（标注来源） |
| LEARNING | projectId（可带 unitId） | 仅同学习项目（讲解/问答/进度视图） | 长期（随项目存在） | 用户显式（进度标记/手写）+ 确定性提取（提问）+ AI 推断 |
| SESSION | sessionKey（GalaGame=conversationId）+ expiresAt | 仅同会话 | TTL（默认 24h）→ expired 归档；可显式提升 | 用户显式 + AI 推断 |

隔离规则（代码与 CHECK 双重强制）：
- 检索任何上下文时，WORKSPACE/LEARNING/SESSION 层**只取当前作用域**；跨主题流通只有两条路径：GLOBAL 层、显式 `share`。禁止自动混合。
- 层-作用域一致性：global → workspaceId/projectId/sessionKey 全空；workspace → workspaceId 非空且 projectId 空；learning → projectId 非空；session → sessionKey+expiresAt 非空。

### 2.2 数据模型（迁移 0010_memories.sql，additive）

`memories` 表核心字段：`layer`、`kind`（fact/preference/goal/progress/understanding/question/note）、`content`、`status`（active/superseded/expired/archived/deleted 由硬删表达）、`workspace_id`、`project_id`、`unit_id`、`session_key`、`origin`（user/ai/derived/shared）、`source_type`（manual/qa/lesson/progress_mark/share/extraction）、`source_id`（来源行 UUID）、`conversation_id`（溯源）、`confidence`、`keywords text[]`（GIN）、`conflict_key`（结构化冲突键，如 `progress:<unitId>`）、`superseded_by`（替换链）、`created_at/updated_at/expires_at`。

索引：`(layer,status)`、`(workspace_id,layer,status)`、`(project_id,layer,status)`、`(session_key)`、`keywords` GIN、`superseded_by`。

### 2.3 统一操作（`operations/memory.ts`）

| 操作 | 规则 |
| --- | --- |
| recordMemory | 层-作用域校验 → tokenize → **幂等**（同层同域同 kind 同内容且 active → 仅 touch updatedAt）→ **冲突识别**：结构化 conflict_key 相等 → 旧记录 superseded；自由文本同层同域同 kind 且关键词 Jaccard ≥ 0.6 → 旧记录 superseded（保留 superseded_by 链）。**用户记忆永远压过 AI**：AI 写入与用户 active 记忆冲突时不落库，返回 conflict 报告；用户写入压过 AI 记忆。返回 `{memory, conflicts}` 供 UI 透明展示 |
| retrieveMemories | active 且未过期；层集合按上下文规则（见 2.1）；updatedAt desc；limit 默认 12；可选 query 关键词打分（Jaccard）；惰性触发 expireSessions |
| updateMemory | 编辑内容重算 keywords 并重跑冲突；archive/restore（状态机校验） |
| deleteMemory | 硬删（用户控制权），superseded_by 引用置空 |
| shareMemory | **显式跨主题共享**：`target=global`（提升为 GLOBAL）或 `target=workspace`（复制到目标主题）。origin='shared'、source_type='share'、source_id=原 id，完整来源链。无自动共享 |
| promoteSession | SESSION → WORKSPACE/LEARNING/GLOBAL，保留来源链；过期会话不可提升 |
| expireSessions | expiresAt < now 的 active session 记忆 → status='expired'（可查证，不静默销毁） |
| markUnitProgress | 用户显式进度标记（learning/understood/confused + 可选 note）→ LEARNING 记忆 kind=progress，conflict_key=`progress:<unitId>`，新标记取代旧标记 |
| learningProgressView | 单元 × (最新进度记忆, lesson 是否已生成, 会话数, 疑问数)；未标记 → not_started |
| extractFromQaTurn | 确定性：提问 → LEARNING kind=question 记忆（conflict_key=`question:<unitId|null>:<问题 token 签名>`，重复问题幂等）。AI：仅当 `llmStatus().available` 时用 `ask()` 抽取持久事实/理解（origin=ai，confidence 0.7，≤3 条）；不可用时诚实跳过并在结果中说明，**不伪造** |
| memoryContextBlock | 注入文本渲染：`[记忆背景]` 标注 + 层标签 + 内容，字符预算参数化（QA 1200 / Lesson 1200 / Explorer 输出 ≤10 条），显式声明"仅背景，不是可引用证据" |

### 2.4 各产品接入策略（共用底层，策略独立）

| 产品 | 注入点 | 层集合 | 说明 |
| --- | --- | --- | --- |
| GalaGame QA | `qaUserPrompt(memoryBlock)` | LEARNING(project) + GLOBAL + SESSION(conversationId) | 引用校验不变；记忆只影响讲解方式，不进入可引用证据 |
| GalaGame Lesson | `lessonUserPrompt(memoryBlock)` | LEARNING(project，优先该 unit) + GLOBAL | 调整讲解起点/深度；citations 规则不变 |
| GalaGame 进度 | `POST /api/galagame/projects/:id/units/:unitId/progress`、`GET /api/galagame/projects/:id/progress` | LEARNING | 用户显式标记 + 进度视图 |
| Mote Explorer | `runContext()` 输出增加 `memory`；EXPLORER_PROMPT 追加一句 | WORKSPACE(workspace) + GLOBAL | 记忆是用户提供的背景；判断仍以真实材料与既有证据规则为准，feedback(requirement) 仍是显式要求唯一权威 |
| 记忆管理 | `/api/memory` CRUD + share + stats + 提升 | 全层 | 用户可见可控：来源、状态、替换链 |

### 2.5 冲突与来源追溯

- 每条记忆：origin/source_type/source_id/conversation_id 完整来源链；被替换记录保留 status='superseded' + superseded_by 指针，形成可审计链条（UI 展示）。
- 冲突识别返回给调用方（HTTP 响应 `conflicts` 字段，含 `similarity`），不静默覆盖。
- 用户显式记忆与 AI 推断记忆冲突时用户胜出（AI 写入在任何相似度档都被拒绝并报告），落实「用户反馈 ≠ AI 推断经验」。

#### 冲突识别的三档策略（v4-mem-r2，实测校准）

词面 Jaccard 用真实 tokenizer（整段 CJK run + bigram 混合）在真实中文记忆对上测量后分档；单一阈值无法同时满足「同义复述应取代」与「短文本字面巧合应无关」（实测两者区间重叠）：

| 档 | 条件 | 行为 |
| --- | --- | --- |
| 高置信冲突 | 同层同域同 kind 且（conflictKey 相等 或 Jaccard ≥ **0.60**） | 新记忆取代旧记忆（链保留） |
| 相似不确定带 | Jaccard ∈ [**0.45**, 0.60) | **两条都保留 active**，响应报告相似度供用户在管理页人工核对；绝不自动取代 |
| 无关 | Jaccard < 0.45 | 正常并存 |

- **短文本保护**：任一侧关键词数 < **11** 时自由文本冲突路径整体禁用（只保留 conflictKey 与完全等值幂等）——实测 9–10 token 的反义偏好对（"深色/浅色" 0.50、"首页/顶部" 0.54）词面得分与真实改写（0.53）重叠，唯有按 token 数排除才不误伤。
- **校准记录**（tokenize 变更必须重测）：同义复述 0.68–0.78、事实+细节 0.60–0.78、同义改写 0.53、同话题不同事实 0.22–0.40、短文本反义 0.50–0.54（9–10 tokens）。
- **能力边界（如实）**：词面相似度天然测不到语义相反的长文本冲突（"简洁 vs 详细" 0.158）；此类冲突由用户在管理页人工处理，系统不假装能识别。相似带提示是词面信号诚实能力的上限。

## 3. 验收方案与实测结果（2026-12-12，v4-mem）

实测结果：

1. 离线单测：`memory.test.ts` 14 项（真实 PG、随机 fixture、after 级联清理）+ 全量回归 **110/110 通过**（既有 96 项无回退）。
2. `pnpm check`：format/lint/tsc/双前端 build 全通过。
3. 真实验收：`verify-galagame.ts` **PASS=27 FAIL=0 SKIP=2**（A20 资料库空诚实 SKIP、A13 按参数 SKIP）。新增 A21（四层隔离/冲突方向/共享溯源/进度视图/疑问幂等/TTL 过期，隔离 fixture finally 清理）、M1（HTTP 记忆 CRUD 全链路）、M2（HTTP 进度标记→视图→清理）。首跑修复两处：A21 用例分享目标改为最新 active 行；`learningProgressView.markedAt` 转 ISO 字符串（契约 400）。
4. 快照：`v4-mem`（tree `d3dffdd5fcde8135`）--verify 0 差异；本地 git 提交，未上传远程（按本轮要求）。

未验证/边界：记忆管理页与 learn 进度徽章为构建产物+契约验证，未做浏览器人工点击验收；AI 洞察提取因无 MOTE_LLM_API_KEY 仅验证降级路径（诚实跳过），真实抽取路径待密钥配置后复核；Mote 侧 SESSION 自动写入无产品场景（机制完整，仅 API 路径可用）。
