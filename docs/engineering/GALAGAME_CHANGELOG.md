# GalaGame 变更记录（v2 起）

> 每个迭代轮次一条，不覆盖历史。快照命令与回滚见 `GALAGAME_VERSIONS.md`。
> 记录纪律：只写真实发生的改动与实测结果；未验证的能力明确标注。

---

## R4-R2 — 统一记忆产品级验收与完善（2026-12-12）

**基线**：`v4-mem-r2-wip`（= v4-mem 交付态，tree 825037b3c9a14c8d）。终点快照 `v4-mem-r2`。不推倒重建，只修真实问题。

### 1. 冲突算法分档改造（防误判，实测校准）

- **发现的真实问题**：原单阈值 Jaccard≥0.6 距误判区过近——实测（真实 tokenizer=整段 CJK run+bigram）短文本反义偏好对（"深色/浅色" 0.50、"首页/顶部" 0.54，仅 9–10 tokens）与真实改写对（0.53–0.78）**区间重叠**，加一个共同词就会把语义不同的记忆错误取代；且同义改写（0.53）会被漏掉。
- **三档策略**：≥0.60 取代（链保留）；0.45–0.60 相似不确定带——**两条都保留 active**、响应带 similarity 供人工核对（绝不自动取代）；<0.45 无关。任一侧关键词 <11 条时自由文本冲突路径整体禁用（短文本保护）。AI/derived 写入在任何档撞用户记忆一律拒绝。
- 契约 `memoryConflictSchema` 增 `similarity`；前端冲突提示区分「已取代（相似度 x%）」与「相似已保留请核对」。校准数据与方法写入 `MEMORY_FRAMEWORK.md §2.5`（tokenizer 变更必须重测）。

### 2. 闭环与不升级验证

- 新增闭环单测：**用户纠正**（AI 错误结论→用户纠正→新检索只见用户版本）、**偏好变化**（新偏好取代旧偏好，上下文唯一）、**AI 提取不升级**（extractLearningInsights 只写 learning 层 origin=ai confidence=70、未知 kind 兜底、过短/超限跳过、非 JSON/空数组诚实跳过不伪造、AI 永不产生 GLOBAL 行）。
- verify A21 扩展：相似带两行共存 + superseded=false 报告 + 相似度区间断言；纠正后 fresh retrieval 只含用户版本事实。

### 3. 浏览器真实验收（新增 `scripts/e2e-memory.mjs` + `apps/server/src/e2e-memory-seed.ts`）

- 真实浏览器（playwright-core + 本机 Chrome/Edge，隔离端口 8797/5197，MEMTEST-E2E 标记，finally 清理并断言零残留）**14 项全过**：页面统计、创建+用户徽章、编辑原地更新、归档/恢复、删除、显式共享+共享徽章、**相似带提示（相似度 56% UI 显示）**、origin 服务端权威（客户端伪造 origin 被改写为 user）+AI 徽章、层筛选、learn 进度标记（学习中→已理解→新标记取代）、**进度跨刷新持久**、无未捕获页面错误。
- **UI 真实缺陷已修**：PATCH 响应无 `created` 字段而前端 schema 必填 → 编辑保存报"契约不一致"且编辑框卡住。前端 `created` 改 optional。
- 清理可靠性：e2e 中途失败轮的 workspace 残留被捕获并逐轮清理；cleanup 脚本对记忆/项目/主题按 marker+UUID 精确删除并自检零残留。

### 4. 实测结果（PASS/FAIL/BLOCKED/SKIP）

| 项                                             | 结果                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| 记忆操作单测（分档+闭环+提取）                 | **PASS 22/22**（全量 118/118）                                       |
| `pnpm check`（format/lint/tsc/双 build）       | **PASS**                                                             |
| verify-galagame（含 A21 分档+闭环断言、M1/M2） | **PASS=27 FAIL=0 SKIP=2**（A20 资料库空诚实 SKIP；A13 按参数 SKIP）  |
| 浏览器记忆页+进度 UI                           | **PASS 14/14**（1 个真实 UI 缺陷发现并修复）                         |
| 真实模型提取路径                               | **BLOCKED**（MOTE_LLM_API_KEY 空；降级路径单测锁定：诚实跳过不伪造） |
| 语义相反的长文本冲突识别                       | **SKIP（能力边界）**：词面信号不可达，由管理页人工处理，不假装支持   |

### 5. 未完成事项及真实原因

- 真实模型记忆提取端到端：无凭证，继续诚实降级（不要求聊天提供密钥）；具备密钥后 `extractLearningInsights` 自动生效，届时需补一次真实抽取验收。
- Explorer 真实 Run 注入记忆的全链路（带预算的真实探索）未跑：Explorer 质量属于 T27 范围且无 Search 密钥；记忆注入点已由单测+get_context 断言覆盖，真实联网探索验收待密钥。
- 反义长文本冲突的语义识别：词面方法不可达，不引入模型判断以免每条写入多一次调用与误判面；管理页人工核对是当前答案。

---

## R10 — 教学智能引擎：理解状态机 + 策略矩阵 + 个性化规划（2026-12-12）

**基线**：`v5-tutor-r6-wip`（= v5-tutor-r5 交付态）。终点快照 `v5-tutor-r6`（tree e7f0c244908399dd）。

### 设计原则（回应"不堆提示词、不加 Agent"）

教学**决策**完全确定性化（`tutor/engine.ts` 纯函数三件套），模型只在"执行计划"（写讲解/回答）和"供给评估证据"（误解诊断）环节出现——决策本身零模型、全可测。

### 交付一：理解程度状态机（六态，证据驱动）

`assessUnitState(evidence)`：误解记录 > 显式标记 > 未解决疑问 > 迁移证据 的优先级；自报已理解但存在未解决疑问 = **部分理解**（避免一次自报=完全掌握）；"存在误解"必须要有 misconception 记忆支持（不凭标记推断）。契约新增 `understandingStateSchema`（unexposed/learning/partial/misconceived/mastered/transferable）与 `memoryKind=misconception`。

### 交付二：教学策略决策矩阵（8 策略 × 6 状态 × 知识类型）

`chooseStrategy(state, kind) → TeachingPlan{strategies, directive, difficulty}`。关键自适应规则（全部由测试锁定）：

- **误解 → 换方法**：类比+反例暴露边界，difficulty=lower，指令明确"不要重复之前失败的讲法"
- **掌握 → 练习验证**而非再讲一遍，difficulty=higher（避免把一次正确当完全掌握）
- **部分理解 → 先问后讲**（引导式提问针对未解决疑问）
- **未接触 → 按知识类型铺垫**（math=推导分层；code=案例拆解）
- 迁移态 → 跨场景案例检验+推进后续单元
- 知识类型由语料语言分布推断（knowledgeKindOf）

### 交付三：个性化教学规划（下一步建议）

`nextStepOf`：误解纠正 > 疑问澄清 > 复习到期 > 续学（最近标记）> 开始新单元；无候选返回 null（不虚构）。进度视图携带 `nextStep`，前端"下一步建议 [去学习]"。

### 接入

- QA/Lesson prompt 增 `[教学策略]` 指令块（由决策引擎生成、按当前单元状态动态变化——非静态提示词）；记忆背景与策略指令并存，"记忆非证据"规则不变。
- 进度视图每单元输出 `understanding`/`misconceptionCount`；前端六态徽章（部分理解/存在误解/可迁移等）+ 下一步建议按钮。

### 真实效果验证

- 决策矩阵测试锁定"同一单元在不同学习者状态 → 不同策略"（6 状态 × 知识类型全对照，含 directive 具体性断言）。
- 跨领域场景（数学推导/案例/苏格拉底）的**生成内容质量**：**BLOCKED**（无密钥）；决策与注入路径已由 6 项 tutor 单测+prompt 契约锁定。
- 误解诊断的自动来源：**BLOCKED**（模型评估；状态机与规划已用 fixture 证据验证）。

### 实测

- 单测 **133/133**（+5 决策矩阵）；`pnpm check` 全过；verify **27/27/2 SKIP**；浏览器 **16/16**。

---

## R9 — 检索短语邻近 + 间隔复习提醒（2026-12-12）

**基线**：`v5-tutor-r5-wip`（= v5-tutor-r4 交付态）。终点快照 `v5-tutor-r5`。

### 交付一：检索短语邻近加成（QA 命中质量）

- 审计：BM25 评分成熟（可解释/IDF/符号声明优先），但多词查询的 token 分散在全 chunk 也得高分——目录页/参考文献页常挤占真实段落。
- 实现：查询多 token 按**顺序连续出现**于 chunk 原文 → score ×1.5（`phraseBoost` 纯函数导出可测；单 token 不加成；可解释性保持——matched 不变）。

### 交付二：间隔复习提醒（学习科学核心机制）

- 实现：单元标记「已理解」超过阈值（默认 7 天，`MOTE_REVIEW_INTERVAL_DAYS` 可调）→ `reviewDue`；进度视图携带；前端「建议复习」区一键跳转该单元；确定性从标记时间推导，无模型无虚构。
- 复习提示语如实：「学完超过 7 天的单元会出现在这里——间隔复习比一次性记住更牢。」

### 实测

- 单测 **127/127**（+2：短语加成纯函数、reviewDue 8 天翻转）；`pnpm check` 全过；verify **27/27/2 SKIP**（M2 在新 API 实例上通过）；浏览器 **16/16**。
- 真实模型检索命中质量对比：**BLOCKED**（无密钥；短语加成行为由纯函数单测锁定）。

---

## R8 — 记忆可追溯完整闭环 + 徽章正确性（2026-12-12）

**基线**：`v5-tutor-r3`。终点快照 `v5-tutor-r4`。

### 交付

- **记忆明细可追溯**：QA 响应增 `memoryItems`（每条实际注入记忆的 layer/origin/content，截断 160 字符）；追问区徽章从纯条数升级为可展开明细（折叠列表显示「[学习·用户] …」等，用户可核对每条记忆内容与来源）——"可控、可追溯"从数据层落到 UI。
- **真实缺陷修复**：切换单元/项目后上一轮的 askMemoryUsed 徽章残留（对本会话是谎言）——切换单元时清空徽章与明细。
- 重构：`teachingMemoryBlock` → `teachingMemory`（返回 {block, items}，QA 与 Lesson 共用同一容错注入缝；单测同步更新覆盖 items 路径）。

### 实测

- 单测 **125/125**；`pnpm check` 全过；verify **27/27/2 SKIP**；浏览器 **16/16**（新 API 实例跑 R8 代码，零残留）。

---

## R7 — 记忆注入透明化 + PDF 噪声过滤（2026-12-12）

**基线**：`v5-tutor-r2`（= v5-tutor-r2 交付态）。终点快照 `v5-tutor-r3`。

### 交付一：记忆注入透明化（用户可感知记忆生效）

- 审计发现：QA/Lesson 的响应不携带记忆元数据——统一记忆框架注入了上下文，但用户**无法验证**记忆是否生效（可信度缺口）。
- 实现：`QaOutcome`/`LessonOutcome` 增 `memoryUsed`（实际进入 prompt 的记忆条数，prompt 契约层真实计数）；HTTP 响应透传；前端讲解头部显示「已参考记忆 N 条（背景参考，不是可引用证据）」、追问区显示上一轮参考条数。
- 效果：学习者每次回答/讲解都能看见记忆参与，记忆不再黑盒。

### 交付二：PDF 页眉/页脚噪声过滤（确定性）

- 实测：arXiv 论文 735 行中 33 行噪声（页眉 "arXiv:1706.03762v7 [cs.CL]…" + 纯页码行）——污染检索关键词与讲解引用。
- 实现（保守启发式）：跨 ≥3 页在页首/末 2 行重复出现的 ≤80 字符行 + 纯页码行（`\d{1,4}`）判定为噪声删除；**绝不清空整页**（页过滤后为空则保留原页）；书签映射在过滤后行上执行（行号一致）。
- 实测：735→704 行（删 31 行噪声），20 个书签章节与正文完好。

### 实测

- 单测 **125/125**；`pnpm check` 全过；verify **27/27/2 SKIP**；浏览器 **16/16**（零残留）。
- 真实模型讲解质量：**BLOCKED**（无密钥）；透明化 UI 的展示路径由 fake/无模型路径回归覆盖（无模型时 memoryUsed=0 且不显示误导信息）。

---

## R6 — 教学路径迭代：PDF 书签真实章节 + 前置链显式化（2026-12-12）

**基线**：`v5-tutor-r2-wip`（= v5-tutor 交付态）。终点快照 `v5-tutor-r2`。

### 交付一：PDF 书签 outline → 真实章节教学路径（P0）

- 审计发现：R5 的字号启发式在真实论文上产生 "Input-Input Layer5" 式乱标题——**作者书签才是真实结构**。
- 实现：`getOutline` → 命名目标解析（`getDestination`）→ `(pageIndex, y)` → 映射到抽取行号（y 最近不高于书签点的行）；书签两级层次（顶层 L1/子项 L2）；单个书签损坏不影响其余。
- **优先级**：书签存在 → 完全覆盖字号启发式；无书签/解析失败 → 字号启发式兜底；几何通道失败 → 两者都关（诚实）。
- **真实 arXiv 论文实测**：从 R5 的 6 个乱标题单元变为 **20 个真实两级章节**（Introduction/Background/Model Architecture + Encoder and Decoder Stacks/Attention/Position-wise Feed-Forward Networks/Embeddings and Softmax/Positional Encoding/Training Data and Batching…），区间合理。
- fixture：sample.pdf 加 /Outlines 链（每页书签指向其标题行）。

### 交付二：前置链显式化（P1）

- 审计发现：文档语料的线性依赖**早已编码**（chapter N dependsOn chapter N-1，doc-outline.ts），但前端零展示——教学路径对用户不可见。
- 实现：大纲单元列表显示「前置：单元 N」徽章（dependsOn 解析到具体单元序号）。
- 浏览器实测：代码语料与文档语料的前置链真实渲染。

### 实测

- 单测 **125/125**；`pnpm check` 全过；verify **27/27/2 SKIP**（A19 增书签章节断言）；浏览器 **16/16**（+前置链断言）。
- 真实模型讲解质量与前置知识的模型侧识别：**BLOCKED**（无密钥）。

---

## R5 — GalaGame 教学引擎自主迭代（2026-12-12）

**基线**：`v5-tutor-wip`（= v4-mem-r3 交付态）。终点快照 `v5-tutor`（tree 455346bf53a88402）。审计→排序→实施→评估闭环。

### 审计结论与优先级（教学价值排序）

| 瓶颈                                      | 教学价值 | 处置                                                         |
| ----------------------------------------- | -------- | ------------------------------------------------------------ |
| PDF 诚实降级=教材/论文/课程第一格式不可教 | 最高     | **本轮实施（P0）**                                           |
| 跨会话连续性缺"继续学习"用户可见面        | 高       | **本轮实施（P1）**                                           |
| 讲解不区分学习者状态                      | 高       | **本轮实施（P1，提示词策略）**                               |
| 理解评估/盲点识别（确定性部分：疑问清单） | 中       | **本轮实施（P1）**                                           |
| 前置知识自动识别                          | 中       | 依赖模型（BLOCKED）；记忆分层策略已含"未开始→先铺垫前置概念" |
| 数学公式渲染/讲解                         | 中       | 文本层可抽取可引用；LaTeX 讲解质量 BLOCKED；渲染层后续迭代   |

### 交付一：PDF 成为一等公民（`parse/pdf.ts` + unpdf）

- unpdf（pdfjs-dist serverless 构建，纯 JS 零原生依赖）接入既有双轨证据模型：哈希=原始字节、行号=抽取文本、**locator=真实页标签**（`第 N 页`）。
- **字号启发式标题检测**：正文取全文字号众数，行字号 ≥1.25×众数且 ≤90 字符且无句末标点、且位于页首 3 行 → 标题。真实 arXiv 论文（1706.03762, 2.2MB）实测：735 行文本、6 单元、检索命中、证据 locator=`第 2 页 / 第 3 页 / 第 4 页`。
- **词间粘连修复**：逐词 item 的 PDF 行拼接按"拉丁词间补空格、CJK 直连"规则——真实论文证据从 "Itisinthisspirit" 修复为 "Self-attention, sometimes called intra-attention is an attention mechanism…"（完全可读）。
- 扫描件诚实降级：无文本层 → "no extractable text layer (likely a scanned document)"；损坏 PDF 诚实报错；同步 parseFile 保留防静默跳过标记（防 import 管线遗漏时假装可读）；抽取完成显式 destroy 释放 pdfjs 资源（消灭悬挂 rejection）。
- fixture：手写多页 PDF 生成器修正 **xref 对象物理顺序必须等于编号顺序** 的真实缺陷（pdfjs 恢复扫描会泄漏悬挂 promise）；sample.pdf（3 页大字号标题）+ broken.pdf。
- analysisLevel 修正：scanner 阶段 PDF 停留 file，import 异步抽取后按真实结果改写（extracted/file+诚实错误）。

### 交付二：继续学习锚点 + 未解决疑问清单

- `learningProgressView` 增 `lastActivity`（最近进度标记/提问/会话，确定性、无虚构）与 `openQuestions`（最近 10 条未解决疑问）；契约扩展；前端"继续学习 单元 N · 上次标记 [去继续]"一键回到上次位置 + "未解决的疑问"列表（知识盲点可见化）。
- 浏览器实测（e2e-memory.mjs 15/15）：标记后锚点真实渲染并可跳转。

### 交付三：进度感知分层讲解策略（提示词）

- LESSON 规则 8：已理解→复习式（少重复多深化）；有疑问→先直接回应疑问；学习中→标准+衔接已理解单元；未开始→先铺垫前置概念。记忆与原文冲突以原文为准。
- QA 规则 6：有疑问单元优先澄清疑问、已理解部分一句带过；记忆不是证据——事实必须来自检索原文并引用。
- 提示词策略的**真实讲解效果 BLOCKED**（无密钥）；引用校验/容错/记忆隔离规则不变（R3 安全性未降低）。

### 实测汇总

- 单测 **125/125**（+7：PDF 多页/损坏/同步保护、lastActivity、锚点会话）；`pnpm check` 全过；verify **27/27/2 SKIP**（A19 翻转为"PDF 抽取后必须 extracted"+PDF 检索+pdf-text extractor+页标签 locator 断言）；浏览器 **15/15**。
- 五类语料覆盖：代码/技术文档 ✓、书籍/课程 ✓（EPUB/DOCX/PDF）、论文 ✓（arXiv HTML+PDF 真实验收）、数学/科学=文本层 ✓（公式讲解 BLOCKED）、自由提问 ✓。

---

## R4-R3 — 统一记忆后端审计与加固（2026-12-12）

**基线**：`v4-mem-r3-wip`（= v4-mem-r2 交付态）。终点快照 `v4-mem-r3`。以审计为主，最小化修复。

### 审计发现（逐项·风险等级）

| #   | 发现                                                                                                                       | 等级                 | 处置                                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | QA/Lesson 的记忆注入（retrieveForContext）无容错——记忆系统故障会把整个教学请求打成 500（Explorer 侧已有降级，两侧不一致）  | **中**               | **已修**：新增 `teachingMemoryBlock()`（容错+可注入测试），qa/lesson 切换使用；降级为空块并记录错误                                                            |
| 2   | `/api/memory` POST / promote 不校验 workspaceId/projectId 存在性——假 UUID 到 INSERT 才触发 FK violation（500），无精确 404 | **低**               | **已修**：`ensureMemoryScopeRefs()`（workspace/project/unit 存在性 + unit 归属校验），POST 与 promote 路由接入                                                 |
| 3   | promoteSession 重复提升同一目标                                                                                            | **低→经查不成立**    | 同目标重复 promote 走内容幂等（touch 不新增）；跨目标提升为显式用户动作，合法                                                                                  |
| 4   | memories.conversationId 无 FK——会话删除是否连带删记忆                                                                      | **记录（刻意取舍）** | 不加 FK 是正确设计：学习记忆必须比会话活得久；溯源 id 保留可查                                                                                                 |
| 5   | archived→active 恢复不重跑冲突检测，恢复后可能与新行相似并存                                                               | **记录（低）**       | 恢复是显式用户动作，管理页可见；不自动化                                                                                                                       |
| 6   | 内容幂等按 trim+lowercase 精确匹配，内部空白差异不合并                                                                     | **记录（低）**       | 影响极小，不修                                                                                                                                                 |
| 7   | Explorer runContext.memory 映射层无直接单测                                                                                | **记录**             | retrieveForContext（其全部逻辑）已被单测+A21 覆盖；映射为纯字段投影                                                                                            |
| 8   | 越权/污染/误删路径                                                                                                         | **通过**             | API 统一 token 门控；GLOBAL 写入面收敛（HTTP origin 强制 user、AI 无 GLOBAL 路径且单测锁定）；无自动删除路径（TTL→expired 可查证）；验收 marker 清理自检零残留 |

### 跨进程真实闭环（新增 `cross-session-check.ts`）

**PASS**：进程 A 写入（AI 错误结论→用户纠正）退出 → 全新进程 B 检索 explorer 上下文 → 仅 1 条、origin=user、内容为纠正后版本、被纠正 AI 结论不可见。三层证据链：单测（同进程双往返）→ 本脚本（跨进程）→ 浏览器验收（reload 持久化）。

### 实测

- 单测 **121/121**（+3：注入容错、引用校验、QA/Lesson prompt 注入契约）；`pnpm check` 全过；verify **PASS=27 FAIL=0 SKIP=2**（A20/A13 诚实 SKIP）。
- 真实模型回答受记忆影响：**BLOCKED**（无凭证；注入已由 prompt 契约单测证明，回答质量影响待密钥）。

---

## R4 — Mote × GalaGame 统一记忆（2026-12-12）

**起点**：`v4-mem-wip`（= v3-b 交付态）。终点快照 `v4-mem`（tree `d3dffdd5fcde8135`，--verify 0 差异）。权威契约 `DESIGN.md §14`，审计与设计依据 `docs/engineering/MEMORY_FRAMEWORK.md`。

### 交付（四层统一记忆，共用底层、策略独立）

- **迁移 0010 `memories` 表**：`layer`（global/workspace/learning/session）× 作用域键（workspaceId/projectId/unitId/sessionKey）由 CHECK 约束强制；`origin`（user/ai/derived/shared）+ `source_type` + `source_id` + `conversation_id` 完整来源链；`keywords` GIN（复用 gala tokenize）；`conflict_key` + `superseded_by` 替换链；`expires_at` 会话 TTL。**无既有表变更，纯 additive**。
- **`operations/memory.ts` 统一操作**：recordMemory（同内容幂等 touch；结构化 conflictKey 或关键词 Jaccard≥0.6 触发取代并保留链；**AI 写入撞用户记忆被拒并报告，用户永远压过 AI**）/ retrieveForContext（teaching=本项目 learning+global+会话；explorer=本主题 workspace+global；跨主题流通只有 GLOBAL 与显式 share）/ update/delete/share（origin=shared+sourceId 溯源）/promoteSession/expireSessions（过期→expired 可查证不静默丢）/markUnitProgress/learningProgressView/recordLearningQuestion（**疑问累积不取代**，重复幂等）/memoryContextBlock（渲染为「仅背景、不是可引用证据」）。
- **AI 提取（诚实降级）**：`extractLearningInsights` 仅在 `llmStatus().available` 时经现有 `ask()` 抽取持久事实（origin=ai，confidence 70，≤3 条）；无密钥跳过并在结果中说明，不伪造。QA 每轮确定性记录提问（origin=user，逐字），AI 提取失败不影响答疑。
- **产品接入**：GalaGame QA/Lesson 提示注入 memoryBlock（citations 校验规则不变）；Mote Explorer `get_context` 增 `memory` 字段（≤8 条，EXPLORER_PROMPT 追加一句「记忆是背景不是证据」）；`/api/memory` CRUD+share+promote+stats；GalaGame 进度路由 `POST /units/:unitId/progress` + `GET /progress`。
- **前端**：`/?view=memory` 记忆管理页（层/状态/关键词筛选、创建/编辑/归档/恢复/删除、显式共享到全局或其他主题、会话提升、冲突原文展示、逐层统计）；learn 大纲进度徽章 + 「我的进度」标记按钮 + 疑问计数。
- **验收**：`verify-galagame.ts` 新增 A21（真实 DB 四层隔离/冲突方向/共享溯源/进度视图/疑问幂等/TTL 过期，隔离 fixture，finally 级联清理）+ M1（HTTP CRUD 全链路）+ M2（HTTP 进度标记→视图→清理）。

### 测试与实测

- 单测 **110/110**（+14 项记忆操作测试，真实 PG、随机 fixture、after 级联清理，不触碰用户数据）；`pnpm check` 全通过（format/lint/tsc/双前端 build）。
- 真实验收 **PASS=27 FAIL=0 SKIP=2**（A20 资料库空诚实 SKIP；A13 按参数 SKIP；A21/M1/M2 新增全过）。修复过程：A21 首跑暴露「分享已被取代记忆」用例缺陷（改分享最新 active 行）；M2 首跑暴露 `markedAt` 未转 ISO 字符串（契约 400，已修）；收尾冒烟再暴露 **updateMemory 复制行缺陷**（编辑经 recordMemory 插入新行+原地更新导致同内容两行）——已改为原地更新+取代冲突行，新增回归测试锁定（15 项记忆测试）。
- 迁移 0010 已应用本地库；`db:generate` 由 schema 派生（drizzle check 约束）。

### 边界与未验证（如实）

- 记忆管理页为服务构建产物验证（vite build 通过）+ API 契约解析覆盖；**未做浏览器人工点击验收**。
- `MOTE_LLM_API_KEY` 空 → AI 洞察提取与教学正文仍 BLOCKED（确定性路径全绿：提问/进度/冲突/共享/过期）。
- SESSION 层当前消费方为 GalaGame 会话（QA 注入含会话记忆）；Mote 侧尚无前台会话流，SESSION 写入仅 API 路径（机制完整、自动写入缺产品场景，不虚构）。

---

## R3-B — Phase B：引用可读性 + learn 视图 + 真实论文验证（2026-12-12）

**起点**：`v3-b-wip`（Phase A 终点 `v3-a` 工作区一致）。终点快照 `v3-b`；**Git 首提交 `7c1bba4`**（4884 文件，.env/.local 零泄露，无远程——远程归属待用户决定）。

### Phase B 交付（教学引用正确关联 mote 文件 + learn 视图）

- **引用携带资料身份**：`galaCitationSchema` 增可选 `resourceTitle`/`sourceWorkspace`；`verifyCitations` 对 `mote/…` 引用从合成文档首行提取资源标题、经 `library.workspaceTitle`（只读）取主题名（与 workbench 同规则 `informationGoalText || needText`）；workspace 删除时优雅降级，不显示错误名字。
- **learn 视图**：引用角标 hover 显示「资料标题（主题「xx」）」；证据面板大字显示资源标题+来源主题徽章，技术路径保留作小字；virtual 语料的 stale 文案改为「资料快照已更新…重新导入可恢复校验，旧引用不会被静默改指新内容」。
- **禁止静默重绑（测试锁定）**：M7 覆盖 verifyCitations 三态——快照变化 → `hash_changed`（标题标注保留）、资源删除 → `missing`、非 mote 文件不携带标注；M8 覆盖标题/身份提取。测试注入缝（sources/files/workspaceName options）不改变生产调用。

### 真实论文验证暴露的 R1 缺陷（已修）

- **HTML 语料证据=标签 soup**：R1 设计让 HTML 证据读原始字节，ar5iv 论文导出每行都是标签块——可核验但人类不可读。修复：`extractHtmlDocument`（复用 EPUB 的 `htmlBlocksToLines`+`sectionsFromHeadings`）让 HTML 加入 DOCX/EPUB 同款双轨模型（哈希=原始字节、行号=剥离标签文本、extractor=`html-blocks`）；导入管线的 text 替换/gala_texts/证据按 document 存在与否驱动，HTML 自动生效。W5b 测试锁定「标签不入正文、`<title>` 不泄漏、行号坐标系一致」。
- 真实论文端到端（arXiv 1706.03762《Attention Is All You Need》177KB HTML）：导入 144ms → 32 章节/35 分块/603 行可读文本 → 检索命中精确 → 证据可读（extractor=html-blocks, stale=false）→ **讲解被诚实拒绝**（`llm_unavailable`，无密钥不伪造）。

### 测试与验收（实测）

- 单测 **96/96**（+M7/M8 引用三态、+W5b 真实 HTML 双轨）；`pnpm check` 全通过；真实验收 **PASS=25 FAIL=0 SKIP=1**（A20 诚实 SKIP；A13 规模回归已清理，库中保留 mote+transformer-paper 两个真实项目）。

### 阻塞（不变，如实）

- `MOTE_LLM_API_KEY` 空 → 讲解/追问/真实教学质量 BLOCKED（API 明确返回 llm_unavailable）。
- `DEEPSEEK_SEARCH_API_KEY` 空 → Mote 无法产生真实阅读快照 → A20 真实数据路径 BLOCKED。
- Git 无远程 →「提交并推送 GitHub」待用户提供仓库归属。

---

## R3-A — Mote 主题资料库接入：学习语料来源扩展（2026-12-12）

**起点**：`v2-r2`（R2 终点快照，`--verify` 0 代码差异）。产品定位校准（Mote=知识资源中心，GalaGame=AI 学习模块）后的第一轮改造；审计与方案见 `MOTE_GALA_INTEGRATION_AUDIT.md`。
**终点快照**：`v3-a`

### 新增能力

- **Mote 资料库 → 学习语料（只读接入）**：`operations/library.ts` 是 GalaGame 触碰 Mote 表的唯一入口（只读），按 `workspace_resources.snapshot_id` 取该主题实际收到的最新可读快照（`page_text`/`structured`），跨主题共享资源不串版本。
- **虚拟语料合成** `galagame/mote-source.ts`（纯函数）：每个资源合成 `mote/<resourceId>/<标题slug>.md`，资源标题成为文档一级标题；`structured` 合法 JSON 记 `json`、非 JSON 诚实记 `text`；空正文/重复资源跳过并计数，不伪造覆盖率。
- **导入管线重构**：`import.ts` 抽出共享 `importFileSet`（scan→parse→analyse→index→outline→persist 一条管线两种来源）；`importMoteWorkspace` 幂等重建（`root_path='mote-workspace:<id>'`）；事务内为虚拟语料写 `gala_texts`（extractor=`mote-snapshot`）。
- **证据模型 `virtual` 标记**：mote 语料无磁盘根，`gala_texts` 即内容权威；`extractedTextsFor` 按项目 sourceKind 自动注入，citations/lesson/qa 透明生效；verify/read 对 virtual 源跳过磁盘，哈希覆盖 UTF-8 文本。
- **契约**：`gala_project_input_schema` 改为可辨识联合（`directory` 默认兼容 | `mote_workspace`）；`GalaProject.sourceKind` 必填；`stats.mote` 可选核算（resources/indexed/skipped/workspaceId）。
- **迁移 0009**：`gala_projects.source_kind text not null default 'directory'`（drizzle 正式应用，journal=10）。
- **API**：`POST /api/galagame/projects` 分派两种来源；evidence 路由对 mote 项目跳过磁盘路径检查。

### 测试与验收（实测）

- 新增 `galagame-mote.test.ts` 6 项离线单测：虚拟身份稳定、md 语料走文档管线（章节+分块+CJK token）、structured 诚实判定、空/重复跳过核算、slug 净化、**虚拟证据无磁盘校验（哈希/行界诚实失败）**。
- 全量单测 **93/93**；`pnpm check`（prettier+eslint+tsc+build）通过。
- 真实验收 `pnpm verify:galagame` **PASS=25 FAIL=0 SKIP=1**：新增 **A20**（真实 Mote 主题→学习语料：sourceKind/核算平衡/大纲/证据 virtual/检索命中/幂等重导入/自清理）；**资料库为空 → 诚实 SKIP**（`DEEPSEEK_SEARCH_API_KEY` 未配置，Mote 无法产生真实阅读快照）。

### 边界与诚实声明

- A20 的**真实数据路径未被执行**（阻塞同上）；合成/证据/幂等路径由单测与 SKIP 门禁覆盖，密钥配置后 A20 自动变为真实验收。
- Mote 侧资料库当前 0 资源；本轮未向 Mote 写入任何数据（只读契约）。
- 会话残留说明：`gala_conversations` 中 3 条为 12-12 验收运行（A16）fixture 残留，非用户数据。

---

## R2 — 容器文档（DOCX/EPUB）可教 + 证据双轨 + 验收脚本不再破坏用户数据（2026-12-12）

**起点**：`v2-r1`（R1 终点快照）。本起点之上接手时发现 R2 半成品（DOCX/EPUB 抽取已整合但无测试、无验收、无文档、PDF 半接入），已在其基础上完成而非重写。
**终点快照**：`v2-r2`

### 修复的缺陷

| #   | 级别 | 缺陷（实测证据）                                                                                                                                                                             | 修复                                                                                                                                      |
| --- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | P0   | EPUB 抽取把 `<title>` 元数据泄进正文行：每章标题重复两次；块边界空行稀释检索；「无正文章节」因 title 泄漏而无法识别                                                                          | `htmlBlocksToLines` 剥离 `<title>`、丢弃空行；无正文 spine 项被诚实计数为 `epub-spine(+N unreadable)`                                     |
| 2   | P0   | `.pdf` 已放行扫描并标 `analysisLevel=extracted`，但抽取器不存在 → 索引出一个自称"已抽取"的空文件（假装理解）                                                                                 | scanner/registry 诚实标记：PDF 停在 `analysisLevel=file` + `parseError` 明确"未实现"；真实 PDF（手工构造的最小合法 specimen.pdf）单测覆盖 |
| 3   | P0   | `verify-galagame` A15 直接 `delete from gala_projects` 用户项目 → 用户追问会话/讲解被级联清空（12-11 22:09-22:11 的最终验收运行实际删掉了用户 1 条会话 + 2 篇讲解，gala_actions 时间线为证） | A15 改为隔离语料（workspace 内 scratch 目录，mini-ts 语料删除后重建对比），用完即删；真实用户项目零接触                                   |
| 4   | P1   | api.ts 使用 `extractedTextFor` 未导入（半成品遗漏，typecheck 红）                                                                                                                            | 补 import                                                                                                                                 |
| 5   | P1   | galagame-graph.test.ts 构造 `ParsedFile` 缺新必填字段 `document`（typecheck 红）                                                                                                             | 补 `document: null`                                                                                                                       |
| 6   | P2   | A15 重建后的 scratch 项目残留在项目列表（首次运行 projects=3）                                                                                                                               | 比较完成后删除 scratch 项目行                                                                                                             |

### 新增/修改文件

新增：

- `parse/zip.ts`、`parse/extract.ts`、`parse/docx.ts`、`parse/epub.ts`（零依赖 ZIP 读取 + 共享抽取工具 + DOCX 段落抽取 + EPUB spine 抽取）
- `galagame-container.test.ts`（17 项离线单测）
- `__fixtures__/mini-containers/**`（真实 spec 合法的 sample.docx / sample.epub / broken.docx / specimen.pdf 二进制 fixture）
- `scripts/build-container-fixtures.mjs`（确定性 fixture 生成器，含内置 CRC-32 ZIP writer）

修改（接手时的半成品 + 本轮完成）：

- `packages/contracts/src/index.ts`：语言 `pdf/docx/epub`、`analysisLevel` 增加 `extracted`、证据契约增加 `extractor/locator`
- `db/schema.ts` + 迁移 `0008_acoustic_dormammu.sql`：`gala_texts` 表（抽取文本快照，按 file_id 级联）
- `ingest/{classify,ignore,scanner}.ts`、`parse/registry.ts`：容器文档分类/字节读取/解析分派 + PDF 诚实降级
- `import.ts`：抽取文本替换 file.text/lines + `gala_texts` 落库
- `knowledge/evidence.ts`：证据双轨——哈希覆盖**原始字节**、行号寻址**抽取文本**；`locatorOf` 从抽取器页面标签生成定位（绝不编造页码）
- `teach/{citations,lesson,qa}.ts`、`api.ts`、`store.ts`：引用校验/讲解/追问/证据端点全部走抽取文本快照
- `verify-galagame.ts`：A15 隔离化重写 + 新增 A19（容器文档真实导入：大纲/检索/证据/locator/PDF 诚实标记）
- `docs/engineering/GALAGAME_*.md` 三份

### 测试结果（真实执行）

| 层级     | 命令                                              | 结果                                    |
| -------- | ------------------------------------------------- | --------------------------------------- |
| 离线单测 | `pnpm test`                                       | **87/87 pass**（70 旧 + 17 新），fail 0 |
| 仓库门禁 | `pnpm check`（format + lint + typecheck + build） | 通过                                    |
| 真实验收 | `pnpm verify:galagame`                            | **PASS=25 FAIL=0 SKIP=0**（新增 A19）   |

真实验收关键数字（报告 `.local/galagame-verify.json`，generatedAt 2026-12-12T02:48:28Z）：

```
PASS A19 容器文档（DOCX/EPUB）真实导入可教且证据可回读 — units=8 evidence=10 badEvidence=0 locator=第二章 检索
PASS A15 可重建（隔离语料，删除后重建一致） — countsEqual=true units=9 corpus=mini-ts
PASS A16 重建索引保留追问会话（2 条消息，unitId=null）
PASS H1-H6 HTTP 契约；A1 只读性 4534 文件 0 变化
```

### 真实材料验证（非 fixture）

- 真实公版书《Alice's Adventures in Wonderland》（Project Gutenberg EPUB，185KB）：
  抽取 2,671 行 / 19 章节 / 14 章页标签（"CHAPTER I. Down the Rabbit-Hole" 等），全链路管线导入后
  46 个章节分块覆盖全书；检索 `white rabbit` 命中 3 处真实行范围；证据读回返回
  `extractor=epub-spine(+1 unreadable)` + `locator=CHAPTER I. Down the Rabbit-Hole` + 内容逐字正确。
- sample.docx（OOXML 规范构造）：实体解码、`w:br` 拆行、表格文本、英文/中文标题样式、`outlineLvl` 全部正确。

### 明确未验证 / BLOCKED

- **真实模型讲解/追问质量**：`MOTE_LLM_API_KEY` 仍为空 → **BLOCKED**（与 R1 相同，不伪造）。
- **PDF 文本抽取未实现**（P0，下一轮）：需要成熟 PDF 库（pdfjs-dist/unpdf）+ 真实中文 PDF 验证；本轮已保证 PDF 不再假装已抽取。
- 真实 DOCX（Word 实际生成的复杂文档：脚注/批注/图文混排）未测试；fixture 是规范构造的最小合法 DOCX。
- 浏览器端到端：本轮零前端改动（前端无 `analysisLevel/docx/epub` 依赖，已核实），浏览器复验随下一轮前端变更一起做。

### 回滚

```powershell
node scripts/snapshot-version.mjs --restore v2-r1 --confirm
```

数据库回滚（只删新增对象）：

```sql
drop table if exists gala_texts cascade;
delete from drizzle.__drizzle_migrations where id = 9;
```

---

## R1 — 文档型知识库可教 + 重建保数据 + 并发安全（2026-12-11）

**起点**：`v2-baseline`（tree `983f37b9418c3b75`，160 文件，70 项单测全绿前的 59 项基线）
**终点快照**：`v2-r1`

### 修复的缺陷

| #   | 级别 | 缺陷（审计证据）                                                                                                           | 修复                                                                                                  |
| --- | ---- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | P0   | 纯文档语料（书/笔记/手册）`buildOutline` 返回 **0 单元**，永远无法讲解。实测 4 文件语料 → `units: []`                      | 新增文档型大纲：`orientation` + `structure` + 每章一个 `chapter` 单元（≤18 章），证据来自真实标题行号 |
| 2   | P0   | `.txt/.rst/.adoc/.org/.html` 被分类为 `unknown/other`，`analysisLevel=file`，无法成为教学对象                              | `classify.ts` 新增 `text/html` 语言与 `doc` 角色；scanner 给这两类 `structure` 层级                   |
| 3   | P0   | 重建索引显式 `delete(gala_conversations)`，用户追问历史被永久删除                                                          | 不再删除会话；`unit_id` 走既有 `ON DELETE SET NULL`，历史保留                                         |
| 4   | P0   | 并发导入同一目录会撞 `(project_id, rel_path)`/`(project_id, order)` 唯一约束；reindex 抛错后 `status` 永久卡在 `importing` | 导入事务加 `pg_advisory_xact_lock(hashtext(rootPath))` 串行化；reindex 失败显式落 `failed` + error    |
| 5   | P1   | 单个大章节只索引前 1,200 字符；`.txt` 只索引前 40 行                                                                       | 章节按 80 行切窗口，窗口连续覆盖全文；文本文件整篇进入检索                                            |
| 6   | P1   | HTML 的标签会进入 token（`div`/`span`/`p` 污染检索）                                                                       | token 来源用 `htmlToText`，证据仍读原始字节                                                           |
| 7   | P2   | `/api/galagame/status` 无契约；教学端点在索引未就绪时返回笼统 500                                                          | 新增 `galaStatusSchema`；新增错误码 `project_not_ready`（409）并由 lesson/qa 前置检查                 |

### 新增/修改文件

新增：

- `apps/server/src/operations/galagame/parse/text.ts`（纯文本/RST/AsciiDoc 章节，行号精确）
- `apps/server/src/operations/galagame/parse/html.ts`（HTML 标题 + 去标签投影 + 实体解码）
- `apps/server/src/operations/galagame/analyze/doc-outline.ts`（文档型确定性大纲）
- `apps/server/src/operations/galagame/galagame-docs.test.ts`（11 项单测）
- `apps/server/src/operations/galagame/__fixtures__/mini-docs/**`（4 文件文档语料 fixture）
- `docs/engineering/GALAGAME_AUDIT_V2.md`、本文件

修改：

- `packages/contracts/src/index.ts`：语言 `text/html`、单元类型 `chapter`、错误码 `project_not_ready`、`galaStatusSchema`
- `ingest/classify.ts`、`ingest/scanner.ts`、`parse/registry.ts`、`knowledge/chunker.ts`
- `analyze/outline.ts`（文档语料分流）
- `import.ts`（保留会话 + advisory lock）
- `teach/lesson.ts`、`teach/qa.ts`（未就绪 409）
- `api.ts`（status 契约、reindex 失败回收）
- `verify-galagame.ts`（A16 会话保留、A17 并发重建、A18 文档语料真实导入）
- `apps/web/src/learn/left-panel.tsx`、`learn.css`（章节徽章，接口适配）

### 测试结果（真实执行）

| 层级                  | 命令                                                                        | 结果                                    |
| --------------------- | --------------------------------------------------------------------------- | --------------------------------------- |
| 离线单测              | `pnpm test`                                                                 | **70/70 pass**（59 旧 + 11 新），fail 0 |
| 类型/构建             | `pnpm --filter @mote/server typecheck`、`pnpm --filter @mote/web typecheck` | exit 0                                  |
| 真实数据库 + 真实导入 | `pnpm verify:galagame`                                                      | 见下                                    |

真实验收（本轮实测，报告 `.local/galagame-verify.json`）：

```
PASS A1 只读性（4505 文件 0 变化）
PASS A2 数据层（files=242 symbols=959 doc=31 test=36 units=16）
PASS A3-A9 噪声/Markdown/符号/行号/导入图/模块入口/大纲
PASS A4b 检索 top1、A12 不编造、EV1 证据 hash
PASS A14 无模型 503 降级
PASS A16 重建索引保留追问会话（2 条消息，unitId=null）
PASS A17 并发重建（2/2 成功，无重复文件/序号）
PASS A18 纯文档语料真实导入可教（units=11，14 条证据全部可回原文）
PASS A15 可重建一致
PASS H1-H6 HTTP 契约（H6 无 key → 503 llm_unavailable）
PASS A13 规模回归（D:\mote-main 316 文件 / 2029 符号）
```

> 注：v1 的 H3 首轮失败是**旧进程**（v1 启动的 8788 API）持有的旧契约枚举导致；重启 API 加载新契约后 H3 通过。这不是放宽断言，而是测试环境本身必须与代码同版本。

### 明确未验证 / BLOCKED

- **真实模型讲解/追问质量**：`MOTE_LLM_API_KEY` 仍为空，A10/A11 无法实测 → **BLOCKED**（不伪造）。
- **PDF/DOCX/EPUB 抽取**：本轮未实现，二进制资料的行号证据模型需单独设计（下一轮）。
- 浏览器端到端：本轮仅类型检查 + 既有视图兼容性改动；浏览器复验在后续轮次与前端变更一起做。

### 回滚

```powershell
node scripts/snapshot-version.mjs --restore v2-baseline --confirm
```

数据库无需回滚：本轮无迁移，只改了写入语义（不再删会话）。已存在的会话数据在 v1 中若无重建索引操作则完好；本轮之后重建不再破坏它们。
