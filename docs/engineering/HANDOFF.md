# Handoff

## 2026-12-08 复审：文档一致性、代码审查与冗余清理

本轮不扩大 `DEVELOPMENT.md` §5.4 范围：T27 探索质量仍**未通过**，Source/Tracking/RSS、前台对话与 A+B 引用、Experience、小球与语音仍未交付。本轮只做三件事：按文档逐条核对实现、修复审查发现的问题、删除不承载业务的旧面。

### 文档与实现的三处不一致（已按实现修正文档）

| 文档表述 | 实际实现 | 处理 |
| --- | --- | --- |
| 旧交接写“分页与 `q` 上限 400” | `resourceQuerySchema.q` 上限 200 字符，`limit` ≤ 50、`offset` ≤ 10000 | 改为 200 |
| `DEVELOPMENT.md` 称 `pnpm test` 覆盖“真实 createApp() 路由/鉴权/分页/SSE” | 之前只有路由/鉴权/分页，**没有 SSE 用例** | 补 `app.test.ts` SSE 用例（真实 DB 行 + 事件名 + 已结束即关闭流），文档表述现在成立 |
| 旧交接称 `guarded` “最多重试 3 次” | 实际是最多 3 次**尝试**（首次 + 2 次整段重放） | 改为“3 次尝试” |

### 代码修复

- **类型诚实**：`createApp` 的 `boss` 参数由 `Pick<PgBoss,"getQueue"|"findJobs">` 改为真实 `PgBoss`。原写法让 6 处 `boss as PgBoss` 断言掩盖了“路由实际需要 send/complete”的事实；测试端只保留一次显式伪实现断言。
- **重放不再谎报**：`submitAssessment` 重放同一 `logicalKey` 时返回已提交的 `firstPublishedSeq`。原先一律 `firstPublished: false`，会让模型误以为从未发布。
- **搜索状态分类**：`deepSeekSearch` 非 2xx 抛 `SearchAccessError`（429→`rate_limited`、401/403→`login_required`、其余→`failed`），`searchMaterials` 把该状态写进 Action；额度/凭据问题不再和“真的失败”同值。新增用例覆盖 429/401/403/500、成功解析与形状不符。
- **枚举单一来源**：`materialKindSchema`/`completenessSchema`/`accessStatusSchema` 上移并导出类型，`resourceCardSchema` 与 `acquisition.ts` 的 `AccessError.status`（`Exclude<AccessStatus,"ok">`）共用；删除三处重复字面量。
- **投影不再绕 JSON**：`workbench.ts` 的 Run/Lead/Requirement 投影改为显式字段映射，去掉 `JSON.parse(JSON.stringify(...))` 只为让 Date 变成字符串的写法；白名单因此可读、可审。
- **反馈写入显式化**：`giveFeedback` 不再把请求体整体展开进 `insert().values()`，避免把 `expectedDecisionRevision` 这类非列字段混进写入。
- **前端**：`setQuery` 变更 URL 后同步更新滚动锚点归属键（否则在检索后直接返回会用旧键）；`control` 恢复/暂停后重新开启轮询；阅读页把材料类型显示为“网页正文/结构化内容”，不再泄露枚举值。
- **Inspector**：Read 卡片补 `snippet`→“仅摘要”覆盖标签；`finish` 副标题用统一计数函数，去掉重复的 `records(...).length || (...)?.length`。
- **队列策略单一来源**：`EXPLORATION_ATTEMPT` 定义一次，Worker 的 `updateQueue` 与两处 `send` 共用，避免发送参数与队列定义漂移。

### 清理

| 删除项 | 理由 |
| --- | --- |
| `operations/environment-check.ts`、`POST /api/dev/environment-checks`、`GET /api/dev/tasks(/:id)` | 第二条队列 + 隐式 HTTP 触发面没有前端或脚本消费者；其数据库/队列检查已由 `test:db` 与 Inspector 覆盖 |
| `GET /api/dev/explorations(/:id)` | 原始 Task/Action 转储，无人消费，且绕过 `redact()` 与白名单投影 |
| `environmentTaskSchema`、`createEnvironmentTaskSchema`、`taskDetailSchema` 及两个类型 | 随上述端点一起失去全部引用 |
| `apps/server/verification/probe-public-read.ts` | 一次性探针：硬编码单个 URL 与某 README 断言，无法复跑；真实网络读取由可传 URL 的 `verify-read.ts` 覆盖 |
| `.service-state i`、`.activity-summary`、`.empty-topic` 三组 CSS | 零引用（前两组对应早已消失的 DOM 结构） |

`pnpm test:db` 改为在独立 `mote.test.smoke.*` 探索队列上经同一 Operations 入队、领取、`finish_run` 结算，并断言幂等键不多建任务、非本次领取的 attempt 被 `RunGuardError` 拒绝且不写 Action。它因此验证真实链路，而不是并行的小实现。

### 本轮实测

| 命令 | 结果 |
| --- | --- |
| `pnpm check` | 通过（format:check + eslint + 全仓 tsc + 两个前端 build） |
| `pnpm test` | **29/29**（原 27 + SSE 契约 1 + 搜索访问状态 1） |
| `pnpm db:migrate; pnpm test:db` | 迁移无新增；冒烟输出 `atomic enqueue with idempotency, claimed completion, action persistence, stale-attempt rejection, workspace revision guard` |
| 隔离队列 `test:exploration` | 通过，28 项断言（含并发首发、心跳过期重领、跨队列对账拒绝、`workspaceActivity` 与单 Run 投影逐字段相等） |
| `pnpm test:e2e` | **12 项**通过：5173 源 `/api/dev/*` 401、5174 源 200、单字段建主题、目标修订、空闲 3.2s 零请求、23 卡片分页、代码复制、返回锚点 10286→10286、IME 一次防抖无跳滚、390px 视口无横向溢出、Inspector 真实结束原因与副标题、无未捕获异常 |

### 仍然未验证

- **真实网络公共读取在本机仍不可用**：沙箱把公网域名解析到 `198.18.0.0/15`，`pinPublicLookup` 按契约判 `blocked`。6 MB 上限、Contents API、空壳判定在真实网络上的效果仍只有单测与库内样本证据。
- `guarded` 的 `40001/40P01` 重放、`deepSeekFetch` 真实响应解析、`failExploration` 的“Job 已被回收”分支仍无真实触发样本。
- E2E 使用一次性冻结夹具，只证明界面与读写链路，不是推荐质量证据；T27 未通过。

## 2026-12-08 工程收口：身份、获取、环路、鉴权、前端与回归

本轮范围见 `DEVELOPMENT.md` §5.4 追加说明：只修“同一真实闭环能否稳定运行”的缺陷，**不包含 T27 探索质量迭代**。T27 仍未通过，本页不改变该结论。

### 已落地并有本轮实测证据

| 机制 | 事实 | 本轮证据 |
| --- | --- | --- |
| URL 身份 | `publicUrl` 删除 `utm_*`/`fbclid`/`gclid` 与非 `#!` 的整个 fragment，并去掉 GitHub 仓库根尾斜杠；历史行不合并不删除 | 单测覆盖 `#6#9#6`、`#method`、`#!/route`、仓库尾斜杠与私网拒绝；本地库 410 条 contents / 228 条含 `#` 的旧行未动 |
| 标题与元数据 | `searchMaterials` 冲突时只用 `COALESCE` 补空 `source_name`/`external_published_at`，不再覆写 `contents.title` | 集成测试：二次搜索写入 “Truncated supplier title” 后库内标题仍为文档原题 |
| 重评与撤回 | 同修订 `accept + retain + publish=false` 不再撤下已发布卡片；`reject/uncertain` 只推进判断指针，保留已发布 `summary/whyUseful/snapshotId` 与首发事实 | 集成测试断言卡片仍在、`latestSeq` 不变、书签视图摘要与 `firstPublishedSeq` 未变 |
| 获取层 | `/blob/`、`/tree/` 走 Contents API；HTML 上限 6 MB；`link rel=alternate` 需 feed `type`；同页锚点与 GitHub 导航过滤；导航壳/目录壳/版权尾注/链接农场判 `blocked`；`403+quota 0` 判 `rate_limited` | 单测用本地库真实样本（143 字符导航、357 字符目录壳、426 字符标题+版权、1020 字符链接农场）与正例对照；**真实网络读取未能在本轮环境执行**（见下） |
| Explorer 环路 | 无工具纯文本最多诱导一次后确定结束；`finish_run` 非末尾被拦截；`RunGuardError` 从流监听中带类型抛出；过期 Job 仍收敛 Task/Action；上下文按总预算压缩 body/candidates/relations 且保留全部候选 ID；每个工具结果带剩余预算；`prepareRequest` 只取需求 ID 与用量 | 单测覆盖策略、压缩与真实 Pi faux 环路（两次文本回复后 `callCount=2` 且停止）；`guarded` 对 40001/40P01 最多重试 3 次未构造真实冲突样本 |
| 查询与并发 | `workspaceActivity` 由每次约 40 条 SQL 收敛为 4 条并用同一白名单投影；Worker 探索并发默认 3（`MOTE_WORKER_CONCURRENCY`）；`tasks.queue_name` 阻止跨队列对账 | 集成测试断言 `workspaceActivity` 与 `getRunView` 逐字段相等、异队列 open 任务在对账后仍 open |
| 鉴权 | `/api/dev/*` 仍要 `MOTE_DEV_MODE` + `timingSafeEqual` 的 `MOTE_DEV_TOKEN`；产品 `/api/*` 不再被开发模式封锁，配置 `MOTE_API_TOKEN` 后按同一比较校验；工作台代理不再注入开发 token；非回环且无 `MOTE_API_TOKEN` 拒绝启动 | `app.test.ts` 覆盖 404/401/200、token 长度差异、产品 token 与开发 token 互不通用、分页与 `q` 上限 200；E2E 断言 5173 源访问 `/api/dev/*` 为 401、5174 源为 200 |
| 前端 | 空闲且有结束态 Run 时不再轮询；中文 IME `composition` 期间不搜索、`compositionend` 后 250ms 防抖一次；检索不再清零页面或跳动滚动；返回资料流恢复锚点；最新 Run 始终可见；正负反馈为温和提示；支持可选背景字段与 `PATCH` 编辑目标；材料按围栏代码块渲染并可一键复制 | `pnpm test:e2e` 11 项断言（见下） |
| Inspector | Run 头读真实 `reason/explanation/usage/unfinishedLeadIds`；每个操作有副标题；评价卡显示判断/摘要/引文/对象引用；地图脉冲去重键含 `snapshotId`，未映射操作在画布下显式点名 | E2E 断言 `.run-state` 含“目标已满足”、动作卡含“搜索资料/单项材料判断 · 推荐/结束探索”与真实 query |

### 本轮真实命令输出

- `pnpm check`：通过（format:check + eslint + 全仓 tsc + 两个前端 vite build）。
- `pnpm test`：**27/27** 通过（原 13 项 + `app.test.ts` 6 + `exploration-worker.test.ts` 4 + acquisition 新增 4）。本轮复审后为 29/29（新增 SSE 契约与搜索访问状态各 1）。
- `pnpm db:migrate`：应用 `0006_ancient_network.sql`（`tasks.queue_name` + 9 个非唯一索引）。`pnpm test:db`：通过。
- 隔离队列 `test:exploration`：通过，新增 5 项断言（见其输出 `assertions` 列表）。
- `pnpm test:e2e`：**11 项断言通过**；夹具经真实 Operations 写入 PostgreSQL（冻结获取），结束自动清理，库内 `contents` 回到 410 条、无 `mote-e2e` 残留。

### 未验证 / 限制

- **真实网络公共读取在本轮环境无法执行**：本机沙箱把所有公网域名解析到 `198.18.0.0/15`（代理拦截段），`pinPublicLookup` 按契约判为 reserved 并 `blocked`。因此 6 MB 上限、GitHub Contents API、空壳判定在**真实网络**上的效果只有单测与库内样本证据，`verify-read.ts` 留作正常网络下的复核入口。这不是代码缺陷，但也不能算通过。
- `guarded` 的 40001/40P01 重试路径与 `deepSeekFetch` 的响应解析未构造真实触发样本（前者需要真实序列化冲突，后者需要可用 Fetch 账户）。
- `failExploration` 的“Job 已被回收后仍收敛 Task”分支未在集成测试中触发；现有测试只覆盖 `reconcileRuns` 与心跳过期重领。
- E2E 用一次性夹具主题（23 条冻结材料）验证界面；这**不**证明推荐质量，也不替代 T27 的人工评价。
- 生产备份恢复、全新空库迁移、真实进程崩溃、公网部署仍未验证；Durable 保持延期。

## 2026-12-08 后续实现与验证

本次新增代码已本地验证：`pnpm check`、`pnpm test`（13 项）、`pnpm test:db` 和隔离队列 `test:exploration` 均通过。PostgreSQL 17 + pg-boss 集成新增了旧推荐在近况 40 项/材料 40 项窗口外仍可找回、C++/中文/SQL 符号字面检索、空候选与跨主题 ID 隔离、Read/历史候选区分等断言。

自主探索质量仍未通过：尚未用明确错误分母、规格冒充实现、论坛建议冒充经验和 T27 基线漏收案例，重新运行真实 Explorer 并做盲化人工逐项标注；不把本次工程正确性当产品质量证据。

### 当前证据升级：真实读取瓶颈

`verification/public-read-18a73428-5829-448d-9e82-73e1facb2146.json` 记录了一次人工定向的真实网络 + PostgreSQL + pg-boss 链路：

- `comfy.icu/node/ExtractAttn` 读取 5,584 字，沿原文外链读取 `thatname/Comfyui_CharaConsist` README 7,328 字，随后从主题历史按词找到新 Snapshot；Inspector 精确显示两个 Read Snapshot。
- 该 run 不调用 Search 或模型，只证明读取、外链来源、持久化、历史检索和观测链路。README metadata 明示仓库源码未审查。
- 12 月 7 日两组基线/真实捕获中，有三条已报告成功率影响的 IPv6 超时。Node 连接 `dns.lookup({all:true})` 返回的首个 AAAA 后便失败，从未尝试已经解析并可访问的 A 地址。对 comfy.icu 的直连对照是 IPv4 200（6.78 秒）、IPv6 8 秒超时；修复后同 URL 真实读取 3.34 秒、5,584 字。PyPI 挑战页仍 blocked。
- `publicGet` 现在在每个重定向跳都校验所有 DNS 答案，并固定交给 Node 在已批准 IPv4/IPv6 地址间选择。任何私有/保留地址混入仍整体拒绝。没有借机加入第二 Search Provider 或抓取框架。

### 证据身份和历史检索

- Search 摘要只在 Search Action 候选数组，URL 提议只存 Lead + Action，真实出链标签/目标 Content/源 Read Snapshot 只在 Explore Action；不再为线索新建 Snapshot。
- `get_material` 只返回真实 `page_text/structured` Read Snapshot。`submitAssessment` 在原子写入前重新确认 Snapshot 材料身份，旧占位 Snapshot 永远不能影响 Resource 当前 Assessment。历史数据不迁移、不删除；Inspector 按事实显示“历史候选记录（未读）”或“已读取材料（coverage）”。
- Read 授权来自本主题 URL/Source Lead、成功 Search/Explore Action、或之前真实 Read；Content ID 本身不构成授权。集成测试覆盖同主题跨 Run 关系再读和异主题隔离。
- Pi `lookup_history` 按类别检索 Resource、Assessment、Read Material、Lead、Feedback，以及当前 Task 的 Action；支持 ID 精确找回上下文窗口外的资产和字面 query。数据库操作不使用 `LIKE`，对 C++、短中文、`%_`、单引号做过验证；返回默认最多 6、硬上限 12，并带截断和 intent/decision revision。每次查询都写 `explorer.lookup_history` Action 及实际匹配 IDs；正文单独经 `get_material` 读取。无 query/ID 时不枚举整个主题。Action 查询不是跨 Task 审计接口。
- 没有增加数据库表或迁移。切片更新在 `DESIGN.md` 与 `DEVELOPMENT.md`；完整长期目标仍保留在 `PRODUCT.md`，本次不代表前台对话、RSS 追踪、语音等完整闭环完成。

### 冻结验证改进

新增 `verification/frozen-acquisition.ts`：材料仅按实际 Fetch Action 的原始 URL 与 Snapshot ID 配对，未知 URL 不再借标题或 redirect metadata 猜测。默认 `recorded-queries` 只回放录过的 query；录过但无结果会返回空，未录 query 会失败并记录 `not_recorded`。可选 `MOTE_FROZEN_MODE=fixed-pool` 将同一捕获首见的固定前 8 个候选返回给所有 query，不因是否捕获正文而排序；两类冻结验证都不测实时搜索覆盖，报告包含 capture Task/File、模式、请求与缺口。此脚本仍调用实际模型并可能收费；本轮未运行，也没有获得新的真实模型/Search 预算授权。

T27 继续未通过。未重新运行真实完整 Explorer，也未按独立人工基准标注结果；现有证据不足以声称系统稳定找到高价值资料或调整模型/Search Provider。
## 当前交接 — 2026-12-08

本轮从 `996e549` 的固定探索基础切片改为单一有工具 Explorer，完成代码审查、必要重构与清理。产品目标依据 PRODUCT，契约依据 DESIGN，范围与退出门槛唯一见 DEVELOPMENT §5.4；本页只记录事实与证据。工作区原有 `apps/inspector/src/style.css` 修改未动，也不随本轮提交。**工程链路已跑通，T27 推荐质量尚未通过，不能宣布完整 P0 或全部切片验收完成。**

### 追加审查 — 基于 `972d1e7`

设计对照边界：本次重访共享会话时，页面有 482 条消息，但多条历史回复仍显示“未能加载这条回复”；可读讨论支持质量优先、同一 Explorer 决策和三份权威正文的设计结果。不能声称完整重读了缺失的正文。以下修订依据可读讨论、PRODUCT/DESIGN/DEVELOPMENT 与当前源码，不另造一套规范。

- 修复创建目标在前端/shared schema 被 trim 的原话损失；Operation 自身也校验共享 schema。恢复读取返回 Snapshot metadata，Explorer 上下文使用主题当前评价标题，避免恢复后丢失获取范围与判断语境。
- 修复阅读失败无限等待、阅读中跨窗口改要求仍显示当前判断、标记操作覆盖较新卡片与轮询晚到覆盖用户操作的问题。详情返回 Assessment 身份，固定正在读的正文并更新有效性；错误可重试，历史可主动重读。同步锁阻止双击重复操作；异步结果校验当前主题，原话草稿只清除发起主题。标记使用服务器返回值，不用客户端时钟伪造已读时间。
- 修复 HTML 代码缩进和表格数字粘连；基线暴露的 PyPI HTTP 200 浏览器挑战短页已加 blocked 检测（历史记录不改写）。供应商未知可选日期归 null，不再使有用候选整批解析失败；保留 URL 等核心字段校验。
- 产品单 Run 与活动 API 统一复用白名单投影，不泄漏 Inspector 的候选/证据载荷；删除已无调用方的旧 discovery HTTP 端点和专用 after 参数，移除 reconcileRuns 无用参数。不删现用包、历史迁移、语音/对话/追踪目标或开发者复用入口。验证脚本改为 Task ID 文件名，避免下一次覆盖证据。

本次最终回归：`pnpm check`（格式/lint/全仓类型与构建）通过；`pnpm test` **10/10**；`pnpm test:db` 通过；独立队列 `test:exploration` 通过（Task `db0781d3-236c-4dc6-8ec1-cff11617645a`，结束自动清 fixture），新增原文保留、metadata、当前标题与产品 DTO 脱敏断言。`pnpm db:generate` 确认无 schema 变化。浏览器一次性 Workspace `9ab69869-f45b-4b7c-9176-4c428d5a1966`：第二窗口保存带空格换行要求 2→3，第一窗口在轮询后显示历史判断，正文逐字未变；收藏后没有恢复 current，主动重读保留历史状态。此前另一 fixture 验证缺失资料错误与重试。两份一次性浏览器 fixture 已按 UUID/专属 URL 前缀清理，真实质量历史保留。用户原有浏览器主题未改。原生 IME、人工限速响应乱序仍未实测。

#### 新增真实固定查询参考与有限质量结论

固定查询在调用前写入 `verify-search-baseline.ts`，每个查询读前两个未见 URL。此参考仍使用 DeepSeek Search 返回的供应商排序和摘要；它固定查询计划、不由 Explorer 根据本轮结果调整查询，也不调用 Explorer 做候选取舍、评价或发布。因此它比较的是“固定查询 + 搜索服务排序”与“Explorer 自适应探索”的有限差异，不是普通关键词搜索或无 AI 基线。同 Search 渠道、同上限 6 Search/12 Read；**实际消耗不同，也非同时请求**，因此不是严格配对实验，不宣称覆盖金标准。人工意见仅用于验收。

| 目标                | 基线 Workspace / Task                                                           | 实际筛选负担与可用性                                                                                                                    | 与自主探索的有限比较                                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coding Agent 可靠性 | `f00e3798-2630-4938-b4f5-f259ee49cad1` / `75fcd17e-57a1-4141-a54e-95686c1f5033` | 6 Search、48 条候选返回、12 Read；8 次当时报告 ok，其中 2 条 PyPI 是同包不同版本的挑战页，人工排除后 6 份有实质正文，另 4 次失败/不支持 | Strands 官方 benchmark-harnesses、coding-agent-from-scratch 的 evaluation README、aider 测试例子均有具体命令/失败边界。自主 v3 的 6 Search/9 Read 找到不同的失败复盘与门禁材料，但未推荐这些可用基线项；不能从互有增量推断全面召回或胜出 |
| ComfyUI 一致插画    | `c4218979-3497-4f73-bdf3-45776f4d619c` / `76246133-22a7-4a22-855b-54c13549b715` | 6 Search、47 条候选返回、12 Read；8 次 ok、4 失败。包括偏视频/双角色内容、综述、版本修复 commit、StoryDiffusion fork 等需人工再筛选项   | H3MD Character Sheet README 与 comfy-org USO 官方教程直接有用；StoryDiffusion issue 26 补了维护者限制及用户失败。同自主 v3 的 StoryDiffusion 推荐有项目族重叠；v3 5 Search/9 Read 的 5 项发布中，下表三项仍更适合背景而非主动推荐        |

具体核对入口：Coding Snapshot `88266c73-b308-4876-b465-100e85415131`（Strands）/`90485f55-7002-4dda-a2ad-ab0b178023e6`（evaluation README）；art `9c1dcf8b-2bff-4149-9a10-17a72c54443e`（H3MD）/`7ac168c9-4a7b-43d7-8128-cee740f8fd2d`（USO）/`ec596b3f-d66d-4517-9941-c789567d7c7f`（issue 26）。有可读 README/命令不等于第三方代码/GPU 工作流已运行。候选数是每次返回相加，非唯一内容数；没有测量人工分钟数，也没有足够标注计算总体误收率/召回率。基线显示有用材料不必依赖复杂探索；当前自主探索的质量优势仍未证实，**T27 继续未通过**。

新增真实模型/冻结材料复测：Workspace `8550f047-7c1e-44f6-bbdb-57bb3ce56cf8`，Task `eb0ddf9d-20f1-4151-a914-514a27ad81c8`（14 模型请求、2 发布）与要求后 `e707ab78-aaa5-40ba-8f17-62589bee7edc`（13 模型请求、1 accept 发布、1 uncertain 不发布）。本次明确区分 426/500=85.2%、426/438≈97.3% 和作者自报，要求后只仓库保持当前；未取到正文的脚本只留 uncertain。仍只有 README，没看 skills/driver 实际源码，更没执行，不能宣称满足“已验证源码/可运行性”。摘要仍偏长，同作者文章/仓库有信息重叠；单样本不证明系统性消除语义错误。此次无外部 Search/Read，冻结缺正文/固定候选的限制仍适用。原始新捕获以完整 Task ID 文件名保存在本机忽略目录，历史错误不手工改正。

### 已实现且有验证证据

| 用户行为/机制 | 当前事实 | 证据与限度 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 按具体需求自主探索 | 一个 Pi Explorer 操作 get_context/get_material、Plan、Search、Read、Explore、单项提交与 finish；持久 Lead/实际 Action/产出，不再固定取前两条 | 两组真实联网记录有不同查询、选择、关系扩展；假模型只验证接线，不当作自主选择证据 |
| 材料到可核查发现 | Content、任务局部不可变 Snapshot、Assessment、Resource、首次发布分开；可只收录不发布，单项结果在 Run 结束前可读 | 真实 DB 集成断言早发布、失败/取消保留、并发首发一次、重放冲突、变化正文新版本；真实运行有文章与 GitHub README，不代表审过代码或执行过第三方工作流 |
| 阅读和用户状态 | 活动与卡片同流，完成活动折叠；阅读材料/引文/理由/增量/局限；原文链接、收藏、隐藏恢复、已读、检索、分页和返回恢复 | 浏览器用真实 PostgreSQL；23 项分页、详情返回/刷新保留 23 项，末尾返回 scrollY=10896；390px 视口无页面横向溢出；C++ 两字筛选进入 URL，刷新/详情返回保留；收藏视图取消即时移除 |
| 要求与继续 | 明确要求逐字保存（含空白/换行），按 intentRevision 作用域、decisionRevision 失效旧执行；普通赞踩只保存样本。新 Run 与恢复 paused Run 区分 | 浏览器保存原话后修订推进；真实模型冻结材料前后选择不同，后续回归补了旧资源 current 标记与重新提交；收藏历史保留 |
| 执行资格/恢复 | 所有业务写入短事务受 Task/Workspace/Job+retryCount/AbortSignal 保护；pg-boss 独占调度，失败重领不重置预算；终态对账保留成果 | 隔离 DB 测试将心跳时间移到过去，由真实 boss.supervise 过期并重领同 Job，retryCount+1，旧 attempt 拒写、写入回滚。不是 OS 杀进程或数据库断线测试 |
| 可诊断 | 产品 API 白名单活动摘要；Inspector 读真实 Search/Read/Plan/判断/首发/失败，首发归属不跟随当前评价修改 | 集成测试断言原 Run 首发仍在；开发接口服务端授权、代理 token 不进浏览器；本轮不重做 Inspector 画布 |

### 审查修复与清理

- 修复旧空白引文可通过、仅 snippet 误升级、集中末次发布、异载荷重放、旧 attempt/要求晚到写入、重评拒绝仍保留当前推荐、首发归属随重评漂移等问题。引文命中只证明存在，不能证明推论正确。
- 修复真实 Read 的 Node HTTPS DNS pin 缺失 family；修复默认 Worker 将独立验证队列误判为丢失；独立 DB smoke 队列避免共享开发消费者争抢。HTML 优先文章/主内容并保留段落；GitHub 根页只读 README，coverage 保持 unknown/partial。
- 分页元数据和数据行置于同一 repeatable-read 只读事务；前端跨页修订改变时重新读取，不混合旧要求结果。已加载窗口轮询重读，避免翻过一页后回退到 20 张。检索对中文、C++、字面 %_ 有断言；缺失对象返回 404。
- 前端挂载、工作台状态、材料/卡片/活动视图分成 main/app/resource-views，修复开发热更新重复 createRoot；清理未用旧 CSS。取消收藏即时从收藏视图移除；筛选写入 URL，卡片链接也保留筛选。
- 删除旧无工具批量评分 explorer.ts 及被新集成/契约测试替代的旧测试、fetchWithinBudget、重复发现 SQL、无人消费的旧 assessmentDecisionSchema。ObjectRef 统一纳入 Content，避免 Inspector 单独造引用形状。
- 保留环境检查、未来 source/run 引用、语音/追踪设计、工程参考与所有历史迁移；未证实无用的包不删。0002–0005 已应用，历史 ID 保留，未知 provenance/feedback scope 不伪造回填。迁移 journal/snapshot 与当前 schema 一致。

### 真实联网与质量核对

两条用户原始目标保存在 `verify-exploration.ts` 与对应 Workspace：

| 最新真实运行 | Workspace / Task | 实际调用、结果 |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 真实仓库 Coding Agent 可靠性：源码、测试方法、一线失败复盘，少泛泛清单 | `55233516-072a-439e-ba24-9f0f6fc9411b` / `757a1ff4-22ac-498b-93e8-6fb5d77cde2c` | 6 Search / 9 Read / 2 Explore / 23 模型请求；5 accept，其中 4 发布、1 仅收录；diminishing_returns，1 待查线索 |
| ComfyUI 风格一致插画、同角色跨场景，工作流/开源实现与局限 | `9a52fddf-28b6-4a9f-85ee-ee8a9511e6cb` / `e47671a5-6367-4e20-aa47-4506c77bb1a8` | 5 Search / 9 Read / 1 Explore / 18 模型请求；6 accept（5 发布、1 仅收录）、1 reject；模型选择 goal_satisfied，不表示工作流运行通过 |

人工核对逐项意见（有限样本，不是第二评分 Agent）：

| 已发布材料 | 匹配、实质与增量 | 不能误称的事实 / 人工意见 |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| cubeplex harness benchmarks 设计规格 | 对照模型与 harness，记录 53 分钟/198 调用/0 patch 的作者自报失败；对测试搭建有用 | Status: Design，不能当已实现基准；可推荐设计与失败材料，未执行 |
| AG2 Compaction Verifier 文档 | PRE/POST 恢复和 wasted tool-call 指标，有具体评估方法 | 文档 toy 12 boundaries/实验数字均作者自报，不是 Mote 复现 |
| ensocode queued prompt vs compaction 工程复盘 | 有具体生命周期竞争、根因与测试思路，区别于前两篇 | 一个项目的工程记录，不能外推通用基准胜率 |
| 腾讯云压缩保真门禁文章 | 事件 ID 与离线检查脚本可作移植参考，增量明确 | 演示数据不是生产测量；未运行脚本，不声称真实生产收益 |
| ComfyUI_StoryDiffusion 仓库 README | 与目标直接相关、给出多种一致性方法/节点入口；确由 questfoundry issue 外链追到并 Read/提交 | 没跑 JSON/workflow/权重/GPU；版本要求包括源文可疑 torch>0.24，仍需上游核实 |
| eastondev IPAdapter 指南 | 配对与参数说明有实操信息，适合入门排错 | 第三方文章，未独立验证参数与效果；不当 benchmark |
| questfoundry issue 504 | 提供选型与来源，真实导向 StoryDiffusion | 是 roadmap/讨论而非已完成集成，更适合作背景收录；主动发布门槛偏松 |
| jiuwo 帖 364 ADetailer 参数 | 有远景糊脸讨论/补救建议 | 不能确认是可复用 ComfyUI 路径，论坛内有 AI 助手建议/自述未亲测，推荐理由归因仍弱；本项应保守留背景，不应质量通过 |
| daz-script-server FaceID 设计规格 | 记录身份保持与风格冲突、后续 FaceID 方案 | 标题“实测取舍”容易混淆作者记录与计划实现；新方案未落地，权重/依赖未核，宜只收录 |

Coding 首轮搜索前六项多为包/二手模式汇总/元数据；art 有杂论坛/综述。此历史观察只是结果列表参照；追加审查的完整朴素 Search→Read 有限参照见本页前节，仍不足以报告总体误收率、召回率或人工时间收益，**T27 证据不足/未通过**。本轮真实关系增量可定位为 questfoundry issue 504 → 保存关系 Snapshot → StoryDiffusion 仓库 Read → Assessment；不是凭调用次数声称深度。没有将模型历史输出人工修改成“正确结果”。

历史失败与纠偏保留在数据库及本机原始捕获：初次任务 `0ec0a232-f8b2-4a68-84a3-6f6e134bd839` 被错误跨队列对账结束；`112085b5…`（完整 ID 见当次数据库历史） 所有直接读取失败（Invalid IP），无发布。后续修复以两组最新联网 Read 成功复验。旧 v2 Coding 任务 `6e7c2af6-47d5-41d4-b997-0a1e0c8f8d52` 推荐文章/仓库/转载，有重复和过度确信；v2 art `d217780b-c7ed-473e-9541-61286e699a03` 未核实 JSON 且目标贴合不足，不能质量通过。arxiv/HuggingFace 的真实超时记录保留，不标全文成功。

冻结材料 + 真实模型：`c945a649-43ec-4a85-8409-f497147fd32c` 初始 Coding 发布 2 项；补充“只推荐源码/复现命令仓库”后 `e55c3309-0b4b-434d-ae15-a4487fb2e23d` 不再发布文章，但模型只口头认定旧仓库符合，未重新确认。补 current 标记/重新提交提示后 `bf9087a5-77bd-45ab-8c72-a4f08129966c` 对仓库作新当前评价，仅仓库当前。该输出仍把 426/500=85.2% 与 426/438=97.3% 混成“426/438≈85%”，说明存在真实语义错误。最终提示补精确分母、作者归因、简洁摘要、规格/论坛与实现区别；最后冻结回归 `0a29aa8b-1752-4c79-a05d-7aac43c7cd44` 4 次模型请求、5 次 Read、2 Explore，没有新判断，**不能证明数字错误已解决**。冻结 art `4152c250-826a-4c2a-911a-36aab62bfb5d` 因缺正文无法推荐，尝试收录 snippet 被 Operation 拒绝；只证明约束，不证明质量。

冻结 Search 对未知 query 回放固定候选，缺捕获正文时失败；这类重放不能评估搜索相关性、覆盖或作为公平质量对照。历史/当前推荐可能有上述错误，阅读时须核对材料。下一次质量迭代应以这些负例和等预算基线为验收，不能继续只调整提示后宣布通过。

### 可复现验证与费用

- `pnpm check`：格式、lint、全仓 typecheck/build 通过。`pnpm test`：本次追加审查 10/10 离线测试通过（公开 URL/保留语义片段、HTML/Markdown 材料关系与代码/表格保真、版本指纹、收录/发布、原话反馈、Hono 校验、供应商未知日期、Pi faux 工具循环）。
- `pnpm test:db`：真实 PostgreSQL/pg-boss 幂等入队、领取完成、Action、主题修订通过；自动独立队列，不需停止开发 Worker。
- PowerShell：`$env:MOTE_EXPLORATION_QUEUE='mote.test.'+[guid]::NewGuid().ToString('N'); pnpm --filter @mote/server test:exploration; Remove-Item Env:MOTE_EXPLORATION_QUEUE`。真实 DB+队列/假模型+冻结获取；覆盖早发布、并发/重放/回滚、版本、snippet/伪证据拒绝、部分成果、取消/暂停/恢复/修订与旧 attempt、提交前 AbortSignal 回滚、测试控制心跳过期重领、终态对账、23 项 20+3 唯一分页和字面检索；自行清理 fixture，无外部模型/Search/Fetch。
- `pnpm db:generate`：无 schema 差异。0002–0005 本地迁移通过；生产备份恢复、全新空库迁移还需独立部署验收，不把本机升级冒称部署通过。
- 浏览器补验用一次性 Workspace `9477e356-3db0-4da3-9e2d-2f16bc689d78`，仅测试材料与假判断，无价值结论；结束后清除此 fixture，真实联网/质量历史保留。原生中文输入法未测；自动填充中文不冒称 IME 通过。
- 真实联网可复用 `verify-exploration.ts`，必须显式 `MOTE_EXPLORATION_QUEUE=mote.verify.<unique>`、`MOTE_SEARCH_SPEND_KEY=<本次授权键>`、`MOTE_VERIFY_ROUND=<独立捕获前缀>`；会实际消费 Search 与模型，普通 check/test 不执行它。冻结入口 `verify-frozen-quality.ts` 仍调用真实模型，必须显式 `mote.verify.frozen.*` 队列，历史捕获只在本机，新增回归输出用 Task ID 防覆盖。
- 用户本轮 Search/Fetch 授权 ≤¥3；追加基线 12 次 Search/¥0.06，累计预留 **38 次、¥0.19**（前序 ¥0.13），逐次按 ¥0.005 保守预留，失败不返还；没有付费 Fetch，Read 是公开 HTTPS。这是本地预留口径，实际账单以供应商为准。模型网关已获授权使用，Pi 的 cost=0 是占位，**不表示免费**。

### 未交付/未验证与下次入口

T23/T24/T26 的核心路径有上述证据，但不是对所有场景的通过背书；T25 原生 IME 未测；新到达用额外两项真实提交的冻结样本补验，阅读第一项期间第二项到达不替换正文，返回流仍一项，主动更新后两项；T11 实际进程崩溃、长时间停机、数据库中断/备份恢复未测。时间预算按未结束 Action 的保守持续时间计，崩溃停机时间可能被计入，不能声称精确隔离停机耗时。公网动态页面/登录墙/反风控不保证；Source/Tracking/FetchState、RSS 定时增量、前台对话与 A+B 引用、自动 Experience、语音小球、生产认证尚未交付，仍保留在产品目标。

接手先读 DEVELOPMENT §5.4，再使用上述最新任务 ID 在 Inspector 复查。调试“为何未出现”依次查当前修订、Snapshot、Assessment、首发事实、用户过滤；不要另造队列、评分 Agent 或状态缓存。质量优先后续工作：用数字混合、规格当实现、论坛建议当经验和本次基线漏收项继续迭代；把“README 可读”与“实现/工作流已核查”明确分开，补更多配对样本，按实际结果决定获取与模型改进。当前不能声称已“稳定找到高价值内容”。

## Inspector 复用背景（2026-12-07，历史范围）

独立 Inspector 位于 5174，用户工作台位于 5173；`pnpm dev` 启 API/Worker/两前端。全主题画布、主题抽屉、历史任务索引、固定任务/Action 深链、REST/SSE 只读证据和断网恢复共用业务数据库，无第二份状态。开发 Vite 代理在服务端注入 token。2026-12-07 的一次性 33-task fixture 曾验证主题隔离、分页、活动/写入脉冲、SSE 重连、深链、窄屏画布与未授权拒绝，fixture 已清除；本轮没有重新验证整个画布交互。旧固定一搜两读预算和无工具评分路径已被替换，旧文档重复的阶段判断合并于此；完整历史可查 Git 基线 `996e549`，不再作为当前规范。

## 首页视觉原型落位（2026-12-08，仅静态收录）

用户提供首页视觉原型 `moteai.html`（单文件，约 5854 行：Three.js r128 星轨场景 + 多通道阻尼弹簧引擎 + 演示数据），已收录为 `apps/web/public/landing.html`，three.js r128 本地化为 `apps/web/public/landing/vendor/three.min.js`。除三处外字节级保持原样：移除 Tailwind Play CDN（官方声明不可用于生产），以同层叠位置的「本地 utility 等价层」样式块替代（preflight 子集 + 本页 markup 与 JS 动态 DOM 实际用到的全部 utility 类，类名未改动，`body.dark ... .bg-white\/50` 等既有覆盖选择器继续生效）；three.js 改本地引用；Google Fonts 外链保留为渐进增强（离线回退系统字体）。

**性质与边界（不得误读）**：该页是视觉原型，星轨晶石/知识卡片/来源计数全部为写死演示数据，对话为本地固定回复、语音为状态演示；未接入 `@mote/contracts`、HTTP API、SSE 或鉴权，不构成语音小球或前台对话的交付或验收，DEVELOPMENT §1 对语音链路（豆包 ASR/GPT-SoVITS）与 UI（Tailwind + shadcn/ui，React 侧）的既定路线不变。dev 访问 `http://localhost:5173/landing.html`（public 目录原样发布；5173 当前被无关项目占用时换端口）。

**已验证（本机）**：静态服务下 `landing.html` 与 `three.min.js` 均 200（603445B，r128 官方构建）；headless Edge 加载后 canvas 正常渲染、顶栏/快速开始/底部提示齐全、新建主题弹窗可开，控制台唯一报错为 favicon 404（原版同样无 favicon，非回归）。截图证据在本机 `.probe-playwright/landing-*.png`。**未验证**：与原文件在联网状态下的逐像素对比、Vite dev/prod 构建下的发布（本仓库为 ZIP 解压、依赖未安装，`pnpm check` 未跑）、移动端触摸行为。转换脚本与本节之外无其他源码改动。
