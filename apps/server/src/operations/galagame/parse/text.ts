/**
 * Plain-text document structure: `.txt`, `.rst`, `.adoc`, `.org`.
 *
 * A book, a notes folder or an exported transcript has no AST and often no Markdown
 * markers, but it does have chapter/section boundaries. Line numbers are the citation
 * unit everywhere else in the module, so this parser never rewrites the text — it only
 * finds heading lines in the original file and reports their exact ranges. When no
 * heading can be recognised the whole file becomes one section, so it stays retrievable
 * and citable instead of silently disappearing from the index.
 */
import { countLines } from "../ingest/fingerprint.js";
import type { DocSection } from "./markdown.js";

const ATX = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/;
// reStructuredText / AsciiDoc underlines, and Markdown setext headings.
const ANY_UNDERLINE_RUN = /^\s{0,3}([=\-~^"')])\1{2,}\s*$/;
const UNDERLINE_LEVEL: Record<string, number> = { "=": 1, "-": 2, "~": 3, "^": 4, '"': 5, "'": 5, ")": 6 };

// Explicit chapter markers survive plain-text conversion of a book.
const CHAPTER =
  /^(?:第\s*[0-9一二三四五六七八九十百千零〇]+\s*[章节篇部卷篇]|chapter\s+[0-9ivxlcd]+|part\s+[0-9ivxlcd]+|appendix\s+[a-z0-9])/i;

export type TextParseResult = {
  sections: DocSection[];
  /** True when no heading was recognised and the file became one section. */
  flat: boolean;
};

type Heading = { level: number; title: string; startLine: number };

function cleanTitle(text: string): string {
  return text
    .replace(/\s+#+\s*$/, "")
    .replace(/^[*_`]+|[*_`]+$/g, "")
    .trim()
    .slice(0, 160);
}

function findHeadings(lines: string[]): Heading[] {
  const headings: Heading[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const atx = ATX.exec(line);
    if (atx) {
      const title = cleanTitle(atx[2] ?? "");
      if (title) headings.push({ level: atx[1]!.length, title, startLine: index + 1 });
      continue;
    }
    // RST/AsciiDoc: the underline belongs to the previous line. Consuming it here keeps
    // the underline from being misread as a heading of its own.
    const underline = /^\s{0,3}([=\-~^"')])\1{2,}\s*$/.exec(lines[index + 1] ?? "");
    if (underline && line.trim() && line.trim().length <= 120 && !ANY_UNDERLINE_RUN.test(line)) {
      const title = cleanTitle(line);
      if (title) headings.push({ level: UNDERLINE_LEVEL[underline[1]!] ?? 2, title, startLine: index + 1 });
      index += 1;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.length <= 120 && CHAPTER.test(trimmed)) {
      const title = cleanTitle(trimmed);
      if (title) headings.push({ level: 1, title, startLine: index + 1 });
    }
  }
  return headings;
}

function bodyCharsOf(lines: string[], startLine: number, endLine: number): number {
  const start = Math.max(1, startLine + 1);
  if (endLine < start) return 0;
  return lines.slice(start - 1, endLine).reduce((total, line) => total + line.length, 0);
}

export function parsePlainText(text: string, fallbackTitle: string): TextParseResult {
  const lines = text.split(/\r?\n/);
  const totalLines = Math.max(1, countLines(text));
  const headings = findHeadings(lines).filter((heading) => heading.startLine <= totalLines);

  if (!headings.length) {
    return {
      flat: true,
      sections: [
        { level: 1, title: fallbackTitle, startLine: 1, endLine: totalLines, bodyChars: text.length },
      ],
    };
  }

  const sections: DocSection[] = [];
  const first = headings[0]!;
  // Content before the first heading is still part of the document (a preface, a cover
  // page). It becomes its own section so it can be cited rather than being skipped.
  if (first.startLine > 1) {
    const preamble = lines
      .slice(0, first.startLine - 1)
      .join("")
      .trim();
    if (preamble)
      sections.push({
        level: 1,
        title: fallbackTitle,
        startLine: 1,
        endLine: first.startLine - 1,
        bodyChars: preamble.length,
      });
  }
  for (const [index, heading] of headings.entries()) {
    const next = headings[index + 1];
    const endLine = next ? Math.max(heading.startLine, Math.min(next.startLine - 1, totalLines)) : totalLines;
    sections.push({
      level: heading.level,
      title: heading.title,
      startLine: heading.startLine,
      endLine,
      bodyChars: bodyCharsOf(lines, heading.startLine, endLine),
    });
  }
  return { flat: false, sections };
}
