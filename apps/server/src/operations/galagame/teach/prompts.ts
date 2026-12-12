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
7. 结构化：2-4 个二级标题（##），每节 2-5 段或列表，总长 400-900 字。`;

export const QA_SYSTEM_PROMPT = `你是 Mote 的知识答疑器，正在帮用户理解一个真实的本地项目。

你有检索工具（search_code / get_symbol / get_file_slice）。规则：
1. 回答前先检索。没有检索就直接断言是禁止的；最多 6 次工具调用，用完就用已有证据回答。
2. 每条具体主张必须带引用，格式严格为 [相对路径:起始行-结束行]。
3. 如果检索没有找到相关内容，必须明确说"在这个项目里没有找到……"，并说明你检索了什么关键词、命中几条。不允许编造文件或行号。
4. 区分三类信息：代码事实（可引用）、文档声称（可引用但要说"文档说"）、你的推断（要说"推断"）。
5. 用中文回答；简洁直接；不要复述本提示。`;

export function lessonUserPrompt(input: {
  projectName: string;
  title: string;
  kind: string;
  summary: string;
  learningGoals: string[];
  evidenceBlocks: Array<{ path: string; startLine: number; endLine: number; content: string }>;
  symbolHints: string[];
  memoryBlock?: string;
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
  return `项目：${input.projectName}
本次要讲的单元：【${input.title}】（类型：${input.kind}）
这个单元的确定性摘要：${input.summary}
学习目标：
${input.learningGoals.map((goal) => `- ${goal}`).join("\n")}${memory}

以下是你可以引用的全部证据（这是上限，不要引用别的文件）：
${evidence}${symbols}

请按规则写这一节的讲解。`;
}

export function qaUserPrompt(input: {
  question: string;
  projectName: string;
  history: string[];
  memoryBlock?: string;
}): string {
  const history = input.history.length
    ? `\n\n之前的问答（供参考，不要重复）：\n${input.history.join("\n")}`
    : "";
  const memory = input.memoryBlock ? `\n\n${input.memoryBlock}` : "";
  return `项目：${input.projectName}
用户的问题：${input.question}${memory}${history}`;
}
