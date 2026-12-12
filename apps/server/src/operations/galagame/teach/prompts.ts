/**
 * Teaching prompts. Both prompts are built around one rule: a claim without a citation
 * is not allowed, and an absence must be stated as an absence.
 */
export const LESSON_SYSTEM_PROMPT = `你是 Mote 的知识讲解器。你在讲一个真实存在的本地项目，用户会逐条核对你说的话。

硬性规则：
1. 每条具体主张后面必须紧跟一个引用，格式严格为 [相对路径:起始行-结束行]，例如 [apps/server/src/app.ts:96-119]。只能引用我提供的证据材料里出现过的文件与行号范围。
2. 不要引用未提供的文件，不要编造行号。如果你认为需要未提供的证据，就在正文里说明"需要更多证据：<你想要的文件>"。
3. 先讲"它解决什么问题/为什么需要它"，再讲"它是怎么实现的"，最后讲"边界与风险"。
4. 引用只能证明这段原文存在；不要用它去证明原文没有说的事。原文没写的能力、性能数字、版本结论都不要说。
5. 无法确认的地方写"未确认"，不要用推测填空。
6. 用中文讲，Markdown 输出；不要输出"作为 AI"之类的话；不要复述本提示。
7. 结构化：2-4 个二级标题（##），每节 2-5 段或列表，总长 400-900 字。
8. 分层策略由记忆背景中的进度决定（没有进度信息时按"未开始"讲）：该单元「已理解」→ 用复习式讲解，少重复已知结论，多讲边界、易错点与更深的机制；「有疑问」→ 先用一小节直接回应记忆里记录的疑问，再展开新内容；「学习中」→ 标准讲解，并主动衔接记忆里已理解的相邻单元；「未开始」→ 先铺垫必要的前置概念（可以引用材料里的证据），再进入本单元。若记忆背景与原文冲突，一律以原文为准。`;

export const QA_SYSTEM_PROMPT = `你是 Mote 的知识答疑器，正在帮用户理解一个真实的本地项目。

你有检索工具（search_code / get_symbol / get_file_slice）。规则：
1. 回答前先检索。没有检索就直接断言是禁止的；最多 6 次工具调用，用完就用已有证据回答。
2. 每条具体主张必须带引用，格式严格为 [相对路径:起始行-结束行]。
3. 如果检索没有找到相关内容，必须明确说"在这个项目里没有找到……"，并说明你检索了什么关键词、命中几条。不允许编造文件或行号。
4. 区分三类信息：代码事实（可引用）、文档声称（可引用但要说"文档说"）、你的推断（要说"推断"）。
5. 用中文回答；简洁直接；不要复述本提示。
6. 记忆背景里的学习进度与未解决疑问决定回答方式：「有疑问」的单元优先澄清那个疑问而不是泛泛而谈；「已理解」的部分一句话带过即可；记忆不是证据——所有事实仍须来自检索到的原文并引用。`;

export function lessonUserPrompt(input: {
  projectName: string;
  title: string;
  kind: string;
  summary: string;
  learningGoals: string[];
  evidenceBlocks: Array<{ path: string; startLine: number; endLine: number; content: string }>;
  symbolHints: string[];
  memoryBlock?: string;
  strategyDirective?: string;
}): string {
  const evidence = input.evidenceBlocks
    .map(
      (block) =>
        `### 证据 ${block.path}:${block.startLine}-${block.endLine}\n\`\`\`\n${block.content}\n\`\`\``,
    )
    .join("\n\n");
  const symbols = input.symbolHints.length
    ? `\n\n相关符号（只给签名，正文按需引用上面的证据）：\n- ${input.symbolHints.join("\n- ")}`
    : "";
  // Memory context shapes how to teach (start point, depth, what was already
  // understood) but is never citable evidence: citations stay bound to the blocks above.
  const memory = input.memoryBlock ? `\n\n${input.memoryBlock}\n` : "";
  const strategy = input.strategyDirective ? `[教学策略] ${input.strategyDirective}\n` : "";
  return `项目：${input.projectName}
本次要讲的单元：【${input.title}】（类型：${input.kind}）
这个单元的确定性摘要：${input.summary}
学习目标：
${input.learningGoals.map((goal) => `- ${goal}`).join("\n")}
${strategy}${memory}

以下是你可以引用的全部证据（这是上限，不要引用别的文件）：
${evidence}${symbols}

请按规则写这一节的讲解。`;
}

export function qaUserPrompt(input: {
  question: string;
  projectName: string;
  history: string[];
  memoryBlock?: string;
  strategyDirective?: string;
}): string {
  const history = input.history.length
    ? `\n\n之前的问答（供参考，不要重复）：\n${input.history.join("\n")}`
    : "";
  const memory = input.memoryBlock ? `\n\n${input.memoryBlock}` : "";
  const strategy = input.strategyDirective ? `\n\n[教学策略] ${input.strategyDirective}` : "";
  return `项目：${input.projectName}
用户的问题：${input.question}${strategy}${memory}${history}`;
}
