/**
 * Lesson generation: pick the unit, gather verified evidence, ask the model, then
 * verify every citation by re-reading the source. A lesson whose citations cannot be
 * proven is not presented as teaching; it degrades to a verified evidence list that
 * says exactly what happened.
 */
import type { GalaCitation, GalaLesson, GalaProject, GalaUnit } from "@mote/contracts";
import { readEvidence, readEvidenceText } from "../knowledge/evidence.js";
import { ask, fakeModelMode, llmStatus, type AskResult } from "../llm.js";
import { llmUnavailable, projectNotReady } from "../errors.js";
import { LESSON_SYSTEM_PROMPT, lessonUserPrompt } from "./prompts.js";
import { citationKey, invalidSummary, parseCitations, verifyCitations } from "./citations.js";
import { fakeLessonBody, fakeModelInfo, isFake } from "./fake-model.js";
import { getLesson, getUnit, saveLesson, symbolsInFiles, extractedTextsFor } from "../store.js";
// Unified memory (DESIGN.md §14): the learner's progress shapes the starting point,
// never the citable evidence. Injection is fault-tolerant like the QA side.
import { learningProgressView, teachingMemory } from "../../memory.js";
import { chooseStrategy } from "../tutor/engine.js";

const CONTEXT_CHAR_BUDGET = 12_000;
const BLOCK_CHAR_BUDGET = 1_800;

/** The same facts the real prompt receives, in the shape the scripted model needs. */
function lessonInput(unit: GalaUnit, blocks: Array<{ path: string; startLine: number; endLine: number }>) {
  return {
    title: unit.title,
    summary: unit.summary,
    learningGoals: unit.learningGoals,
    evidence: blocks.map((block) => ({
      path: block.path,
      startLine: block.startLine,
      endLine: block.endLine,
    })),
  };
}

async function symbolHintsFor(projectId: string, relPaths: string[]): Promise<string[]> {
  const seen = new Set<string>();
  const hints: string[] = [];
  const symbols = await symbolsInFiles(projectId, [...new Set(relPaths)].slice(0, 6));
  for (const symbol of symbols) {
    const line = `${symbol.signature} — ${symbol.path}:${symbol.startLine}-${symbol.endLine}`;
    if (seen.has(line)) continue;
    seen.add(line);
    hints.push(line.slice(0, 240));
    if (hints.length >= 12) break;
  }
  return hints;
}

export type LessonOutcome = {
  lesson: GalaLesson;
  cached: boolean;
  /** How many memory rows actually joined the prompt as background (transparency). */
  memoryUsed: number;
};

async function gatherEvidence(project: GalaProject, unit: GalaUnit) {
  const refs = unit.evidenceRefs.slice(0, 8);
  const extracted = await extractedTextsFor(
    project.id,
    refs.map((ref) => ref.path),
  );
  const blocks: Array<{ path: string; startLine: number; endLine: number; content: string }> = [];
  let remaining = CONTEXT_CHAR_BUDGET;
  for (const ref of refs) {
    if (remaining <= 0) break;
    const content = await readEvidenceText(project.rootPath, ref, extracted.get(ref.path));
    if (content === null) continue;
    const capped = content.slice(0, Math.min(BLOCK_CHAR_BUDGET, remaining));
    blocks.push({ path: ref.path, startLine: ref.startLine, endLine: ref.endLine, content: capped });
    remaining -= capped.length;
  }
  return blocks;
}

/** Evidence-only fallback body. Every line here is a fact the verifier confirmed. */
async function degradedBody(
  project: GalaProject,
  unit: GalaUnit,
  citations: GalaCitation[],
  reason: string,
): Promise<string> {
  const parts: string[] = [];
  parts.push(
    `> 本节讲解未通过自动引用校验（${reason}），因此不提供模型生成的教学正文，只给出可核验的证据清单。`,
  );
  if (citations.length) parts.push(`> 无效引用：${invalidSummary(citations)}`);
  parts.push("");
  parts.push("## 单元定义");
  parts.push("");
  parts.push(`- 标题：${unit.title}`);
  parts.push(`- 摘要：${unit.summary}`);
  if (unit.learningGoals.length) parts.push(`- 学习目标：${unit.learningGoals.join("；")}`);

  const invalidKeys = new Set(
    citations.filter((citation) => !citation.valid).map((citation) => citationKey(citation)),
  );
  const preferred = unit.evidenceRefs.filter(
    (ref) => !invalidKeys.has(`${ref.path}:${ref.startLine}-${ref.endLine}`),
  );
  const candidates = preferred.length ? preferred : unit.evidenceRefs;
  const extracted = await extractedTextsFor(
    project.id,
    candidates.map((ref) => ref.path),
  );
  const blocks: string[] = [];
  for (const ref of candidates.slice(0, 6)) {
    const read = await readEvidence(
      project.rootPath,
      ref.path,
      ref.startLine,
      ref.endLine,
      ref.sha256,
      extracted.get(ref.path),
    ).catch(() => null);
    if (!read || read.stale) continue;
    blocks.push(`### [${ref.path}:${ref.startLine}-${ref.endLine}]`);
    blocks.push("");
    blocks.push("```");
    blocks.push(read.content.slice(0, 900));
    blocks.push("```");
    blocks.push("");
  }
  parts.push("");
  parts.push("## 可核验的原文证据");
  parts.push("");
  parts.push(blocks.join("\n"));
  return parts.join("\n");
}

export async function generateLesson(
  project: GalaProject,
  unitId: string,
  options: { regenerate?: boolean } = {},
): Promise<LessonOutcome> {
  // Teaching against a half-rebuilt index would cite line numbers that may already have
  // moved. Refuse explicitly (409) instead of letting the model read an inconsistent tree.
  if (project.status !== "ready")
    throw projectNotReady(
      `This project is currently ${project.status}; teaching resumes when its index is ready.`,
    );
  const unit = await getUnit(project.id, unitId);
  if (!unit) throw llmUnavailable("The selected learning unit does not exist in this project.");
  if (!options.regenerate) {
    const existing = await getLesson(unitId);
    if (existing) return { lesson: existing, cached: true, memoryUsed: 0 };
  }
  const status = await llmStatus();
  if (!status.available)
    throw llmUnavailable(
      "No model is configured, so teaching is unavailable. The outline, search and evidence browsing still work.",
      status.reason,
    );

  const blocks = await gatherEvidence(project, unit);
  if (!blocks.length)
    throw llmUnavailable("This unit has no readable evidence, so there is nothing to teach from it.");

  const hints = await symbolHintsFor(
    project.id,
    blocks.map((block) => block.path),
  );
  const memoryBlock = (await teachingMemory(project.id, undefined, `${unit.title} ${unit.summary}`)).block;
  // Strategy directive from the tutor engine for this unit and learner.
  const progress = await learningProgressView(project.id).catch(() => null);
  const unitProgress = progress?.units.find((entry) => entry.unitId === unit.id) ?? null;
  const strategyDirective = unitProgress
    ? chooseStrategy(unitProgress.understanding, progress?.knowledgeKind ?? "mixed").directive
    : null;
  const userPrompt = lessonUserPrompt({
    projectName: project.name,
    title: unit.title,
    kind: unit.kind,
    summary: unit.summary,
    learningGoals: unit.learningGoals,
    evidenceBlocks: blocks,
    symbolHints: hints,
    ...(memoryBlock ? { memoryBlock } : {}),
    ...(strategyDirective ? { strategyDirective } : {}),
  });

  // Fake-model variants: "invalid" fails both attempts (degradation path), "repair"
  // fails the first and succeeds on repair (recovery path).
  const fakeMode = isFake() ? fakeModelMode() : null;
  const firstVariant = fakeMode === "invalid" || fakeMode === "repair" ? "invalid" : "valid";
  const repairVariant = fakeMode === "repair" ? "valid" : "invalid";

  let attempt: AskResult = isFake()
    ? { text: fakeLessonBody(lessonInput(unit, blocks), firstVariant), model: fakeModelInfo(), toolCalls: [] }
    : await ask({ system: LESSON_SYSTEM_PROMPT, user: userPrompt, maxToolCalls: 0 });
  let citations = await verifyCitations(project.id, project.rootPath, parseCitations(attempt.text));

  if (citations.some((citation) => !citation.valid)) {
    // One repair attempt, then degrade. The repair prompt names the exact bad ranges.
    const repair: AskResult = isFake()
      ? {
          text: fakeLessonBody(lessonInput(unit, blocks), repairVariant),
          model: fakeModelInfo(),
          toolCalls: [],
        }
      : await ask({
          system: LESSON_SYSTEM_PROMPT,
          user: `${userPrompt}\n\n上一次回答里这些引用无法校验：${invalidSummary(citations)}。请重写本节，只用上面证据里真实存在的文件与行号，行号必须落在给出的范围内。`,
          maxToolCalls: 0,
        });
    const repaired = await verifyCitations(project.id, project.rootPath, parseCitations(repair.text));
    if (repaired.length && repaired.every((citation) => citation.valid)) {
      attempt = repair;
      citations = repaired;
    } else {
      const body = await degradedBody(project, unit, repaired, "模型引用与原文不一致");
      return {
        lesson: await saveLesson({
          projectId: project.id,
          unitId: unit.id,
          body,
          citations: repaired,
          model: attempt.model,
          degradedFrom: "citation_invalid",
        }),
        cached: false,
        memoryUsed: memoryBlock ? memoryBlock.split("\n").length - 1 : 0,
      };
    }
  }

  if (!citations.length) {
    const body = await degradedBody(project, unit, [], "模型没有给出任何可校验的引用");
    return {
      lesson: await saveLesson({
        projectId: project.id,
        unitId: unit.id,
        body,
        citations: [],
        model: attempt.model,
        degradedFrom: "citation_invalid",
      }),
      cached: false,
      memoryUsed: memoryBlock ? memoryBlock.split("\n").length - 1 : 0,
    };
  }

  const body = `${attempt.text.trim()}\n\n---\n\n> 引用已逐条回查原文（${citations.filter((citation) => citation.valid).length}/${citations.length} 通过）。引用只能证明该段原文存在，不证明文中未写的结论。`;
  const lesson = await saveLesson({
    projectId: project.id,
    unitId: unit.id,
    body,
    citations,
    model: attempt.model,
    degradedFrom: null,
  });
  return { lesson, cached: false, memoryUsed: memoryBlock ? memoryBlock.split("\n").length - 1 : 0 };
}
