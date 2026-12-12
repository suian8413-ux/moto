/**
 * PDF text extraction via unpdf (pdfjs-dist compiled for serverless runtimes — pure
 * JS, no native binary). Produces the same contract as the DOCX/EPUB extractors:
 * plain lines, real heading line numbers, and page labels as the honest locator.
 *
 * Headings are detected with a font-size heuristic: a line whose largest glyph run
 * renders clearly above the document's modal body size and stays short is a heading.
 * That holds for the papers, books and slides PDFs people actually import. A PDF
 * without a text layer (a scan) is reported honestly — it cannot be taught from.
 */
import { getDocumentProxy } from "unpdf";
import {
  normaliseLines,
  sectionsFromHeadings,
  type ExtractionResult,
  type HeadingAtLine,
} from "./extract.js";

type TextLine = { text: string; size: number };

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
    .map(([, parts]) => {
      const ordered = parts.sort((left, right) => left.x - right.x);
      return {
        // Word-per-item PDFs emit items with no trailing space; joining them bare
        // produces "Itisinthisspirit" soup. Insert a space only between two latin
        // word characters — CJK neighbours must stay unspaced.
        text: joinParts(ordered.map((part) => part.str))
          .replace(/\s+/g, " ")
          .trim(),
        size: Math.max(...ordered.map((part) => part.size)),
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

export async function extractPdf(bytes: Buffer): Promise<ExtractionResult> {
  let pdf: unknown;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes));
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
  const headings: HeadingAtLine[] = [];
  const pages: Array<{ startLine: number; endLine: number; label: string }> = [];
  const allLines: TextLine[] = [];
  const perPage: TextLine[][] = [];

  // Primary pass: real text items with geometry, so headings can use font sizes.
  try {
    const doc = pdf as { numPages?: number };
    const total = doc.numPages ?? pageTexts.length;
    for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
      const page = await (
        pdf as never as {
          getPage: (n: number) => Promise<{ getTextContent: () => Promise<{ items: unknown[] }> }>;
        }
      ).getPage(pageNumber);
      const content = await page.getTextContent();
      perPage[pageNumber - 1] = itemsToLines(content.items as never);
    }
  } catch {
    // Geometry pass failed (encrypted/odd PDF): fall back to the plain page strings,
    // where every line loses its size and the heading heuristic stays off.
    for (let index = 0; index < pageTexts.length; index += 1) {
      perPage[index] = pageTexts[index]!.split(/\r?\n/)
        .map((text) => ({ text: text.replace(/\s+/g, " ").trim(), size: Number.NaN }))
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
        headings.push({ level: 1, title: line.text, line: lines.length + 1 });
      }
      lines.push(line.text);
    }
    pages.push({ startLine, endLine: lines.length, label: `第 ${pageNumber} 页` });
  }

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
    .filter((heading) => heading.line >= 1);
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
    await (pdf as { destroy?: () => Promise<void> }).destroy?.();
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
