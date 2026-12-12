/**
 * Read-only project scan. This layer is the only place that touches the imported
 * directory, and it only ever calls readdir/stat/readFile — never write, rename or
 * unlink. Verification asserts the imported tree's hashes are unchanged afterwards.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { GalaAnalysisLevel, GalaFileRole, GalaLanguage } from "@mote/contracts";
import { classifyFile, languageOf } from "./classify.js";
import { MAX_FILE_BYTES, MAX_PARSE_BYTES, ignoreDecision } from "./ignore.js";
import { countLines, sha256 } from "./fingerprint.js";
import { importFailed, invalidInput } from "../errors.js";

export type ScannedFile = {
  relPath: string;
  role: GalaFileRole;
  language: GalaLanguage;
  bytes: number;
  lines: number;
  sha256: string;
  mtimeMs: number;
  analysisLevel: GalaAnalysisLevel;
  parseError: string | null;
  /** Full text when it was read; null for binary or oversized files. */
  text: string | null;
  /**
   * Raw bytes of a container document (DOCX/EPUB/PDF) that must be unzipped/parsed
   * before it has any text. Never set for plain files; released after parsing.
   */
  documentBytes: Buffer | null;
};

export type ScanResult = {
  rootPath: string;
  files: ScannedFile[];
  ignored: Record<string, number>;
  truncated: boolean;
};

const MAX_FILES_DEFAULT = 20_000;
/** Container documents (DOCX/EPUB/PDF) are read whole so their text can be extracted. */
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const CONTAINER_LANGUAGES = new Set<GalaLanguage>(["docx", "epub", "pdf"]);

/**
 * Validate and canonicalise the imported directory. Only an existing absolute
 * directory is accepted; `..` segments are rejected before the filesystem is touched.
 */
export async function resolveProjectRoot(rootPath: string): Promise<string> {
  const trimmed = rootPath.trim();
  if (!trimmed) throw invalidInput("A project directory path is required.");
  if (!path.isAbsolute(trimmed)) throw invalidInput("The project path must be absolute.", trimmed);
  if (trimmed.split(/[\\/]+/).includes("..")) throw invalidInput("The project path must not contain '..'.");
  let stat;
  try {
    stat = await fs.stat(trimmed);
  } catch {
    throw invalidInput("The project path does not exist.", trimmed);
  }
  if (!stat.isDirectory()) throw invalidInput("The project path must be a directory, not a file.", trimmed);
  const real = await fs.realpath(trimmed);
  return real;
}

function analysisLevelOf(language: GalaLanguage, role: GalaFileRole): GalaAnalysisLevel {
  // Only containers that actually have an extractor claim "extracted". PDF is scanned
  // and classified but not yet extracted, so it stays honest at "file" level.
  if (language === "docx" || language === "epub") return "extracted";
  if (role === "vendor" || role === "asset" || role === "unknown") return "file";
  if (language === "ts" || language === "tsx" || language === "js" || language === "jsx") return "ast";
  if (language === "md") return "structure";
  if (language === "text" || language === "html") return "structure";
  if (language === "json" || language === "yaml") return "structure";
  return "file";
}

export async function scanProject(
  rootPath: string,
  options: { maxFiles?: number; onProgress?: (count: number) => void } = {},
): Promise<ScanResult> {
  const root = await resolveProjectRoot(rootPath);
  const maxFiles = options.maxFiles ?? MAX_FILES_DEFAULT;
  const files: ScannedFile[] = [];
  const ignored: Record<string, number> = {};
  let truncated = false;

  const ignore = (reason: string) => {
    ignored[reason] = (ignored[reason] ?? 0) + 1;
  };

  async function walk(relative: string) {
    let entries;
    try {
      entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
    } catch (error) {
      // An unreadable subdirectory is recorded, never fatal: the rest still imports.
      ignore("unreadable_directory");
      void error;
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (truncated) return;
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      // Symlinks are never followed: a link cycle would make the import hang.
      if (entry.isSymbolicLink()) {
        ignore("symlink");
        continue;
      }
      if (entry.isDirectory()) {
        const decision = ignoreDecision(childRelative, entry.name, true);
        if (decision.ignored) {
          ignore(decision.reason);
          continue;
        }
        await walk(childRelative);
        continue;
      }
      if (!entry.isFile()) {
        ignore("not_a_file");
        continue;
      }
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const decision = ignoreDecision(childRelative, entry.name, false);
      if (decision.ignored) {
        ignore(decision.reason);
        continue;
      }
      const absolute = path.join(root, childRelative);
      let stat;
      try {
        stat = await fs.stat(absolute);
      } catch {
        ignore("unreadable_file");
        continue;
      }
      const language = languageOf(childRelative);
      // Container documents are binary on disk but carry text that must become
      // teachable, so they are read whole and parsed by their extractor instead of
      // being classified as assets.
      if (CONTAINER_LANGUAGES.has(language)) {
        if (stat.size > MAX_DOCUMENT_BYTES) {
          ignore("document_too_large");
          continue;
        }
        let documentBytes: Buffer;
        try {
          documentBytes = await fs.readFile(absolute);
        } catch {
          ignore("unreadable_file");
          continue;
        }
        files.push({
          relPath: childRelative,
          role: "doc",
          language,
          bytes: stat.size,
          // Filled in by the extractor; the raw bytes are not a text coordinate system.
          lines: 0,
          sha256: sha256(documentBytes),
          mtimeMs: Math.trunc(stat.mtimeMs),
          // PDF has no extractor yet: claiming "extracted" would pretend understanding
          // that does not exist, so it stays at "file" until extraction lands.
          analysisLevel: language === "pdf" ? "file" : "extracted",
          parseError: null,
          text: null,
          documentBytes,
        });
        if (options.onProgress && files.length % 200 === 0) options.onProgress(files.length);
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) {
        ignore("too_large");
        continue;
      }
      let bytes: Buffer;
      if (stat.size <= MAX_PARSE_BYTES) {
        try {
          bytes = await fs.readFile(absolute);
        } catch {
          ignore("unreadable_file");
          continue;
        }
      } else {
        // Hash the readable window only for very large text-ish files; they are not
        // parsed and cannot become evidence, so a full read would be wasted I/O.
        try {
          const handle = await fs.open(absolute, "r");
          try {
            const buffer = Buffer.alloc(256 * 1024);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            bytes = buffer.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }
        } catch {
          ignore("unreadable_file");
          continue;
        }
      }
      const binary = bytes.includes(0);
      const text = binary ? null : bytes.toString("utf8");
      const head = text
        ?.split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      const role = binary
        ? "asset"
        : classifyFile({
            relPath: childRelative,
            name: entry.name,
            language,
            ...(head === undefined ? {} : { head }),
          });
      files.push({
        relPath: childRelative,
        role,
        language,
        bytes: stat.size,
        lines: text ? countLines(text) : 0,
        sha256: sha256(bytes),
        mtimeMs: Math.trunc(stat.mtimeMs),
        analysisLevel: binary ? "file" : analysisLevelOf(language, role),
        parseError: null,
        text,
        documentBytes: null,
      });
      if (options.onProgress && files.length % 200 === 0) options.onProgress(files.length);
    }
  }

  await walk("");
  if (!files.length)
    throw importFailed("No indexable source or document files were found in this directory.");
  return { rootPath: root, files, ignored, truncated };
}
