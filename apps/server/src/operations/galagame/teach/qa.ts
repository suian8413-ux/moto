/**
 * Continuous questioning: a retrieval-augmented teaching agent over the indexed
 * project, using the same Pi Agent loop Mote already runs for Explorer.
 *
 * The answer's citations are verified exactly like a lesson's; an answer that cites
 * something unverifiable keeps the verifier's reason visible instead of being hidden.
 */
import { z } from "zod";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  galaSearchToolSchema,
  galaSliceToolSchema,
  galaSymbolToolSchema,
  type GalaCitation,
  type GalaMessage,
  type GalaProject,
} from "@mote/contracts";
import { findFile, searchChunks } from "../knowledge/search.js";
import { chooseStrategy } from "../tutor/engine.js";
import { readEvidence } from "../knowledge/evidence.js";
import { ask, llmStatus, type AskResult } from "../llm.js";
import { llmUnavailable, notFound, projectNotReady } from "../errors.js";
import { QA_SYSTEM_PROMPT, qaUserPrompt } from "./prompts.js";
import { parseCitations, verifyCitations } from "./citations.js";
import { fakeAnswerBody, fakeModelInfo, isFake } from "./fake-model.js";
import {
  appendMessage,
  extractedTextFor,
  findSymbolSignatures,
  getConversation,
  messageHistory,
} from "../store.js";
// Unified memory (DESIGN.md §14): the learner's durable context joins the prompt as
// background; retrieval tools and citation verification stay untouched. Injection is
// fault-tolerant — a memory outage degrades to no background, never a failed answer.
import {
  extractLearningInsights,
  learningProgressView,
  recordLearningQuestion,
  teachingMemory,
} from "../../memory.js";

const MAX_TOOL_CALLS = 6;

function tool<T extends z.ZodType>(
  name: string,
  description: string,
  schema: T,
  execute: (input: z.infer<T>) => Promise<unknown>,
): AgentTool {
  return {
    name,
    label: name,
    description,
    parameters: z.toJSONSchema(schema),
    execute: async (_id, raw) => {
      const parsed = schema.parse(raw);
      const payload = await execute(parsed);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  };
}

function buildTools(project: GalaProject): AgentTool[] {
  return [
    tool(
      "search_code",
      "Search the indexed project for code or documentation text. Returns path and exact line ranges you may cite.",
      galaSearchToolSchema,
      async (input) => {
        const result = await searchChunks(project.id, input.query, input.limit ?? 6, project.stats.chunks);
        return {
          query: input.query,
          totalCandidates: result.totalCandidates,
          hits: result.hits.map((hit) => ({
            path: hit.path,
            startLine: hit.startLine,
            endLine: hit.endLine,
            kind: hit.kind,
            matched: hit.matched,
            excerpt: hit.excerpt.slice(0, 320),
          })),
        };
      },
    ),
    tool(
      "get_symbol",
      "Find symbol definitions (function/class/interface/type/method) by name fragment.",
      galaSymbolToolSchema,
      async (input) => ({
        name: input.name,
        symbols: (await findSymbolSignatures(project.id, input.name, input.limit ?? 6)).map((symbol) => ({
          path: symbol.path,
          name: symbol.name,
          kind: symbol.kind,
          signature: symbol.signature,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
        })),
      }),
    ),
    tool(
      "get_file_slice",
      "Read an exact line range of an indexed file. Use it to verify before you cite.",
      galaSliceToolSchema,
      async (input) => {
        const file = await findFile(project.id, input.path);
        if (!file) return { error: `File is not indexed: ${input.path}` };
        const start = input.startLine ?? 1;
        const end = input.endLine ?? Math.min(file.lines, start + 80);
        const extracted = await extractedTextFor(project.id, file.relPath);
        const read = await readEvidence(
          project.rootPath,
          file.relPath,
          start,
          end,
          file.sha256,
          extracted ?? undefined,
        );
        return {
          path: read.path,
          startLine: read.startLine,
          endLine: read.endLine,
          stale: read.stale,
          fileLines: read.fileLines,
          ...(read.extractor ? { extractor: read.extractor } : {}),
          ...(read.locator ? { locator: read.locator } : {}),
          content: read.content.slice(0, 4000),
        };
      },
    ),
  ];
}

export type QaOutcome = {
  userMessage: GalaMessage;
  assistantMessage: GalaMessage;
  citations: GalaCitation[];
  /** How many memory rows actually joined the prompt as background (transparency). */
  memoryUsed: number;
  /** The rows themselves (layer/origin/content), for per-turn provenance UI. */
  memoryItems: Array<{ layer: string; origin: string; content: string }>;
};

export async function askQuestion(
  project: GalaProject,
  conversationId: string,
  question: string,
): Promise<QaOutcome> {
  const conversation = await getConversation(project.id, conversationId);
  if (!conversation) throw notFound("Conversation not found for this project.");
  if (project.status !== "ready")
    throw projectNotReady(
      `This project is currently ${project.status}; questions resume when its index is ready.`,
    );
  const status = await llmStatus();
  if (!status.available)
    throw llmUnavailable(
      "No model is configured, so questions are unavailable. The outline, search and evidence browsing still work.",
      status.reason,
    );

  const history = await messageHistory(conversationId, 8);
  // The learner's memory: this project's learning records + global + this session,
  // rendered as clearly-labelled background (never citable evidence).
  const memory = await teachingMemory(project.id, conversationId, question);
  const memoryBlock = memory.block;
  // The tutor engine picks the teaching strategy from the learner's evidence.
  const progress = await learningProgressView(project.id).catch(() => null);
  const unitProgress = conversation.unitId
    ? (progress?.units.find((entry) => entry.unitId === conversation.unitId) ?? null)
    : null;
  const strategyDirective = unitProgress
    ? chooseStrategy(unitProgress.understanding, progress?.knowledgeKind ?? "mixed").directive
    : null;
  const userMessage = await appendMessage(conversationId, {
    role: "user",
    text: question,
    citations: [],
    toolCalls: [],
  });

  let answer: AskResult;
  if (isFake()) {
    // Scripted verification path: run the real retrieval tool, then answer with its hit.
    const found = await searchChunks(project.id, question, 5, project.stats.chunks);
    const scripted = fakeAnswerBody({
      question,
      hits: found.hits.map((hit) => ({
        path: hit.path,
        startLine: hit.startLine,
        endLine: hit.endLine,
        excerpt: hit.excerpt,
      })),
    });
    answer = {
      text: scripted.text,
      model: fakeModelInfo(),
      toolCalls: [
        {
          name: "search_code",
          input: JSON.stringify({ query: question }),
          resultSummary: `${found.hits.length} hits / ${found.totalCandidates} candidates`,
        },
      ],
    };
  } else {
    answer = await ask({
      system: QA_SYSTEM_PROMPT,
      user: qaUserPrompt({
        question,
        projectName: project.name,
        history: history
          .slice(-6)
          .map((message) => `${message.role === "user" ? "用户" : "老师"}：${message.text.slice(0, 300)}`),
        ...(memoryBlock ? { memoryBlock } : {}),
        ...(strategyDirective ? { strategyDirective } : {}),
      }),
      tools: buildTools(project),
      maxToolCalls: MAX_TOOL_CALLS,
    });
  }

  const citations = await verifyCitations(project.id, project.rootPath, parseCitations(answer.text));
  const invalid = citations.filter((citation) => !citation.valid);
  const notice = invalid.length
    ? `\n\n> 注意：以下引用未通过原文校验，不作为事实依据：${invalid
        .map((citation) => `${citation.path}:${citation.startLine}-${citation.endLine}（${citation.reason}）`)
        .join("、")}`
    : citations.length
      ? `\n\n> 引用已逐条回查原文（${citations.length}/${citations.length} 通过）。`
      : "";

  const assistantMessage = await appendMessage(conversationId, {
    role: "assistant",
    text: `${answer.text.trim()}${notice}`,
    citations,
    toolCalls: answer.toolCalls,
  });

  // Memory extraction runs after the answer is durable and can never break teaching:
  // the verbatim question is deterministic; AI insight extraction only runs with a
  // configured model and degrades to an honest skip otherwise.
  await recordLearningQuestion(project.id, conversation.unitId, question).catch(() => undefined);
  if (!isFake() && (await llmStatus()).available) {
    await extractLearningInsights(
      project.id,
      conversation.unitId,
      [
        { role: "user", text: question },
        { role: "assistant", text: answer.text },
      ],
      { ask: (input) => ask(input) },
    ).catch(() => undefined);
  }

  return {
    userMessage,
    assistantMessage,
    citations,
    memoryUsed: memory.items.length,
    memoryItems: memory.items,
  };
}
