/**
 * Deterministic outline for document corpora.
 *
 * A book, a notes folder or an exported manual has no package.json, no entrypoints and no
 * symbols — the code-shaped outline rules find nothing and produced zero learning units,
 * which made every pure-document project unteachable. This module derives the outline
 * from what documents do have: files, headings and their reading order. Still rules, no
 * model: every unit is backed by a real heading range that can be re-read and verified.
 */
import type { GalaEvidenceRef } from "@mote/contracts";
import type { ScannedFile } from "../ingest/scanner.js";
import type { ParsedFile } from "../parse/registry.js";
import { htmlToText } from "../parse/html.js";
import { makeEvidence } from "../knowledge/evidence.js";
import type { OutlineUnitDraft } from "./outline.js";

/** Chapters keep the outline readable; the rest is reachable through search. */
export const MAX_DOC_CHAPTERS = 18;
export const MAX_DOC_UNITS = MAX_DOC_CHAPTERS + 2;

type Candidate = {
  key: string;
  relPath: string;
  title: string;
  level: number;
  startLine: number;
  endLine: number;
  bodyChars: number;
  order: number;
};

const MARKUP_NOISE = /^[\s>#*|`_\-=~+]+/;

/** A short, truthful preview of a section body; never model-generated. */
function previewOf(file: ScannedFile, startLine: number, endLine: number): string {
  if (!file.text) return "";
  const lines = file.text.split(/\r?\n/);
  const body = lines.slice(startLine, Math.min(endLine, startLine + 24)).join("\n");
  const plain = file.language === "html" ? htmlToText(body) : body;
  for (const raw of plain.split(/\r?\n/)) {
    const line = raw.replace(MARKUP_NOISE, "").trim();
    if (line.length >= 4) return line.length > 180 ? `${line.slice(0, 179)}…` : line;
  }
  return "";
}

function naturalCompare(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
}

function documentFiles(files: ScannedFile[]): ScannedFile[] {
  return files
    .filter((file) => file.role === "doc" && file.text !== null && file.lines > 0)
    .sort((left, right) => naturalCompare(left.relPath, right.relPath));
}

/**
 * Chapter-level candidates: the shallowest headings of each file. A file with no heading
 * at all (plain Markdown without `#`, or a flat `.txt`) becomes a single whole-file unit
 * so it still enters the outline and can be taught.
 */
function candidatesOf(file: ScannedFile, parsed: ParsedFile): Array<Omit<Candidate, "key" | "order">> {
  const sections = parsed.sections.filter((section) => section.title.trim().length > 0);
  if (!sections.length)
    return [
      {
        relPath: file.relPath,
        title:
          file.relPath
            .split("/")
            .pop()
            ?.replace(/\.[^.]+$/, "") ?? file.relPath,
        level: 1,
        startLine: 1,
        endLine: file.lines,
        bodyChars: file.text?.length ?? 0,
      },
    ];
  const minLevel = Math.min(...sections.map((section) => section.level));
  return sections
    .filter((section) => section.level === minLevel)
    .map((section) => ({
      relPath: file.relPath,
      title: section.title,
      level: section.level,
      startLine: section.startLine,
      endLine: section.endLine,
      bodyChars: section.bodyChars,
    }));
}

export type DocumentOutlineInput = {
  projectName: string;
  files: ScannedFile[];
  parsed: Map<string, ParsedFile>;
};

export function isDocumentCorpus(input: {
  files: ScannedFile[];
  parsed: Map<string, ParsedFile>;
  hasPackageFacts: boolean;
  entrypointCount: number;
}): boolean {
  const codeSymbols = [...input.parsed.values()].reduce((total, file) => total + file.symbols.length, 0);
  if (codeSymbols > 0 || input.hasPackageFacts || input.entrypointCount > 0) return false;
  return documentFiles(input.files).length > 0;
}

export function buildDocumentOutline(input: DocumentOutlineInput): OutlineUnitDraft[] {
  const files = documentFiles(input.files);
  if (!files.length) return [];

  const byPath = new Map(files.map((file) => [file.relPath, file]));
  const candidates: Array<Omit<Candidate, "key" | "order">> = [];
  for (const file of files) {
    const parsed = input.parsed.get(file.relPath);
    if (!parsed) continue;
    candidates.push(...candidatesOf(file, parsed));
  }
  if (!candidates.length) return [];

  const evidenceFor = (candidate: Omit<Candidate, "key" | "order">, kind: "doc_section" | "file") => {
    const file = byPath.get(candidate.relPath);
    if (!file) return null;
    const excerpt = previewOf(file, candidate.startLine, candidate.startLine + 8);
    return makeEvidence(
      { relPath: file.relPath, sha256: file.sha256, lines: file.lines },
      kind,
      candidate.startLine,
      candidate.endLine,
      excerpt || undefined,
    );
  };

  const usedTitles = new Set<string>();
  const uniqueTitle = (title: string, relPath: string): string => {
    const trimmed = title.trim().slice(0, 80) || relPath;
    if (!usedTitles.has(trimmed)) {
      usedTitles.add(trimmed);
      return trimmed;
    }
    const withPath = `${trimmed}（${relPath}）`.slice(0, 100);
    usedTitles.add(withPath);
    return withPath;
  };

  const chapters: OutlineUnitDraft[] = [];
  const selected = candidates.slice(0, MAX_DOC_CHAPTERS);
  for (const [index, candidate] of selected.entries()) {
    const evidence = evidenceFor(candidate, "doc_section");
    if (!evidence) continue;
    const title = uniqueTitle(candidate.title, candidate.relPath);
    const preview = previewOf(byPath.get(candidate.relPath)!, candidate.startLine, candidate.endLine);
    chapters.push({
      key: `chapter:${candidate.relPath}:${candidate.startLine}`,
      kind: "chapter",
      title,
      summary: `${candidate.relPath}:${candidate.startLine}-${candidate.endLine}${
        preview ? ` — ${preview}` : ""
      }`.slice(0, 400),
      learningGoals: ["能用自己的话复述本节要点", "知道本节在整份资料中的位置与前后关系"],
      evidenceRefs: [evidence],
      dependsOn:
        index === 0
          ? ["structure"]
          : [`chapter:${selected[index - 1]!.relPath}:${selected[index - 1]!.startLine}`],
    });
  }

  const totalSections = files.reduce(
    (total, file) => total + (input.parsed.get(file.relPath)?.sections.length ?? 0),
    0,
  );
  const byLanguage = new Map<string, number>();
  for (const file of files) byLanguage.set(file.language, (byLanguage.get(file.language) ?? 0) + 1);
  const formats = [...byLanguage.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([language, count]) => `${language} ${count}`)
    .join("、");

  // Orientation always exists for a document corpus: it is the unit that answers "what is
  // this material about", and it must not depend on a README that a book folder lacks.
  const orientationRefs: GalaEvidenceRef[] = [];
  for (const candidate of selected.slice(0, 2)) {
    const evidence = evidenceFor(candidate, "doc_section");
    if (evidence) orientationRefs.push(evidence);
  }
  const firstTitles = selected
    .slice(0, 4)
    .map((candidate) => candidate.title)
    .join("、");

  const structureRefs: GalaEvidenceRef[] = [];
  const seenPaths = new Set<string>();
  for (const candidate of selected) {
    if (seenPaths.has(candidate.relPath)) continue;
    const evidence = evidenceFor(candidate, "doc_section");
    if (evidence) structureRefs.push(evidence);
    seenPaths.add(candidate.relPath);
    if (structureRefs.length >= 3) break;
  }

  const drafts: OutlineUnitDraft[] = [
    {
      key: "orientation",
      kind: "orientation",
      title: `${input.projectName} 讲什么`,
      summary: `这份资料包含 ${files.length} 个文档、${totalSections} 个章节（${formats}）${
        firstTitles ? `，开头是：${firstTitles}` : ""
      }。`.slice(0, 400),
      learningGoals: ["说清这份资料的主题、范围与目标读者", "分清原文事实与讲解者的补充说明"],
      evidenceRefs: orientationRefs,
      dependsOn: [],
    },
    {
      key: "structure",
      kind: "structure",
      title: "资料清单与阅读路径",
      summary: `${files.length} 个文档按路径排序，共 ${totalSections} 个章节；讲解按章节顺序展开，可随时检索任意位置。`,
      learningGoals: ["知道资料由哪些文件组成", "能按章节顺序建立整体框架"],
      evidenceRefs: structureRefs,
      dependsOn: ["orientation"],
    },
    ...chapters,
  ];

  // A unit without provable evidence is not taught; orientation/structure are omitted
  // rather than shipped empty.
  return drafts.filter((draft) => draft.evidenceRefs.length > 0);
}
