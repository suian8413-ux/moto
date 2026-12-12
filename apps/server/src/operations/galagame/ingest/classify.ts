/**
 * File classification. Order is deliberate and tested:
 * vendor > generated > test > doc > config > source.
 */
import type { GalaFileRole, GalaLanguage } from "@mote/contracts";

const LANGUAGE_BY_EXTENSION: Record<string, GalaLanguage> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
  ".json": "json",
  ".md": "md",
  ".mdx": "md",
  // Documentation corpora that are not Markdown. Without these a notes folder or an
  // exported manual scans as `unknown/other` and can never become teaching material.
  ".txt": "text",
  ".text": "text",
  ".rst": "text",
  ".adoc": "text",
  ".asciidoc": "text",
  ".org": "text",
  ".html": "html",
  ".htm": "html",
  // Container documents: their text is extracted at import time (parse/docx|epub|pdf).
  ".docx": "docx",
  ".epub": "epub",
  ".pdf": "pdf",
  ".py": "python",
  ".css": "css",
  ".scss": "css",
  ".yaml": "yaml",
  ".yml": "yaml",
};

const CONFIG_NAMES = new Set([
  ".env",
  ".env.example",
  ".gitignore",
  ".gitattributes",
  ".prettierrc",
  ".prettierrc.json",
  ".editorconfig",
  ".npmrc",
  "tsconfig.json",
  "tsconfig.base.json",
  "drizzle.config.ts",
  "vite.config.ts",
  "eslint.config.js",
  "compose.yaml",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "vitest.config.ts",
  "playwright.config.ts",
]);

const CONFIG_SUFFIXES = [".config.ts", ".config.js", ".config.mjs", ".d.ts"];

const VENDOR_DIR_SEGMENTS = new Set(["vendor", "vendored", "third_party", "third-party", "externals"]);
const GENERATED_DIR_SEGMENTS = new Set(["generated", "dist", "build", "out", "coverage"]);

export function languageOf(relPath: string): GalaLanguage {
  const lower = relPath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  return LANGUAGE_BY_EXTENSION[ext] ?? "other";
}

export type ClassifyInput = {
  relPath: string;
  name: string;
  language: GalaLanguage;
  /** First non-empty source line, used only for the `@generated` marker. */
  head?: string | undefined;
};

export function classifyFile({ relPath, name, language, head }: ClassifyInput): GalaFileRole {
  const segments = relPath.split("/");
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  const lowerName = name.toLowerCase();

  if (lowerSegments.some((segment) => VENDOR_DIR_SEGMENTS.has(segment))) return "vendor";
  if (lowerName.includes(".min.")) return "vendor";

  const generatedDir = lowerSegments.slice(0, -1).some((segment) => GENERATED_DIR_SEGMENTS.has(segment));
  if (generatedDir) return "generated";
  if (lowerName.endsWith(".d.ts")) return "generated";
  if (head && /@generated|auto-?generated|do not edit/i.test(head)) return "generated";

  if (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(lowerName) ||
    lowerName === "test_" ||
    lowerSegments.includes("__tests__") ||
    lowerSegments.includes("tests") ||
    lowerSegments.includes("test") ||
    lowerName.startsWith("test_") ||
    lowerName.endsWith("_test.py") ||
    lowerName.startsWith("verify-")
  )
    return "test";

  if (language === "md") return "doc";
  // Plain text / HTML / reStructuredText are documents, not config or assets: the
  // document role is what lets the outline cite them and the teacher read them.
  if (language === "text" || language === "html") return "doc";
  // Container documents (DOCX/EPUB/PDF) are documents even though their bytes are binary.
  if (language === "docx" || language === "epub" || language === "pdf") return "doc";
  if (lowerSegments.includes("docs")) return "doc";

  if (CONFIG_NAMES.has(lowerName) || lowerName.startsWith(".env")) return "config";
  if (CONFIG_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))) return "config";
  if (language === "json" || language === "yaml") return "config";

  if (language === "ts" || language === "tsx" || language === "js" || language === "jsx") return "source";
  if (language === "python" || language === "css") return "source";
  if (lowerName.endsWith(".html") || lowerName.endsWith(".htm")) return "source";
  if (lowerName.endsWith(".mjs") || lowerName.endsWith(".cjs")) return "source";
  if (lowerName.endsWith(".sh") || lowerName.endsWith(".ps1") || lowerName.endsWith(".cmd")) return "config";
  if (lowerName.endsWith(".sql")) return "source";

  return "unknown";
}

/** Files that can carry a code or document structure the outline may cite. */
export function isTeachRole(role: GalaFileRole): boolean {
  return role === "source" || role === "doc" || role === "config" || role === "test";
}
