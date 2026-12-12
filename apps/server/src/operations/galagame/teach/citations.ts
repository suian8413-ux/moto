/**
 * Citation parsing and verification. Fail-closed: a citation is only `valid` when the
 * file still hashes to what was indexed and the line range exists. Anything else is
 * reported with the reason, never silently dropped.
 */
import type { GalaCitation } from "@mote/contracts";
import { verifyEvidence, type EvidenceSourceText } from "../knowledge/evidence.js";
import { findFile } from "../knowledge/search.js";
import { extractedTextsFor } from "../store.js";
import { workspaceTitle } from "../../library.js";
import { moteResourceTitleOf, workspaceIdOfRoot } from "../mote-source.js";

export type ParsedCitation = { path: string; startLine: number; endLine: number };

// `[path:12-34]` and the single-line form `[path:12]`. Path may contain slashes and
// dots; the parser stops at the last colon so Windows-style drive letters stay intact.
const CITATION = /\[([^[\]\n]+?):(\d+)(?:-(\d+))?\]/g;

export function parseCitations(text: string): ParsedCitation[] {
  const out: ParsedCitation[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(CITATION)) {
    const rawPath = (match[1] ?? "")
      .trim()
      .replace(/^["'`]|["'`]$/g, "")
      .replace(/\\/g, "/");
    if (!rawPath) continue;
    const startLine = Number(match[2]);
    const endLine = match[3] ? Number(match[3]) : startLine;
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) continue;
    const key = `${rawPath}:${startLine}-${endLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: rawPath, startLine, endLine: Math.max(startLine, endLine) });
  }
  return out;
}

export async function verifyCitations(
  projectId: string,
  rootPath: string,
  citations: ParsedCitation[],
  inject?: {
    /** Pre-resolved extraction texts (tests); production resolves from the DB. */
    sources?: Map<string, EvidenceSourceText>;
    /** Pre-resolved file hashes (tests); production reads gala_files. */
    files?: Map<string, { sha256: string }>;
    /** Pre-resolved workspace display name (tests); production queries Mote read-only. */
    workspaceName?: string | null;
  },
): Promise<GalaCitation[]> {
  // Container documents are verified against the text snapshot that was indexed, not
  // against a re-decode of their bytes. Tests may inject the maps; production always
  // resolves them from the project's stored extraction snapshot.
  const extracted =
    inject?.sources ??
    (await extractedTextsFor(
      projectId,
      citations.map((citation) => citation.path),
    ));
  // Mote-sourced citations carry their library identity for display. One workspace
  // lookup per call, only when a mote/ file is actually involved; a deleted
  // workspace degrades to no name rather than a wrong one.
  const involvesMote = citations.some((citation) => citation.path.startsWith("mote/"));
  const workspaceId =
    inject?.workspaceName === undefined && involvesMote ? workspaceIdOfRoot(rootPath) : null;
  const workspaceName =
    inject?.workspaceName !== undefined
      ? inject.workspaceName
      : workspaceId
        ? await workspaceTitle(workspaceId)
        : undefined;
  const out: GalaCitation[] = [];
  for (const citation of citations) {
    const file = inject?.files
      ? (inject.files.get(citation.path) ?? null)
      : await findFile(projectId, citation.path);
    if (!file) {
      out.push({ ...citation, valid: false, reason: "missing" });
      continue;
    }
    const source: EvidenceSourceText | undefined = extracted.get(citation.path);
    const result = await verifyEvidence(
      rootPath,
      {
        kind: "file",
        path: citation.path,
        startLine: citation.startLine,
        endLine: citation.endLine,
        sha256: file.sha256,
      },
      source,
    );
    const display = displayMetaOf(citation.path, source, workspaceName);
    out.push(
      result.ok
        ? { ...citation, valid: true, reason: "ok", ...display }
        : { ...citation, valid: false, reason: result.reason, ...display },
    );
  }
  return out;
}

/**
 * Library identity of a `mote/…` citation: the resource title comes from the
 * synthesized document's own heading (the snapshot text), the workspace name is
 * resolved at most once per verifyCitations call. Non-mote files get nothing.
 */
function displayMetaOf(
  path: string,
  source: EvidenceSourceText | undefined,
  workspaceName: string | null | undefined,
): Pick<GalaCitation, "resourceTitle" | "sourceWorkspace"> {
  if (!path.startsWith("mote/")) return {};
  const resourceTitle = moteResourceTitleOf(source?.text ?? "") ?? undefined;
  return {
    ...(resourceTitle === undefined ? {} : { resourceTitle }),
    ...(workspaceName ? { sourceWorkspace: workspaceName } : {}),
  };
}

export function citationKey(citation: { path: string; startLine: number; endLine: number }): string {
  return `${citation.path}:${citation.startLine}-${citation.endLine}`;
}

/** One-line, human-readable summary used in the visible degradation notice. */
export function invalidSummary(citations: GalaCitation[]): string {
  return citations
    .filter((citation) => !citation.valid)
    .map(
      (citation) =>
        `${citation.path}:${citation.startLine}-${citation.endLine}（${citation.reason ?? "invalid"}）`,
    )
    .join("、");
}
