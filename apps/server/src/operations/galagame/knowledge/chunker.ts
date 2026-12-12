/**
 * Chunking: what retrieval actually searches. Symbols and document sections are the
 * natural units; files with neither fall back to their head so they are still findable.
 */
import type { ScannedFile } from "../ingest/scanner.js";
import type { ParsedFile } from "../parse/registry.js";
import { htmlToText } from "../parse/html.js";
import { tokenize } from "./tokens.js";

export type ChunkKind = "symbol" | "doc_section" | "file_head";

export type ChunkDraft = {
  kind: ChunkKind;
  relPath: string;
  startLine: number;
  endLine: number;
  text: string;
  tokens: string[];
  /** Symbol name when kind is "symbol", so the hit can say which symbol matched. */
  symbolName: string | null;
  symbolKind: string | null;
};

const TEXT_MAX = 1200;
const HEAD_LINES = 40;
// A whole book chapter can be 2,000 lines. One chunk per section would index only its
// first 1,200 characters, so long sections are split into consecutive windows that cover
// the entire range while every window still points at real lines.
export const SECTION_WINDOW_LINES = 80;
export const MAX_CHUNKS = 24_000;

export function truncateChunkText(lines: string[], startLine: number, endLine: number): string {
  const slice = lines.slice(startLine - 1, endLine).join("\n");
  if (slice.length <= TEXT_MAX) return slice;
  const head = Math.floor(TEXT_MAX * 0.6);
  const tail = TEXT_MAX - head - 5;
  return `${slice.slice(0, head)}\n…\n${slice.slice(-tail)}`;
}

/** Consecutive [start,end] windows that together cover the section exactly. */
export function sectionWindows(startLine: number, endLine: number, size = SECTION_WINDOW_LINES) {
  const windows: Array<[number, number]> = [];
  const start = Math.max(1, startLine);
  const end = Math.max(start, endLine);
  for (let windowStart = start; windowStart <= end; windowStart += size) {
    windows.push([windowStart, Math.min(end, windowStart + size - 1)]);
  }
  return windows;
}

/** Tokens for a chunk: HTML tag soup would index `div`/`span` instead of the prose. */
function tokenSourceOf(file: ScannedFile, text: string): string {
  return file.language === "html" ? htmlToText(text) : text;
}

export function buildChunks(files: ScannedFile[], parsed: Map<string, ParsedFile>): ChunkDraft[] {
  const chunks: ChunkDraft[] = [];
  for (const file of files) {
    if (chunks.length >= MAX_CHUNKS) break;
    const fileParsed = parsed.get(file.relPath);
    if (!file.text || !fileParsed) continue;
    if (file.role === "vendor" || file.role === "asset") continue;
    const lines = file.text.split(/\r?\n/);

    for (const symbol of fileParsed.symbols) {
      if (chunks.length >= MAX_CHUNKS) break;
      const text = truncateChunkText(lines, symbol.startLine, symbol.endLine);
      chunks.push({
        kind: "symbol",
        relPath: file.relPath,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
        text,
        tokens: tokenize(`${symbol.name} ${symbol.signature} ${symbol.docSummary ?? ""} ${text}`),
        symbolName: symbol.name,
        symbolKind: symbol.kind,
      });
    }

    for (const section of fileParsed.sections) {
      if (chunks.length >= MAX_CHUNKS) break;
      for (const [windowStart, windowEnd] of sectionWindows(section.startLine, section.endLine)) {
        if (chunks.length >= MAX_CHUNKS) break;
        const text = truncateChunkText(lines, windowStart, windowEnd);
        chunks.push({
          kind: "doc_section",
          relPath: file.relPath,
          startLine: windowStart,
          endLine: windowEnd,
          text,
          tokens: tokenize(`${section.title} ${tokenSourceOf(file, text)}`),
          symbolName: section.title,
          symbolKind: null,
        });
      }
    }

    if (fileParsed.symbols.length === 0 && fileParsed.sections.length === 0) {
      const endLine = Math.min(file.lines, HEAD_LINES);
      if (endLine < 1) continue;
      const text = truncateChunkText(lines, 1, endLine);
      chunks.push({
        kind: "file_head",
        relPath: file.relPath,
        startLine: 1,
        endLine,
        text,
        tokens: tokenize(`${file.relPath} ${tokenSourceOf(file, text)}`),
        symbolName: null,
        symbolKind: null,
      });
    }
  }
  return chunks;
}
