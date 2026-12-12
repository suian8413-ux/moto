import { AccessError, publicUrl, type Material } from "../operations/acquisition.js";
import type { Acquisition } from "../operations/explorer-operations.js";

type Candidate = { contentId: string; url: string; title: string; snippet: string };
export type Capture = {
  goal: string;
  materials: Array<Omit<Material, "materialKind"> & { id: string; materialKind: string }>;
  task: {
    id: string;
    actions: Array<{
      operation: string;
      inputSummary: Record<string, unknown>;
      resultSummary: (Record<string, unknown> & { candidates?: Candidate[] }) | null;
    }>;
  };
};
export type ReplayMode = "recorded-queries" | "fixed-pool";

// Bind bodies by recorded Fetch input and Snapshot ID, not redirect target or title.
export function frozenAcquisition(capture: Capture, mode: ReplayMode) {
  const searches = new Map<string, Candidate[]>();
  const materials = new Map<string, Material>();
  const snapshotById = new Map(capture.materials.map((m) => [m.id, m]));
  for (const { operation, inputSummary, resultSummary } of capture.task.actions) {
    if (
      operation === "explorer.search" &&
      typeof inputSummary.query === "string" &&
      resultSummary?.candidates &&
      !searches.has(inputSummary.query)
    )
      searches.set(inputSummary.query, resultSummary.candidates);
    if (operation !== "explorer.fetch" || resultSummary?.accessStatus !== "ok") continue;
    const body = snapshotById.get(String(resultSummary.snapshotId));
    if (!body || (body.materialKind !== "page_text" && body.materialKind !== "structured")) continue;
    if (typeof inputSummary.url !== "string") continue;
    const url = publicUrl(inputSummary.url);
    if (!materials.has(url))
      materials.set(url, {
        body: body.body,
        ...(typeof resultSummary.title === "string" ? { title: resultSummary.title } : {}),
        materialKind: body.materialKind,
        completeness: body.completeness,
        metadata: body.metadata,
      });
  }
  const allCandidates = [...new Map([...searches.values()].flat().map((c) => [c.url, c])).values()];
  // Stable first-seen pool for evaluation, independent of body availability.
  const hasBody = (c: Candidate) => materials.has(publicUrl(c.url));
  const fixedPool = allCandidates.slice(0, 8);
  const requests: Array<{
    operation: "search" | "read";
    input: string;
    outcome: "hit" | "empty" | "not_recorded" | "fixed_pool";
  }> = [];
  const acquisition: Acquisition = {
    search: async ({ query }) => {
      const candidates = mode === "fixed-pool" ? fixedPool : searches.get(query);
      requests.push({
        operation: "search",
        input: query,
        outcome:
          mode === "fixed-pool"
            ? "fixed_pool"
            : !candidates
              ? "not_recorded"
              : candidates.length
                ? "hit"
                : "empty",
      });
      if (!candidates)
        throw new Error("Query was not recorded in this capture; no external Search was made.");
      return candidates.slice(0, 8).map((c) => ({
        url: c.url,
        title: c.title,
        snippet: c.snippet,
        summary: "",
        content: "",
        rerank_score: 0,
        site_name: null,
        site_icon: null,
        date: null,
        authority: 0,
      }));
    },
    read: async (url) => {
      const material = materials.get(publicUrl(url));
      requests.push({ operation: "read", input: url, outcome: material ? "hit" : "not_recorded" });
      if (!material)
        throw new AccessError(
          "failed",
          "No body captured for this requested URL; no external request was made.",
        );
      return material;
    },
  };
  return {
    acquisition,
    requests,
    recordedQueryCount: searches.size,
    capturedBodyCount: materials.size,
    capturedCandidateCount: allCandidates.length,
    fixedPool: fixedPool.map((c) => ({ url: c.url, title: c.title, readableCapture: hasBody(c) })),
  };
}
