# GalaGame 版本快照与恢复手册

> 维护者：GalaGame 建设负责人（AI）
> 存储位置：`D:\mote\.local\galagame-versions\`（`.local/` 已 gitignore，不进入仓库）
> 工具：`scripts/snapshot-version.mjs`（无第三方依赖）

Mote 当前检出版本**没有 `.git`**，因此每一次实质性修改都必须在快照之上进行。快照是「明文目录副本 + 逐文件 sha256 清单」，
恢复只覆盖清单内文件，不删除快照之外的新增文件（避免误删他人工作）。

---

## 1. 命令

```powershell
# 建立快照（修改前）
node scripts/snapshot-version.mjs --label v1-backend --note "说明"

# 列出 / 校验当前工作区相对某快照的变化
node scripts/snapshot-version.mjs --list
node scripts/snapshot-version.mjs --verify v1-backend

# 恢复（先 dry-run，确认后加 --confirm）
node scripts/snapshot-version.mjs --restore v0-baseline
node scripts/snapshot-version.mjs --restore v0-baseline --confirm
```

快照内容：`apps/ packages/ scripts/ docs/` + 根配置（`package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、
`tsconfig.base.json`、`eslint.config.js`、`.prettierrc.json`、`.gitignore`、`.env.example`、`compose.yaml`、
`README.md`、`AGENTS.md`）。排除 `node_modules`、`dist`、`coverage`、`.git`、`__pycache__`、`.vite`、
`verification`、`*.tsbuildinfo`、`*.log`、`*.pyc`。

---

## 2. 版本清单

| 版本              | 时间（UTC）          | 文件数      | tree hash                                         | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------- | -------------------- | ----------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v0-baseline`     | 2026-12-11T07:35:52Z | 108         | `3257a010db7f2b18`                                | GalaGame 改造前的 Mote 原状（审计基线）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `v1-backend`      | 2026-12-11T10:33:46Z | 158         | `0e982a199a70d0dc`                                | GalaGame 后端 MVP 冻结：契约 + 10 表 + 迁移 0007 + 导入/解析/索引/大纲 + 讲解/追问 + 降级 + 假模型验证；59 项单测全绿                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `v1-mvp`          | 2026-12-11T12:25:37Z | 160         | `983f37b9418c3b75`（复核值，与 v2-baseline 相同） | **v1 最终交付态**：后端冻结（真实验收 21/21）+ 前端学习视图（浏览器验收 10/10）+ 三份文档；`pnpm check` 通过、59 单测全绿、原有浏览器 e2e 12/12 通过                                                                                                                                                                                                                                                                                                                                                                                               |
| `v2-baseline`     | 2026-12-11T14:01:15Z | 160         | `983f37b9418c3b75`                                | 第二轮迭代起点：与 v1-mvp 工作区完全一致（`--verify` 0 差异），仅作为审计基线与回滚锚点                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `v2-r1`           | 2026-12-11T14:2xZ    | 见 manifest | 见 manifest                                       | **R1**：文档型知识库可教（text/html 摄取 + 章节大纲 + 长文窗口）+ 重建保留追问会话 + 并发 advisory lock + `project_not_ready` 409 + status 契约；单测 70/70、真实验收 24/24（A16/A17/A18 新增）；真实模型仍 BLOCKED                                                                                                                                                                                                                                                                                                                                |
| `v2-r2-wip`       | 2026-12-12T02:3xZ    | 176         | `5b3824e5f71f4419`                                | 接管恢复点：上一轮 AI 中断时的 R2 半成品（DOCX/EPUB 抽取已整合、无测试/无验收/无文档、PDF 半接入）。仅作接手现场锚点，不作为交付态                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `v3-b`            | 2026-12-12T12:1xZ    | 188         | `d69506134405cddd`                                | **R3-B/Phase B**：mote 引用携带 resourceTitle+sourceWorkspace（library.workspaceTitle 只读，workbench 同规则）+ learn 视图证据面板/角标 hover 展示资料身份 + virtual stale 文案 + **真实论文(ar5iv 1706.03762)暴露 R1 缺陷已修**：HTML 加入双轨模型（extractor=html-blocks，证据=剥离标签可读文本，`<title>` 不泄漏）+ M7/M8/W5b 测试（96/96）+ 验收 25/25/1 SKIP + Git 首提交 `7c1bba4`（4884 文件零敏感泄露，无远程待归属）                                                                                                                      |
| `v4-mem-wip`      | 2026-12-12T13:4xZ    | 188         | `28df984450c5d98f`                                | 统一记忆改造前恢复点（与 v3-b 交付态一致）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `v4-mem-r2-wip`   | 2026-12-12T14:5xZ    | 195         | `825037b3c9a14c8d`                                | R2 产品级验收起点（= v4-mem 交付态）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `v4-mem-r3-wip`   | 2026-12-12T15:3xZ    | 见 manifest | 见 manifest                                       | R3 后端审计起点（= v4-mem-r2 交付态）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `v4-mem-r3`       | 2026-12-12T15:4xZ    | 见 manifest | 见 manifest                                       | R3 后端审计（2 修 6 记录：教学注入容错+引用校验 404+跨进程闭环 PASS）                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `v5-tutor-wip`    | 2026-12-12T15:4xZ    | 198         | `3dc2958dc5dbc3e7`                                | 教学引擎迭代起点（= v4-mem-r3 交付态）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `v5-tutor-r2-wip` | 2026-12-12T16:1xZ    | 201         | `455346bf53a88402`                                | R6 迭代起点（= v5-tutor 交付态）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `v5-tutor-r3`     | 2026-12-12T16:5xZ    | 201         | `4f0f8f9d602f3b5e`                                | **R7 记忆透明化+PDF 噪声过滤**：QaOutcome/LessonOutcome 增 memoryUsed（prompt 实际计数）+ 前端「已参考记忆 N 条」徽章（用户可验证记忆生效）+ PDF 页眉/页码噪声过滤（≥3 页重复短行+纯页码行，书签映射在过滤后行上；arXiv 735→704 行）                                                                                                                                                                                                                                                                                                               | 单测 125/125、check 全过、verify 27/27/2 SKIP、浏览器 16/16 |
| `v5-tutor-r4`     | 2026-12-12T17:0xZ    | 见 manifest | 见 manifest                                       | **R8 记忆可追溯闭环**：QaOutcome 增 memoryItems（layer/origin/content）+ 追问区可展开明细列表 + teachingMemory 统一注入缝（{block,items}）+ 切换单元残留徽章修复；单测 125/125、check 全过、verify 27/27/2 SKIP、浏览器 16/16                                                                                                                                                                                                                                                                                                                      |
| `v5-tutor-r5`     | 2026-12-12T17:1xZ    | 见 manifest | 见 manifest                                       | **R9 检索短语邻近+间隔复习**：searchChunks 多 token 连续短语命中 ×1.5（phraseBoost 纯函数）+ 已理解单元 7 天后 reviewDue（进度视图+「建议复习」跳转 UI，MOTE_REVIEW_INTERVAL_DAYS 可调）；单测 127/127、check 全过、verify 27/27/2 SKIP、浏览器 16/16                                                                                                                                                                                                                                                                                              |
| `v5-tutor-r6-wip` | 2026-12-12T17:2xZ    | 201         | `4ffa3205b1a3270b`                                | R10 迭代起点（= v5-tutor-r5 交付态）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `v5-tutor-r6`     | 2026-12-12T17:3xZ    | 203         | `e7f0c244908399dd`                                | **R10 教学智能引擎**：tutor/engine.ts 纯函数三件套（assessUnitState 六态理解状态机/chooseStrategy 8 策略×6 状态×知识类型决策矩阵/nextStepOf 五级优先规划）+ memoryKind=misconception + 进度视图输出 understanding/misconceptionCount/nextStep/knowledgeKind + QA/Lesson [教学策略] 动态指令 + 前端六态徽章与下一步建议；决策矩阵测试锁定不同学习者→不同策略；单测 133/133、check 全过、verify 27/27/2 SKIP、浏览器 16/16；真实模型效果 BLOCKED                                                                                                     |
| `v5-tutor-r6-wip` | 2026-12-12T17:2xZ    | 201         | `4ffa3205b1a3270b`                                | R10 迭代起点（= v5-tutor-r5 交付态）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `v5-tutor-r6`     | 2026-12-12T17:3xZ    | 203         | `e7f0c244908399dd`                                | **R10 教学智能引擎**：tutor/engine.ts 纯函数三件套（assessUnitState 六态理解状态机/chooseStrategy 8 策略×6 状态×知识类型决策矩阵/nextStepOf 五级优先规划）+ memoryKind=misconception + 进度视图输出 understanding/misconceptionCount/nextStep/knowledgeKind + QA/Lesson [教学策略] 动态指令 + 前端六态徽章与下一步建议；决策矩阵测试锁定不同学习者→不同策略；单测 133/133、check 全过、verify 27/27/2 SKIP、浏览器 16/16；真实模型效果 BLOCKED                                                                                                     |
| `v5-tutor-r2`     | 2026-12-12T16:3xZ    | 见 manifest | 见 manifest                                       | **R6 教学路径迭代**：PDF 书签 outline → 真实两级章节（命名目标解析+行号映射，书签优先/字号兜底；真实 arXiv 从 6 乱标题 → 20 真实章节）+ 大纲前置链徽章（dependsOn 已有但 UI 未展示）；单测 125/125、check 全过、verify 27/27/2 SKIP、浏览器 16/16                                                                                                                                                                                                                                                                                                  |
| `v5-tutor`        | 2026-12-12T16:1xZ    | 201         | `455346bf53a88402`                                | **R5 教学引擎自主迭代**：PDF 一等公民（unpdf+字号启发式标题+词间粘连修复+页标签 locator+扫描件诚实降级+xref 顺序修正；真实 arXiv 论文 735 行/6 单元/跨页 locator）+ 继续学习锚点（lastActivity+openQuestions 契约与 UI，浏览器 15/15）+ 进度感知分层讲解提示词（LESSON 规则 8/QA 规则 6）；单测 125/125、check 全过、verify 27/27/2 SKIP；真实模型讲解质量 BLOCKED（无密钥）                                                                                                                                                                       |
| `v4-mem-r3`       | 2026-12-12T15:4xZ    | 见 manifest | 见 manifest                                       | **R4-R3 后端审计与加固**：teachingMemoryBlock 教学注入容错（记忆故障降级空块不带崩教学）+ ensureMemoryScopeRefs HTTP 引用校验（假 UUID 404 而非 FK 500）+ 跨进程闭环 PASS（cross-session-check.ts：进程A纠正写入退出→进程B检索仅见用户版本）+ 审计发现表（8 项，2 修 6 记录）；单测 121/121、check 全过、verify 27/27/2 SKIP                                                                                                                                                                                                                       |
| `v4-mem-r2`       | 2026-12-12T15:0xZ    | 见 manifest | 见 manifest                                       | **R4-R2 产品级验收与完善**：冲突算法三档分档（≥0.60 取代 / 0.45–0.60 相似保留并报告 / <0.45 无关 + 短文本 <11 token 禁用自由文本冲突，实测校准写入 MEMORY_FRAMEWORK §2.5）+ 契约 similarity + 前端冲突提示区分 + 闭环单测（用户纠正/偏好变化/AI 提取不升级、AI 不写 GLOBAL）+ A21 分档与闭环断言 + **浏览器验收 14/14**（scripts/e2e-memory.mjs，真实 UI 缺陷修复：PATCH 响应 created 前端必填导致编辑卡住）；单测 118/118、check 全过、verify 27/27/2 SKIP                                                                                        |
| `v4-mem`          | 2026-12-12T14:1xZ    | 195         | `5039cdacd423f75c`（自指行存在预期 1 行 drift）   | **R4 统一记忆（DESIGN.md §14）**：迁移 0010 `memories` 表（四层 CHECK 强制作用域）+ `operations/memory.ts` 统一层（幂等/冲突识别[结构化 conflictKey+Jaccard≥0.6]/来源追溯/替换链/显式共享/提升/惰性过期）+ `/api/memory` 全套路由 + GalaGame QA/Lesson 记忆注入（背景非证据）+ Explorer get_context 增 memory 字段 + 进度标记与进度视图 + web `/?view=memory` 记忆管理页 + learn 大纲进度徽章；15 项新单测（111/111）、真实验收 **27/27/2 SKIP**（A21+M1+M2 新增）；含 updateMemory 原地更新修复（编辑不再复制行）；设计依据 `MEMORY_FRAMEWORK.md` |
| `v3-a`            | 2026-12-12T11:5xZ    | 188         | `c581dc9379b5711e`                                | **R3-A**：Mote 主题资料库只读接入（library.ts 唯一入口，workspace_resources.snapshot_id 为版本权威）+ 虚拟语料合成（资源标题成文档标题、空正文诚实跳过）+ 共享导入管线 importFileSet + 证据 virtual 标记（无磁盘校验）+ 迁移 0009（source_kind）+ API 输入联合；6 项新单测（93/93）、真实验收 25/25/1 SKIP（A20 资料库空诚实跳过）；A16 自清理 fixture 会话。真实数据路径 BLOCKED（无搜索密钥）                                                                                                                                                    |
| `v2-r2`           | 2026-12-12T03:1xZ    | 见 manifest | 见 manifest                                       | **R2**：容器文档（DOCX/EPUB）可教——`gala_texts` 抽取文本快照 + 证据双轨（哈希=原始字节/行号=抽取文本/locator=章节页标签）+ PDF 诚实降级；修复 EPUB title 泄漏/空行噪声；A15 验收隔离化（不再删除用户项目）；17 项新单测（87/87）、真实验收 25/25（新增 A19）；真实 EPUB（Alice in Wonderland）全链路验证。真实模型仍 BLOCKED，PDF 抽取归 R3                                                                                                                                                                                                        |

> 追加新版本时在此表追加一行，并写清「新增能力 / 已知缺陷 / 回滚目标」。

---

## 3. v0-baseline → v1-backend 的改动范围

**新增 50 个文件**

- 数据库：`apps/server/drizzle/0007_purple_radioactive_man.sql`、`drizzle/meta/0007_snapshot.json`
- 学习模块（`apps/server/src/operations/galagame/`，44 个）：
  - 入口与错误：`api.ts`、`errors.ts`、`import.ts`、`llm.ts`、`raw.ts`、`store.ts`
  - 只读来源层：`ingest/{ignore,classify,fingerprint,scanner}.ts`
  - 解析层：`parse/{typescript,markdown,package-json,python-lite,registry}.ts`
  - 分析层：`analyze/{modules,entrypoints,import-graph,profile,outline}.ts`
  - 知识层：`knowledge/{tokens,chunker,search,evidence}.ts`
  - 教学层：`teach/{prompts,citations,lesson,qa,fake-model}.ts`
  - 测试与 fixture：`galagame.test.ts`、`galagame-graph.test.ts`、`galagame-knowledge.test.ts`、`__fixtures__/mini-ts/**`
- 真实验收脚本：`apps/server/src/verify-galagame.ts`
- 前端学习视图：`apps/web/src/learn/{GalaGame,left-panel,center-panel,right-panel,markdown,gala-api}.tsx/.ts`、`learn.css`
- 文档：`docs/engineering/GALAGAME_INTEGRATION.md`、`docs/engineering/GALAGAME_VERSIONS.md`（本文件）

**修改 9 个文件**

| 文件                                     | 改动                                                                     | 兼容性             |
| ---------------------------------------- | ------------------------------------------------------------------------ | ------------------ |
| `packages/contracts/src/index.ts`        | 追加 GalaGame 契约段（schema/类型），未改既有导出的含义                  | 只增不改           |
| `apps/server/src/db/schema.ts`           | 追加 10 张 `gala_*` 表定义                                               | 既有 11 表零改动   |
| `apps/server/src/app.ts`                 | import + 末尾 `registerGalaRoutes(app)`                                  | 既有 21 条路由未改 |
| `apps/server/drizzle/meta/_journal.json` | 追加第 8 条迁移记录                                                      | 只追加             |
| `apps/server/package.json`               | `typescript` 依赖、`verify:galagame` 脚本                                | 依赖已锁定 5.9.3   |
| `package.json`                           | 根 `verify:galagame` 脚本                                                | —                  |
| `apps/web/src/main.tsx`                  | `?view=learn` 时渲染 `<GalaGame/>`，否则原样 `<App/>`                    | 默认行为不变       |
| `apps/web/src/app.tsx`                   | topbar 内加一个 `<a className="learn-entry" href="?view=learn">学习</a>` | +5 行，无逻辑改动  |
| `pnpm-lock.yaml`                         | `typescript` 提升为 server 依赖后的解析结果                              | 无版本变更         |

**删除 0 个文件。**

---

## 4. 数据库变更与回滚

- 迁移 `0007_purple_radioactive_man.sql` **只含** `CREATE TABLE gala_*`、`CREATE INDEX` 与这些新表的外键约束；
  逐条检查过没有 `ALTER/DROP/UPDATE/DELETE/INSERT` 命中既有表。
- 已应用到本机 `postgres://127.0.0.1:5432/mote`，`drizzle.__drizzle_migrations` 记录数 7 → 8。
- 回滚数据库（只删新增对象，不动既有 11 表）：

```sql
drop table if exists gala_actions, gala_messages, gala_conversations, gala_lessons,
  gala_units, gala_chunks, gala_imports, gala_docs, gala_symbols, gala_files, gala_projects cascade;
delete from drizzle.__drizzle_migrations where id = 8;
```

- 数据可重建：被学习的原始目录**从未被写入**，所有派生都能由「重新导入」恢复。

---

## 5. 回滚方式（代码）

| 场景           | 操作                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 只回滚学习模块 | `node scripts/snapshot-version.mjs --restore v0-baseline --confirm`（新增的 galagame 文件不会自动删除，需手工 `Remove-Item apps/server/src/operations/galagame -Recurse`、`apps/web/src/learn`） |
| 回到后端冻结点 | `--restore v1-backend --confirm`                                                                                                                                                                 |
| 只回滚前端     | 从 `v1-backend` 恢复 `apps/web/src/**` 与 `apps/web/src/app.tsx`、`main.tsx`                                                                                                                     |
| 只回滚契约/表  | 从 `v0-baseline` 恢复 `packages/contracts/src/index.ts`、`apps/server/src/db/schema.ts`，并执行上面的 SQL 回滚                                                                                   |

回滚后必须执行：`pnpm --filter @mote/contracts build && pnpm --filter @mote/server typecheck && pnpm --filter @mote/server test`。

---

## 6. 冻结标准（v1-backend 已满足）

1. `pnpm --filter @mote/server typecheck`、`lint`、`test`（59 项）、`test:db` 全通过。
2. `pnpm --filter @mote/web typecheck`、`lint`、`build` 全通过。
3. `apps/server/src/verify-galagame.ts` 的只读性（A1=0 变化）、结构（A2-A9）、检索（A4b）、降级（A14）、可重建（A15）全 PASS。
4. 真实模型讲解/追问：**BLOCKED**（本机 `MOTE_LLM_API_KEY` 为空，网关返回 401 `Invalid token`）；已用 `GALAGAME_FAKE_MODEL`
   三模式（valid / invalid / repair）验证整条引用管线，产物固定标注 `verification-fake`。
