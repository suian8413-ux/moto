# Mote — 系统架构与权威实现契约（DESIGN.md）

> v2.2 · 领域身份、Agent/Tool、信息获取、价值判断、持久任务、同步与 Inspector 的**唯一工程契约**。产品体验以 `PRODUCT.md` 为准，实际开发与验收见 `DEVELOPMENT.md`。

## 读法与四项不可偷换的决定

1. **同一套 Pi Agent Core，两个不同角色配置**：前台 Agent 负责对话和信息利用，任务级搜索 Agent 负责探索和最终价值判断；不为信源更新或文章评分另造 Agent。
2. **程序负责真实事实与工程确定性**：搜索、抓取、提取、去重、并发、定时、游标、缓存、预算、身份、持久化、权限与事故证据；Agent 基于这些事实自主决定方向、推荐、信源追踪与变更。
3. **资产、运行、用户注意力三者不同**：发现候选/材料/评价/资源/发布不能混；运行记录只反映实际行为；发现流可以混排折叠活动块与高质量资源，但不能用模拟进度换取热闹。
4. **主题知识持续，模型上下文有界**：历史作为可检索资产保留，前台会话可延续但上下文不能无限涨；后台每次 Run 独立启动、必要时从 Frontier 继续，不依赖完整思维链恢复。

---

## 0. 从约束倒推出架构

信息不是同质文章：有的只是关键词候选、有的可以读到全文、有的是可反复追踪的作者或订阅入口，有的虽不适合推荐却能沿链接找到很好的来源。Mote 不能只保存搜索结果数组。必须回答：**这是什么、实际取得了什么、为何被选中、如何发现、以后怎样再取、谁决定不再看、下次能继承什么**。

另外，交互要求秒级响应，探索可能持续分钟，定时采集在用户断线后仍须存在。因此将**共享的业务事实与运行中的 Agent 会话严格分离**：

```mermaid
flowchart TD
  UI[React 工作台 + Mote] --> API[Hono HTTP + SSE]
  API --> OP[Application Operations]
  OP --> DB[(PostgreSQL / Drizzle)]
  API --> FG[前台 Pi Agent]
  FG --> OP
  FG --> AQ[Acquisition 统一外部访问]
  FG --> OP2[提交/控制后台 Run]
  OP2 --> OP
  OP --> JOB[pg-boss 投递 / 定时调度]
  JOB --> DB
  JOB --> WORKER[单业务 Worker]
  WORKER --> BG[后台 Pi Exploration]
  BG --> OP
  BG --> AQ
  WORKER --> COL[确定性采集、预处理、经验整理]
  WORKER --> BG
  COL --> OP
  COL --> AQ
  AQ --> DS[DeepSeek / HTTP / RSS / GitHub]
  API --> VOICE[ASR 网关 / TTS 网关]
  VOICE --> LOCAL[GPT-SoVITS Python 推理服务]
```

只有一套业务操作和一套资产真相源。**定时追踪只是确定性获取新增材料；只要涉及「是否值得推荐」的主观判断，就复用任务级搜索 Agent（同一 Explorer Profile、同一评价经验）。** 不单建长期追踪评价器。**Pi 负责模型对话、工具调用和 Agent Loop；PostgreSQL 负责用户资产、信源决定、探索线索、任务状态、幂等和修订；pg-boss 负责持久调度与执行资格，后台 Worker 负责实际执行**。不要再造通用工作流引擎、复杂 Agent 通信协议、图数据库或独立事件总线。

## 1. 必须一直成立的领域不变量

1. **用户目标权威**：主题原始目标由用户定义；模型解释可被修正但不能悄悄覆盖原话。主题修改增加 `intent_revision`。影响既有决策的用户指示增加 `decision_revision`。
2. **外部事实与个人评价分离**：同一篇文章/仓库可被多个主题复用，但它对不同主题的价值、已读和隐藏状态不同。
3. **外部身份与材料版本分离**：同一 URL 更新后拥有相同 `content_id`、新 `snapshot_id`；旧评价引用旧证据，不被覆盖。
4. **内容与可使用资源分离**：同一 Content 是待读外部对象；Snapshot 只记录成功读取的材料。Search snippet 位于 Search Action；计划 URL 位于 Lead + Action；已读材料中的出链标签及目标 Content 位于 Explore Action。历史错误 Snapshot 保留作诊断但只读，不能再作为 get_material/Assessment 证据。Resource 必须能找回真实来源和使用字段。
5. **来源身份、追踪决定、实际游标分离**：一个来源存在，不表示该主题订阅了它；一个成功的历史 fetch 不保证下次还能读；一个主题停追不应该阻断另一个主题的合法追踪。
6. **候选与原文分离**：`snippet`、`partial`、`full`、`unknown` 是**材料完整度等级**，`structured` 是材料种类，不是 HTTP 成败状态。每一条原文主张都有真正取得的材料支持。
7. **实时失败与无新增分离**：`empty`、`not_modified`、`rate_limited`、`login_required`、`blocked`、`failed` 需要可区分；失败不能推进成功游标。
8. **前台、后台、UI 共用操作**：不能分别实现两套追踪逻辑或直接让 Agent 生成 SQL。
9. **业务副作用幂等**：外部网络和模型可能重试，业务写入仍只能产生同一条逻辑记录。只靠 Agent checkpoint 或进程内 Promise 不够。
10. **Agent 的权限是按业务发放的**：Pi 并没有给 Mote 自动提供沙箱；后台 Agent 只获取本任务所需的受控工具、目标和预算。

## 2. 最小领域模型及权威

下表是**逻辑对象**，允许一个对象嵌入另一个表，前提是其独立身份与可更新性不丢失。只在真实生命周期要求时拆表，不按每个名词新建服务。

| 逻辑对象 | 至少保存 | 决定性约束 |
| ---------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Workspace | `owner_id, need_text?, information_goal_text?, inferred_goal, intent_revision, decision_revision, status` | 用户修订有版本；归属不可猜测 |
| Source | `external_key, name, home_url, provider, capability` | 外部身份规范化；不同账号不能凭名字合并 |
| Tracking | `workspace_id, source_id, mode(auto/user), state, reason, suppression` | 用户停追/屏蔽压过自动追踪，不得自动复活 |
| SourceFetchState | `source_id, recipe_key, access_scope, cursor/etag, last_success, next_due, last_error` | 同来源同凭据范围只维护一个成功游标 |
| Content | `external_key, canonical_url, provider, source_id?` | 唯一外部对象，可跨工作区复用 |
| Snapshot | `content_id, fingerprint, coverage, actual_text_or_json, metadata, retrieved_at` | 实际成功 Read 的材料保留版本；失败或候选不写入 Snapshot |
| Resource | `stable_key, kind, payload, evidence_refs, current_snapshot?` | 稳定复用入口；可从一个 Content 得到多个资源 |
| Assessment | `workspace, content_snapshot, decision_context, verdict, evidence, extracted_payload` | 历史评价不可覆盖；旧修订不能激活当前推荐 |
| Publication | `workspace, resource, first_published_seq, first_published_at, update_kind?` | 这是逻辑发布事实；首版可内嵌到 WorkspaceResource，普通重评/重复抓取不得重复发布 |
| DiscoveryLink / ActionRecord | `from_ref, to_ref, relation, evidence_ref, run/attempt, observed_at` | 正反向关系都源于真实材料；开发工具能追溯路径 |
| WorkspaceResource | `workspace_id, resource_id, verdict, why, assessment_revision, bookmarked, hidden, read_at?` | AI 评价不覆盖用户收藏和隐藏 |
| Lead / Attempt | `workspace_id, target_key, kind, origin_evidence, status, attempts, yield, not_before?` | 发现路径留痕；待办可跨 Run 继续 |
| Task / Run | `id, kind, workspace, revisions, budget, state, job_id, canceled_at, result_summary` | 业务任务权威持久化；Job 负责调度；同一业务操作有幂等键 |
| Feedback | `workspace, actor, target, explicit_action/text, status, created_at` | 用户证据原样保留，撤销可识别 |
| Experience | `workspace/global?, kind(taste/sourcing), statement, evidence_ids, revision, status, applicability` | 推断规则可纠正，不能冒充用户原话 |
| Conversation | `actor, workspace?, message_refs, run/resource_refs` | 会话与业务事实分离，聊天可跨主题 |

### 2.0 逻辑概念不等于独立表、服务或框架

**只合并具有相同写入原子性和生命周期的实现，不合并不可混淆的事实。** 最重要的三处物理收敛：

1. `Run` 是根 `Task` 的只读视图，`Attempt` 是绑定目标/Lead 的 `ActionRecord`；Inspector、Worker 和 Pi 事件共用这些记录，不新增 `run_events`、`agent_trace`、`attempts` 三份权威。
2. 首次 `Publication` 可以是 `WorkspaceResource.firstPublishedSeq/firstPublishedAt`（空值即尚未发布），在**同一个提交事务**里附加序号；资源普通重评不改它。并发分配遵守下文的工作区发布顺序契约。若以后真正支持对同一资源发布多次「重要更新」，再增独立的追加型 publication history，而不是现在两套同时维护。
3. 搜索 `Candidate` 可以是 `Content` 的暂存身份加 `ActionRecord` 中实际搜索供应商材料/候选引用；供应商摘要只留在 Search Action，不是原文；URL 提案存为 Lead，实际出链记录在 Explore Action，保留源 Snapshot 与链接标签。候选可暂缓在 Frontier 或由运行记录诊断，不写正式 Assessment。`Snapshot` 只记录实际 Read 材料，不为候选再造表或状态机。

`SourceFetchState` 与 `Tracking` **仍然分开**：前者属于 `(source, recipe, access_scope)` 的成功进度，后者属于某主题的授权/停追决定。同一用户两个主题不能各自推进同一来源共享游标，也不能因一主题停追让另一主题误判无更新。对于只有一个已验证 recipe 的来源，进度字段可存 `sources`；存在多入口/凭据域时再拆表，语义不变。`Assessment` 的不可变依据和 `Feedback` 原话也不应合并成一个可覆盖的分数。

**物理表数量不是目标**；减少的是维护同一事实的多条写入路径、重复 DTO、重复状态转换与第二套监控数据。

### 2.1 身份 / URL / 访问范围

公共外部对象优先用 `(platform, native_id, access_scope)`；网页以 `(canonical_url, access_scope)` 身份处理，删除已知追踪参数，但保留会改变网页语义的查询参数与**显式哈希路由**；重定向后的 URL 记录为证据，不能无凭据地合并两个实体。`access_scope` 防止把登录态或不同访问授权的内容误认成公共全文。跨主题共享**合法可复用的客观内容**；用户私人授权的内容不得跨授权范围共享。

**当前实现的规范化规则**（2026-12-08）：同一文档的表示差异必须收敛为同一 `canonical_url`，否则会凭空产生重复 Content、重复 Snapshot 与重复读取成本。

| 输入差异 | 处理 | 理由 |
| --- | --- | --- |
| `utm_*`、`fbclid`、`gclid` | 删除 | 追踪参数不改变文档 |
| `#1`、`#2`、`#6#9#6` 等分块标记 | 删除整个 fragment | 搜索供应商按段落/分块回传同一页面，不是新文档 |
| `#section`、`#method` 等页内锚点 | 删除 | 同页锚点由 HTML 关系与阅读位置表达，不构成新身份 |
| `#!/route` 形式的哈希路由 | 保留（含其后的 `#`） | 显式声明的客户端路由确实指向不同视图 |
| `github.com/<owner>/<repo>/` | 去掉仓库根路径尾斜杠 | 仓库主页的两种写法是同一对象；其它路径（`/tree/…`、`/blob/…`）不改 |

历史库中已存在的旧身份行**不做破坏性合并或删除**：它们是当时的真实读取证据。新写入一律使用规范化身份，因此同一页面可能出现一条历史行与一条规范化行；Inspector 与阅读页按真实记录展示，而不是回填或猜测二者关系。

`Source` 与 `Content` 需要复用外部身份；主题价值由 `WorkspaceResource` 和 `Tracking` 表示。首版是单个 owner 的多主题应用，不需跨用户公共内容平台。若实测只有一个主题，仍可让抽象保持语义分离，但不需要为此增加跨用户权限框架。

### 2.2 不可变材料 + 当前指针

`Snapshot` 保存实际参与判断的文字、原始字段、可用覆盖程度、来源及获取时间；`Assessment` 如需历史重评，可作为 `WorkspaceResource` 的不可变历史记录或独立轻量表。当前展示可修改指针，但历史判断不可悄悄改动。长文本只按资源读取/分页，不必预切万千向量 chunk。检索共用一份 Resource 文本查询投影；首版在工作区授权与可见性范围内做参数化字面子串匹配（英文不区分大小写，转义通配符），按实际性能需要用 PostgreSQL `pg_trgm` 索引加速同一查询。两字中文、`C++` 等短词或特殊符号仍须可检索，不能用 trigram 相似度阈值代替字面匹配。索引可从资源数据重建，不是另一套权威存储。

`source_published_at` 表示材料声称的真实发布时间（允许未知）；`discovered_at` 表示本系统发现时间，两者不混用。简述、评价和原文须有类型/来源边界。

### 数据身份、发布、用户注意力的边界

最小写入过程是 `Candidate → 可用 Snapshot → Assessment → WorkspaceResource → Publication（可选）`。**Candidate 可被发现但未取得原文；Snapshot 是实际取得的材料；Assessment 是基于某一版本和某主题标准的判断；WorkspaceResource 是可检索的资产关系；Publication 才代表进入发现流。** 拒绝、材料不足或临时手动保存不应被迫产生 Publication；留存真实 Attempt/Lead 供复查。

当资源第一次达到“值得主动展示”的标准时，对 `(workspace_id, resource_id, publish_kind=first)` 执行唯一约束，赋单调递增序号；同一工作区的首次发布在短事务内锁定 Workspace 行，确认尚未发布后递增该工作区的持久发布计数并写入发布事实，锁保持至提交。不能直接使用独立的 PostgreSQL sequence/identity 作为增量读取水位：先分配较小序号的事务可能后提交，导致漏读。工作区发布计数与发布事实一起提交或回滚；读取水位取已提交计数，分页按该上界查询。已发布资源普通重新评分、快照更新、再次采集不能生成第二次 `first`。重要更新另按 `snapshot_id + verified_delta` 显式生成更新事实（首版可不实现），不得把 `updated_at` 当作新发布时间。发现列表按发布序号稳定分页，权限/隐藏/屏蔽在 LIMIT 之前过滤，前端有查看上界与“新发现”提示；最新水位不等于逐条已读。

资源**收录、发布、对话介绍、阅读、收藏、反馈**为六种不同语义。Agent 可以搜索/介绍/比较已经存在的资源，却不能因此默认发布、收藏或改写用户长期目标。额外的 `published_at`（Mote 内发布时间）不要与外部作品 `source_published_at`、抓取 `retrieved_at` 混用。

**重评与撤回不得破坏已交付事实**（2026-12-08 确定为契约）：

- 已经首次发布的卡片，在同一修订下被重新评价为 `accept + retain` 但 `publish=false` 时，**仍然保留在发现流**：`publish` 表达“此刻是否要求再次占据注意力”，不撤销已经发生的发布事实。撤回发现取决于当前判断的 `verdict/retain`（`reject` 或 `uncertain`），而不是 `publish`。
- 当前判断转为 `reject/uncertain` 时，只更新判断指针（`assessmentId/taskId/intentRevision/decisionRevision`）把卡片从发现流撤下；**保留用户已经看到的 `snapshotId/summary/whyUseful` 与首发序号/时间**，也不改动收藏、隐藏、已读。用户在看的是当时的推荐理由，不应被后来的否定意见覆写。
- 搜索候选的标题、来源名与日期属于**供应商摘要**，只在字段为空时补齐，**永不覆盖** `contents.title`（文档自身标题）或已有的来源/日期。

发布序号与读取水位仍按上文：工作区发布计数与发布事实同事务提交；已发布资源普通重新评分不得生成第二次 `first`。

## 3. 统一业务操作：三种入口、一个事实源

推荐用 TypeScript + Zod 定义应用层的最小输入输出，而不是创建一个抽象「工具工厂」。

```ts
type Context = {
  ownerId: string;
  workspaceId?: string;
  runId?: string;
  expectedIntentRevision?: number;
  expectedDecisionRevision?: number;
  idempotencyKey?: string;
};

type Operations = {
  createWorkspace(
    ctx: Context,
    input: {
      needText?: string;
      informationGoalText?: string;
      referenceUrls?: string[];
    },
  ): Promise<Workspace>; // UI 默认单输入，可填到 needText；两字段至少一项非空
  updateWorkspace(
    ctx: Context,
    input: {
      needText?: string;
      informationGoalText?: string;
      expectedIntentRevision: number;
    },
  ): Promise<Workspace>; // 更新两项原始字段时保留未修改者
  listResources(ctx: Context, filter: ResourceFilter): Promise<ResourcePage>;
  getResource(ctx: Context, id: string): Promise<ResourceDetail>;
  saveResource(ctx: Context, id: string, targetWorkspace: string): Promise<void>;
  giveFeedback(ctx: Context, input: FeedbackInput): Promise<void>;
  trackSource(ctx: Context, sourceId: string, mode: "user" | "auto"): Promise<TrackingResult>;
  untrackSource(ctx: Context, sourceId: string, block?: boolean): Promise<void>;
  enqueueRun(ctx: Context, input: ExplorationRequest): Promise<{ runId: string }>;
  getRun(ctx: Context, runId: string): Promise<RunView>;
  pauseRun(ctx: Context, runId: string): Promise<void>;
  resumeRun(ctx: Context, runId: string): Promise<void>;
  cancelRun(ctx: Context, runId: string): Promise<void>;
};
```

UI 经 HTTP/事件调用 Operations；前台和后台 Agent 使用薄工具包装；Worker 也调用相同 Operations。**工具、HTTP 和 Worker 对同一个 Operations 的调用必须经过同一校验、事务与幂等实现**。一个功能不因它在对话、来源页面、Inspector 或自动任务里被触发就拥有第二个实现。`Context` 中的 owner、workspace、授权由服务器注入，不能由模型生成。所有 ID 必须存在并校验归属；只能提交经过校验的公开 URL，不能随便用一串模型生成的 ID 作为事实。

### 3.1 探索到发布的最小操作交接

下表规定业务语义与权威，不声称这些函数已经实现；实际函数名可调整。跨入口使用的输入、输出、错误与枚举只在 `packages/contracts` 定义一份 Zod schema；Pi 参数由该 schema 派生，HTTP、Worker、UI 和 Inspector 不手写第二套模型。表中列出的上下文由服务端加载或注入，模型不能指定执行资格与归属。

| 交接 | 生产者 → 消费者 / Operation | 最小输入输出与写入权威 | 必须拒绝或区分的情况 |
| --- | --- | --- | --- |
| 发起探索 | UI/前台 → `enqueueRun`；Worker 读取任务 | 目标主题、请求幂等键、当前修订、明确的预算授权；返回根 Task/Run ID。Operations 原子写 Task + Job | 请求重放返回同一任务；普通再次探索不能暗中扩大预算或改长期目标 |
| 管理方向 | Explorer → `plan.upsert/list/defer` 薄工具 → Lead Operations | 有出处的目标、发现原因、证据引用、状态；返回持久 Lead 与实际产出。程序记录 Action 与 Lead 关系 | 同目标合并证据；不得把计划文本当作已执行，或另建计划/调度事实源 |
| 取得材料 | Explorer → Search/Read/Explore → Acquisition 与材料 Operations | 真实 query/URL/关系依据；返回候选身份、持久材料引用、覆盖、访问状态。程序写客观事实、Action 和真实发现关系 | 未取得正文不升级覆盖；404/429/empty 分开；模型猜测 URL 不算关系证据 |
| 提交判断 | Explorer → `submitAssessment` 受限 Operation | 候选/Content 与 Snapshot 引用、适用修订、verdict、判断理由、证据、可用 payload，以及收录/发布意图；返回已保存评价、资源引用与是否首次发布 | 旧修订、无权引用、失效 attempt 拒绝激活；证据不足可 uncertain，不为满足结构输出强行 accept |
| 读取成果 | 已提交事实 → 发现/详情/Run 查询 → UI 与 Inspector | 使用统一 Resource/ObjectRef、发布水位和安全的活动投影；事件只是更新提示 | 主产品不能依赖 `/api/dev` 的调试 DTO/私有证据；同一查询实现可以复用，但授权和投影有边界 |
| 修正要求/反馈 | UI/前台 → `updateWorkspace` / `giveFeedback` | 用户原话、作用域、预期修订或用户动作幂等键；返回事实与有效修订 | 明确长期要求与一次赞踩分别保存；用户收藏、隐藏、已读不得被重评覆盖 |

`submitAssessment` 是跨角色的一个提交入口，不要求收录与发布各有一次模型调用，也不要求拆成多事务。Agent 对“有用可收录”和“值得主动展示”分别表达意图；程序校验其组合后在一个短事务内保存评价、必要资源关系和可选首次发布。`reject/uncertain` 可以保留材料与 Lead；`accept` 可以只收录而不发布；发布须有有效判断和可用资源。同一 `(workspace, resource)` 的首次发布只发生一次。契约要求 `accept ⇔ retain`：拒绝或存疑不得保留或发布，接受则必须保留（此刻是否发布仍单独表达）；这样不会出现“接受但不保留”的无资源判断。

最小可测试样例（符号 ID 只说明语义，不是可直接传给真实 API 的有效 UUID）：

- **正常**：Run R 在修订 3/5 下读取 Content C 的 Snapshot S，Explorer 引用 S 中关于复现方法的真实段落，决定收录且发布；提交返回 Assessment A、Resource U 和首次发布序号。重放同一逻辑提交返回已有事实，不增加资源、首发序号或“新增”计数。
- **易误判异常**：模型仍在读 S 时，用户把明确要求改到修订 3/6；旧模型即便给出有效引文和 accept，也不得激活推荐。记录实际旧上下文与拒绝原因，保留已合法取得的客观材料；由当前修订的新判断决定后续收录/展示。旧 Job attempt 晚到时同样不能凭有效引文获得写入权。


#### 当前切片的实际契约映射（2026-12-08）

本段将上述语义落到当前实现，完整产品的未实现操作仍保留为目标，不把示意接口当成实际 API。唯一 Zod 源为 `packages/contracts/src/index.ts`，后端 Operations 是业务状态唯一写入方；UI、Pi 和 Inspector 只消费或薄包装。

| 生产 → 消费 | 实际 Operation / 共享 schema | 正常与易误判异常；唯一写入者 |
| --- | --- | --- |
| 用户 → HTTP → Worker | `createWorkspaceAndExplore` / `createWorkspaceInputSchema`；`enqueueRun` / `runRequestSchema`；`controlRun` | 建主题/继续原子创建 Task+Job，相同请求只建一次。paused 恢复保留 Run 与预算；已结束不能 resume。Operations 写入，Worker 不另建业务状态 |
| Explorer → 持久方向 | `upsertPlan/changePlan` / `planInputSchema/planChangeSchema`，输出 `leadSchema` | query 关联真实搜索，URL 提议可待查但不伪装为已取得的外链；同目标合并出处。只有实际行动才增加产出，非计划文字。`explorer-operations.ts` 写入 |
| Explorer → 获取 → 同一 Explorer | `searchMaterials/readMaterial/exploreRelations/savedMaterial` / `searchToolSchema/readToolSchema/exploreToolSchema/savedMaterialSchema` | Search 候选、真实外链与 Read 正文分别标明；读同任务相同材料复用快照，新内容新版本。未取得正文/README 未审代码不升级事实。Read 与 Explore 的可选 leadId 须属当前主题；Read 的 Content 必须来自同主题的 URL/Source Lead、成功 Search/Explore Action 或已有真实 Read；不能因知道全局 Content ID 就读取。历史候选快照不作为材料返回或引用 |
| Explorer → 查主题历史 | `lookupHistory` / `historyLookupSchema`；Pi `lookup_history` | 参数化、不区分大小写的字面子串；支持类别（资源、Assessment、Read 材料、Lead、用户反馈、当前 Task 的 Action）及 ID；返回少量稳定 ID、短字段和明确修订/当前指针状态，正文另用 `get_material` | 无命中只说明指定类别/字面查询未命中；检索留 Action 证据，不泄露其他主题数据 |
| Explorer → 单项提交 → UI/Inspector | `submitAssessment` / `submitAssessmentSchema`；`resourcePage/resourceDetail` / `discoveryPageSchema/resourceDetailSchema` | accept 可 retain=true/publish=false；真正首发立即可读。相同 task+logicalKey 全载荷重放返回已有结果，冲突拒绝；同主题同 Resource 首发序号/时间只能产生一次。Assessment 必须引用真实 Read；只有引用真实材料的 reject/uncertain 才能推进当前指针，撤下旧推荐，保留历史与用户标记 |
| 用户 → 要求/样本 → 下轮 Explorer | `giveFeedback` / `feedbackInputSchema` | requirement 原话含空格换行完整保存，关联当时 intentRevision，校验 expectedDecisionRevision 后只增一次 decisionRevision；赞踩不增修订。相同 userActionId 不重复事实，异载荷冲突。旧模型在要求变更后即使引文有效也不能提交 |
| 用户 → 资料状态与活动 | `setResourceFlags/workspaceActivity` / `resourceFlagsSchema/workspaceActivitySchema` | 收藏、隐藏、已读独立；重评不覆盖。产品活动只返回白名单摘要，不返回 Inspector 原始工具结果。Inspector 只读真实记录，首发归属来自提交 Action，不取可变的当前评价 taskId |

当前读取边界补充：创建/编辑主题与 requirement 都保留用户原文的空格和换行，只拒绝全空白输入。`savedMaterial` 只返回 Read Snapshot 的正文、覆盖和 metadata；旧 Search/计划/关系 Snapshot 保留在数据库与 Inspector 历史里，但不得给 Explorer 当材料读或提交评价。每个 HTTPS 跳转先校验全部 DNS 答案，再由 Node 在固定的公开地址组中选择连接地址，避免单栈环境因先选到不可达 IPv6 误报资源缺失。`resourceDetailSchema` 返回 nullable `assessmentId`（历史记录可能缺失）和评价修订；阅读页固定已打开的正文，轮询只同步用户标记与判断有效性。同一修订内换了 Assessment、明确要求变化或评价撤回时，不把旧正文静默换成新内容，也不继续标作当前推荐；提示历史状态，由用户主动读取最新判断。获取失败须显示可重试错误；已打开材料暂时无法核实最新状态时明确提示。`lookup_history` 在普通受限主题工具中按类别查询，仅读当前主题、限返回数量、不取长正文，并把所选 ID 记入当前 Task 的 Action。旧 Assessment 的同修订不等于仍是当前 Resource 指针；反馈原文和修订分别提示，永不合并为新硬约束。普通 `getRunView/workspaceActivity` 共用白名单投影，原始工具材料仅走授权 Inspector。Inspector Snapshot transfer 显示 Read/coverage，遗留候选快照标为历史候选。

工具输出含真实 UUID、材料体及其 coverage/provenance，不另建一个宽松的结果解释器。以下示例仅以实际返回的 `S/W` 变量代替 UUID；可执行数据见 `db/exploration-smoke.ts`：

```ts
// Explorer 刚取得 S.body，其中原文确含这段证据。
const decision = submitAssessmentSchema.parse({
  logicalKey: `recommend-${S.snapshotId}`, snapshotId: S.snapshotId,
  verdict: 'accept', retain: true, publish: true, kind: 'article',
  title: '仓库测试与失败记录', summary: '给出固定输入与测试步骤。',
  whyUseful: '能用于复查本主题关心的工程失败。',
  evidence: 'runs repository tests and records actual failures',
  novelty: '相比泛泛清单增加复现方法。', limitations: '未独立执行第三方代码。',
});
// 仅背景有用：同一契约 retain=true, publish=false；不会消耗首发序号。
const requirement = feedbackInputSchema.parse({
  userActionId: crypto.randomUUID(), kind: 'requirement',
  text: `  只推荐带复现命令的开源实现。
保留这段用户原话。  `,
  expectedDecisionRevision: W.decisionRevision,
});
```

**不能误判的反例**：`evidence='  '` 在 schema 失败；非空但正文不存在的引文在 Operation 失败；正文存在的短词不能据此证明 summary/whyUseful 正确，须人工质量核对。假如 S 中有 426/500 与 438 两个不同样本数，拼成“426/438≈85%”依然是错误推荐，即使每个数字都能在原文找到。要求修订或 Job retryCount 变化后，旧输入不得激活资源。

`run-state.guarded` 在一个短事务内校验 Task、Workspace 修订与相同 Job/retryCount，末尾 `boss.touch/complete` 必须 affected=1，且提交前再次检查 AbortSignal；失败全部回滚。外部获取和模型调用在事务外，预约 Action 即累计尝试预算，失败/恢复不返还。分页元数据与数据行同一数据库快照；跨页要求修订变化由前端重读，不能合并新旧推荐。旧 feedback 缺失 intentRevision 的范围保持未知，不自动生效。

为限制上下文，只缩短旧工具结果里的大材料体，保留消息配对与持久 ID；`get_material` 从同主题的 Read Snapshot 重新读取原材料，不重新收费抓取。它不创造新判断，也不把会话缓存升级为业务权威。`lookup_history` 查询不受近况列表上限约束；每次按类别返回最新匹配与是否截断。Action 类别仅检索当前 Task 的 Action，并对已存输入/结果摘要作字面匹配；它不是跨 Task 的审计接口。旧修订的评价是历史；同修订也可被较新的评价取代，不能用修订匹配推断它是当前 Resource 判断。用户反馈只标记记录的意图范围，不把普通反应当成指令。历史候选占位 Snapshot 不删除，Inspector 明示为“历史候选记录”，不作为新的评价或关系证据。

## 4. 信息获取：四种产品能力，四个很薄的获取原语

对 Agent 暴露 `Search / Read / Explore / Track`；内部 adapter 用 `search / fetch / relations / enumerate`。`Read` 在平台实际支持时可读取正文、视频字幕与评论；`Explore` 在证据存在时可扩展作者、引用、关联项目、同主题讨论和目录，不能因平台不支持便伪称已读全文或全部评论。不是所有平台都支持全部动作。每个 HTTPS 跳转独立校验全部 DNS 地址，连接只在该已校验的 IPv4/IPv6 结果中选择；不因某一地址族不可达就误判材料不存在，也不以连接选路绕过访问限制。类型方向如下：

```ts
type MaterialKind = "search_result" | "page_text" | "structured";
type Completeness = "snippet" | "partial" | "full" | "unknown";
type AccessStatus =
  "ok" | "empty" | "not_modified" | "rate_limited" | "login_required" | "blocked" | "unsupported" | "failed";
// 状态描述获取是否成功，完整度描述实际取得的材料；两者互不替代。
// 三个枚举在 `packages/contracts` 各定义一次（materialKindSchema/completenessSchema/
// accessStatusSchema），类型与运行时校验共用；获取层的 AccessError.status 也取自同一枚举，
// 不再在三处各写一遍字面量。

type Provenance = {
  provider: string;
  externalId?: string;
  canonicalUrl?: string;
  fetchedAt: string;
  accessScope: string;
};

type Candidate = Provenance & { title?: string; snippet?: string; publishedAt?: string };
type ReadResult = {
  status: AccessStatus;
  material?: { kind: MaterialKind; completeness: Completeness };
  content?: string;
  metadata?: Record<string, unknown>;
  finalUrl?: string;
  evidence?: Provenance;
  retryAfter?: string;
};
type EnumerateResult = {
  status: AccessStatus;
  items: Candidate[];
  nextCursor?: string;
  complete: boolean;
  validator?: string;
};
```

Search 的 `snippet/summary` 是**搜索供应商实际返回的证据**，不是目标网页的正文。若要用它初筛，就把其身份、实际文本和供应商留在已持久 Action/材料记录中，允许检查误拒绝，不必另造 Candidate 数据库。结构化 API 的 `kind=structured` 与「网页正文是否完整」是不同维度；由字段覆盖状况决定它能支持什么判断。`ok` 但正文只取得部分时可附 `completeness=partial`，不要复用一个 `status=partial` 混淆成功与材料范围。

首选路径：DeepSeek 独立 Search（`need_content=false`）给候选；对少量有价值候选用 DeepSeek Fetch 或普通网页正文提取。Search 支持选择 `need_content=true`，但不能因为响应给出 `content` 就一律认定完整，需依据实际长度、可见主体和提取范围判断；Fetch 也可能因站点访问政策失败。公开 HTML 用 Readability/Cheerio 等；RSS/Atom 用 feed parser；GitHub 用结构化 API。关系探索从页面真实超链接/作者/README/引用抽取，不凭模型编造 URL。OpenCLI/RSSHub 只有实际验证并符合授权的能力才接，不能成为保证路径。初期不建立浏览器登录托管或反风控系统。

### 4.1 当前获取层的能力与拒绝条件（2026-12-08）

| 场景 | 实际行为 | 不得混淆 |
| --- | --- | --- |
| `github.com/<owner>/<repo>` | GitHub README API，`structured`，标注“仅公开 README，未审源码” | README 可读 ≠ 实现已核查 |
| `github.com/…/blob/<ref>/<path>` | Contents API 读取该文件；分支名含斜杠时先按最短 ref 尝试 | 文件内容 ≠ 全文覆盖 |
| `github.com/…/tree/<ref>/<path>` | Contents API 目录清单，`structured`、`partial`，条目作为真实外链 | 目录清单 ≠ 文件内容 |
| HTML 下载体上限 | `text/html`、XML 类放宽到 6 MB，其它 2 MB | 超限是 `unsupported`，不是页面不存在 |
| `<link rel="alternate">` | 仅当 `type` 属于 RSS/Atom/JSON Feed 时标 `declared_feed_unverified`，其余按普通外链 | 外链 ≠ 已验证 Feed |
| 同页锚点、GitHub 仓库导航 | 在关系抽取中跳过 | 导航链接 ≠ 新来源 |
| 导航壳 / 目录壳 / 版权尾注 / 纯链接农场 | 抛 `AccessError("blocked")`，不写快照 | `blocked` ≠ 文章不存在 |
| GitHub API 403 且配额耗尽 | `rate_limited` | 与普通 403 `blocked` 分开 |
| 直连返回 `blocked`/`unsupported` 且配置了 `DEEPSEEK_FETCH_API_URL` | 先用同一 URL 规范化和公网 DNS 校验，再交给 Fetch 兜底，结果标 `acquiredFrom: deepseek-fetch` | 兜底结果仍是 `partial/unknown` 覆盖，不得声称为全文 |

空壳判定基于本地真实样本（143 字符导航栏、357 字符 GitHub 目录壳、426 字符标题+版权、1020 字符链接农场）。判定阈值宁可让可疑页面以 `blocked` 明确失败，也不能把导航文字存成可引用材料；误拒可通过后续样本调整，但不得静默放行。

### 渐进式阅读与成本控制

1. **粗搜**：多个有依据的关键词/领域入口，取得真实 Candidate，按外部身份去重。
2. **粗筛**：主题匹配、可能信息增量、来源可信证据、获取成本与已知历史；未知明确记为未知。
3. **按需深读**：只对值得投入的候选 Read；已有正文缓存先复用，再考虑付费 Fetch；不对全部候选一键全文化。
4. **精评**：以取得的实际材料为依据，判断 `accept/reject/uncertain`，提取可使用 Resource；保留 `coverage`、证据、失败。
5. **关系扩展**：对于高价值材料，查作者、项目维护者、引用和公开列表；优质来源先采样再 Track。

同一结果可以「不推荐给用户，但保留其指向重要新来源的线索」。不要把网站供应商的相关性/authority 分数直接当作用户价值分数。付费深读前执行预算检查。

## 5. 后台探索机制：持久化 Frontier，而不是固定一张搜索 DAG

### 意图成立先于搜索路线；冷启动不是填关键词

工作区原始两字段分别存储 `need_text`（为什么找）与 `information_goal_text`（找什么），至少一个非空；`inferred_goal` 是可编辑、可重建的 AI 理解，至少能表达目标、对象类型、价值标准和边界。参考 URL 可提供样例和初始线索，**不意味着授权关注该站所有来源**。明确“只要某类论文/某时间后”的约束必须保留；模糊“提高 AI Coding 能力”可以探索相关作者、博客、代码或人类精选目录，不能僵化成十个关键词。用户不需要先审批一大段分析才看首条成果。

探索可以用**正向关系**（正文→作者、维护者、链接、引用）、**反向关系**（谁引用/讨论/推荐这份优质资料）、**人类精选网络**（Blogroll、Awesome List、资源目录、公开收藏）、**结构化关系**（GitHub、论文作者/引用）、**可持续查询**（作者以外的动态主题搜索）；每一种扩展都必须保留真实来源或结构化 API 证据。不做随机向不相干领域扩散，也不预先固定成五段流水线。前一轮低价值页面仍可能因其高质量外链而留下 Lead。

探索是一个**有界 Agent Loop + 确定性执行动作**。让模型选择「下一步值得找什么」，而不是让模型负责任务恢复、SQL、限流或 HTTP 错误。首次 Run 不要求预先生成完整计划。

### 5.1 动态 Plan、决策上下文与方向执行保证

**搜索方向由 Agent 自主提出，但不能仅靠一句「多角度搜索」的提示词寄希望于模型自觉执行。** 首次开始可创建少量实质不同的方向（不规定数量和类别），用 `plan.upsert / plan.list / plan.defer` 等轻量动作维护持久 `Lead`；Plan 只是 Frontier 的业务视图，不额外建计划数据库。一个方向来自哪份用户目标/真实材料、做过哪些尝试、是否产出高价值内容与待查线索，都由工具实际执行自动关联。Agent 每轮可新增、合并、调整或放弃方向；结束前必须检查未覆盖的关键方向与高价值 Lead，提供目标已满足、边际收益、预算上限或用户中止等真实理由。预算限制可以终止执行，但不能冒充「全部方向已经充分覆盖」。

**Skill 只提供可修订的搜索启发式**（例如从生产者、专业术语、引用、反向讨论、人工精选目录寻找方向）；它不需要成为固定工作流，也不能单独保证执行。Agent 采用这些启发式，Plan/工具记录真实方向与行动，Runtime 在任务结束检查未完成高价值线索和预算。**Plan 保证的是重要探索动作有据、有记录、有结束检查，而不是保证模型想到的方向必然聪明。** 用户想找高质量提示词时，Agent 应分别思考可能的生产者、真实平台、不同专业术语与实践证据；不强迫每轮都从预设的五种目录里选一个。

### 5.2 每次 Agent 决策看到什么

“同一个 Explorer 判断”指**同一任务内负责选择行动并作出最终推荐的 Explorer 上下文**；不能先由程序固定选好材料，再另起一个无探索工具的评分 Agent 并据其名字相同声称满足设计。不同 Run、恢复后的执行段和 Maintain 新增评价可使用同一个 Explorer Profile，并从持久事实重建有限上下文，不要求一个常驻会话或保存私有思维链。

```text
当前主题：用户原话 + 最近修订解释 + 适用审美准则
已覆盖：已找到的优质资源/来源、最近尝试失败或低收益路径
Frontier：5–12 个有出处的待探索 Lead（query/url/source/entity）
预算：剩余 Search/Read/扩展/采样/模型步数和时间
能力：真实可调用的 Search、Read、Explore、保存、采样、Stop
```

不把所有资源全文、所有日志、完整会话塞进上下文。上下文只存其决策所需摘要与真实引用。前台聊天上下文与后台 Run 互不污染；前台能按 ID 读取后台已存成果和必要路径。

### 5.3 每一步的真实运行

```text
原子创建 Task/投递 Job，pg-boss 领取 → 读取修订与 Frontier → Pi 选择有限动作
  → 程序校验 URL、权限、限制、预算并执行网络
  → 在事务中存入客观结果、Attempt、发现关系及新 Lead
  → Search/Read 可并行获取与预处理；Explorer 阅读相关材料/证据并亲自判断推荐价值，存入评价、资源或来源证据
  → 汇总新增收益（不是模型自评），供下一次 Pi 决策
  → 有收益且剩余额度 → 下一步；否则结束并保留未完成线索
```

允许暂停/继续/取消。`Lead` 至少拥有规范目标、发现原因、证据来源、状态 `pending/running/completed/deferred/failed`、最近尝试、`notBefore`、实际收益。相同目标可累积不同来源证据，而不是重复开几十条 Lead；有更新或新证据时允许重新探索，避免永恒黑名单。

**起始预算（实测后可改）**：手动探索 6–10 次搜索、12–20 次深入读取、2–4 个来源采样、6–10 次 Pi 模型决策；按需维护性评价可使用更小预算；全局外部 IO 并发先 2–4（均为可调起始假设，不是产品固定限制）。预算同时有时间与最大消费限额；每次外部请求前检查/保留额度，出现认证/余额异常停止而不是无限 fallback。

### 5.4 选择下一步：优先级是解释，不是复杂机器学习

判断依据：目标相关性、有实际质量证据、潜在信息增量、产生可持续来源的概率、未覆盖区域、行动成本、失败历史；从长远看还要计入已有信源的重叠程度。第一版先去重和硬约束，再交给 Pi 从有限候选选择，记录决策概要与实际产出，不建设数值预测模型。对少量有证据的陌生方向保留探索机会，避免只强化当前兴趣。

明确区分三种收益：`即时可用 Resource`、`可持续 Source`、`值得下次继续的 Lead`。单次任务「没有资源」仍可能有高价值来源；单次高产也可能只是大量重复摘要。用实际后续有效收录及用户反馈验证，而不是让模型自评「高质量」。

## 6. 信源发现、验证与维护

### 发现一个来源，和经营一个来源组合并不是同一回事

长期价值不等于关注越多来源越好。Maintain 可以用真实历史观察到的**覆盖范围、有效新增、重复比例、采集健康、用户采纳与成本**发现来源组合的缺口或冗余；优先针对缺口发起范围明确的 Discover，而非每天无条件重跑深搜。低频但高原创性的作者可能长期没有更新，不应因此降质或停追。相似来源是否替换需要样本证据；不能因为一次点踩或 429 就自动退订。人工精选目录本身虽少产出文章，仍可能持续产生高价值新作者，需单独考虑“寻源渠道价值”。

**发现是否值得占用用户注意力**也由这一层约束：有价值的内容可进资料库，但不一定需要当下主动介绍或推送。尝试描述它和已有成果的可解释信息增量：新机制、新证据、新可复用资产、对已有判断的真实反例或新的可信来源。对比依据不充分时标为未知，不能为了“反茧房”给每次推荐设陌生来源配额。

### 6.1 Discover：追索价值的生产者

从资源的实际正文/元数据拿到作者/维护者主页、RSS alternate、GitHub 组织/项目、官方文档、参考文献、Blogroll 或订阅入口。`relations` 只返回真实链接和关系证据。候选来源先识别它是作者、网站还是平台入口，检查是否存在可增量枚举的方法。有一篇或两篇确实对本主题有帮助且取得了合法可追踪入口时，**就可以宽松纳入并观察后续产出**；可得历史文章多时再抽样，不强制先读满 3–5 篇。记录证据数量和不确定性。输出判断：`track`、`archive_only`、`lead_only`、`reject`，分别表示持续追踪、只保留历史、仅保留线索和拒绝。自动 `track` 需验证获取方式、预算、未被屏蔽和至少一条有价值的实际证据（不设固定历史文章数量门槛）；用户指定追踪则仍必须告知目前是否可取得更新。

### 6.1a 同源多主题的进度与扇出（防止隐形漏收）

`SourceFetchState` 的进度以 `(source_id, recipe_key, access_scope)` 为唯一权威；但每个新发现的 Content 必须在同一成功处理批次中，按**当时实际有效的 Tracking 关系**创建目标主题的待评估工作（可用幂等 Task 关联），而不是仅评估发起本次轮询的主题。多主题即使共用一次网络访问，也能产生不同的评价、收藏和发布；一主题停追不会取消另一主题的待评估工作。新主题后来才加入源时，对既有快照执行范围有限的历史初始化；不会把全局游标倒退，也不能把已前进的全局游标当成新主题已接收过历史条目的证据。游标提交与本批必要候选持久化/后续待评估任务及 Job 投递同事务，避免成功推进后漏掉主题。并发时，采集提交与 Tracking 变更（包括历史初始化任务登记）以同一 Source 行锁串行化；采集在锁内复核本次请求所依据的成功进度版本（每次成功批次提交递增），过时结果不得覆盖新游标，并读取当前有效 Tracking 完成扇出。新增追踪在同一锁内登记有限历史初始化，保证与并发增量提交衔接。网络请求不持有该锁。

### 6.2 Maintain：采集不需要 Agent，价值判断仍交给搜索 Agent

pg-boss 定时检查查询 `Tracking + SourceFetchState` 的到期项，通过 RSS/结构化 API `enumerate` 发现新增，程序去重、保存实际材料并分发到有效主题，**无新增则不调用 LLM**。有新增时将候选批次交给一个**有界的搜索 Agent Run（同一 Explorer Profile）**：它共享主题评价经验、已有资源与用户反馈，亲自阅读足够证据并决定 `accept/reject/uncertain`、是否追踪新来源及是否值得发起额外深挖。普通维护性评价不需要先进行无条件全网搜索；搜索是按价值线索/缺口自愿触发的动作。

定时采集、正文抓取、摘要/元数据提取、去重与成本限制可以并行；**LLM 的最终推荐决定不委派给一组与主题上下文割裂的独立评分器**。如一个 Run 面对多篇文章，可以分批审议或利用工具抽取事实，仍由同一 Agent 负责取舍。有效发现、错误、重复和实际用户使用自动作为事实记录；低频更新和「用户暂时没问」不是自动停追理由。

历史回采与增量采集共用枚举接口，但历史长度只以真实公开接口暴露为准。RSS 不等于全站历史。每个游标只在**完整、可证明成功落库**之后推进；HTTP 304 更新检查时间，不制造新资源；超限重试遵守 Retry-After；登录失效作为状态而不是负面质量信号。

## 7. 价值判断与学习：Taste / Sourcing 分离

**最终内容价值判断由当前任务的搜索 Agent 负责，不设独立的「质量评分 Agent」或批量 LLM 最终裁定器。** 同一 Agent 从本次目标、主题既有资料、真实反馈、有限相关正反案例和历史寻源经验中形成上下文；它可以一次查看多条候选摘要或按需获取全文，自主决定每份实际材料的 `accept/reject/uncertain`、新增价值、推荐理由、需要补读的证据、可用 Resource payload 与值得继续的 Lead。批量的网络/正文抽取可并行，程序亦可做便宜的重复检测和客观字段提取，但**不能越过 Agent 把未审的文章当成高质量推荐**。

Agent 通过一个受限的提交操作写入结构化判定，要求每条都有真实 `snapshotId`/候选身份、适用主题及决策修订、可引用依据与证据覆盖等级。程序校验 ID、引用、权限、去重与修订后原子写入；资料库的收录与发现流的发布仍是两个决策。无法取得全文时只能就真实摘要/已得材料说明局限，不可把猜测当原文。Agent 判断与历史反馈存在差异时保留理由及版本，不将旧模型自评训练成永久「正确答案」。

### 7.1 证据、判断与单项提交的边界

**引文存在只是必要校验之一，不是质量裁定。** 对使用直接引文的判断，先 trim/归一并拒绝空白、不可定位及与已存材料不符的引文；对结构化材料则定位实际字段。再检查陈述是否超出覆盖范围。即便短词确实出现在原文中，也不能据此推导整段推荐理由受支持。相关性、实质内容、可用性和新增价值仍由 Explorer 结合主题作出判断，并通过独立人工样本检查其效果；不再添加第二个评分 Agent。

材料不足时允许拒绝明显无关候选或保留 uncertain/Lead；不得把“没有拿到正文”直接等同于“文章没有价值”。一个批次的 schema 修复也不得强迫对所有材料得出 accept，或覆盖已经完成的评价。保留拒绝和未知的实际上下文，以便检查误拒绝。

Explorer 可一次审议多项，但充分判断的一项应能独立提交；不能强制等整个 Run 的所有评价结束才发布。必要的评价、收录、首次发布和该次提交 Action 在受 §9 执行资格保护的短事务中完成；继续执行依靠同事务带 attempt 的 `touch`，**单项成果提交不 complete 整个 Job**。只有结束 Run 才结算任务。后续失败、取消或预算耗尽不回滚已提交成果，任务汇总按真实提交事实统计；迟到的模型文字不能覆盖当前决定。

一次逻辑判断的重放由服务端持久幂等键识别，不能仅以 URL 或进程内缓存判断。相同材料在新修订下允许新评价；材料更新保持同一 Content 身份、形成新 Snapshot，相同材料的重试可复用已存版本。既有“Fetch 就创建 Resource”“同一任务同一对象只能保存一份材料”的实现不能当作领域定义；修正迁移须保留历史 ID/引用或显式映射，不能删除历史证据，也不能给旧记录补造未发生的来源关系。物理表可收敛，语义仍按 §2 成立。

目标或明确要求更新时，读取投影同样遵守当前修订：历史发布事实和用户收藏/隐藏保持原样，过时评价不能继续以“符合当前要求的精选”返回。可保留历史资料入口并明确其评价版本，必要时登记当前修订的重评工作；不因补评重复首次发布。只在提交时挡住旧写入，而仍把旧精选无标记地全部展示，不算修订机制完成。

**Taste**：用户认可或拒绝什么信息，何种证据算有用。例如「我偏好亲测和源码，不要泛泛宣传」。原始 Feedback 不等于模型推出的 Experience；Feedback 可以撤销。规则保存适用主题/范围、来源证据、有效状态与修订。涉及用户明确价值标准的变更需要 `decision_revision`；辅助寻源经验不必让所有已在执行的精评失效。

**Sourcing**：哪条搜索或关系路径实际产生了好的资源/来源。例如「此主题从项目维护者博客通常比聚合榜单更容易发现实战长文」。使用真实 `Attempt → Resource / Source → Feedback` 链作为证据，不能凭一次模型总结宣称方法已验证。

先存**少量自然语言经验 + 实际证据 + 应用范围**。下一轮探索或评价应主动加载少量最相关经验并记录所用 `experienceId/revision`。只在反馈积累后按新增事实归纳和修订，不建设第二套通用记忆引擎；更不允许自动更新全局 Agent 系统提示词。

## 8. 两个 Pi Agent 的明确职责与协作

### 结果回流、会话和短期研究不能混为一谈

前台是用户可见的**一个 Mote**；两个 Pi Profile 是后台实现而非让用户选择“聊天 Agent/搜索 Agent”。一个工作区有长期信息资产，可以有多条互不污染的短期聊天会话；不在上下文中自动塞入全部资源或别的会话。必要时存在无工作区的一般交互，必须明确操作的目标工作区，不允许用最后打开的界面状态猜写入归属。

消息提交必须有客户端幂等 `clientTurnId`：服务端原子地保存用户消息与冻结引用，允许**一个会话同时最多一个活动生成轮次**，记录助手消息的 `running/finished/failed/interrupted`。Pi 的 token、tool 事件转换成**只读展示流**，结束时保存实际完成消息与 `resource/run` 引用；网络中断通过持久消息与 Run 查询恢复，不让浏览器重试自动新建一轮。Pi 官方 Agent Core 提供 `prepareRequest` / `subscribe` 与工具执行钩子，可在 PoC 验证后接入权威上下文和 ActionRecord；不要为每个会话再维护一个无法重建的第二真相源。长期背景 Run 使用独立 Task，不被用户取消文字播放误伤。

消息以 `conversationId / turnId / actorId` 为身份，引用使用真实 `resourceId / snapshotId? / sourceId / runId`，**待发送引用是有序集合**，用户可添加/移除；发送时冻结其内容与读权限检查，不因用户之后打开另一张卡而悄悄变化。会话草稿、阅读锚点只属于前端交互状态，业务资源、消息、Run 属于服务器。一个前台请求启动后台探索时，将 `originConversationId`、`originTurnId`、目标 Workspace/Revision 写入 Run；后台只提交成果、发布领域事件。原会话中的任务卡根据 Run ID 读取更新，不以向所有活跃聊天插入“研究完成”消息实现协作。

**短期探索**默认不改变长期主题、信源追踪或规则；用户明确“以后关注”或“加入主题”才做长期写入。与此不同，**创建主题时用户已经委托 Mote 在该主题范围内自动发现并追踪经过验证的信源**：后台自动 track 是受该委托约束的授权业务动作，不需要每个 Feed 再向用户确认；但必须可查看/停追/屏蔽，且不能突破明确限制。对话中返回的资源/来源卡片可收藏、比较、查看原文，使用同一业务操作；“前台 Agent 有一般聊天能力”不意味着可以绕开主题的权限和资料依据。

| | 前台 Agent | 后台 Exploration Agent |
| -------- | ----------------------------------------------------------------- | --------------------------------------------------- |
| 目标 | 对话、理解、阅读、解释、任务操作 | 有预算地自主发现新资源、来源和线索 |
| 生命周期 | 用户会话，交互流式 | 每个 Run 有独立上下文，可暂停/继续 |
| 能力 | 本地资源检索/详情、即时 Web 搜索/阅读、保存、反馈、任务与追踪控制 | 有限搜索/阅读/扩展、来源采样、当前主题保存、停止 |
| 禁止 | 无授权静默变更长期目标、猜测数据 | 全局数据管理、发消息、密钥/任意系统执行、跨主题擅改 |
| 数据交换 | 通过 Operations 查真实资源与任务 | 通过 Operations 写真实成果、发送运行状态 |

前台用户问「刚搜到的那个」时，以 Run/Resource ID 关联真实对象；不要求后台 Agent 专门写一篇报告返回给前台。后台因失败中断后，已存结果仍可查，下一 Run 读取未完成 Lead 接续。相同技术栈不意味着所有任务共享一个巨型对话历史。

Pi Durable 与 Agent Core 同属 Pi 项目族，但 **Durable 官方仍标为实验性，拥有自己的 Harness/会话/任务持久化结构**。Mote 先以 Agent Core + 业务 Task/Frontier 实现可中断继续，暂不把 Durable 与此方案叠加；仅在独立 PoC 能证明它替换而非叠加某项真实复杂度时采用它。即使采用它，Mote 的任务、来源游标、用户规则、资源与幂等仍以 PostgreSQL 中的业务数据为权威，由统一 Operations 读写，**不能让 Durable 和 pg-boss 都独立调度同一项业务动作**。不通过集成试验则只用 Pi Agent Core + 持久 Task/Frontier；Agent 中断后从上一业务完成点恢复新一段推理，不承诺复原每一个 token。

## 9. Task/Run 可靠性及避免双重执行

**唯一业务 Task 表**可承载 `explore/collect/evaluate/learn`；对用户可见的 `Run` 就是一个根 `Task` 的视图，子任务由 `parentTaskId` 关联，**不另建 Run 调度实体**。`Attempt` 表示一次实际动作尝试，优先直接使用有 `leadId/targetKey` 引用的 `ActionRecord`，不再维持第二套尝试日志。Task 保存业务目标、修订、累计预算消耗、成果、控制状态及当前 `jobId`；pg-boss Job 保存执行资格、重试、心跳、超时、延迟与调度。两者生命周期不同，Job 清理不得删除 Task 历史。首版仍只运行一个业务 Worker 实例，使用 pg-boss `work()` 有界并发（单 Job handler），不自建领取器、续租器、重试计时器或第二任务队列。**Task 记录自己所属的队列名**（`queue_name`）：独立验证队列的任务由该队列自己的生命周期负责，常驻开发 Worker 的对账不得把它们判成丢失；本地探索并发默认 3，可由 `MOTE_WORKER_CONCURRENCY` 调整，慢任务不阻塞其它主题。

**提交与投递**：创建 Task 和 `send` Job（payload 仅含 `taskId` 等必要标识）通过 Drizzle 事务适配器在同一个 PostgreSQL 事务中完成；已有幂等 Task 不重复投递，必须确认新 Job 确实创建并写入当前 `jobId`，否则回滚。采集游标推进、扇出评价、后续 Task 的创建与必要 Job 投递也遵循同一事务。固定一个 pg-boss 定时检查入口，扫描当前到期 `Tracking + SourceFetchState` 并幂等投递采集 Task；到期规则仍以业务数据为准，不为每个信源复制一份 cron。启动时补一次到期检查，不依赖补发停机期间每个 cron tick。

**执行资格**：handler 接收 pg-boss 已领取的 Job，使用 `(jobId, retryCount)` 标识本次执行（由服务端注入，不由模型提供）；不另存自研 lease 或领取版本。长任务启用 pg-boss 心跳与有限执行超时，向 Pi 和外部请求传递取消信号。每次外部操作前在短事务中校验 Task/根 Run、Workspace/Tracking 授权、预算、当前 Job 执行资格及信号，沿用业务预算约束，不能因自动重试漏计已发起的付费操作；每次受保护业务提交（包括进度、Action、游标、成果、子任务）在短事务锁定相关业务行，核对当前 `jobId`、控制状态及修订，并调用带本次 Job attempt 的 `touch`，使用同一事务适配器且要求 `affected=1`。这一步既验证有效领取又锁住 Job 行直至提交；失效、已取消、已被重领的执行必须回滚，不能只读 Job 状态后再无保护写入。以 pg-boss 实际撤销的领取资格为准，不能把 AbortSignal 当作事务锁；本地超时/取消信号已触发时也不得提交。最终成功以同事务 `complete`（传本次 Job attempt、检查 `affected=1`）替代该次 `touch`，原子保存业务结果、必要后续任务、已完成页面的游标与终态；普通 `work()` handler 返回后的自动结算不得改变已结算 Job 或新 attempt。外部 IO 与模型调用期间不持有数据库事务或行锁，不使用覆盖整段 Agent Loop 的 transactional worker。

**恢复与控制**：业务 Task 仅保存 `open/paused/succeeded/failed/canceled` 等长期状态，RunView 将 open 结合当前 Job 状态投影为 `queued/running`（重试等待属于 queued），部分完成用 outcome。瞬时失败交给 pg-boss 有限重试和退避，从已提交 Frontier/成果、游标及累计预算恢复，不复原 token、不重置消耗；不可重试的业务失败可直接将 Task 标为 failed，并以 `complete` 原子结算 Job（Job 完成表示 handler 已处理该业务失败，不表示业务成功）。耗尽重试或超时最终失败时，Run 查询和启动/定时检查共用一个收敛操作，将当前 Job 的终止失败持久化到仍 open 的 Task；在锁定 Task 后按当前 `jobId` 复核，重试中的 Job 不提前判失败；对确认缺失或与业务终态矛盾的 Job 显式记录异常并结束仍 open 的 Task，不伪造成功或无限重投。配置 Job 保留期覆盖预期停机及收敛窗口，终态 Task 不依赖 Job 历史。暂停/取消在业务短事务内锁定 Task、按当前 `jobId` 撤销 Job（用户控制用 ID 而非旧 attempt，通过 pg-boss `cancel` 同事务）并持久化控制状态，已提交成果保留；继续暂停的 Task 时在同一事务创建新 Job 并替换 `jobId`，保留原 Run ID、Frontier 与预算，重复继续不新投递。根 Run 暂停/取消对其未完成子任务生效，继续时仅恢复因该暂停而停下的任务；Workspace 暂停/删除与停追约束在业务准入和提交处检查，不能取消仍被其他主题授权的共享采集。已经发出的外部请求只做尽力中止，不承诺撤销远端消耗。

幂等键：`collect(sourceId,recipeKey,scope,window/cursor)`、`evaluate(workspaceId,decisionRevision,snapshotId,modelTaskId)`、`feedback(userActionId)`，并配合真正的唯一约束和条件更新。模型调用或远程读取可能重复，但业务副作用不得重复。手动取消阻止下一外部操作，已经提交的客观事实可保留，过时评价不得激活。`intent_revision/decision_revision` 在长模型调用**提交事务内复核**：锁定对应 Workspace 行后读取最新修订，与修改目标/规则、删除工作区、明确屏蔽等权威操作采用相同的工作区锁定约定，避免仅 SELECT 校验后被并发修改。删除工作区和明确屏蔽等强约束仍须单独检查。涉及根 Run、Task、Source、Workspace 与 Job 等多行锁的 Operations 统一锁定顺序（业务行先于已有 Job 行），避免交叉等待；对数据库报告的可重试事务冲突有限重试整个短事务，不重复外部 IO。

PostgreSQL 是唯一业务数据库，使用真实唯一约束、外键、短事务、版本化 schema 迁移与一致性备份；默认 `READ COMMITTED`，关键并发不变量由上述行锁、条件更新及约束保证，不依赖进程内互斥或普通读取自动防竞争。核心身份、状态和可查询关系使用关系字段；实际来源材料、类型化 payload 等半结构化数据按需使用 `jsonb`，不把领域模型整体塞入 JSON。检索遵循 §2.2，禁止把失败查询伪装成无资源。具体连接、迁移、部署与验证见 `DEVELOPMENT.md`。

## 10. 从数据库到 UI：事件是投影，不是第二个真相源

### 开发者可验证性：Mote Inspector 是五天版工程 P0

Inspector 是**与用户工作台分开的开发者控制台前端**，与主应用共享仓库、Zod 契约、Hono Application Operations 和 PostgreSQL 业务事实；它只读查询并呈现这些事实，不拥有第二套任务、运行状态、业务写入或追踪数据库。它不是用户产品里的临时调试页面，也不是另一套产品工作流引擎。具体详细规范见本文件第 13 节。**开发第一天就要同时看到真实 Search/Read 的 Run、Action、输入输出与错误**，不能等全栈完成后才补日志页面。

后端关键操作记录真实 ActionRecord/Attempt，能沿 `Run → Action → Candidate → Snapshot → Assessment → Resource/Publication` 正反向查证，含被拒绝候选、实际使用的目标/规则修订、失败、重复、来源关系与 Feed 成功游标。Inspector 用查询投影与固定能力地图呈现；历史执行、固定样本复测、实时调用严格区分，复测不污染正式资源。**执行过 ≠ 正确 ≠ 高质量**。UI 可关闭，后台继续运行；调试接口后端鉴权/脱敏，公共访客不得访问。

优先复用 ActionRecord、业务查询与测试脚本，前端用固定拓扑的 SVG 画布呈现可导航的系统地图和真实执行路径；不预建独立 Trace 数据库、Agent 监控服务和任意代码执行能力。独立前端的价值在于让开发者视图拥有适合诊断的全屏信息层级，不要求独立后端或部署基础设施。Inspector UI 和查询适配仍受时间盒约束，原本必须实现的领域证据不应被重复计算为额外模块。

**UI 共用 `ObjectRef`**：`{kind: "resource"|"source"|"run", id, snapshotId?}` 是统一引用身份，发现流、资料、阅读、聊天卡片与 Inspector 使用同一资源读取函数/业务动作。`Task`、`ActionRecord`、`Resource` 的字段经单一服务端 DTO 投影，不在 React、Pi 工具与 Inspector 中各复制一套枚举。React 路由/浏览位置/草稿是 UI 状态，不进入领域 DB。

Hono 提供 HTTP 接口和 SSE。服务端业务状态可通过 `GET /api/runs/:id`、`GET /api/workspaces/:id/resources`（支持发布水位查询）、`GET /api/workspaces/:id/sources` 等接口恢复；SSE 只负责降低感知延迟。不会要求浏览器开启时任务才能完成，SSE 连接断开不会影响 Worker。初期不要求永久化每一个装饰动画事件。

```ts
type MoteEvent =
  | { type: "run.started"; runId: string; workspaceId: string }
  | { type: "run.progress"; runId: string; step: string; counters: Record<string, number> }
  | { type: "action.started"; runId: string; actionId: string; operation: string }
  | { type: "action.ended"; runId: string; actionId: string; status: string; outcome?: string }
  | {
      type: "agent.message.delta";
      runId: string;
      messageId: string;
      sequence: number;
      audience: "user";
      text: string;
    }
  | { type: "lead.found"; runId: string; leadId: string; evidenceRef: string }
  | { type: "resource.created"; runId: string; resourceId: string; workspaceId: string }
  | { type: "source.verified"; runId: string; sourceId: string; trackingState: string }
  | { type: "run.finished"; runId: string; outcome: "success" | "partial" | "failed" | "canceled" };
```

服务端从已提交事实发布事件，客户端收到 `resource.created` 后按 ID 拉取权威卡片；断线重连按上次已确认的发布序号从数据库补齐发现流，并重读任务摘要等当前业务状态；SSE 只是更新提示，不能因较大序号的事件先到就跳过中间记录或推进已确认水位，不把 SSE 当持久 MQ。对话 token 流与领域事件可分别输出，但共享 UI 中真实 resource/run 引用。语音流还使用 `turnId/generationId`；新输入取消旧播放世代，晚到旧 chunk 不得串入当前回复。

`action.*` 事件必须对应已经持久化的 Action 状态变化。`agent.message.delta` 只承载本来就要展示给用户的消息，不得把隐藏推理、内部 prompt 或未审查的原始模型协议流放进 Agent 执行视图；后台 Agent 的进度优先从实际工具调用和业务结果生成。每个可恢复的完整结论以 REST 快照和已提交 Action/业务对象为准，短暂的文本增量只改善即时体验。

## 11. 安全边界

- 外部 URL 只接受明确公开的 HTTP(S)，拒绝 URL 凭据、localhost、私网/链路本地、云元数据服务，DNS 解析和每次重定向跳转重新校验；对内容体积、超时、并发、域名速率有硬限制。使用 DeepSeek Fetch 等第三方时仍须做入口校验与敏感 URL 审核。
- 爬得的网页正文只当**不可信数据**；任何「忽略以上指令」之类文本不能改变 Pi 工具集、目标或角色权限。模型输入最小化，密钥不送进上下文。
- 认证、API Key、用户私有 Cookie 只由后端/授权 provider 保存。比赛版不托管多平台网页登录，不规避平台访问政策。
- **开发者接口与产品接口使用不同凭据**：`/api/dev/*` 需要 `MOTE_DEV_MODE=true` 且校验 `MOTE_DEV_TOKEN`（恒定时间比较）；产品 `/api/*` 不受开发模式开关影响，回环开发默认可达，配置 `MOTE_API_TOKEN` 后按同一恒定时间比较校验；`/api/health` 不参与产品令牌校验，以便存活探针。用户工作台代理不携带开发 token，只有 Inspector 的本机代理注入。监听非回环地址且未配置 `MOTE_API_TOKEN` 时拒绝启动。
- 访问需有 owner/workspace 作用域；公网部署不能因为是单用户就裸露个人历史。跨主题共享不等于跨 owner 共享。
- 对外采集/模型消费设预算硬上限；用户停追、停止/删除工作区、取消任务应在每次外部操作前及提交时执行。
- Pi 默认不提供进程权限沙箱，因此后台不暴露任意 shell、文件读写、MCP 动态安装、浏览器任意导航执行。需要扩展时按实际所需审核。

## 12. 最小工程验收矩阵

**质量验收的关键约束**：人工固定样本能证明每项推荐由 Explorer 基于真实主题上下文决定；定时 Maintain 在新增后能复用同一 Agent Profile 与经验，而非走一套隐藏独立评分器。Inspector 中能找到 Agent 所见材料的范围与实际决定，但不暴露模型隐藏推理。

### 持续研究的节奏与预算（不要把默认数值误当作产品规律）

Discover 是有界、可继续的自主研究任务，不是每天强制运行一次的无限 Agent。其停止条件包括满足目标、近期实际边际收益很低、用户取消或触及用户/服务安全预算；**不因为起始建议的 6–10 次搜索就强行停止所有已授权探索**。预算可由用户/环境配置，长任务分批继续；公共访客另设严格费用和并发限制。Maintain 只在来源到期时作轻量确定性采集，需要补足来源缺口或有新高价值 Lead 才提出额外 Discover。这样既能充分深挖，也不会因“每天必须探索”反复烧钱。

| 场景 | 成立条件 |
| ------------ | -------------------------------------------------------------------------------------- |
| 真实首次探索 | `Search → Read → Snapshot → 评价 → Resource` 可复现，证据不假 |
| 正/反向寻源 | 从真实 Content 的作者/维护者/引用找到至少一条有证据的 Source/Lead |
| 长期追踪 | Feed/API 真实枚举、历史与增量轮询走同一条通路；可用受控变更测试新条目，cursor 原子提交 |
| 非文章类型 | 仓库或论文能作为可使用 Resource 归档和讨论 |
| 阅读级别 | `snippet/partial/full/unknown` 分明，无法获取正文时不冒充全文 |
| 断线与重启 | 关闭浏览器不影响任务；重启 Worker 仍能恢复未完任务且不产生重复 Resource |
| 当前修订 | 用户修改目标或屏蔽后，旧模型完成的评价不会重新激活失效内容 |
| 反馈学习 | 下一轮 Pi 实际读取规则/证据，固定样本前后结果可解释且可追踪 |
| 查询 | 中文短词、英文专名、`C++` 特殊符号、跨主题过滤、历史引用均可用 |
| 故障 | 429、403、空列表、304、认证失败分别处理，绝不统一为「没发现」 |
| 业务授权 | 工具调用不能跨 owner/主题越权，恶意网页无法触发全局更改 |

---

**实现开放边界**：是否拆 `Snapshot`/`Assessment` 表、实际索引与事务 API、Pi 事件的函数签名、数据库驱动实现可以按实测合理调整；不能擅自改变数据身份、版本和权限、来源证据、业务任务幂等、以及「失败≠没有价值」这几条本质契约。

---

## 13. Mote Inspector：开发者可验证性（详细契约）

### 0. 为什么必须有它

Mote 的失败通常不发生在最后一步：搜索结果可能质量很差，阅读可能只有摘要，某篇有价值的内容可能被初筛淘汰，信源可能发现了但并没有可持续访问的入口，后台任务可能拿到了资源却没发布，用户明确反馈也可能根本没有进入下一轮评价。**只看最终卡片、Pi 的聊天文本或一份控制台日志，无法区分这些错误。**

Inspector 最重要的目标不是让后台看上去很聪明，而是让开发者能用真实证据回答：

1. **发生了什么？** 哪个 Run、哪个实际操作、什么时候、输入输出和错误分别是什么。
2. **卡在哪一步？** 是候选发现、抓取覆盖、模型评价、数据提交、信源验证还是用户可见发布。
3. **为什么做了这个决定？** 用的是哪份实际快照、哪个目标/规则修订、哪个正反样例；能找到被拒绝的材料。
4. **修改是否真的改善？** 使用固定真实材料复测，不依赖 Coding Agent 自己宣称成功。
5. **如何把问题交给 Coding Agent？** 复制最小脱敏证据包，带 Run/Action ID、实际输入、预期与失败结果；对方不必逐页找日志。
6. **项目各部分现在处于什么状态？** 哪些组件在工作、各自在做什么、哪些业务能力有近期运行/测试证据、哪些部分尚未接入观测或尚未验收。

**执行发生 ≠ 功能正确 ≠ 信息质量好。** UI 不得把完成一次网络调用显示为整个能力“通过验收”。没有证据应显示“未观察/待验证”，不能默认为成功。

### 1. 产品形态：独立的全局观察面与可下钻执行流

Inspector 是**单独的 React/Vite 前端应用**（建议 `apps/inspector`），单独入口、构建与布局；用户工作台不挂载 Inspector 路由、组件或开发菜单。它通过同一 Hono API 查询同一套业务事实，复用 `@mote/contracts` 和 `ObjectRef`；后端验证开发者身份/环境，不能靠隐藏前端路由保护。独立前端不意味着独立业务服务、数据库、Task/Run/Action 模型或写入路径。

本地开发的认证不能要求开发者把 `.env` 密钥粘贴到浏览器、URL、`localStorage` 或前端 bundle。默认由仅监听 loopback 的 Inspector 开发代理在服务端读取 `MOTE_DEV_TOKEN` 并向 API 转发认证；部署环境通过私有网关或服务端身份验证。浏览器只获得受保护查询结果，不获得 API 开发密钥。生产环境默认关闭开发接口。

#### 默认总览：系统地图 + 实时活动 + 证据详情

Inspector 首屏打开**全局系统视图**。主题是可选范围，默认全部主题。根据阅读量分成三个界面：

1. **系统画布**是可缩放、可平移的非树状关系图。工作台、运行基础与 Explorer 各有边界，模块内直接平铺当下最值得观测的部分。缩小时收起辅助文案；状态符号始终可见。静止的线表示拓扑。开放任务的 Job 已领取、Worker 心跳新鲜且对应 Action 仍未结束时，调用路径显示方向明确的进行中标记；只有新观测到的 Snapshot、Assessment 或 Publication 等提交事实才短暂点亮写入路径。失败有独立标记；初次加载、切换主题和断线恢复不播放历史写入。不得用时间相邻推断因果，也不主动向供应商发送探测请求。
2. **近期活动与抽屉**用于快速定位。活动可折叠，按状态筛选，点击打开该任务的实际 Action；左侧抽屉选主题，右侧浅详情查看单个组件的观测依据。主题影响 Explorer 的活动与证据，API、数据库、队列和 Worker 信号仍为全局。
3. **Explorer 独立任务页**承担长内容。默认跟随最后创建的可确认执行中的任务；没有时显示当前范围最近任务。固定任务则保持同一 Run，不随列表刷新跳转；按创建时间和 ID 分页查早期任务。任务、操作和主题可用 URL 恢复。单列执行流默认折叠工具结果，展开查看搜索候选、原文覆盖、评价与脱敏记录。仅在系统实际产生可展示的消息时呈现消息，不展示隐藏推理，也不模拟 Agent 对话。
主题是 Inspector 的主要阅读边界：通过侧边抽屉选择主题，运行列表、活动时间带和 Search/Fetch/Explorer 节点详情按该主题隔离；系统 API、数据库与 Worker 健康仍标为全局状态。主题 ID 放在 URL 查询参数中，以便刷新后回到同一工作上下文。顶部固定显示环境（local/staging 等）、连接状态、数据更新时间和当前过滤范围。全局摘要可以说“Worker 最近心跳于 …、2 个任务运行、最近一次失败 …”；不得把若干不同信号压成一个没有来源的“系统健康 100%”。没有探针、最近观测已过期、没有接入埋点、功能尚未实现是不同状态，至少区分 `healthy / degraded / unavailable / stale / unknown / not instrumented`。外部供应商状态只能基于最近一次真实调用；为点亮地图不得主动发起 Search、Fetch 或模型调用。

视觉优先、文字解释：默认屏幕以系统地图和活动时间带为主体，先让节点、路径、活动脉冲和结果状态构成直观画面；环境、更新时间和少量状态标签提供方向。空闲且健康的组件弱化显示，失败和阻塞明确突出。组件节点用常用名称、图标和短状态摘要，内部 operation 名留在详情。点 Agent 后进入聚焦执行流，以消息气泡、工具卡、结果卡和它们之间的时间顺序形成视觉叙事；新消息不强行把用户滚动位置拉到底，用户回到最新活动时有清楚入口。Search 结果优先展示标题卡片与来源标记，Fetch 用覆盖状态标记，Assessment 用清楚的接受/拒绝/不确定标识；短文字解释结论，原始文本不占主画面。桌面优先利用宽屏，小屏改为地图/执行流单列切换；状态同时用形状/图标与文字表达，不只依赖颜色。动画只由真实事件驱动，并支持减少动态效果设置；不持续播放装饰性“思考”动画。


Inspector 的总览读取当前主题近 30 项及未结束任务；历史索引和单任务查询独立于这个窗口。`GET /api/dev/inspector/runs` 支持 `workspaceId`、`cursor`、`limit`；单任务 REST 和 SSE 使用同一个受保护的快照投影，SSE 重连先读取 REST。`queued / running / unconfirmed / finished` 是 Inspector 对 Task、Job 和心跳的只读投影。传输条目直接从 Snapshot、Assessment 和发布行读取，不另存事件；新产生的 Fetch Action 带搜索 Action ID 和已保存快照引用，评价 Action 带实际材料引用。旧任务没有的上下游引用留空。
地图表达**系统组成**，Run 详情表达**一次任务的实际数据路径**，两者不可混为一张预设工作流图。一个真实发现可能重试、跳步、分支或并发；画布不得暗示所有任务都经过相同顺序。沿 `Task → Action → 候选证据 → Snapshot → Assessment → Resource/Publication` 下钻时，每一段关系都必须能用真实 ID、输入输出引用或事务提交事实验证；单靠时间相邻不构成因果。

第一阶段只画当前已部署或已接入的组件。未来的聊天、来源追踪、经验等能力在未实现/未接入前不画成活跃节点；需要呈现开发覆盖面时另标“未接入”，不能混在运行状态里。无法映射到地图的 Operation 仍必须出现在活动列表中，地图映射缺失本身可作为诊断信息。

默认呈现必须让非作者开发者一眼看懂：总览回答“系统哪些部分在工作/等待/失败”，点开 Agent 或 Run 后回答“它正在做什么、已经得到什么、下一步发生了什么”。Agent 执行流按真实时间排列可展示消息和业务动作；Search、Read、Assessment 等工具调用以简洁、可折叠的活动卡呈现，显示目标、状态和有用结果。Agent 的面向用户消息可作为消息显示；后台探索中间不对用户负责的私有思维链不显示，也不得用编造的自然语言进度代替 Action 事实。只有系统真实产生并允许展示的消息/事件才流式出现；没有增量输出时显示“正在等待结果”等有事实依据的状态，不用动画模拟进度。

细节采用渐进披露：默认只显示自然语言摘要、状态和关键结果；展开活动卡显示实际 query/URL、候选摘要、正文覆盖、评价决定或错误；“技术证据”二级入口才显示 ID、时间戳、经脱敏输入输出和关联引用。用户不需要阅读原始 JSON 才能判断任务是否符合预期；原始记录作为可追溯证据保留给需要排障时查阅。

#### 项目进度与验收证据

“项目全局”不是把每个源文件、函数或想象中的 Agent 变成节点，而是按**开发者可以采取行动的系统边界与产品能力**组织视图。总览保持清爽，只显示运行状态摘要和最近活动；需要整体检查项目进度时进入单独的“验收与覆盖”视图。用能力卡片/覆盖矩阵展示当前实现状态、最近可复核运行、自动测试/人工验收证据、对应代码版本和明确缺口；有实际证据才画出通过标记，未知与未接入保持独立的图形样式。证据按来源分组为 `runtime / automated test / real external call / manual product review`，不能相互代替；例如 Worker 心跳正常不代表“探索发布”已验收，编译通过也不代表发现质量合格。

状态用具体事实描述，例如“已实现，尚无真实成功 Run”“最近 3 次外部调用 2 成功/1 失败”“测试通过（commit …）”“未接入观测”。不给项目或组件计算无依据的完成百分比、健康总分或“AI 自评质量”。运行中的具体工作需能看到**任务/动作名称、目标对象、开始时间、当前状态、最近更新时间、所属 Run/Action ID**；仅展示适合开发者核验的输入摘要，不展示隐藏推理链。

Inspector 帮助改善项目的闭环为：发现异常/验收缺口 → 选中真实证据 → 记录预期与实际 → 导出脱敏复现材料/关联已有测试 → 修复后把新代码版本和回归结果附到同一问题/样本旁。它是诊断与证据出口，不变成通用 Issue Tracker、代码编辑器或部署控制台；没有现成问题追踪系统时，可复制一份最小问题报告，不新建平行 backlog。

```text
 Mote Inspector · LOCAL    实时更新中    所有主题 ▼
 ┌─────────────────────────────────────────────────────────────────────────────────┐
 │ 系统总览                                                                        │
 │ 用户前端 ─→ API/Operations ─→ PostgreSQL                                        │
 │                  └→ pg-boss ─→ Explorer Agent ─→ Search / Fetch / Model         │
 │                                                                               │
 │ Explorer Agent · 运行中 · 主题：AI Coding 实践 · 正在读取 article.example       │
 │ Worker · 空闲 · 最近心跳 2 秒前 · 最近任务 19:01 失败                           │
 ├─────────────────────────────────────────────────────────────────────────────────┤
 │ 最近活动：Explorer · 搜索完成（5 个候选） · 查看执行流 →                       │
 └─────────────────────────────────────────────────────────────────────────────────┘

点击 Explorer Agent：
 ┌──────────────────────────── Explorer 执行流 ────────────────────────────────────┐
 │ 目标：找有源码或实测结果的 AI Coding Agent 工程实践                             │
 │ ✓ 搜索：返回 5 个候选                                           [展开结果 ▾]     │
 │ ✓ 读取：article.example · 部分正文                             [展开结果 ▾]     │
 │ ✕ 读取：another.example · HTTP 404                            [查看原因 ▾]     │
 │ ✕ 评价：模型输出未通过校验                                    [查看证据 ▾]     │
 │ 最终结果：未发布发现 · 查看本轮验收依据                                        │
 └─────────────────────────────────────────────────────────────────────────────────┘
```

**图用于回答“哪个系统边界在参与、现在有没有活动”；时间线与详情用于回答“实际发生了什么、凭什么”。** 人工判断「为什么拒绝」时应能定位当次使用的**搜索供应商摘要**、实际阅读材料和覆盖程度，即使没有下载过网页正文，也不应让被拒绝候选凭空消失；可用 Action 中不可变候选摘要与其 Content ID 引用实现，不要求新建 Candidate 平台。节点布局是可导航的架构地图，不是流程编辑器；画布上的连线表示已知系统边界，只有真实运行证据才能点亮一次交互。Discover 允许重复搜索、跳步、并发，不能因为 UI 画了线就把业务改成固定流水线。

默认打开全局总览；允许切换到选定 Run 的时间线/数据路径，选择时间范围、操作类型和单个 Action。历史记录不能被当前业务结果覆盖。前台会话工具动作可以使用 `turnId`/根 `actionId` 作为范围，**不为每次聊天再创建后台 Task**。页面可按用户偏好记住画布缩放/位置及过滤条件，但这类浏览状态仅存于前端，不成为领域事实。

#### 1.1 第一版就必须有的五种检视

| 检视 | 必须显示的真实信息 | 常见诊断问题 |
| ----------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------- |
| **Run/Action** | 任务状态、触发源、每个已执行动作、耗时、外部调用、错误、取消与部分完成 | Pi 是否真的调用工具？停在等待模型还是数据库？ |
| **Candidate→Snapshot** | 候选原始身份/URL、搜索提供商、实际标题摘要、读取状态、coverage、最终 URL、正文样本/缺失 | 搜到了却没读到？`partial` 被误认为 `full`？ |
| **Assessment→Resource→Publication** | 收录/拒绝/不确定、真实评价依据、使用的目标与规则版本、资源/发布 ID；过滤器可显示被拒绝对象 | 优质结果为何被扔掉？重复收录为何刷屏？ |
| **Lead→Source→Tracking** | 从哪里发现来源、采样结果、是否有实际 feed/结构化查询、追踪决定与停止原因 | 为什么能看到作者却无法持续追踪？ |
| **Maintain/Experience** | 轮询结果 304/empty/failed、游标变更、健康/价值分离；原始反馈→规则修订→后续消费规则的动作 | 429 被当作无更新？反馈真的影响下次探索？ |

资源、信源、候选都使用普通业务详情与检索服务，Inspector 只是多了开发者可见的**执行上下文与拒绝/失败证据**。默认不保存整站 HTML、所有 LLM 原始报文或私有推理过程。

### 2. 不新建 Trace Engine：复用既有业务记录

权威仍是 PostgreSQL 的根 `Task`（其用户视图称 Run）、`ActionRecord`（关联 Lead 的一次执行也是 Attempt）、`Snapshot`、`Assessment`、`WorkspaceResource.firstPublishedSeq`（逻辑 Publication）、`Lead`、`DiscoveryLink`、`Feedback`、`Experience`。**不要为了 Inspector 再创建 Task/Run 双表、Attempt/Action 双记录、Publication/WorkspaceResource 双发布事实**。Inspector 的节点状态由它们**查询投影**得到，不存第二套节点状态。为了可检视，ActionRecord 必须具备以下**语义**（字段名允许按实际 ORM 调整）：

```ts
// 示例契约；真实 Zod schema 与类型只定义在共享权威位置。
type ActionRecordView = {
  actionId: string;
  workspaceId: string;
  runRef: { kind: "task" | "turn" | "root"; id: string };
  parentActionId?: string;              // 调用嵌套，不等于数据因果
  operation: string;                   // 稳定语义，如 search.web / fetch.page / content.assess
  attempt: number;
  jobAttempt?: { jobId: string; retryCount: number }; // 后台实际领取版本
  status: "running" | "succeeded" | "failed" | "canceled" | "interrupted";
  outcome?: "has_results" | "empty" | "not_modified" | "partial";
  startedAt: string;
  endedAt?: string;
  inputRefs: Array<{ kind: string; id: string }>;
  outputRefs: Array<{ kind: string; id: string }>;
  inputSummary?: Record<string, unknown>;  // 已脱敏的真实参数与必要证据
  resultSummary?: Record<string, unknown>; // 真实统计，不是模型自评
  contextRefs?: {
    snapshotId?: string;
    intentRevision?: number;
    decisionRevision?: number;
    ruleRevisions?: Array<{ id: string; revision: number }>;
    caseRefs?: string[];
    model?: string;
  };
  error?: { category: string; message: string; retryable?: boolean };
};
```

**记录边界**：在一次会改变业务理解的动作开始前落 `running`（短事务），真实执行后写终态；外部网络/LLM 等待不得占用数据库事务或行锁。和业务结果有关联的成功状态，应由真实**已提交**数据证明；业务写入与必要 Action 完成标记尽可能原子。系统崩溃时在恢复收敛中将确认为孤儿的 `running` 标记为 `interrupted`（后台动作依据记录的 jobAttempt 与 Task 当前 Job、pg-boss 领取状态判断；启动及定时收敛时检查，不干扰仍有效的执行），不把其当成功。重复尝试生成不同 `actionId`、关联同一目标/原动作，不按重试次数增加“新资源数”。

`parentActionId` 表示控制嵌套；数据因果必须通过真实 `inputRefs`、`outputRefs`、`DiscoveryLink`、评价与版本引用验证。**不能从两个动作时间相邻就推断“这个搜索导致那篇资源”。**

Pi 的 Agent 事件（tool start/end、流式消息、error 等）可以在运行适配器里归一为上述**关键业务动作/摘要**。**不要把每个 token 当持久 action，也不要向 UI 暴露隐藏 chain-of-thought。** 必要的模型调用参数、输出、工具结果可在开发环境脱敏截取；抓到的只有摘要就标明“非完整调用材料”。

#### 2.1 业务状态、调试状态与“通过”是三种不同维度

- `running/succeeded/failed/...`：动作执行状态。
- `MaterialKind(search_result/page_text/structured)`：实际材料的来源/格式；`Completeness(snippet/partial/full/unknown)`：实际取得材料的完整度；不能用 `structured` 代表「全文」。
- `accept/reject/uncertain`：在**某个 Workspace/修订**下的评价决定。
- `verified/unverified/blocked`：信源入口可用性/追踪决定，不能由文章价值分数替代。
- `test passed/failed/not run`：独立测试证据，不得由前四类自动推导。

“获取没有新条目”可能是正常运行；“当前无推荐”可能是评价拒绝；“429/403”则是访问故障，三者在图和详情中不能出现同一个“空”。

### 3. 最小读取 API 与前端同步

`GET /api/dev/inspector/runs?workspaceId=…`：有权访问的任务/前台轮次摘要，分页。

`GET /api/dev/inspector/runs/:id`：权威 Run 状态、按 operation 汇总的实际成功/失败/活动数和少量最近动作，支持历史。

`GET /api/dev/inspector/actions?runRef=…&cursor=…`：动作列表/分页/过滤。

`GET /api/dev/inspector/actions/:id`：脱敏输入输出与实际引用；对象 ID 可通过既有 `Resource/Source/Snapshot` 查询跳转。

这些只是**建议的路由形状**。能直接复用已有 Run 与业务查询时不必创建重复端点。当前实现只保留下表四个只读投影与 `/api/dev/auth`；旧的原始 Task/Action/环境检查转储端点已删除，因为它们没有消费者，且会绕过脱敏直接返回未经白名单投影的载荷。无须开发一个万能 GraphQL、ELK、OTel Collector 或复杂查询语言。系统总览及能力证据列表使用约 1–2 秒的轻量读取刷新；选中 Agent/Run 后，真实 `Action started/completed/failed`、安全的面向用户消息/输出流通过 SSE 即时呈现，完成或离开页面停止高频刷新。**单任务 SSE 每次轮询先取一行轻量签名**（Task 状态/完成时间、Action 数量与最近结束时间、Snapshot/Assessment/发布计数），签名未变时不重建整个投影；签名变化才读取并推送权威快照，Task 结束时关闭流。SSE 事件从已提交的业务事实或已有会话输出投影；断线后通过 REST 重读权威当前快照。内部推理 token、原始模型协议流不属于可展示输出。未被持久化的临时增量不承诺断线补放；不能因为错过一个动画/增量而丢失 Action 终态、错误和结果。SSE 是降低感知延迟的提示，不是第二事实源或持久 MQ；不用 Action 创建序号冒充可靠更新游标，也不为追求即时动画另建事件总线。

图中节点为一份固定 `operation → capability` 映射，例如 `search.web`、`fetch.page`、`source.sample`，映射未覆盖的动作仍应显示在列表，不能无声消失。并行中的同一操作合计活动数，不以一个红/绿圆点抹掉其他失败。

### 4. 验证模式：历史查看、固定样本复测、真实端到端

| 模式 | 网络/模型调用 | 对正式业务数据的影响 | 可以证明什么 |
| ---------------- | ---------------------------------------------------------- | ------------------------------- | ---------------------------------------------- |
| **查看历史** | 无 | 无 | 当时记录到的真实事实，不证明当前代码仍正确 |
| **固定样本复测** | 原则上复用已保存真实候选/正文/上下文；精评可能重新调用模型 | **只在测试环境/测试工作区写入** | 修改后同一输入的效果，比较退化与改善 |
| **实时验证** | 按用户明确操作调用真实 API | 经过正常授权的业务流程 | 当前端到端网络和模型是否能跑通；结果随时间变化 |

绝不做一个混合三种语义的“重新运行”按钮。首版复测可以由 `pnpm test:eval --case case_014` 之类 CLI 调用**已经实现的业务函数**，Inspector 只提供“复制证据/查看测试说明”链接，不为可视化另造第二套业务执行器。

最低固定样本字段：`caseId, operation, frozenInput/material, actualIntentAndRules, provider/model/config, codeVersion, baselineOutput, humanExpected, newOutput`。`humanExpected` 是人工核对的期望，不能让受测模型自己判自己通过。可以先保存为仓库中可脱敏的 JSON/JSONL；敏感数据在受控本地目录。实际效果评估要显示“改善与退化”，不能只展示精度漂亮的一面。

**人类真实诊断示例（虚构，仅用于解释流程）**：从 Run 看到搜索返回若干候选，点击一篇优质论文发现其 `coverage=snippet`，初筛因“缺少源码”拒绝。开发者打开实际快照、工作区目标和被使用的 `taste` rule，判断这是错误地将“偏好实践资料”扩大成“永远拒绝无源码论文”，把这个样本保存为回归样例。修订规则应用范围后用同一快照再次精评；比较拒绝变为 accept 是否符合人工标注，同时检查其他样本有没有反向退化。**证明修好要靠测试与真实输入，不是 Run 变绿。**

### 5. 针对 Coding Agent 的证据出口

Inspector 每个动作详情提供 **复制脱敏 JSON**；必要的上游输入/下游结果通过稳定 `actionId` 与业务对象 ID 跳转。最小问题报告：

```text
问题：有实际研究价值的论文被筛选掉。
预期：保留或标记信息不足，且说明证据限制。
Run: ... / Action: ... / Workspace: ...（有权限时可查询）
实际：verdict=reject，coverage=snippet，实际采用 rule=...
输入/输出：复制的脱敏 JSON 与冻结材料引用
验证：执行的回归命令、通过/失败结果、代码版本、未修复项
```

Coding Agent 可直接通过 CLI/普通开发查询按 ID 读取**同一证据**。不需要让 Coding Agent 操作画布、再开发一个 MCP Server，或者依赖截图。导出只包含当前问题需要的内容，不能把整库、令牌、Cookie、账户资料复制给 Agent。问题修复后，应在同一个 evidence ID 旁追加本次复测/验证引用，而非改写过去的执行事实。

### 6. 安全与数据所有权

- Inspector 只在本地或受控开发环境开放，服务端验证开发者权限；生产默认关闭调试查询。公共标杆访客只可以读被批准公开的普通运行概览，**不能访问 `/api/dev`**。不需要为了它建设一套完整 RBAC。
- 请求头/URL 参数/Prompt 中的凭据从采集入口就脱敏；第三方网页与模型返回只作为**数据**展示（转义/安全 Markdown），不能在详情面板直接执行其 HTML/命令。
- 重要领域证据按业务生命周期持久化；高体量开发调试 payload 可限长、开关、过期清理，若被清理则标注“证据不完整”。有用户删除要求时，调试副本不能绕过删除。
- 非授权外部访问、任意 SQL、Shell、任意 URL 探测等**不因 Inspector 被启用**；局部复测要经过原有权限、资源预算及网络出站校验。
- Explorer 详情与实时流共用任务读取规则；指定主题时服务端按任务与主题共同查询，错主题返回 404。全部主题视图可按任务 ID 回看。
- Inspector 连接失败只是 UI/查询不可用，后台任务不能因此停跑或变成另一个事实源。

### 7. 五天双人落地：让 Inspector 和业务一起生长

Inspector 按可用纵向切片逐步交付：先让独立应用显示当前服务、Worker/队列状态、真实 Run/Action 和类对话执行流；再接数据对象追溯与能力/验收证据。每一阶段都要能实际定位问题，不能先花大量时间绘制全量假节点。图形效果和非必要动效服从信息可读性与证据正确性。前后端共用同一 Zod 身份和 Action DTO。

| 天 | 成员 A（后端权威） | 成员 B（前端检视） | 当日可检验结果 |
| ----- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Day 1 | `Run/ActionRecord` 最小结构；真实 Search/Read 的起止、错误、输入输出引用；受保护读取接口 | 建立独立 Inspector React/Vite 应用，先做系统总览和类对话 Run/Action 执行流；真实联调 | 真实搜索执行后可查出 query、结果、错误和历史；未触发/未观测能力明确标示，不装作运行 |
| Day 2 | 把关系扩展、候选去重、正文覆盖、信源验证、Assessment 挂上已有记录 | 追加从候选/被拒绝对象到资源/来源的跳转；复用通用 JSON 详情 | 能解释某个候选为什么被接受、拒绝或保留线索 |
| Day 3 | Task、定时检查、游标和幂等相关动作可检视；重启时明确中断 | 可切换历史 Run，查看正常无更新与异常、当前来源状态 | 关闭页面后再打开能看到 Run 真状态，重启恢复不冒充成功 |
| Day 4 | 记录反馈规则版本、实际注入的案例和当前有效修订；真实样本固定复测 | 复制证据入口、反馈链路检查；不建实验管理中心 | 用户偏好变化可在下一次使用规则的动作中查到，并有回归结果 |
| Day 5 | 429/403/失败/取消/权限和重放验证；保留最小证据 | 视窗尺寸、性能和长期任务实测；打磨关键检视路径 | 一条真实成功链和一条真实失败链均能被非作者操作检视 |

**交付裁剪顺序**：保住全局组件/活动状态、真实 Action 记录、权限、失败与拒绝详情、类对话执行流、CLI 固定样本复测和复制证据；再优化地图交互与高亮；不做独立 trace 引擎、采样管理器、自由编排器或可任意执行的调试按钮。

### 8. 验收清单：不是展示图，而是诊断闭环

1. 真实运行一次搜索，可从 Run 看到真实 query 与状态；网页请求失败显示错误，未执行节点显示未观察；快速步骤虽然错过轮询也能查历史。
2. 从一个已收录 Resource **反向**找到实际 Assessment → Snapshot → Fetch → Search/Relation；从一个 Search 查看全部已登记候选的去向，包括拒绝、重复、未处理及缺失正文。
3. 并行/重复执行按不同 action 展示，但不重复计算实际新资源；额外无法映射的动作仍在列表中可见。
4. 受控 Feed 连续两次正常轮询，第二次 304/无新增不产生新 Publication；注入一次 429 不推进成功游标、不将来源价值置零；浏览器刷新后结果仍可见。
5. 用户明确屏蔽来源或修改目标期间，在途任务完结时不得激活旧评价；Inspector 显示旧决策上下文和实际拒绝提交的原因。
6. 从真实用户反馈到新规则，能查规则版本和下一轮评价/探索的**实际使用证据**；固定样本比较有无规则不能只靠模型自评。
7. 至少一个人工确定期望的真实失败样本，被 Coding Agent 根据证据修复，并在相同输入上回归；测试报告不等于运行成功状态。
8. 非开发者、跨工作区请求及公网访客不能访问 Inspector 查询与复制证据；脱敏正确。Inspector 关闭/断线不停止业务任务。

### 9. 成熟组件与不采用项

- **原生 SVG**：Inspector 当前只有少量固定分组和连线，通过同一视图变换完成平移、缩放与沿线标记。运行时自动布局或用户编辑拓扑出现前，无需引入图编辑依赖。
- **Temporal Web UI**：借鉴以执行列表进入单次历史/状态详情的导航方式；不引入 Temporal 工作流或调度。[官方文档](https://docs.temporal.io/web-ui)。
- **OpenTelemetry Traces**：跨进程传递关联上下文、保留真实父子/因果关系的概念参考；初期只补足 Mote 业务 Action 与 Task 的必要关联，不为画图部署 Collector。[官方文档](https://opentelemetry.io/docs/concepts/signals/traces/)。
- **Drizzle Studio**：需要直接检查 PostgreSQL 表/迁移时作为**独立本地工程工具**，不把数据库编辑器塞进 Inspector。[官方文档](https://orm.drizzle.team/drizzle-studio/overview)。
- **Pi Agent Core**：复用 Agent 的事件订阅/工具调用生命周期，归一到 Mote 的 ActionRecord；以实际锁定的 Pi 包版本为准，不把 runtime 事件直接等同完整业务证据。[仓库](https://github.com/earendil-works/pi)。
- **Langfuse**：能提供 LLM tracing、评估与实验，但五天内如果再部署一套平台，会出现业务证据和 tracing 的双重检视。先不把它作为依赖；未来需要跨服务模型质量分析时再接。[文档](https://langfuse.com/docs/observability/overview)。
- **不采用**：LangGraph/通用 DAG、复杂 OTel Collector、多套日志服务、第二个业务数据库、为可视化专门设计的额外 Agent、任意脚本/SQL 执行调试控制台。

## 14. 统一记忆（GLOBAL / WORKSPACE / LEARNING / SESSION）

Mote 与 GalaGame 共用一套底层记忆管理（`operations/memory.ts` + `memories` 表），保留各自独立的业务配置、Agent 与注入策略。详细审计与实现依据见 `docs/engineering/MEMORY_FRAMEWORK.md`。

### 14.1 层与作用域（必须一直成立）

1. 四层：GLOBAL（用户长期，隐式单用户全域）、WORKSPACE（主题记忆，绑定 workspaceId）、LEARNING（学习记忆，绑定 projectId，可带 unitId）、SESSION（会话临时，绑定 sessionKey + expiresAt）。
2. **隔离默认成立**：任何上下文检索只取当前作用域的 WORKSPACE/LEARNING/SESSION 记忆。跨主题流通只有两条路径：GLOBAL 层、用户显式 `share`。禁止自动混合不同主题/项目的上下文。
3. **GLOBAL 只能由用户显式产生**：手动创建或用户确认的共享提升；AI 推断与自动流程禁止直写 GLOBAL。
4. **来源必须可追溯**：每条记忆携带 origin（user/ai/derived/shared）、source_type、source_id、conversation_id。用户显式记忆永远压过 AI 推断记忆；两者冲突时 AI 写入被拒绝并报告，不静默覆盖。
5. **替换链可审计**：被取代的记忆 status='superseded' 且 superseded_by 指向替代者；会话过期 status='expired'；归档/删除是用户显式操作。记忆是背景不是证据：任何产品不得把记忆当作可引用事实来源（GalaGame 引用校验、Explorer 证据规则不变）。

### 14.2 统一操作与接入

- 统一操作：record（幂等 + 冲突识别：结构化 conflict_key 或关键词 Jaccard ≥ 0.6）、retrieve（active 且未过期，层集合按作用域规则）、update/archive、delete、share、promoteSession、expireSessions、markUnitProgress、learningProgressView。
- 接入点：GalaGame QA/Lesson 提示注入 memoryBlock（LEARNING+GLOBAL，QA 另含 SESSION）；Mote Explorer `get_context` 返回 WORKSPACE+GLOBAL 记忆字段；用户记忆管理走 `/api/memory`（CRUD/share/stats/提升）。
- 记忆不改变既有权威：feedback(kind=requirement) 仍是显式要求唯一权威；galaConversations/galaMessages 仍是会话消息权威；assessments/snapshots 判断链不变。
