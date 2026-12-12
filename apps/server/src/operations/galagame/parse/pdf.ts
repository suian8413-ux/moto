/**
 * PDF text extraction via unpdf (pdfjs-dist compiled for serverless runtimes — pure
 * JS, no native binary). Produces the same contract as the DOCX/EPUB extractors:
 * plain lines, real heading line numbers, and page labels as the honest locator.
 *
 * Two heading sources, in priority order:
 *  1. The PDF's own outline/bookmarks (getOutline) — the author's real section
 *     structure, resolved to page+position and mapped onto extracted lines.
 *  2. A font-size heuristic — a line whose largest glyph run renders clearly above
 *     the document's modal body size, short, near the top of a page.
 * A PDF without a text layer (a scan) is reported honestly — it cannot be taught from.
 */
import { getDocumentProxy } from "unpdf";
import {
  normaliseLines,
  sectionsFromHeadings,
  type ExtractionResult,
  type HeadingAtLine,
} from "./extract.js";

type TextLine = { text: string; size: number; y: number };

type PdfJsLike = {
  numPages?: number;
  getOutline?: () => Promise<OutlineEntry[] | null>;
  getDestination?: (name: string) => Promise<unknown[] | null>;
  getPageIndex?: (ref: unknown) => Promise<number>;
  getPage: (n: number) => Promise<{ getTextContent: () => Promise<{ items: unknown[] }> }>;
  destroy?: () => Promise<void>;
};

type OutlineEntry = { title: string; dest: unknown; items?: OutlineEntry[] };

/** Group a page's text items into visual lines by their y position, x-ordered. */
function itemsToLines(items: Array<{ str?: string; transform?: number[]; height?: number }>): TextLine[] {
  const rows = new Map<number, { x: number; str: string; size: number }[]>();
  for (const item of items) {
    const str = (item.str ?? "").replace(/\s+/g, " ");
    if (!str.trim()) continue;
    const transform = item.transform ?? [];
    const y = Math.round(transform[5] ?? 0);
    const x = transform[4] ?? 0;
    const size = Math.abs(transform[3] ?? item.height ?? 0) || 10;
    const row = rows.get(y) ?? [];
    row.push({ x, str, size });
    rows.set(y, row);
  }
  return [...rows.entries()]
    .sort((left, right) => right[0] - left[0]) // PDF y grows upwards
    .map(([y, parts]) => {
      const ordered = parts.sort((left, right) => left.x - right.x);
      return {
        // Word-per-item PDFs emit items with no trailing space; joining them bare
        // produces "Itisinthisspirit" soup. Insert a space only between two latin
        // word characters — CJK neighbours must stay unspaced.
        text: joinParts(ordered.map((part) => part.str))
          .replace(/\s+/g, " ")
          .trim(),
        size: Math.max(...ordered.map((part) => part.size)),
        y,
      };
    })
    .filter((line) => line.text.length > 0);
}

function joinParts(parts: string[]): string {
  let out = "";
  for (const part of parts) {
    if (out && /[A-Za-z0-9,.;:%'’"]$/.test(out) && /^[A-Za-z0-9('“]/.test(part)) out += " ";
    out += part;
  }
  return out;
}

/** Modal body size: most characters live in body text, so the mode is robust. */
function modalBodySize(lines: TextLine[]): number {
  const weights = new Map<number, number>();
  for (const line of lines) {
    weights.set(line.size, (weights.get(line.size) ?? 0) + line.text.length);
  }
  let best = 10;
  let bestWeight = -1;
  for (const [size, weight] of weights) {
    if (weight > bestWeight) {
      best = size;
      bestWeight = weight;
    }
  }
  return best;
}

function looksLikeHeading(text: string, size: number, bodySize: number): boolean {
  if (size < bodySize * 1.25) return false;
  if (text.length > 90) return false;
  // A trailing sentence punctuation mark means body prose, not a title.
  if (/[.。！！？?"”]$/.test(text.trim())) return false;
  return true;
}

/** Flatten outline entries to two heading levels (deeper nesting flattens to 2). */
function flattenOutline(
  entries: OutlineEntry[],
  level: number,
  out: Array<{ title: string; dest: unknown; level: number }>,
): void {
  for (const entry of entries) {
    if (!entry.title?.trim()) continue;
    out.push({ title: entry.title.trim(), dest: entry.dest, level });
    if (level < 2 && entry.items?.length) flattenOutline(entry.items, level + 1, out);
  }
}

/**
 * Resolve outline entries to (pageIndex, y) through their destinations. Accepts both
 * direct destinations ([ref, {name:"XYZ"}, x, y, null]) and named destinations that
 * need a getDestination lookup. Returns null when nothing resolves.
 */
async function outlineHeadings(pdf: PdfJsLike, perPage: TextLine[][]): Promise<HeadingAtLine[] | null> {
  if (!pdf.getOutline || !pdf.getDestination || !pdf.getPageIndex) return null;
  let entries: OutlineEntry[] | null;
  try {
    entries = await pdf.getOutline();
  } catch {
    return null;
  }
  if (!entries?.length) return null;
  const flat: Array<{ title: string; dest: unknown; level: number }> = [];
  flattenOutline(entries, 1, flat);
  if (!flat.length) return null;

  // Global line index per page: the same walk the line-emitting loop does.
  const pageStart: number[] = [];
  let cursor = 0;
  for (const pageLines of perPage) {
    pageStart.push(cursor);
    cursor += pageLines.length;
  }
  const headings: HeadingAtLine[] = [];
  for (const entry of flat) {
    try {
      const dest = Array.isArray(entry.dest) ? entry.dest : await pdf.getDestination(entry.dest as string);
      if (!Array.isArray(dest) || !dest.length) continue;
      const pageIndex = await pdf.getPageIndex(dest[0]);
      if (pageIndex < 0 || pageIndex >= perPage.length) continue;
      // XYZ-style destinations carry the y coordinate in dest[3] (or dest[1].args[1]).
      let y: number | undefined = typeof dest[3] === "number" ? dest[3] : undefined;
      if (y === undefined && dest[1] && typeof dest[1] === "object") {
        const args = (dest[1] as { args?: unknown[] }).args;
        if (args && typeof args[1] === "number") y = args[1];
      }
      const pageLines = perPage[pageIndex]!;
      if (!pageLines.length) continue;
      let lineIndex = 0;
      if (typeof y === "number") {
        // The bookmark points at its title line: nearest line whose baseline does not
        // sit below the destination point.
        for (let index = 0; index < pageLines.length; index += 1) {
          if (pageLines[index]!.y <= y + 2) {
            lineIndex = index;
            break;
          }
          lineIndex = index;
        }
      }
      const globalLine = pageStart[pageIndex]! + lineIndex + 1;
      if (headings.some((heading) => heading.line === globalLine)) continue;
      headings.push({ level: entry.level, title: entry.title, line: globalLine });
    } catch {
      // One broken bookmark must not kill the outline; keep the resolvable ones.
    }
  }
  return headings.length ? headings : null;
}

export async function extractPdf(bytes: Buffer): Promise<ExtractionResult> {
  let pdf: PdfJsLike;
  try {
    pdf = (await getDocumentProxy(new Uint8Array(bytes))) as PdfJsLike;
  } catch (error) {
    return { document: null, error: `PDF: ${(error as Error).message.slice(0, 200)}` };
  }
  const { extractText } = await import("unpdf");
  let pageTexts: string[];
  try {
    const result = await extractText(pdf as never, { mergePages: false });
    pageTexts = Array.isArray(result.text) ? result.text : [String(result.text)];
  } catch (error) {
    return {
      document: null,
      error: `PDF: page text extraction failed — ${(error as Error).message.slice(0, 160)}`,
    };
  }

  const lines: string[] = [];
  const fontHeadings: HeadingAtLine[] = [];
  const pages: Array<{ startLine: number; endLine: number; label: string }> = [];
  const allLines: TextLine[] = [];
  const perPage: TextLine[][] = [];

  // Primary pass: real text items with geometry, so headings can use font sizes and
  // bookmarks can be mapped to line numbers.
  try {
    const total = pdf.numPages ?? pageTexts.length;
    for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      perPage[pageNumber - 1] = itemsToLines(content.items as never);
    }
  } catch {
    // Geometry pass failed (encrypted/odd PDF): fall back to the plain page strings,
    // where every line loses its geometry and both heading paths stay off.
    for (let index = 0; index < pageTexts.length; index += 1) {
      perPage[index] = pageTexts[index]!.split(/\r?\n/)
        .map((text) => ({ text: text.replace(/\s+/g, " ").trim(), size: Number.NaN, y: Number.NaN }))
        .filter((line) => line.text.length > 0);
    }
  }

  for (const pageLines of perPage) allLines.push(...pageLines);
  const bodySize = modalBodySize(allLines.filter((line) => Number.isFinite(line.size)));
  const sizesKnown = Number.isFinite(bodySize) && bodySize > 0;

  for (const [index, pageLines] of perPage.entries()) {
    const pageNumber = index + 1;
    if (!pageLines.length) {
      // A fully empty page still gets its label so citations can point at it.
      if (pages.length) pages[pages.length - 1]!.endLine = lines.length;
      pages.push({ startLine: lines.length + 1, endLine: lines.length, label: `第 ${pageNumber} 页` });
      continue;
    }
    const startLine = lines.length + 1;
    for (const [lineIndex, line] of pageLines.entries()) {
      if (
        sizesKnown &&
        looksLikeHeading(line.text, line.size, bodySize) &&
        // Only a page's first lines can be headings: mid-page large text is a figure caption.
        lineIndex < 3
      ) {
        fontHeadings.push({ level: 1, title: line.text, line: lines.length + 1 });
      }
      lines.push(line.text);
    }
    pages.push({ startLine, endLine: lines.length, label: `第 ${pageNumber} 页` });
  }
  // Bookmarks are the author's structure: they win wherever they resolved; the
  // font-size heuristic is the fallback for PDFs without a usable outline.
  const headings: HeadingAtLine[] = (await outlineHeadings(pdf, perPage).catch(() => null)) ?? fontHeadings;

  const cleaned = normaliseLines(lines);
  if (!cleaned.length)
    return {
      document: null,
      error: "PDF: no extractable text layer (likely a scanned document); it cannot be taught from.",
    };
  // Re-base headings/pages onto the trimmed coordinate system.
  const trimmedOffset = lines.findIndex((line) => line.trim().length > 0);
  const offset = Math.max(0, trimmedOffset);
  const rebasedHeadings = headings
    .map((heading) => ({ ...heading, line: heading.line - offset }))
    .filter((heading) => heading.line >= 1 && heading.line <= cleaned.length);
  const validPages: typeof pages = [];
  for (const page of pages) {
    const start = Math.max(1, page.startLine - offset);
    const end = Math.min(cleaned.length, page.endLine - offset);
    if (end < start) continue;
    validPages.push({ startLine: start, endLine: end, label: page.label });
  }
  if (!validPages.length) validPages.push({ startLine: 1, endLine: cleaned.length, label: "第 1 页" });

  // Release pdfjs resources; without this its internal recovery promises can outlive
  // the caller (unhandledRejection long after the extraction itself succeeded).
  try {
    await pdf.destroy?.();
  } catch {
    /* destruction is best-effort; the extracted text is already in hand */
  }

  return {
    document: {
      extractor: "pdf-text",
      text: cleaned.join("\n"),
      lineCount: cleaned.length,
      pages: validPages,
      sections: sectionsFromHeadings(rebasedHeadings, cleaned, "PDF 文档"),
    },
    error: null,
  };
}
