/**
 * Markdown structure: ATX headings with exact line numbers, fenced code blocks
 * respected (a `#` inside a fence is a comment, not a heading). Deliberately a line
 * state machine instead of a Markdown AST dependency — the outline only needs
 * sections, and Mote's own web app already proves string scanning is enough.
 */
export type DocSection = {
  level: number;
  title: string;
  startLine: number;
  endLine: number;
  bodyChars: number;
};

export type MarkdownParseResult = {
  sections: DocSection[];
  codeBlocks: number;
  charCount: number;
};

const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const ATX = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/;

import { countLines } from "../ingest/fingerprint.js";

export function parseMarkdown(text: string): MarkdownParseResult {
  const lines = text.split(/\r?\n/);
  // A trailing newline yields one extra empty array element; the file's real line count
  // is the authority for the last section's endLine, otherwise it would point one line
  // past the end of the file.
  const totalLines = countLines(text);
  const sections: DocSection[] = [];
  let open: { level: number; title: string; startLine: number } | null = null;
  let fence: { marker: string; length: number } | null = null;
  let codeBlocks = 0;

  const close = (endLine: number) => {
    if (!open) return;
    const bodyStart = open.startLine + 1;
    const bodyChars = lines
      .slice(bodyStart - 1, Math.max(bodyStart - 1, endLine))
      .reduce((total, line) => total + line.length, 0);
    sections.push({ ...open, endLine: Math.max(open.startLine, Math.min(endLine, totalLines)), bodyChars });
    open = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    const fenceMatch = FENCE.exec(line);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1] &&
        fenceMatch[1].startsWith(fence.marker) &&
        fenceMatch[1].length >= fence.length
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = { marker: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      codeBlocks += 1;
      continue;
    }
    const atxMatch = ATX.exec(line);
    if (atxMatch) {
      close(lineNumber - 1);
      open = {
        level: atxMatch[1]!.length,
        title: (atxMatch[2] ?? "").replace(/\s+#+\s*$/, ""),
        startLine: lineNumber,
      };
    }
  }
  close(totalLines);

  return { sections, codeBlocks, charCount: text.length };
}
