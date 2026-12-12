/**
 * Lightweight Python structure: top-level `def`/`class` and import statements via
 * regular expressions. Explicitly marked as `file` analysis level in the importer —
 * this is not a Python parser and must never be presented as one.
 */
import type { TsImportRef, TsSymbol } from "./typescript.js";

export type PythonParseResult = { symbols: TsSymbol[]; imports: TsImportRef[] };

const TOP_LEVEL_DEF = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/;
const TOP_LEVEL_CLASS = /^class\s+([A-Za-z_]\w*)/;
const IMPORT = /^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/;

export function parsePythonLite(text: string): PythonParseResult {
  const lines = text.split(/\r?\n/);
  const symbols: TsSymbol[] = [];
  const imports: TsImportRef[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    const defMatch = TOP_LEVEL_DEF.exec(line);
    if (defMatch) {
      symbols.push({
        kind: "function",
        name: defMatch[1]!,
        exported: !defMatch[1]!.startsWith("_"),
        startLine: lineNumber,
        endLine: lineNumber,
        signature: line.trim().slice(0, 200),
        docSummary: null,
        parent: null,
      });
      continue;
    }
    const classMatch = TOP_LEVEL_CLASS.exec(line);
    if (classMatch) {
      symbols.push({
        kind: "class",
        name: classMatch[1]!,
        exported: !classMatch[1]!.startsWith("_"),
        startLine: lineNumber,
        endLine: lineNumber,
        signature: line.trim().slice(0, 200),
        docSummary: null,
        parent: null,
      });
      continue;
    }
    const importMatch = IMPORT.exec(line);
    if (importMatch)
      imports.push({ specifier: (importMatch[1] ?? importMatch[2])!, confidence: "static_import" });
  }
  return { symbols, imports };
}
