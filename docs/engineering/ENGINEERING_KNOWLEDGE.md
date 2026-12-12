# Engineering Knowledge Base

> 目标：保存新会话或新 Agent 需要花时间从源码、依赖文档和历史验收中重新拼出的工程事实。它是**索引与已验证事实记录**，不是新的产品规范。若与 `PRODUCT.md`、`DESIGN.md`、`DEVELOPMENT.md` 或当前代码冲突，以三份权威文档和实际锁定代码为准，并修正本页。
>
> 所有“已验证”结论都带日期和范围。API、价格、包版本、账号能力可能变化；再次调用或升级前仍应查官方资料并做小范围验证。

## 先读什么

1. `PRODUCT.md`：产品目标、用户行为和体验边界。
2. `DESIGN.md`：身份、状态权威、统一 Operations、Pi Agent、Task/Frontier、Inspector。
3. `DEVELOPMENT.md`：复用决策、实施和验收。
4. 本页：高成本工程发现、实现入口和重验提示。
5. 最后读当前源码、锁文件和对应依赖官方文档。

常用权威章节：PRODUCT §1–5、§7–8；DESIGN §1–5、§8–13；DEVELOPMENT §0–4、§6–8。不要用本页摘要替代对应正文。

## 产品机制里最容易返工的边界

- 主题代表具体信息需求，可以修订；它不是一串聊天，也不要求用户自行维护复杂上下文配置。
- 发现流和对话是同一主题下的两个专注视图，但不是一个消息流。没有阅读和 Explorer 价值判断的搜索结果不能作为已确认发现发布。
- Search/Fetch/解析能产生候选与材料；最终推荐价值判断由持有主题上下文的 Explorer 做。不能加第二个无上下文批量评分 Agent。
- 来源、追踪、抓取游标是不同事实；可以宽松追踪潜力来源，但推荐单篇内容要严格。用户明确屏蔽/停追优先于自动策略。
- Content、Snapshot、Assessment、Resource、Publication 不能合并成“文章记录”；收录资源不等于向用户发布。反馈事实也不能和 AI 推断的用户偏好混为一谈。
- 动态 Plan 是持久 Frontier 的业务视图，不是固定搜索 DAG，也不能只靠 Prompt 要求 Agent 多方向探索。Agent 的方向、真实行动、证据和产出必须关联；向用户展示的是适当投影，不是必须展示全部内部线索或推理。详见 DESIGN §5。
- pg-boss 是唯一后台调度器；PostgreSQL 的业务 Task/Frontier/幂等和统一 Application Operations 是恢复、权限、业务状态的权威。Pi Agent Core 提供 Agent Loop，不替代这些事实。

以上是容易导致核心返工的约束；详细定义以 DESIGN 正文为准。

## 当前工程事实与可直接复用的入口

### 工作区与命令

- Node.js 主版本范围为 `>=24 <25`；包管理器锁定 pnpm 11，根 `package.json` 中的 `packageManager` 是精确工具版本提示。改运行时/包管理器前先检查 CI 与锁文件。
- Workspace：`apps/web`（React/Vite）、`apps/server`（Hono/Worker/DB）、`packages/contracts`（共享 Zod 契约）。API 与 Worker 都通过本地 `src/config.ts` 读取根 `.env`。
- `pnpm setup`：只在 `.env` 不存在时生成它；不会给已有 `.env` 自动补新配置。新增配置时更新 `.env.example`、`scripts/setup.mjs` 和 README，并对现有本机 `.env` 做安全更新。绝不打印 key。
- `pnpm dev`：启动 loopback API、Worker、Vite。`pnpm check`：格式、lint、类型检查、生产构建；**不运行单测、数据库 smoke、浏览器验收或任何付费 API**。
- `pnpm test`：离线 Node 测试；`pnpm test:db`：真实 Docker PostgreSQL/pg-boss smoke，会建删测试记录；`pnpm smoke:llm`：一条真实模型 Agent/tool-call 请求；`pnpm smoke:search`：一条可能计费的官方 Search 请求。付费 smoke 前先确认本次确有验证目的；失败后先诊断，不循环重试。
- 探索入口：`operations/exploration.ts` 原子建主题/Task/Job；`exploration-worker.ts` 只编排一个 Pi Explorer 与工具；`explorer-operations.ts` 是方向、材料、评价/收录/发布写入权威；`run-state.ts` 集中执行资格与预算；`acquisition.ts` 负责公开材料获取；`workbench.ts` 负责用户命令及安全查询投影。旧 `explorer.ts` 的无工具批量评分路径已删除，不能再从旧示例恢复第二套裁定者。
- 用户页：`apps/web/src/main.tsx` 仅挂载；`app.tsx` 管理导航/轮询/用户命令；`resource-views.tsx` 展示卡片、原材料与工作活动。普通资料 API 不依赖 Inspector DTO。分页页头与行使用同一 repeatable-read 数据库快照；前端跨页修订改变时丢弃混合窗口重新读取。
- `packages/contracts` 是枚举的唯一来源：`materialKindSchema`/`completenessSchema`/`accessStatusSchema` 同时被 `resourceCardSchema` 与 `acquisition.ts` 的 `AccessError.status`（`Exclude<AccessStatus,"ok">`）使用，不再在三处各写一遍字面量。新增材料类型或访问状态时先改这里。
- 浏览器回归：`pnpm test:e2e`（`scripts/e2e.mjs`）在 8799/5199/5198 起隔离队列的 API、工作台与 Inspector，用 `playwright-core` 复用本机 Chrome/Edge（无浏览器下载），夹具由 `apps/server/src/e2e-fixture.ts` 经真实 Operations 写入并在结束时清理。它不调用模型与 Search，因此不能当质量证据。
- 免费真实读取检查：`pnpm --filter @mote/server exec tsx src/verify-read.ts [urls…]` 只读公开页面并打印状态分类。注意：若开发环境把公网 DNS 解析到私有/保留段（例如本地代理拦截），`pinPublicLookup` 会按契约判 `blocked`，此时该命令只能证明拒绝路径。
- 运行证据与质量意见只记 HANDOFF。`verify-exploration.ts` 显式隔离队列与搜索费用预留；`verify-frozen-quality.ts` 使用冻结获取结果但仍调用真实配置模型。`apps/server/verification/*.json` 忽略提交：原始材料保留本机/数据库供复核，不把第三方全文打包进仓库。

### 环境变量与凭据

- `.env` 被 Git 忽略。官方 Search 凭据为 `DEEPSEEK_SEARCH_API_URL` + `DEEPSEEK_SEARCH_API_KEY`；OpenAI-compatible 模型网关配置为 `MOTE_LLM_BASE_URL` + `MOTE_LLM_MODEL` + `MOTE_LLM_API_KEY`。Search 服务和 LLM 网关是两条独立 HTTP 路径，不能把一种 key 当成另一种服务凭据。
- Search adapter 在模块加载时读取上述环境变量；测试入口先 import `./config.js`。新接入必须继续做到 URL/key 从配置读取，不将真实 secret、URL 凭据或响应授权头放入日志、Action 摘要或 Git。
- `.env.example`、`scripts/setup.mjs` 是新开发机的模板，当前包括独立 Search 与 Fetch URL；仅改模板不会更新当前已有 `.env`。交付时验证 `.env` 仍在 ignore 列表、`git status` 无 secret 文件。
- PostgreSQL 的 `POSTGRES_PASSWORD` 仅在 named volume 首次初始化时生效。以后仅改 `.env` 不会轮换数据库内部角色密码；必须让 `DATABASE_URL` 与已有 volume 一致，或明确地修改数据库角色密码。`docker compose down -v` 会删除数据库卷，只有明确需要销毁本地数据时才运行。

### Pi Agent Core 1.8.0 的验证方式

- 当前锁定的依赖是项目本地 `@earendil-works/pi-agent-core`、`pi-ai`、`pi-schema` `1.8.0`；不要安装/调用全局 Pi，也不要依赖全局会话或配置。更新 Pi 版本时必须重新对照其当前 API 文档并运行离线和真实 smoke。
- 当前自定义兼容 provider 入口：`apps/server/src/llm/provider.ts` 使用 `createProvider`、`envApiKeyAuth` 和 `openAICompletionsApi()`；模型 URL、模型 ID、key 都来自 `.env`。不要复制旧版教程里的全局 `registerApiProvider()` API。锁定版本 README 的迁移方向是 `createModels()` + provider factory。
- 离线 Agent Loop 测试见 `apps/server/src/smoke-pi.test.ts`。Pi faux provider 的当前模式是 `const faux = fauxProvider(); models.setProvider(faux.provider); const model = faux.getModel(); faux.setResponses([...])`，Agent 的 `streamFn` 使用 `models.streamSimple.bind(models)`。让假模型先返回 tool-call，再返回最终文本，并断言工具执行次数、toolResult 消息和第二轮；仅断言异常或模型文本不能证明工具循环可用。
- Pi Agent Core 1.8.0 的确认行为（2026-12-08 读 dist 源码）：`Agent.processEvents` 会 await 订阅者，监听器抛错会被 `Agent.runWithLifecycle` 转成 `state.errorMessage` 字符串；`finishTurn` 返回 `{action:"continue"}` 会在无工具调用时**强制多发一次请求**；`toolExecution:"sequential"` 下同轮后续工具会在 `finish_run` 结算后撞上 `RunGuardError`。因此环路安全集中在 `exploration-worker.ts` 的三个纯函数：`createTurnPolicy`（一次诱导后止损）、`finishRunOrderGuard`（`beforeToolCall` 拦截非末尾 `finish_run`）、`materialContext`（按总字符预算压缩 body/candidates/relations 且保留 ID）。这三处有离线单测；`explorerTools` 统一把 `budgetRemaining` 附到每个工具结果。
- 单次线上工具调用入口 `pnpm smoke:llm`。它通过 Agent tool-call 验证网关确实支持 Mote 所需的 tool calling；普通 HTTP 200/纯文本响应不够。调用结果不能证明价格、上下文窗口、推理模式或可靠性，需各自实测。
- OpenAI-compatible gateway 已用于 2026-12-08 两组真实有工具探索与冻结材料复测；这证明当次工具兼容性，不证明所有模型或上下文长度。Pi cost 元数据是占位，不能把零值当作免费或实际账单。

### DeepSeek Search 官方 API

- 当前可配置入口：`apps/server/src/search/deepseek-search.ts`；单次 smoke：`pnpm smoke:search` / `apps/server/src/smoke-search.ts`。查询 URL 完整值通过 `DEEPSEEK_SEARCH_API_URL` 提供，key 通过 `DEEPSEEK_SEARCH_API_KEY` 提供。默认模板仅提供官方 endpoint；运行代码不硬编码 fallback。
- 当前官方 HTTP 契约（2026-12-07 已实测）：POST 配置 endpoint、`Authorization: Bearer <key>`、JSON `{ query, count, ori_question?, need_content }`。不需要正文时显式 `need_content: false`，先筛选候选，再为少量候选 Fetch；不要把 Search snippet 直接当全文或推荐。`count` 是 1–50 的结果条数，不改变按请求计价。官方文档：<https://api-docs.deepseek.com/guides/search/>、<https://api-docs.deepseek.com/api/search/>。
- adapter 将网络返回体用本地 Zod schema 校验并归一为 result 数组；非 2xx 抛出 `SearchAccessError`：`429` → `rate_limited`，`401/403` → `login_required`，其余 → `failed`，并且只报告状态码，不回显请求头/密钥。`searchMaterials` 把该状态写入 Action 的 `resultSummary.accessStatus`，因此额度与凭据问题不再与"真的失败"混成一个值。请求有 60 秒 AbortSignal timeout，无自动重试。实际集成若需重试，应放在统一任务/Action 语义里实现并记录次数和费用，不得在底层悄悄重放付费请求。
- **一次性证据**：2026-12-07 用官方 endpoint、`count=2`、`need_content=false` 查询官方 Search 文档，收到 2 条 `api-docs.deepseek.com` 结果，adapter schema 校验通过。它仅证明当前凭据、endpoint、基础请求和响应解析可用，不证明搜索覆盖率、Fetch、产品价值或稳定性。
- 官方文档当日价格为 ¥5 / 1,000 次成功 Search 请求；本次一个非空成功请求约 ¥0.005。价格会变化且空结果/错误可能有不同计费规则；需要重查官方 pricing，不要将这个数字当永久常量或把实际费用写死。官方 pricing：<https://api-docs.deepseek.com/quick_start/pricing/>。

### PostgreSQL、Drizzle、pg-boss 的关键契约

- 一个 PostgreSQL；Drizzle 管理业务 schema/migrations，pg-boss 使用自己管理的 `pgboss` schema。先由显式 setup/deploy 步骤迁移，再启动 API/Worker，业务进程配置 `migrate: false`；不要让多个服务并发迁移。备份/恢复必须覆盖两个 schema。
- Drizzle migration 文件在 `apps/server/drizzle`。`apps/server/src/db/migrate.ts` 用 `fileURLToPath(new URL(..., import.meta.url))` 构造 migration folder；在 Windows 上勿依赖裸 file URL/path 拼接。
- `apps/server/src/db/client.ts` 最先 import `../config.js`，确保根 `.env` 在读取 `DATABASE_URL` 前加载。ESM 静态依赖求值顺序曾造成迁移入口并行加载时 DB URL 为空；保留 DB client 自身的 config import。
- `pg-boss` 使用 Drizzle transaction 的适配器 `fromDrizzle(tx, sql)`。当前 `operations/exploration.ts`（创建主题并投递）与 `operations/workbench.ts`（继续、恢复）示范 transactional enqueue：先在 DB transaction 插入唯一 idempotency key Task，再用同一个 tx 的 `boss.send(..., { db: fromDrizzle(tx, sql) })` 入队、回写 jobId。队列的重试/超时策略只在 `EXPLORATION_ATTEMPT` 定义一次，Worker 的 `updateQueue` 与两次 `send` 共用，避免发送参数与队列定义漂移。旧 `environment-check.ts`（第二条队列与隐式 HTTP 触发面）已删除，不再需要为验证事务投递另建一条业务链路。
- Worker settle 的不可省步骤：事务内锁 Task 行（`FOR UPDATE`），确认 Task 仍 open 且 `task.jobId === job.id`；写 Action；在同一个 tx 中用 `boss.complete(..., { db: fromDrizzle(tx, sql) })` 结算领取版本；确认 `affected === 1`；再更新业务 Task。任一资格或结算检查失败必须回滚，不能伪报成功。
- `pnpm test:db` 在独立 `mote.test.smoke.*` 探索队列上经同一 Operations 跑一次入队、领取、`finish_run` 结算，并断言重复幂等键不多建任务、非本次领取的 attempt 被 `RunGuardError` 拒绝且不写 Action；它用一个假 worker 立即结算，因此不调用模型与 Search。`MOTE_EXPLORATION_QUEUE=mote.test.<unique>` 配合 `pnpm --filter @mote/server test:exploration` 运行真实 DB/队列及假模型、冻结获取的完整集成检查。两者于 2026-12-08 通过；不要混用开发队列。后者覆盖同 Job 不同 retryCount、测试时钟控制的心跳过期并由 pg-boss supervise 重领、事务回滚、并发首发、要求失效、部分结果保留与分页。它不是 OS 杀进程/数据库断线实测。
- 所有 Exploration 业务写入使用 `guarded`：Task → Workspace → 业务 → 同事务 `boss.touch/complete`，确认 affected=1；网络/模型在事务外。自动重试/恢复累计 Action 预算，取消后晚到结果不能写入。历史迁移 0002–0005 保留身份与未知证据，不回填伪造判断；已应用迁移不得为美观重排。
- 0006 迁移（2026-12-08）：`tasks.queue_name` 记录任务所属队列，跨队列对账由它拦下；另有 9 个非唯一索引（tasks/action_records/snapshots/assessments/feedback/leads）支撑活动、预算与历史查询。`guarded` 对 `40001`/`40P01` 最多 3 次尝试（首次 + 2 次整段重放；无外部 IO，安全重放），仍无真实冲突样本。
- `workspaceActivity` 用一次 `inArray` 取回 20 个 Run 的全部 Action，再套用与 `getRunView` 相同的白名单投影；不要再退回到每个 Run 单独 `getRunView`（那是 40+ 条 SQL 的 N+1）。集成测试对其与单 Run 投影做了逐字段相等断言。
- Worker 的探索并发由 `MOTE_WORKER_CONCURRENCY`（默认 3，上限 4）决定；pg-boss 仍独占领取资格与重试。
- 鉴权边界：`/api/dev/*` 需要 `MOTE_DEV_MODE=true` 且 `MOTE_DEV_TOKEN` 恒定时间匹配；产品 `/api/*` 与开发模式无关，回环默认可达，配置 `MOTE_API_TOKEN` 后按同一比较校验，非回环且无 token 拒绝启动；`/api/health` 始终可读以便存活探针。`apps/web` 的 Vite 代理**不再**注入开发 token（只有 Inspector 代理注入），因此 5173 源拿不到 `/api/dev/*`。
- 开发查询面只保留 Inspector 的四个只读投影（`overview`、`runs`、`runs/:id`、`runs/:id/events`）与 `/api/dev/auth`。旧的 `/api/dev/tasks`、`/api/dev/environment-checks`、`/api/dev/explorations` 原始任务/动作转储已删除：它们无人消费，且绕过 `redact()` 直接返回未脱敏载荷。单任务 SSE 每次轮询先读 `inspectorRunSignature` 一行签名，签名未变时不重建投影；`app.test.ts` 用真实数据库行验证事件名、任务归属与"已结束即关闭流"。
- 这些是当前锁定组合的实测行为。pg-boss、Drizzle 升级后重新阅读官方事务适配/API，并重跑真实 DB smoke，不能只凭相同函数名推断事务语义未变。

### 公开材料读取

- `acquisition.ts` 使用 Cheerio 和 `ipaddr.js`；每跳限制 HTTPS、公网 DNS 解析结果、重定向、响应大小与时间。DNS 校验后固定该地址和 Node HTTPS 的 `family`；缺少 `family` 曾导致真实请求 `Invalid IP address: undefined`，已以成功真实 Read 复验。不要仅有 URL 正则测试就宣称网络适配可用。
- URL 身份（2026-12-08）：`publicUrl` 删除追踪参数、**非 `#!` 的整个 fragment**（搜索供应商的 `#1`/`#6#9#6` 与页内锚点都是同一文档）、并去掉 `github.com/<o>/<r>/` 的尾斜杠。历史行保留不合并，因此库里会同时存在旧注水身份与新规范化身份。
- 获取层能力（2026-12-08）：`github.com` 根、`/blob/<ref>/<path>`、`/tree/<ref>/<path>` 分别走 README API 与 Contents API（分支名含斜杠时先试最短 ref）；HTML/XML 上限 6 MB、其它 2 MB；`<link rel="alternate">` 只有 `type` 为 feed 时才标 `declared_feed_unverified`；同页锚点与 GitHub 仓库导航在关系里跳过；`403 + x-ratelimit-remaining: 0` 判 `rate_limited`。可选 `GITHUB_TOKEN` 只发给 `api.github.com`。
- 空壳判定阈值来自本地真实样本：<400 字符且句读 <2、<900 字符命中 `FilesExpand`/`版权声明` 等特征、<3000 字符且链接文字占比 >55% 都判 `blocked`。这些是可调整的启发式，改动后必须重新核对既有正例（真实文章）不被误拒。
- `DEEPSEEK_FETCH_API_URL` 只在直连返回 `blocked`/`unsupported` 且同时配置了 key 时作为兜底，前置 `publicUrl` + 公网 DNS 校验，结果标 `acquiredFrom: deepseek-fetch`；`404`/限流仍按失败返回，不静默兜底。
- HTML 优先 main/article，保留段落；正文覆盖默认 unknown，程序截断为 partial。GitHub 仓库根地址读取公开 README，明确标记未审源码。Feed 链接只是未验证候选，不等于 Tracking。语义查询与片段不一刀切删除，故锚点变体仍可能需要后续按供应商身份去重。
- HTML 的 pre 代码块先占位再还原，保留缩进；表格单元格须分隔，避免证据数字粘连。HTTP 200 不代表正文可用：本次真实基线的 PyPI 两页实际是浏览器挑战提示，现有提取器会将这类短页面标 blocked，历史快照保持原样。搜索供应商可选日期异常归 null，不丢弃整批候选；有效日期仍按契约保留。
- 明确要求按 intentRevision 作用域保留用户原话；旧 feedback 作用域未知时不猜测。新 reject/uncertain 推进当前判断并撤下旧推荐，收藏/隐藏/已读及首次发布时间不改。Inspector 首发归属取首次提交 Action，不跟随可变的当前评价指针。
- 质量复测入口 `verify-search-baseline.ts`：须显式设置 `MOTE_EXPLORATION_QUEUE=mote.verify.baseline.<unique>` 和授权的 `MOTE_SEARCH_SPEND_KEY`；依赖本机忽略的 `verification/live-v3-goal-0/1.json` 目标/对照 Task 捕获，缺失时停止，不伪造输入。每主题固定六个查询、每次读前两个未见 URL，经真实 Operations 留证，不调用 LLM、不生成判断/发布；最多 12 次付费 Search 与 24 次公开 HTTPS Read。它是有限朴素参照，不能当生产路径或金标准召回集。冻结入口 `verify-frozen-quality.ts` 使用 `verification/live-goal-0/1.json`，只回放捕获的获取结果但会调用真实 LLM；未知 query 的候选回放不能证明搜索相关性。两脚本均按 Task ID 写唯一捕获文件，原始捕获不提交；有限人工核对、ID 与偏差见 HANDOFF。

### 语音输出（外部 GPT-SoVITS 推理）

- 边界：GPT-SoVITS 是**外部 Python 进程**（`DEVELOPMENT.md` §2），产品代码只经 `apps/server/src/voice/tts.ts` 的 `TtsProvider` 访问它。`services/voice-inference/` 保留完整语音链路 PoC、VAD 工具与自检，不进入 `apps/` 业务内核，也不构成第二套语音架构。
- HTTP 契约（2026-12-08 按锁定 `api_v2.py` 核对）：`POST {MOTE_TTS_BASE_URL}/tts`，body 关键字段 `text`、`ref_audio_path`、`prompt_text`、`text_split_method:"cut0"`、`batch_size:1`、`media_type:"wav"`、`streaming_mode:false`；返回整句 WAV。每句一个完整可播片段，浏览器队列负责解码与排期，不把不完整流切块拼接（§6.3）。
- 服务端入口：`POST /api/tts` 用共享契约 `ttsRequestSchema` 校验；未配置参考音色时 `TtsProvider.available=false` → **503**（不是 500），上游失败 → **502**，且不回显内部 endpoint、参考音频路径或上游响应体（`tts.test.ts` 有断言）。文本链路与语音完全解耦。
- 配置：`MOTE_TTS_BASE_URL`（默认 `http://127.0.0.1:9880`）、`MOTE_TTS_REF_AUDIO`、`MOTE_TTS_PROMPT_TEXT`；已写入 `.env.example` 与本机 `.env`。
- **配置陷阱（2026-12-08 实测）**：GPT-SoVITS `TTS_Config.__init__` 用 `configs_.get("custom", configs_["v2"])` 取配置，`tts_infer` YAML 顶层**必须是 `custom:`**；写成 `tts_config:` 会被静默忽略并回落 v2 + CPU，表现为"配置生成了却没生效"。`services/voice-inference/tools/make_v5_config.py` 已加顶层键与权重版本断言；启动日志里 `version` 必须是 `v5turbo`、`device` 必须是 `cuda`。
- v5 权重要求：`s1v3.ckpt` + `gsv-v5-pretrained/{s2Gv5turbo.pth, vocoder.pth}` + `chinese-hubert-base` + `chinese-roberta-wwm-ext-large`。首次启动 `chinese2.py` 会从 modelscope 自动下载 `G2PWModel`（多音字），必须联网，别误判为卡死。
- 本机事实（2026-12-08）：无 Docker、无 WSL，`pnpm setup` 的 docker 分支不可用；PostgreSQL 17.12 由 conda env `pg` 提供（数据目录 `D:\mote\.local\pgdata`，已 gitignore）。GPT-SoVITS 用独立 conda env `gptsovits`（Python 3.10）；**不要**装进系统 Python 3.11——`numpy<2`、`pydantic<=2.10.6` 与本项目冲突。
- 语音仍未交付的部分：豆包 ASR、浏览器 VAD/音频队列/Mote 小球、真实打断与 `generationId` 作废。当前只有服务端 TTS 输出就绪；`/api/tts` 无前端消费者。

## 事实与变化的边界

- 相对稳定：产品不变量、对象边界、唯一写入权威、Pi loop 与 durable scheduling 的责任分离、凭据不得入库/日志、现实运行证据必须可区分。遇到需求改动，先修订对应权威文档。
- 需要按本地 checkout 验证：包版本/Node/pnpm、路径、脚本、数据库状态、Docker volume、现有 `.env` 字段、Git 提交状态。
- 每次变更态交接、调用费率、API 字段、网关模型限制和已通过 smoke 都会过时。以官方文档和当前可复现调用为准；更新本页和 `HANDOFF.md` 的日期/证据，不要悄悄把历史事实提升为保证。
