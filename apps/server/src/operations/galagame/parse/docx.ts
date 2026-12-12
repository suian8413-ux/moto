/**
 * DOCX text extraction (Word 2007+): unzip `word/document.xml`, walk paragraphs in
 * document order, keep heading levels from `w:pStyle`/`w:outlineLvl`.
 *
 * Tables are read as paragraphs too (a cell paragraph is still a `w:p`), so tabular
 * material is not silently dropped. Fields, comments and footnotes are not expanded —
 * they are not part of the body text a citation should point at.
 */
import { openZip, ZipError } from "./zip.js";
import {
  decodeXmlEntities,
  normaliseLines,
  sectionsFromHeadings,
  type ExtractionResult,
  type HeadingAtLine,
} from "./extract.js";

const PARAGRAPH = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
const TEXT_RUN = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
const BREAK = /<w:(?:br|cr)\b[^>]*\/?>/g;
const TAB = /<w:tab\b[^>]*\/?>/g;
const STYLE = /<w:pStyle\b[^>]*w:val="([^"]+)"/;
const OUTLINE_LEVEL = /<w:outlineLvl\b[^>]*w:val="(\d+)"/;

function headingLevelOf(paragraphXml: string): number | null {
  const style = STYLE.exec(paragraphXml);
  if (style) {
    const value = style[1] ?? "";
    const english = /^heading\s*([1-6])$/i.exec(value);
    if (english) return Number(english[1]);
    const chinese = /^标题\s*([1-6])$/.exec(value);
    if (chinese) return Number(chinese[1]);
    if (/^title$/i.test(value)) return 1;
  }
  const outline = OUTLINE_LEVEL.exec(paragraphXml);
  if (outline) {
    const level = Number(outline[1]) + 1;
    if (level >= 1 && level <= 6) return level;
  }
  return null;
}

function paragraphText(paragraphXml: string): string {
  let text = "";
  for (const match of paragraphXml.matchAll(TEXT_RUN)) text += decodeXmlEntities(match[1] ?? "");
  return text.replace(/\u00a0/g, " ").replace(TAB, "\t");
}

export function extractDocx(bytes: Buffer): ExtractionResult {
  let archive;
  try {
    archive = openZip(bytes);
  } catch (error) {
    return { document: null, error: `DOCX: ${(error as Error).message}` };
  }
  let xml: string | null;
  try {
    xml = archive.readText("word/document.xml");
  } catch (error) {
    return { document: null, error: `DOCX: ${(error as Error).message}` };
  }
  if (!xml) return { document: null, error: "DOCX: word/document.xml is missing." };

  const lines: string[] = [];
  const headings: HeadingAtLine[] = [];
  for (const match of xml.matchAll(PARAGRAPH)) {
    const paragraph = match[1] ?? "";
    // A paragraph may contain explicit breaks; honour them as line boundaries.
    const rawSegments = paragraph.split(BREAK).map((segment) => paragraphText(segment).replace(TAB, "\t"));
    const level = headingLevelOf(paragraph);
    for (const [index, segment] of rawSegments.entries()) {
      const text = segment.trim();
      if (!text) continue;
      if (index === 0 && level) headings.push({ level, title: text, line: lines.length + 1 });
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) lines.push(trimmed);
      }
    }
  }

  const normalised = normaliseLines(lines);
  if (!normalised.length) return { document: null, error: "DOCX: no paragraph text was found." };

  const sections = sectionsFromHeadings(headings, normalised, "document");
  const lineCount = normalised.length;
  return {
    document: {
      extractor: "docx-paragraphs",
      text: normalised.join("\n"),
      lineCount,
      pages: sections.map((section) => ({
        startLine: section.startLine,
        endLine: section.endLine,
        label: section.title,
      })),
      sections,
    },
    error: null,
  };
}

export { ZipError };
