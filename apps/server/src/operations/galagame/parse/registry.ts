/** Parses one scanned file according to its language; failures are per-file, never fatal. */
import path from "node:path";
import type { ScannedFile } from "../ingest/scanner.js";
import { extractDocx } from "./docx.js";
import { extractEpub } from "./epub.js";
import type { ExtractedDoc } from "./extract.js";
import { extractHtmlDocument } from "./html.js";
import { extractPdf } from "./pdf.js";
import { parseMarkdown, type DocSection } from "./markdown.js";
import { parsePythonLite } from "./python-lite.js";
import { parsePackageJson, type PackageJsonFacts } from "./package-json.js";
import { parsePlainText } from "./text.js";
import { parseTypeScript, type TsImportRef, type TsSymbol } from "./typescript.js";

export type ParsedFile = {
  relPath: string;
  symbols: TsSymbol[];
  sections: DocSection[];
  imports: TsImportRef[];
  packageJson: PackageJsonFacts | null;
  codeBlocks: number;
  parseError: string | null;
  /** Text extracted from a container document (DOCX/EPUB/PDF); null for plain files. */
  document: ExtractedDoc | null;
};

const EMPTY: Omit<ParsedFile, "relPath" | "parseError"> = {
  symbols: [],
  sections: [],
  imports: [],
  packageJson: null,
  codeBlocks: 0,
  document: null,
};

/** A readable fallback title for documents that carry no heading of their own. */
export function documentTitleOf(relPath: string): string {
  const base = path.posix.basename(relPath);
  const withoutExtension = base.replace(/\.[^.]+$/, "");
  return (withoutExtension || base).slice(0, 120);
}

export function parseFile(file: ScannedFile): ParsedFile {
  const base: ParsedFile = { relPath: file.relPath, ...EMPTY, parseError: null };
  // Container documents carry bytes, not text: extract first, then treat the extracted
  // text as the file's content everywhere downstream.
  if (file.documentBytes && (file.language === "docx" || file.language === "epub")) {
    const extraction =
      file.language === "docx" ? extractDocx(file.documentBytes) : extractEpub(file.documentBytes);
    if (!extraction.document) return { ...base, parseError: extraction.error ?? "Extraction failed." };
    return {
      ...base,
      sections: extraction.document.sections,
      document: extraction.document,
    };
  }
  // PDF extraction is async (pdfjs) and runs through parsePdfFile below — the import
  // pipeline calls it explicitly. If a caller skips that pass, this branch still
  // refuses to pretend the bytes are readable.
  if (file.documentBytes && file.language === "pdf")
    return {
      ...base,
      parseError: "PDF extraction runs through parsePdfFile (async); this sync pass skipped it.",
    };
  if (!file.text) return base;
  // Vendored code is never taught, so it is never parsed either.
  if (file.role === "vendor" || file.role === "asset") return base;
  try {
    if (
      file.language === "ts" ||
      file.language === "tsx" ||
      file.language === "js" ||
      file.language === "jsx"
    ) {
      const result = parseTypeScript(file.relPath, file.text);
      return { ...base, symbols: result.symbols, imports: result.imports };
    }
    if (file.language === "md") {
      const result = parseMarkdown(file.text);
      return { ...base, sections: result.sections, codeBlocks: result.codeBlocks };
    }
    // Plain text and HTML are documents too; a book without headings still becomes one
    // section so it can be cited and taught instead of vanishing from the index.
    if (file.language === "text") {
      const result = parsePlainText(file.text, documentTitleOf(file.relPath));
      return { ...base, sections: result.sections };
    }
    if (file.language === "html") {
      const extraction = extractHtmlDocument(file.text ?? "", documentTitleOf(file.relPath));
      if (!extraction.document) return { ...base, parseError: extraction.error ?? "HTML extraction failed." };
      return {
        ...base,
        sections: extraction.document.sections,
        document: extraction.document,
      };
    }
    if (
      file.language === "json" &&
      (file.relPath === "package.json" || file.relPath.endsWith("/package.json"))
    ) {
      const result = parsePackageJson(file.text);
      return { ...base, packageJson: result.facts, parseError: result.error };
    }
    if (file.language === "python") {
      const result = parsePythonLite(file.text);
      return { ...base, symbols: result.symbols, imports: result.imports };
    }
    return base;
  } catch (error) {
    return { ...base, parseError: `Parser failed: ${(error as Error).message}` };
  }
}

export function moduleRootOf(relPath: string): string {
  const segments = relPath.split("/");
  if (segments.length <= 1) return "";
  const top = segments[0]!;
  if (top === "apps" || top === "packages" || top === "services") {
    return segments[1] ? `${top}/${segments[1]}` : top;
  }
  if (top === "scripts" || top === "docs" || top === "tests" || top === "test") return top;
  return "";
}

/** Async PDF extraction producing the same ParsedFile shape as the sync extractors. */
export async function parsePdfFile(file: ScannedFile): Promise<ParsedFile> {
  const base: ParsedFile = { relPath: file.relPath, ...EMPTY, parseError: null };
  if (!file.documentBytes) return { ...base, parseError: "PDF file carries no bytes to extract." };
  const extraction = await extractPdf(file.documentBytes);
  if (!extraction.document) return { ...base, parseError: extraction.error ?? "PDF extraction failed." };
  return {
    ...base,
    sections: extraction.document.sections,
    document: extraction.document,
  };
}
