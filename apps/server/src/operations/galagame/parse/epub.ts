/**
 * EPUB text extraction: unzip the EPUB, read the package (OPF) spine in reading order,
 * and append each chapter's text. Chapter boundaries become page labels, so a citation
 * into a book can say which chapter it came from instead of inventing a page number.
 */
import { openZip } from "./zip.js";
import {
  htmlBlocksToLines,
  normaliseLines,
  sectionsFromHeadings,
  shiftHeadings,
  type ExtractionResult,
  type HeadingAtLine,
} from "./extract.js";

const ROOTFILE = /<rootfile\b[^>]*full-path="([^"]+)"/i;
const MANIFEST_ITEM = /<item\b[^>]*>/gi;
const SPINE_ITEM = /<itemref\b[^>]*idref="([^"]+)"/gi;

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag);
  return match ? (match[1] ?? "") : null;
}

function titleOfHtml(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return null;
  const text = (match[1] ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length ? text : null;
}

export function extractEpub(bytes: Buffer): ExtractionResult {
  let archive;
  try {
    archive = openZip(bytes);
  } catch (error) {
    return { document: null, error: `EPUB: ${(error as Error).message}` };
  }

  const container = archive.readText("META-INF/container.xml");
  if (!container) return { document: null, error: "EPUB: META-INF/container.xml is missing." };
  const rootfile = ROOTFILE.exec(container)?.[1];
  if (!rootfile) return { document: null, error: "EPUB: container.xml has no rootfile." };

  const packageXml = archive.readText(rootfile);
  if (!packageXml) return { document: null, error: `EPUB: package document ${rootfile} is missing.` };

  const baseDirectory = rootfile.includes("/") ? rootfile.slice(0, rootfile.lastIndexOf("/")) : "";
  const manifest = new Map<string, { href: string; mediaType: string }>();
  for (const tag of packageXml.match(MANIFEST_ITEM) ?? []) {
    const id = attribute(tag, "id");
    const href = attribute(tag, "href");
    const mediaType = attribute(tag, "media-type") ?? "";
    if (id && href) manifest.set(id, { href: decodeURIComponent(href), mediaType });
  }
  const spine: string[] = [];
  for (const match of packageXml.matchAll(SPINE_ITEM)) {
    const idref = match[1];
    if (idref && manifest.has(idref)) spine.push(idref);
  }
  if (!spine.length) return { document: null, error: "EPUB: the spine is empty." };

  const lines: string[] = [];
  const headings: HeadingAtLine[] = [];
  const pages: Array<{ startLine: number; endLine: number; label: string }> = [];
  let skipped = 0;

  for (const [index, idref] of spine.entries()) {
    const item = manifest.get(idref)!;
    if (item.mediaType && !/xhtml|html|xml/i.test(item.mediaType)) continue;
    const path = baseDirectory ? `${baseDirectory}/${item.href}` : item.href;
    const html = archive.readText(path) ?? archive.readText(item.href);
    if (!html) {
      skipped += 1;
      continue;
    }
    const chapterTitle = titleOfHtml(html) ?? `spine:${index + 1}`;
    const block = htmlBlocksToLines(html);
    if (!block.lines.length) {
      skipped += 1;
      continue;
    }
    const offset = lines.length;
    const chapterStart = offset + 1;
    lines.push(...block.lines);
    headings.push(...shiftHeadings(block.headings, offset));
    pages.push({ startLine: chapterStart, endLine: lines.length, label: chapterTitle });
  }

  const normalised = normaliseLines(lines);
  if (!normalised.length) return { document: null, error: "EPUB: no readable chapter text was found." };

  // Normalising may have shifted nothing (empty lines were dropped chapter-by-chapter),
  // but recompute sections against the final array so ranges always match the text.
  const sections = sectionsFromHeadings(headings, normalised, "book");
  const lineCount = normalised.length;
  return {
    document: {
      extractor: skipped ? `epub-spine(+${skipped} unreadable)` : "epub-spine",
      text: normalised.join("\n"),
      lineCount,
      pages: pages.map((page) => ({
        startLine: Math.min(page.startLine, lineCount),
        endLine: Math.min(page.endLine, lineCount),
        label: page.label,
      })),
      sections,
    },
    error: null,
  };
}
