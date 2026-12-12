/**
 * Evidence: the only citation unit in the learning module.
 *
 * An EvidenceRef is `path + line range + sha256 of the file that was read`. Reading
 * evidence back re-reads the file and compares the hash, so a citation to a file that
 * changed afterwards is reported as stale instead of silently pointing at new text.
 *
 * For container documents (DOCX/EPUB/PDF) the hash always covers the ORIGINAL bytes,
 * while the line numbers address the extracted text stored at import time. That split is
 * deliberate: the hash proves "this is the same file", the snapshot proves "this is the
 * text that was indexed", and the locator (page/chapter) tells the reader where it sits.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { GalaEvidenceRef } from "@mote/contracts";
import { sha256, splitLines } from "../ingest/fingerprint.js";
import { evidenceStale, invalidInput, notFound } from "../errors.js";

export type EvidenceSource = { relPath: string; sha256: string; lines: number };

/** Extracted text plus the page/chapter map it came with. */
export type EvidenceSourceText = {
  text: string;
  extractor?: string;
  pages?: Array<{ startLine: number; endLine: number; label: string }>;
  /**
   * True when the material has no file on disk at all (a Mote library snapshot
   * materialized into gala_texts). The provided text is the content of record and
   * hashing covers it as UTF-8; disk is never touched, so a virtual corpus cannot
   * accidentally read inside an unrelated directory.
   */
  virtual?: boolean;
};

export const EXCERPT_MAX = 400;

export function clampLine(line: number, max: number): number {
  if (!Number.isFinite(line)) return 1;
  return Math.min(Math.max(1, Math.trunc(line)), Math.max(1, max));
}

export function makeEvidence(
  source: EvidenceSource,
  kind: "file" | "symbol" | "doc_section",
  startLine: number,
  endLine: number,
  excerpt?: string,
): GalaEvidenceRef {
  const start = clampLine(startLine, source.lines);
  const end = clampLine(Math.max(start, endLine), source.lines);
  const ref: GalaEvidenceRef = {
    kind,
    path: source.relPath,
    startLine: start,
    endLine: end,
    sha256: source.sha256,
  };
  if (excerpt) ref.excerpt = excerpt.length > EXCERPT_MAX ? `${excerpt.slice(0, EXCERPT_MAX - 1)}…` : excerpt;
  return ref;
}

/** Resolve a project-relative path, refusing any escape from the imported root. */
export function resolveInside(rootPath: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").trim();
  if (!normalized || normalized.split("/").includes(".."))
    throw invalidInput("The evidence path must stay inside the imported project.", relPath);
  const absolute = path.resolve(rootPath, normalized);
  const relative = path.relative(rootPath, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw invalidInput("The evidence path must stay inside the imported project.", relPath);
  return absolute;
}

/**
 * Human-readable position of a cited range inside the original container. The label comes
 * from the extractor (chapter title, page range); it is never invented here.
 */
export function locatorOf(
  pages: EvidenceSourceText["pages"],
  startLine: number,
  endLine: number,
): string | undefined {
  if (!pages?.length) return undefined;
  const overlapping = pages.filter(
    (page) => page.endLine >= startLine && page.startLine <= endLine && page.label.trim().length > 0,
  );
  if (!overlapping.length) return undefined;
  const labels = [...new Set(overlapping.map((page) => page.label))].slice(0, 3);
  return labels.join(" / ");
}

export type EvidenceRead = {
  path: string;
  startLine: number;
  endLine: number;
  sha256: string;
  expected: string;
  stale: boolean;
  fileLines: number;
  content: string;
  extractor?: string;
  locator?: string;
};

async function readSource(pathToFile: string, relPath: string, source?: EvidenceSourceText) {
  if (source?.virtual) {
    const buffer = Buffer.from(source.text, "utf8");
    return { buffer, actual: sha256(buffer), text: source.text };
  }
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(pathToFile);
  } catch {
    throw notFound(`Evidence file is missing: ${relPath}`);
  }
  // Hashing the bytes (not a re-decoded string) is what makes the check exact for binary
  // containers and unchanged for ordinary UTF-8 files.
  return { buffer, actual: sha256(buffer), text: source?.text ?? buffer.toString("utf8") };
}

export async function readEvidence(
  rootPath: string,
  relPath: string,
  startLine: number,
  endLine: number,
  expectedSha: string,
  source?: EvidenceSourceText,
): Promise<EvidenceRead> {
  // Virtual sources have no disk location; resolving would both fail and be meaningless.
  const absolute = source?.virtual ? null : resolveInside(rootPath, relPath);
  const { actual, text } = await readSource(absolute ?? "", relPath, source);
  const lines = splitLines(text);
  const start = clampLine(startLine, lines.length);
  const end = clampLine(Math.max(start, endLine), lines.length);
  const read: EvidenceRead = {
    path: relPath,
    startLine: start,
    endLine: end,
    sha256: actual,
    expected: expectedSha,
    stale: expectedSha !== actual,
    fileLines: lines.length,
    content: lines.slice(start - 1, end).join("\n"),
  };
  if (source?.extractor) read.extractor = source.extractor;
  const locator = locatorOf(source?.pages, start, end);
  if (locator) read.locator = locator;
  return read;
}

export type VerifyResult = { ok: true } | { ok: false; reason: "hash_changed" | "out_of_range" | "missing" };

export async function verifyEvidence(
  rootPath: string,
  ref: GalaEvidenceRef,
  source?: EvidenceSourceText,
): Promise<VerifyResult> {
  if (source?.virtual) {
    const text = source.text;
    if (sha256(Buffer.from(text, "utf8")) !== ref.sha256) return { ok: false, reason: "hash_changed" };
    const lines = splitLines(text).length;
    if (ref.startLine < 1 || ref.endLine > lines || ref.startLine > ref.endLine)
      return { ok: false, reason: "out_of_range" };
    return { ok: true };
  }
  const absolute = resolveInside(rootPath, ref.path);
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(absolute);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (sha256(buffer) !== ref.sha256) return { ok: false, reason: "hash_changed" };
  const lines = splitLines(source?.text ?? buffer.toString("utf8")).length;
  if (ref.startLine < 1 || ref.endLine > lines || ref.startLine > ref.endLine)
    return { ok: false, reason: "out_of_range" };
  return { ok: true };
}

/** Read one evidence range, returning null for anything stale or unreadable. */
export async function readEvidenceText(
  rootPath: string,
  ref: GalaEvidenceRef,
  source?: EvidenceSourceText,
): Promise<string | null> {
  try {
    const read = await readEvidence(rootPath, ref.path, ref.startLine, ref.endLine, ref.sha256, source);
    return read.stale ? null : read.content;
  } catch {
    return null;
  }
}

export async function requireFreshEvidence(
  rootPath: string,
  ref: GalaEvidenceRef,
  source?: EvidenceSourceText,
): Promise<EvidenceRead> {
  const read = await readEvidence(rootPath, ref.path, ref.startLine, ref.endLine, ref.sha256, source);
  if (read.stale) throw evidenceStale(`Source changed since indexing: ${ref.path}`);
  return read;
}
