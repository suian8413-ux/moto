/**
 * Deterministic scripted "model" used only when GALAGAME_FAKE_MODEL is set.
 *
 * Purpose: prove the teaching pipeline (evidence assembly → citation parsing →
 * hash-checked verification → persistence → retry/degrade) on a machine without model
 * credentials. It is not a teaching model: every artifact is labelled, and the API
 * status endpoint reports `verification-fake` as the provider so no report can mistake
 * it for real model output.
 */
import type { GalaEvidenceRef } from "@mote/contracts";
import { fakeModelMode, FAKE_MODEL } from "../llm.js";

export function isFake(): boolean {
  return fakeModelMode() !== null;
}

export function fakeModelInfo(): { provider: string; id: string } {
  return { provider: FAKE_MODEL.provider, id: FAKE_MODEL.id };
}

export const FAKE_NOTICE =
  "> [验证模式] 本段由确定性假模型生成，只用于验证「证据 → 引用 → 回查」管线，不代表真实模型的教学质量。";

export function fakeLessonBody(
  input: {
    title: string;
    summary: string;
    learningGoals: string[];
    evidence: Array<{ path: string; startLine: number; endLine: number }>;
  },
  variant?: "valid" | "invalid",
): string {
  const mode = variant ?? fakeModelMode();
  const cited = input.evidence.slice(0, 3);
  const lines: string[] = [FAKE_NOTICE, "", `## ${input.title}`, ""];
  lines.push(`这个单元要讲清的是：${input.summary}`);
  lines.push("");
  if (input.learningGoals.length) {
    lines.push("学完之后应该能做到：");
    for (const goal of input.learningGoals) lines.push(`- ${goal}`);
    lines.push("");
  }
  lines.push("### 依据");
  for (const ref of cited) {
    lines.push(`- 相关实现与说明见 [${ref.path}:${ref.startLine}-${ref.endLine}]。`);
  }
  if (mode === "invalid") {
    // Deliberately unverifiable: proves the verifier rejects and the lesson degrades.
    lines.push("");
    lines.push("- 这里故意引用一个不存在的范围 [docs/does-not-exist.md:900-950]，用于验证校验器会拒绝。");
  }
  lines.push("");
  lines.push("### 边界");
  lines.push("上述引用只证明对应原文存在，不证明原文没有提到的能力或结论。");
  return lines.join("\n");
}

export function fakeAnswerBody(
  input: {
    question: string;
    hits: Array<{ path: string; startLine: number; endLine: number; excerpt: string }>;
  },
  variant?: "valid" | "invalid",
): { text: string; citations: Array<{ path: string; startLine: number; endLine: number }> } {
  const mode = variant ?? fakeModelMode();
  const lines: string[] = [FAKE_NOTICE, ""];
  if (!input.hits.length) {
    lines.push(
      `在这个项目的索引里没有找到与「${input.question}」相关的内容（检索 0 命中）。我不会凭空给出文件或行号。`,
    );
    return { text: lines.join("\n"), citations: [] };
  }
  const top = input.hits[0]!;
  lines.push(`关于「${input.question}」，最相关的实现在 [${top.path}:${top.startLine}-${top.endLine}]。`);
  lines.push("");
  lines.push("```");
  lines.push(top.excerpt.split("\n").slice(0, 6).join("\n"));
  lines.push("```");
  if (mode === "invalid") {
    lines.push("");
    lines.push("补充一个故意无效的引用 [docs/does-not-exist.md:1-2] 用于验证校验器。");
  }
  return {
    text: lines.join("\n"),
    citations: [{ path: top.path, startLine: top.startLine, endLine: top.endLine }],
  };
}

export function evidenceRange(ref: GalaEvidenceRef): { path: string; startLine: number; endLine: number } {
  return { path: ref.path, startLine: ref.startLine, endLine: ref.endLine };
}
