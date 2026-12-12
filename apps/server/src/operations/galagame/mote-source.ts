/**
 * Mote library → GalaGame corpus synthesis.
 *
 * A Mote workspace's read snapshots become a virtual document corpus: one
 * markdown file per resource. The resource title becomes the document's top
 * heading so the deterministic outline gains a real, human title instead of a
 * bare filename. The snapshot body is the content of record — evidence reads go
 * through gala_texts (same dual-track model as DOCX/EPUB), never back to a
 * directory that does not exist.
 *
 * Identity: relPath embeds the stable resource id plus a readable title slug, so
 * a re-import maps 1:1 onto the same file unless the title itself changed — and
 * a changed title means changed display context, which old citations should see
 * as staleness rather than silently re-binding.
 *
 * This module is pure: DB access lives in operations/library.ts (Mote side,
 * read-only) and the import transaction lives in import.ts.
 */
import { createHash } from "node:crypto";
import type { WorkspaceMaterial } from "../library.js";
import type { ScannedFile } from "./ingest/scanner.js";
import { countLines } from "./ingest/fingerprint.js";

/** Virtual root identity: one learning project per Mote workspace. */
export function moteWorkspaceRoot(workspaceId: string): string {
  return `mote-workspace:${workspaceId}`;
}

/** The workspace id embedded in a virtual root (`mote-workspace:<id>`). */
export function workspaceIdOfRoot(rootPath: string): string | null {
  const match = /^mote-workspace:([0-9a-f-]{36})$/.exec(rootPath);
  return match ? (match[1] ?? null) : null;
}

/**
 * The resource title of a synthesized mote document: its first `# ` heading,
 * which moteMaterialsToFiles wrote from the library title. Returns null for
 * structured (non-prose) bodies — they have no title line to claim.
 */
export function moteResourceTitleOf(text: string): string | null {
  const first = text.split("\n", 1)[0] ?? "";
  const match = /^# (.+)$/.exec(first.trimEnd());
  return match ? (match[1]?.trim() ?? null) : null;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function safeSlug(title: string): string {
  const slug = title
    .trim()
    .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "untitled";
}

function languageOfStructuredBody(body: string): "json" | "text" {
  try {
    JSON.parse(body);
    return "json";
  } catch {
    // Calling a non-JSON body "json" would fake structure it does not have.
    return "text";
  }
}

/**
 * Build the virtual file set from a workspace's materials.
 * - `page_text` bodies become markdown documents (role "doc"): they flow through
 *   the document outline path and gain teachable sections.
 * - `structured` bodies are kept verbatim as data (role "config"): searchable and
 *   citeable, honestly not prose.
 * - Empty bodies are skipped and counted — silently indexing an empty page would
 *   fake coverage.
 */
export function moteMaterialsToFiles(materials: WorkspaceMaterial[]): {
  files: ScannedFile[];
  skipped: Array<{ resourceId: string; title: string; reason: string }>;
} {
  const files: ScannedFile[] = [];
  const skipped: Array<{ resourceId: string; title: string; reason: string }> = [];
  const seen = new Set<string>();

  for (const material of materials) {
    if (seen.has(material.resourceId)) {
      skipped.push({ resourceId: material.resourceId, title: material.title, reason: "duplicate resource" });
      continue;
    }
    seen.add(material.resourceId);
    const body = material.body ?? "";
    if (body.trim().length === 0) {
      skipped.push({ resourceId: material.resourceId, title: material.title, reason: "empty snapshot body" });
      continue;
    }

    const isProse = material.materialKind === "page_text";
    // The synthesized document is what gets indexed and cited: heading from the
    // resource title, body verbatim from the snapshot.
    const text = isProse ? `# ${material.title.trim()}\n\n${body}` : body;
    const language = isProse ? "md" : languageOfStructuredBody(body);

    files.push({
      relPath: `mote/${material.resourceId}/${safeSlug(material.title)}.md`,
      role: isProse ? "doc" : "config",
      language,
      bytes: Buffer.byteLength(text, "utf8"),
      lines: countLines(text),
      // No original binary exists for a library snapshot; sha256 covers the
      // synthesized text that IS the citation coordinate system.
      sha256: sha256Text(text),
      mtimeMs: material.discoveredAt.getTime(),
      analysisLevel: "structure",
      parseError: null,
      text,
      documentBytes: null,
    });
  }
  return { files, skipped };
}
