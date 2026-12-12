/**
 * Shared types and helpers for text extraction out of container documents.
 *
 * Every extractor produces the same shape: plain lines plus the heading line numbers
 * found while producing them. Line numbers are the module's single citation coordinate,
 * so an extractor must report the lines it actually emitted — never a guess.
 */
import type { DocSection } from "./markdown.js";

export type ExtractedPage = { startLine: number; endLine: number; label: string };

export type ExtractedDoc = {
  /** Stable identifier of the extractor, surfaced to the reader with each citation. */
  extractor: string;
  text: string;
  lineCount: number;
  /** Page/chapter boundaries: the honest locator for text that has no native lines. */
  pages: ExtractedPage[];
  sections: DocSection[];
};

export type ExtractionResult = { document: ExtractedDoc | null; error: string | null };

export type HeadingAtLine = { level: number; title: string; line: number };

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const code =
        entity[1] === "x" || entity[1] === "X"
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return XML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

export function bodyCharCount(lines: string[], startLine: number, endLine: number): number {
  const start = Math.max(1, startLine + 1);
  if (endLine < start) return 0;
  return lines.slice(start - 1, endLine).reduce((total, line) => total + line.length, 0);
}

/** Turn heading positions into sections whose ranges tile the extracted text. */
export function sectionsFromHeadings(
  headings: HeadingAtLine[],
  lines: string[],
  fallbackTitle: string,
): DocSection[] {
  const totalLines = Math.max(1, lines.length);
  const ordered = headings
    .filter((heading) => heading.line >= 1 && heading.line <= totalLines)
    .sort((left, right) => left.line - right.line);
  if (!ordered.length)
    return [
      {
        level: 1,
        title: fallbackTitle,
        startLine: 1,
        endLine: totalLines,
        bodyChars: lines.join("\n").length,
      },
    ];

  const sections: DocSection[] = [];
  const first = ordered[0]!;
  if (first.line > 1) {
    const preamble = lines
      .slice(0, first.line - 1)
      .join("")
      .trim();
    if (preamble)
      sections.push({
        level: 1,
        title: fallbackTitle,
        startLine: 1,
        endLine: first.line - 1,
        bodyChars: preamble.length,
      });
  }
  for (const [index, heading] of ordered.entries()) {
    const next = ordered[index + 1];
    const endLine = next ? Math.max(heading.line, Math.min(next.line - 1, totalLines)) : totalLines;
    sections.push({
      level: heading.level,
      title: heading.title.slice(0, 160) || fallbackTitle,
      startLine: heading.line,
      endLine,
      bodyChars: bodyCharCount(lines, heading.line, endLine),
    });
  }
  return sections;
}

/** Trim empty leading/trailing lines and collapse whitespace-only lines. */
export function normaliseLines(raw: string[]): string[] {
  const lines = raw.map((line) => line.replace(/[ \t]+$/g, ""));
  while (lines.length && !lines[0]?.trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1]?.trim()) lines.pop();
  return lines;
}

/**
 * XHTML/HTML → lines with heading markers preserved. Used for EPUB chapters so the line
 * numbers of the extracted text are the ones citations will use.
 */
export function htmlBlocksToLines(html: string): { lines: string[]; headings: HeadingAtLine[] } {
  const withoutNoise = html
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    // <title> is document metadata, not body text: if it leaked into the lines every
    // chapter would carry its heading twice and empty-only chapters would not be detected.
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, " ");
  const marked = withoutNoise
    .replace(/<h([1-6])\b[^>]*>/gi, (_match, level: string) => `\n@@H${level}@@`)
    .replace(/<\/(h[1-6]|p|div|section|article|li|tr|pre|blockquote|figcaption|dt|dd|td|th)\s*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n");
  const stripped = decodeXmlEntities(marked.replace(/<[^>]*>/g, " "));
  const raw = stripped.split(/\r?\n/).map((line) => line.replace(/[ \t]+/g, " ").trim());
  // Block boundaries emit blank lines; they carry no information for retrieval or
  // teaching, so the extracted text stays dense and citation ranges stay tight.
  const lines: string[] = [];
  const headings: HeadingAtLine[] = [];
  for (const line of raw) {
    if (!line) continue;
    const marker = /^@@H([1-6])@@\s*(.*)$/.exec(line);
    if (marker) {
      const title = (marker[2] ?? "").trim();
      if (!title) continue;
      headings.push({ level: Number(marker[1]), title, line: lines.length + 1 });
      lines.push(title);
      continue;
    }
    lines.push(line);
  }
  return { lines: normaliseLines(lines), headings: headings.map((heading) => ({ ...heading })) };
}

/** Re-base heading line numbers after appending one chapter to a longer document. */
export function shiftHeadings(headings: HeadingAtLine[], offset: number): HeadingAtLine[] {
  return headings.map((heading) => ({ ...heading, line: heading.line + offset }));
}
