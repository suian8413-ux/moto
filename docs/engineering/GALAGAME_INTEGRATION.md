# GalaGame：Mote 内部知识学习模块的集成架构（v1 定稿）

> 日期：2026-12-11
> 状态：**已实施依据**（本文档为施工权威；`docs/PRODUCT.md` / `docs/DESIGN.md` 仍是产品与领域语义的上级权威）
> 上游材料：`D:\GalaGame\docs\01-mote-audit.md`（Mote 深度审计，已完成）、`D:\GalaGame\docs\02-galagame-v1-plan.md`（GalaGame v1 设计与 Sprint 1 计划）
> 基线快照：`.local/galagame-versions/v0-baseline`（108 文件，tree `3257a010db7f2b18`）

---

## 0. 一句话结论

**GalaGame 是 Mote 内部的一个知识学习模块**，不是第二个产品、不是第二个服务、不是第二个数据库。
它把「导入一份真实资料 → 结构化理解 → 生成学习大纲 → 基于原文讲解 → 连续追问 → 可复核」做成 Mote 内部的一条纵向链路，
并**复用 Mote 已有的契约层、数据库、Agent 循环、模型调用、HTTP 层和前端外壳**。

原始资料（被学习的项目/文档）**永远只读**；所有分析产物写入 Mote 自己的 PostgreSQL。

---

## 1. 为什么修订原 v1 计划（架构层面的 P0）

原计划（`02-galagame-v1-plan.md`）把 GalaGame 设计成独立仓库 `D:\GalaGame`，自带 Hono server、Vite 前端、
JSON 文件存储、自建倒排索引。它作为**技术探索**是合理的，但与本轮口径冲突：

| # | 原计划 | 问题 | 修订后 |
|---|---|---|---|
| **P0-1** | 独立仓库 + 独立 server/web 进程 | GalaGame 是 Mote 的知识学习模块，独立进程会产生第二套 HTTP 层、第二套 UI 外壳、两处鉴权、两处错误语义 | 作为 `apps/server/src/operations/galagame/` 模块 + `apps/web` 内视图，走同一个 `/api` 与同一个 5173 外壳 |
| **P0-2** | 文件系统 JSON（`data/sources`、`data/analysis`） | 与「复用 Mote 现有数据库」冲突；`D:\mote-main` 规模下 JSON 无法查询、无法并发写、无法约束唯一性 | Mote 现有 PostgreSQL + Drizzle，**仅新增 `gala_*` 表**（additive migration 0007） |
| **P0-3** | 自建倒排索引 `index.json` | 重复建设；Mote 的 PG 已能提供持久化与并发 | `gala_chunks.tokens text[]` + **GIN 索引**，打分在应用层做（BM25 变体），索引本身由 PG 维护 |
| **P0-4** | 无并发写保护（单进程假设） | Mote 已有 API 进程 + 未来可能多进程 | 唯一约束 + 事务（`gala_projects.root_path` 唯一、`gala_units(project_id,order)` 唯一、`gala_lessons.unit_id` 唯一） |
| **P0-5** | `llm/provider.ts` 在 import 期 `throw` | 无模型配置时整个学习模块甚至连「导入/大纲/浏览」都会崩，违反「无模型必须降级」 | 新增 `galagame/llm.ts`：**惰性加载 + `available` 标志**；无 key 时只读能力全部可用，讲解/追问返回 `llm_unavailable`(503) |
| **P0-6** | 引用校验失败「重试 1 次 → 降级」 | 方向正确，但降级内容若不落库标记，用户会误以为是 AI 讲解 | 保留 fail-closed：每次引用都重新读原文 + sha256 比对；不可验证的引用直接剔除并标记 `degradedFrom`；正文头显式声明降级 |

### P1（实现细节修正）

- **P1-1 行号**：TS AST 用 `sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1`，**1-based**；符号按 `startLine, kind, name` 稳定排序（确定性，可复现）。
- **P1-2 噪声分层**：`node_modules/dist/.git/.local/.workbuddy/.probe-playwright/__pycache__/venv/models/third_party` 默认忽略；`vendor/asset/generated` 角色默认不进入大纲。Mote 的 `services/voice-inference`（4,087 文件、6 GB 模型）必须被这条规则挡在索引之外。
- **P1-3 降级矩阵**：见 §6，任何一步失败都不得让其他能力不可用。
- **P1-4 路径校验**：只接受存在的**目录**绝对路径；拒绝含 `..` 的段；不跟随符号链接；`IMPORT_MAX_FILES` 与单文件大小上限显式报错而非静默截断。
- **P1-5 原始资料零写入**：扫描层只做 `readdir` / `readFile` / `stat`；验收脚本在导入前后对 `D:\mote` 取 sha256 清单并 diff，作为硬断言。

---

## 2. 模块边界

```
┌──────────────────────────── Mote（单一产品） ────────────────────────────┐
│                                                                          │
│  apps/web  ── 既有工作台（主题/发现/资料）                                 │
│           └─ 学习视图（?view=learn）：导入 → 大纲 → 讲解 → 证据 → 追问     │
│                                                                          │
│  apps/server（同一个 Hono app）                                          │
│    ├─ 既有：workspaces / tasks / explorer / inspector / tts              │
│    └─ 新增：operations/galagame/**  ← GalaGame 模块（本文件约束的边界）    │
│         ├─ ingest   只读扫描/分类/指纹（不写被学习目录）                   │
│         ├─ parse    TS AST / Markdown / package.json / python-lite       │
│         ├─ analyze  模块、入口、导入图、画像、确定性大纲                   │
│         ├─ knowledge 切片、PG 倒排、检索、证据校验                        │
│         ├─ teach    讲解生成（引用校验）、追问 Agent（Pi Agent Core）      │
│         └─ llm      惰性模型加载 + 可用性判定（复用 llm/provider.ts）      │
│                                                                          │
│  packages/contracts ── 唯一 Zod 契约源（新增 galagame 段）                 │
│  PostgreSQL ────────── 既有 11 表不动；新增 gala_* 10 表（迁移 0007）      │
└──────────────────────────────────────────────────────────────────────────┘
        │ 只读（绝不 write/rename/unlink）
        ▼
  被学习的资料目录：D:\mote（标准对象） / D:\mote-main（规模对象）
```

**反向依赖禁止**：`ingest → parse → analyze → knowledge → teach → api`，只允许单向；`contracts` 不依赖任何 app 代码。

---

## 3. 复用矩阵（哪些是新写的，哪些是继承的）

| 能力 | Mote 现状 | GalaGame 的处理 |
|---|---|---|
| HTTP 层 | Hono + `app.ts` 21 条路由 + 两套鉴权 | **复用**：新增 `/api/galagame/*`，沿用同一 app、同一 `onError`、同一 UUID 守卫 |
| 契约 | `packages/contracts` 330 行 Zod | **复用并扩展**：所有新 DTO/入参/工具参数都加在这一份里 |
| 数据库 | PG 17 + Drizzle 0.45，11 表 | **复用**：新增 `gala_*` 表；不动既有表、不改既有迁移 |
| 模型调用 | `llm/provider.ts`（OpenAI 兼容网关） | **复用**：`galagame/llm.ts` 惰性 `import()` 它；不复制第二份 provider |
| Agent 循环 | `@earendil-works/pi-agent-core` 的 `Agent` | **复用**：追问用同一个 Agent 类 + 同一套 `z.toJSONSchema` 工具范式；不引入 LangChain |
| 前端外壳 | React 19 + Vite 8，`app.tsx` 单文件路由 | **复用**：同一 5173、同一 `/api` 代理、同一套 CSS 变量；`main.tsx` 按 `?view=learn` 切换视图，`app.tsx` 只加一个入口链接 |
| 测试分层 | `node:test`（离线）、真 DB 脚本、浏览器 e2e、真实网络 | **复用**：新增离线单测 + 真库集成；验收脚本单独在 `scripts/` |
| 证据纪律 | 「引文必须是正文子串」+ 不可变 snapshot | **继承为硬约束**：`EvidenceRef {path, startLine, endLine, sha256}`，读取时重新读文件校验 hash |
| 后台队列 | pg-boss + worker | **不用于 GalaGame**：学习是请求/响应 + SSE，导入是一次性前台任务；少一条常驻依赖 |
| 只读抓取层 | `operations/acquisition.ts`（公网 https） | **不复用**：学习对象是本地文件系统，URL 安全策略不适用 |

**没有新增任何第三方依赖。** AST 直接用 `typescript`（仓库已锁 5.9.3，提升为 server 依赖）；
Markdown 结构用行级状态机；索引由 PG GIN 承担。

---

## 4. 数据契约（`gala_*`，10 表）

| 表 | 主键/唯一 | 关键列 | 语义 |
|---|---|---|---|
| `gala_projects` | `id`；`root_path` 唯一 | `name`、`status`（importing/ready/failed）、`schema_version`、`stats` jsonb、`profile` jsonb、`error` | 一次「导入一个资料目录」 |
| `gala_files` | `id`；`(project_id, rel_path)` 唯一 | `role`、`language`、`bytes`、`lines`、`sha256`、`mtime_ms`、`analysis_level`、`parse_error` | 只读快照清单（**不存正文副本**） |
| `gala_symbols` | `id` | `file_id`、`kind`、`name`、`exported`、`start_line`、`end_line`、`signature`、`doc_summary`、`parent` | TS/JS 顶层与类方法符号 |
| `gala_docs` | `id` | `file_id`、`level`、`title`、`start_line`、`end_line` | Markdown 标题段 |
| `gala_imports` | `id` | `from_file_id`、`specifier`、`to_file_id`、`external`、`resolved`、`confidence` | 跨文件导入边 |
| `gala_chunks` | `id` | `kind`(symbol/doc_section/file_head)、`file_id`、`symbol_id`、`start_line`、`end_line`、`text`、`tokens text[]`(GIN) | 检索切片 |
| `gala_units` | `id`；`(project_id, order)` 唯一 | `kind`、`title`、`summary`、`learning_goals` jsonb、`evidence_refs` jsonb、`depends_on` jsonb、`source` | 确定性教学单元 |
| `gala_lessons` | `id`；`unit_id` 唯一 | `body`、`citations` jsonb、`model` jsonb、`degraded_from`、`created_at` | 讲解产物（可重建） |
| `gala_conversations` / `gala_messages` | `id` | `project_id`、`unit_id`、`role`、`text`、`citations`、`tool_calls` | 连续追问 |
| `gala_actions` | `id` | `project_id`、`operation`、`status`、`input_summary`、`result_summary`、`error`、起止时间 | 学习侧操作记录（错误与恢复的证据） |

**为什么不做「Symbol 一行一个 JSON 文件」**：`D:\mote-main` 有 220 个 TS/TSX、6.4 万行，符号数 5,000+；
关系表 + 索引是 PG 的本职，且 `(project_id, rel_path)`、`(unit_id)` 的唯一约束直接提供了幂等。

**原始 / 派生分离**：`gala_files` 只有路径、大小、hash、行数 —— 它证明「我读过哪一版」；
正文永远从被学习目录按需读取，绝不复制成第二份真相。删除 `gala_*` 行即可从目录完整重建。

---

## 5. HTTP 契约（`/api/galagame`，10 条）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/galagame/projects` | `{rootPath, name?}`；只读导入 + 解析 + 索引 + 大纲；返回统计与状态 |
| GET | `/api/galagame/projects` | 已导入项目列表 |
| GET | `/api/galagame/projects/:id` | 项目画像（模块/入口/依赖/能力/统计） |
| POST | `/api/galagame/projects/:id/reindex` | 全量重建（v1 唯一重建方式） |
| GET | `/api/galagame/projects/:id/outline` | 教学单元列表 |
| GET | `/api/galagame/projects/:id/files` | 文件分组（按 role）+ 计数 |
| GET | `/api/galagame/projects/:id/search` | `q` 检索切片（符号/文档/全文），返回证据与命中解释 |
| GET | `/api/galagame/projects/:id/evidence` | `path&start&end` 读原文 + hash 校验 + `stale` 标记 |
| POST | `/api/galagame/projects/:id/lessons` | `{unitId, regenerate?}` 生成/读取讲解（含 citations 与 `degradedFrom`） |
| POST | `/api/galagame/projects/:id/conversations` + `/messages` | 新建会话 / 追问（Pi Agent，最多 6 步工具循环） |

错误码统一 `{error:{code,message}}`：`invalid_input`(400)、`not_found`(404)、`evidence_stale`(409)、
`import_failed`(422)、`llm_unavailable`(503)、`internal`(500)。

---

## 6. 降级矩阵（无模型配置时的行为，硬性要求）

| 能力 | 无 LLM | 有 LLM 但调用失败 |
|---|---|---|
| 导入 / 扫描 / 解析 / 索引 | ✅ 可用 | ✅ 可用 |
| 项目画像 / 文件树 / 检索 | ✅ 可用 | ✅ 可用 |
| 学习大纲 | ✅ 可用（确定性，不调模型） | ✅ 可用 |
| 证据原文 + hash 校验 | ✅ 可用 | ✅ 可用 |
| AI 讲解 | ❌ `llm_unavailable` + 明确提示「大纲与证据可正常使用」 | ❌ 分类错误（auth/rate_limit/timeout/upstream），不回显 key |
| 连续追问 | ❌ `llm_unavailable` | ❌ 同上；已生成的讲解与索引不受影响 |

**关键实现**：`galagame/llm.ts` 不在 import 期抛错。`available` 仅当 `MOTE_LLM_BASE_URL` 与
`MOTE_LLM_MODEL` 都存在时尝试加载；加载或调用失败归类为 `llm_unavailable`，绝不 500。

---

## 7. 验收矩阵（真实验收，区分层次）

### 7.1 离线单测（`pnpm test`，无 DB、无网络、无模型）

| # | 断言 |
|---|---|
| U1 | 忽略规则挡住 `node_modules/.git/.local/services/voice-inference/models` |
| U2 | 分类优先级 vendor > generated > test > doc > config > source |
| U3 | Markdown 标题层级/行号/围栏内 `#` 不误判 |
| U4 | TS AST 行号 1-based、类方法 `Class.method`、`export *` 与 JSDoc 首段 |
| U5 | 说明符解析：相对路径补扩展名、`@scope/pkg` → 模块、外部包 |
| U6 | 切片不越界、tokens 归一化（大小写/CJK bigram） |
| U7 | 证据构造与 hash 校验（篡改后 `stale`） |
| U8 | 大纲规则：每单元 ≥1 证据、依赖拓扑有序、上限 25、无重复标题 |
| U9 | 无模型时 `llm.available === false` 且讲解返回 `llm_unavailable` |

### 7.2 真库集成（真 PostgreSQL，`tsx` 脚本）

| # | 断言 |
|---|---|
| I1 | 导入 fixture 项目：表行数与期望一致；重复导入幂等（root_path 唯一） |
| I2 | 删除项目后重建，大纲与符号数逐项相同（除时间戳） |
| I3 | 导入失败（不存在/单文件/空目录）→ 明确错误，不留下半个项目 |
| I4 | GIN 检索：`guarded` 命中 `run-state.ts` 且 top1 行号正确 |

### 7.3 真实端到端（`D:\mote` 标准对象）

| # | 断言 |
|---|---|
| A1 | 导入后 `D:\mote` 全部文件 sha256 **零变化**（导入前后清单 diff 为空） |
| A2 | 扫描统计与审计报告一致（±5%）：TS/TSX ≈ 94、doc ≈ 53、`services` 被忽略 |
| A3 | `D:\mote` 的 `node_modules/.local/.workbuddy/.probe-playwright/voice models` 均未入库 |
| A4 | Markdown：`docs/DESIGN.md` 标题数与 `grep '^#'` 完全一致 |
| A5 | AST：`submitAssessment` 落在 `explorer-operations.ts:539-719` |
| A6 | 行号精确：随机 10 个符号，`startLine` 原文首行 = 声明行 |
| A7 | 导入图 `resolved/total ≥ 0.85`；`app.ts` 出边含 `operations/exploration.ts` |
| A8 | 模块识别：`apps/server`、`apps/web`、`apps/inspector`、`packages/contracts`、`scripts`、`services/voice-inference`；server 入口含 `index.ts` 与 `worker/index.ts` |
| A9 | 大纲 15–25 单元，每单元证据可校验，顺序满足 `dependsOn` |
| A10 | 讲解至少 3 条引用且**全部**通过 hash 校验（真实模型需 key；本机无 key → 用 `GALAGAME_FAKE_MODEL=valid` 验证引用管线并标注 verification-fake，真实模型标注 BLOCKED） |
| A11 | 追问能检索到 `run-state.ts` 的 `guarded` 行段（同上：假模型验证工具链路 + 持久化） |
| A12 | 无证据不编造：问「向量检索怎么实现」→ 回答必须说明「未找到向量检索实现」并给出检索记录；**允许命中谈论「没有向量库」的真实文档/代码**（本仓 `docs/PRODUCT.md`、`analyze/profile.ts` 的正则字面量都会命中），但不得出现不存在的路径 | 
| A13 | 规模回归 `D:\mote-main`：**实测 316 文件 / 2,029 符号 / 2.6s**（该目录不含 voice 服务，220 个 TS/TSX；审计报告的 5,000+ 符号对应更大快照）→ 校准为 `files > 200`、`symbols > 1,500`、导入 < 120s、`units ≤ 25` |
| A14 | 无模型降级：导入/大纲/浏览/证据可用；讲解/追问 `llm_unavailable`，不 500 |
| A15 | 可重建：删除项目重建后大纲与符号数一致 |

### 7.4 回归（不得破坏 Mote 原有功能）

| # | 断言 |
|---|---|
| R1 | `pnpm typecheck` / `pnpm lint` / `pnpm build` 全通过 |
| R2 | `pnpm test`（既有 8 个测试文件）全通过 |
| R3 | 既有 21 条路由行为不变（`app.test.ts` 覆盖） |
| R4 | 既有 11 张表与迁移 0000–0006 未被修改（drizzle journal 只追加 0007） |
| R5 | 既有前端（主题/发现/资料）在 `?view=learn` 之外的路径行为不变 |

---

### 7.5 验证模式假模型（`GALAGAME_FAKE_MODEL`）

本机 `.env` 的 `MOTE_LLM_API_KEY` 为空，网关返回 401 `Invalid token`，因此**真实模型讲解/追问在本机无法执行**（明确记为 BLOCKED）。
为了在无凭据环境下仍然可复现地验证「证据组装 → 引用解析 → 原文回查 → 重试/降级 → 落库 → HTTP 返回」整条管线，
新增了**仅用于验证**的脚本模型：

| 值 | 行为 | 用途 |
|---|---|---|
| 未设置（默认） | 走真实网关；无 key 时 `llm_unavailable`(503) | 产品行为 |
| `valid` | 用真实证据范围生成确定性讲解/回答，引用全部应通过校验 | 证明管线可用 |
| `invalid` | 故意插入不存在的引用，两次尝试都失败 → `degradedFrom: "citation_invalid"` | 证明降级诚实 |
| `repair` | 第一次故意无效，修复后有效 | 证明「重试 1 次后恢复」 |

产物的 `model` 固定为 `{"provider":"verification-fake","id":"scripted"}`，正文顶部有「[验证模式]」声明；
`/api/galagame/status` 也会把它报成 verification-fake。**任何报告都不得把这种产物当成真实模型教学质量。**

## 8. 版本与恢复

- 每次实质修改前：`node scripts/snapshot-version.mjs --label <label> --note "<原因>"`
- 快照内容：`apps/ packages/ scripts/ docs/` + 根配置，逐文件 sha256 + tree hash，明文目录副本
- 恢复：`node scripts/snapshot-version.mjs --restore <label> --confirm`（只改快照内文件，不删除新增文件）
- 数据恢复：`gala_*` 表可 `DROP` 后由「重新导入」完整重建；被学习目录零改动，无需恢复

| 版本 | 说明 |
|---|---|
| `v0-baseline` | GalaGame 集成改造前的 Mote 原状（108 文件，tree `3257a010db7f2b18`） |
| `v1-*` | 见 `docs/engineering/GALAGAME_DELIVERY.md` |
