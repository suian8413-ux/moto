/**
 * HTML document structure (exported manuals, saved pages, real paper exports).
 *
 * Real-world HTML (LaTeX→HTML paper exports, saved pages) puts whole paragraphs on
 * one line wrapped in tags, so citing the raw bytes would show tag soup instead of
 * readable text. HTML therefore joins the dual-track model used for DOCX/EPUB:
 * `parseHtml` reports structure over the raw lines (backwards compatible), and
 * `extractHtmlDocument` produces the tag-free text that becomes the citation
 * coordinate system — stored in gala_texts, hashed on the original bytes.
 */
import { countLines } from "../ingest/fingerprint.js";
import type { DocSection } from "./markdown.js";
import { htmlBlocksToLines, sectionsFromHeadings, type ExtractionResult } from "./extract.js";

const TITLE_TAG = /<title[^>]*>([\s\S]*?)<\/title>/i;

export type HtmlParseResult = {
  sections: DocSection[];
  title: string | null;
};

/**
 * The tag-free, readable projection of an HTML file: the citation coordinate
 * system for the dual-track evidence model. Chapter locators come from the
 * heading lines; `<title>` stays out of the body (it is metadata, not prose).
 */
export function extractHtmlDocument(html: string, fallbackTitle: string): ExtractionResult {
  const titleMatch = TITLE_TAG.exec(html);
  const docTitle = titleMatch ? stripTags(titleMatch[1] ?? "") : null;
  const title = docTitle && docTitle.length > 0 ? docTitle : fallbackTitle;
  const { lines, headings } = htmlBlocksToLines(html);
  if (lines.length === 0) {
    return { document: null, error: "HTML: no readable text content." };
  }
  const sections = sectionsFromHeadings(headings, lines, title);
  return {
    document: {
      extractor: "html-blocks",
      text: lines.join("\n"),
      lineCount: lines.length,
      pages: [],
      sections,
    },
    error: null,
  };
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  copy: "©",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const code =
        entity[1] === "x" || entity[1] === "X"
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Tag-free, entity-decoded projection used for tokenisation (never for evidence). */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

function stripTags(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

type Heading = { level: number; title: string; startLine: number };

/**
 * Collect heading opens with their real line numbers. A heading whose text spans lines
 * collects the fragment up to its closing tag (bounded, so a broken document cannot turn
 * the whole file into one heading).
 */
function findHeadings(lines: string[], totalLines: number): Heading[] {
  const headings: Heading[] = [];
  const opening = /<h([1-6])\b[^>]*>/i;
  // Markup inside <script>/<style> is data, not structure: a string literal that looks
  // like a heading must not become a chapter.
  const noise = new Set<number>();
  let noisy: string | null = null;
  for (let index = 0; index < totalLines; index += 1) {
    const line = lines[index] ?? "";
    if (!noisy) {
      const start = /<(script|style)\b/i.exec(line);
      if (start) {
        const name = start[1]!.toLowerCase();
        noise.add(index);
        if (!new RegExp(`</${name}\\s*>`, "i").test(line)) noisy = name;
      }
    } else {
      noise.add(index);
      if (new RegExp(`</${noisy}\\s*>`, "i").test(line)) noisy = null;
    }
  }
  for (let index = 0; index < totalLines; index += 1) {
    if (noise.has(index)) continue;
    const line = lines[index] ?? "";
    const match = opening.exec(line);
    if (!match) continue;
    const level = Number(match[1]);
    const restOfLine = line.slice(match.index + match[0].length);
    const closing = new RegExp(`</h${level}\\s*>`, "i");
    let title: string;
    const closeHere = restOfLine.search(closing);
    if (closeHere >= 0) {
      title = stripTags(restOfLine.slice(0, closeHere));
    } else {
      const parts: string[] = [restOfLine];
      for (let lookahead = index + 1; lookahead < Math.min(totalLines, index + 12); lookahead += 1) {
        const candidate = lines[lookahead] ?? "";
        const closeIndex = candidate.search(closing);
        if (closeIndex >= 0) {
          parts.push(candidate.slice(0, closeIndex));
          break;
        }
        parts.push(candidate);
      }
      title = stripTags(parts.join(" "));
    }
    title = title.slice(0, 160);
    if (title) headings.push({ level, title, startLine: index + 1 });
  }
  return headings;
}

function bodyCharsOf(lines: string[], startLine: number, endLine: number): number {
  const start = Math.max(1, startLine + 1);
  if (endLine < start) return 0;
  return lines.slice(start - 1, endLine).reduce((total, line) => total + htmlToText(line).length, 0);
}

export function parseHtml(text: string, fallbackTitle: string): HtmlParseResult {
  const lines = text.split(/\r?\n/);
  const totalLines = Math.max(1, countLines(text));
  const titleMatch = TITLE_TAG.exec(text);
  const title = titleMatch ? stripTags(titleMatch[1] ?? "") : null;
  const fallback = title && title.length > 0 ? title : fallbackTitle;
  const headings = findHeadings(lines, totalLines);

  if (!headings.length)
    return {
      title,
      sections: [{ level: 1, title: fallback, startLine: 1, endLine: totalLines, bodyChars: text.length }],
    };

  const sections: DocSection[] = [];
  const first = headings[0]!;
  if (first.startLine > 1) {
    const preamble = htmlToText(lines.slice(0, first.startLine - 1).join("\n")).trim();
    if (preamble)
      sections.push({
        level: 1,
        title: fallback,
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
  return { title, sections };
}
