import { z } from "zod";

export const workspaceInputSchema = z
  .object({
    needText: z
      .string()
      .refine((text) => text.trim().length > 0)
      .optional(),
    informationGoalText: z
      .string()
      .refine((text) => text.trim().length > 0)
      .optional(),
  })
  .refine((value) => value.needText || value.informationGoalText, {
    message: "Provide a need or an information goal.",
  });
export const createWorkspaceInputSchema = workspaceInputSchema.extend({
  idempotencyKey: z.string().min(8).max(128),
});
export const workspaceUpdateSchema = workspaceInputSchema.extend({
  expectedIntentRevision: z.number().int().positive(),
});
export const workspaceSchema = z.object({
  id: z.string().uuid(),
  needText: z.string().nullable(),
  informationGoalText: z.string().nullable(),
  intentRevision: z.number().int().positive(),
  decisionRevision: z.number().int().positive().default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const resourceKindSchema = z.enum(["article", "project", "other"]);
// Material kind and completeness are two independent axes (DESIGN §1.6), so they are
// named once here and reused by every DTO and by the acquisition layer's own types.
export const materialKindSchema = z.enum(["search_result", "page_text", "structured"]);
export const completenessSchema = z.enum(["snippet", "partial", "full", "unknown"]);
export const accessStatusSchema = z.enum([
  "ok",
  "empty",
  "not_modified",
  "rate_limited",
  "login_required",
  "blocked",
  "unsupported",
  "failed",
]);
export const resourceCardSchema = z.object({
  resourceId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  kind: resourceKindSchema,
  title: z.string(),
  summary: z.string(),
  whyUseful: z.string(),
  sourceName: z.string().nullable(),
  sourceUrl: z.string().url(),
  discoveredAt: z.string(),
  material: z.object({
    kind: materialKindSchema,
    completeness: completenessSchema,
  }),
  feed: z.object({ firstPublishedSeq: z.number().int().positive(), firstPublishedAt: z.string() }).nullable(),
  flags: z
    .object({ bookmarked: z.boolean(), hidden: z.boolean(), readAt: z.string().nullable() })
    .default({ bookmarked: false, hidden: false, readAt: null }),
  current: z.boolean().default(true),
  externalPublishedAt: z.string().nullable().default(null),
  evidenceCount: z.number().int().nonnegative(),
  taskId: z.string().uuid(),
});
export const objectRefSchema = z.object({
  kind: z.enum(["resource", "source", "run", "content"]),
  id: z.string().uuid(),
  snapshotId: z.string().uuid().optional(),
});
export const actionSchema = z.object({
  id: z.string().uuid(),
  operation: z.string(),
  status: z.enum(["running", "succeeded", "failed", "canceled", "interrupted"]),
  inputSummary: z.record(z.string(), z.unknown()).nullable(),
  resultSummary: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
});
// One typed shape for the Run's own outcome, shared by the product Run view and Inspector.
// Unknown keys are stripped rather than rejected so historical summaries stay readable.
export const runUsageSchema = z.array(
  z.object({ operation: z.string(), count: z.number().int().nonnegative() }),
);
export const runResultSummarySchema = z.object({
  reason: z.enum(["goal_satisfied", "diminishing_returns", "budget_limit", "blocked"]).optional(),
  explanation: z.string().optional(),
  unfinishedLeadIds: z.array(z.string().uuid()).optional(),
  usage: runUsageSchema.optional(),
  error: z.string().optional(),
});
export const explorationTaskSchema = z.object({
  id: z.string().uuid(),
  kind: z.literal("exploration"),
  state: z.enum(["open", "paused", "succeeded", "failed", "canceled"]),
  workspaceId: z.string().uuid(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  resultSummary: runResultSummarySchema.nullable(),
  actions: z.array(actionSchema),
});
export const inspectorComponentStatusSchema = z.enum([
  "healthy",
  "active",
  "degraded",
  "unavailable",
  "stale",
  "unknown",
  "not_instrumented",
]);
export const inspectorComponentSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: inspectorComponentStatusSchema,
  observedAt: z.string().nullable(),
  detail: z.string().nullable(),
});
export const inspectorExplorationSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  workspaceTitle: z.string(),
  intentRevision: z.number().int().nullable(),
  state: z.enum(["open", "paused", "succeeded", "failed", "canceled"]),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
});
const inspectorTransferBase = z.object({ ref: objectRefSchema, at: z.string() });
export const inspectorTransferSchema = z.discriminatedUnion("kind", [
  inspectorTransferBase.extend({
    kind: z.literal("snapshot"),
    evidence: z.enum(["read", "historical_candidate"]),
    completeness: z.string(),
  }),
  inspectorTransferBase.extend({ kind: z.literal("assessment") }),
  inspectorTransferBase.extend({ kind: z.literal("publication") }),
]);
export const inspectorRunSchema = inspectorExplorationSummarySchema.extend({
  resultSummary: z.record(z.string(), z.unknown()).nullable(),
  summary: runResultSummarySchema.nullable(),
  actions: z.array(actionSchema),
  transfers: z.array(inspectorTransferSchema),
  execution: z.enum(["queued", "running", "unconfirmed", "finished"]),
});
export const inspectorExplorationPageSchema = z.object({
  items: z.array(inspectorExplorationSummarySchema),
  nextCursor: z.string().uuid().nullable(),
});
export const inspectorOverviewSchema = z.object({
  observedAt: z.string(),
  components: z.array(inspectorComponentSchema),
  runs: z.array(inspectorRunSchema),
});
export const healthSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  database: z.enum(["ready", "unavailable"]),
  worker: z.enum(["ready", "unavailable"]),
  devTools: z.boolean(),
});
export type WorkspaceInput = z.infer<typeof workspaceInputSchema>;
export type CreateWorkspaceInput = z.infer<typeof createWorkspaceInputSchema>;
export type WorkspaceUpdate = z.infer<typeof workspaceUpdateSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type ResourceCard = z.infer<typeof resourceCardSchema>;
export type ExplorationTask = z.infer<typeof explorationTaskSchema>;
export type Health = z.infer<typeof healthSchema>;
export type InspectorOverview = z.infer<typeof inspectorOverviewSchema>;
export type InspectorExplorationPage = z.infer<typeof inspectorExplorationPageSchema>;
export type InspectorRun = z.infer<typeof inspectorRunSchema>;
export type InspectorComponent = z.infer<typeof inspectorComponentSchema>;
export type MaterialKind = z.infer<typeof materialKindSchema>;
export type Completeness = z.infer<typeof completenessSchema>;
export type AccessStatus = z.infer<typeof accessStatusSchema>;

// Application contracts: HTTP and Pi parameters derive from these schemas.
export const runRequestSchema = z.object({ idempotencyKey: z.string().min(8).max(128) });
export const evidenceRefSchema = z.object({
  kind: z.enum(["workspace", "action", "snapshot"]),
  id: z.string().uuid(),
});
export const planInputSchema = z.object({
  kind: z.enum(["query", "url", "source"]),
  target: z.string().trim().min(1).max(1000),
  reason: z.string().trim().min(1).max(1000),
  evidenceRefs: z.array(evidenceRefSchema).min(1).max(12),
});
export const planChangeSchema = z.object({
  leadId: z.string().uuid(),
  status: z.enum(["pending", "completed", "deferred"]),
  reason: z.string().trim().min(1).max(1000),
});
export const leadSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  kind: z.string(),
  target: z.string(),
  reason: z.string(),
  status: z.enum(["pending", "running", "completed", "deferred", "failed"]),
  evidenceRefs: z.array(evidenceRefSchema),
  yield: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export const searchToolSchema = z.object({
  query: z.string().trim().min(1).max(128),
  leadId: z.string().uuid(),
});
export const readToolSchema = z.object({
  contentId: z.string().uuid(),
  leadId: z.string().uuid().optional(),
});
export const exploreToolSchema = z.object({
  snapshotId: z.string().uuid(),
  leadId: z.string().uuid().optional(),
});
export const savedMaterialSchema = z.object({ snapshotId: z.string().uuid() });
export const historyLookupSchema = z
  .object({
    kind: z.enum(["resource", "assessment", "material", "lead", "feedback", "action"]),
    query: z.string().trim().min(1).max(160).optional().describe("Literal text, case insensitive"),
    id: z.string().uuid().optional().describe("Exact object ID in the selected category"),
    limit: z.number().int().min(1).max(12).optional(),
  })
  .refine((input) => input.query !== undefined || input.id !== undefined, {
    message: "Provide a literal query or exact object ID; unfiltered history listing is not supported.",
  });
export const submitAssessmentSchema = z
  .object({
    logicalKey: z.string().trim().min(8).max(128),
    snapshotId: z.string().uuid(),
    verdict: z.enum(["accept", "reject", "uncertain"]),
    retain: z.boolean(),
    publish: z.boolean(),
    kind: resourceKindSchema,
    title: z.string().trim().min(1).max(240),
    summary: z.string().trim().min(1).max(1200),
    whyUseful: z.string().trim().min(1).max(1000),
    evidence: z.string().trim().min(1).max(1000),
    novelty: z.string().trim().min(1).max(1000),
    limitations: z.string().trim().max(1000),
  })
  .refine((value) => (value.verdict === "accept" ? value.retain : !value.retain && !value.publish), {
    message: "Accepted material must be retained; reject and uncertain must retain and publish nothing.",
  });
export const finishRunSchema = z.object({
  reason: z.enum(["goal_satisfied", "diminishing_returns", "budget_limit", "blocked"]),
  explanation: z.string().trim().min(1).max(1500),
});
export const feedbackInputSchema = z
  .object({
    userActionId: z.string().uuid(),
    kind: z.enum(["requirement", "positive", "negative"]),
    text: z
      .string()
      .min(1)
      .max(2000)
      .refine((text) => text.trim().length > 0),
    resourceId: z.string().uuid().optional(),
    expectedDecisionRevision: z.number().int().positive().optional(),
  })
  .refine((v) => v.kind !== "requirement" || v.expectedDecisionRevision !== undefined, {
    message: "An explicit requirement needs the expected decision revision.",
  });
export const resourceFlagsSchema = z
  .object({
    bookmarked: z.boolean().optional(),
    hidden: z.boolean().optional(),
    read: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0);
export const discoveryPageSchema = z.object({
  intentRevision: z.number().int().positive(),
  decisionRevision: z.number().int().positive(),
  items: z.array(resourceCardSchema),
  upperSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  nextBefore: z.number().int().positive().nullable(),
  nextOffset: z.number().int().nonnegative().nullable().default(null),
});
// HTTP query strings for the resource list. Bounds are part of the contract so a
// malformed cursor or an oversized search term is rejected before touching the database.
const cursorQuery = (max: number, min = 0) =>
  z
    .string()
    .regex(/^\d+$/, "Cursor must be a non-negative integer.")
    .refine((value) => Number(value) >= min && Number(value) <= max, "Cursor is out of range.")
    .transform(Number);
export const resourceQuerySchema = z.object({
  upper: cursorQuery(2_147_483_647).optional(),
  before: cursorQuery(2_147_483_647, 1).optional(),
  offset: cursorQuery(10_000).optional(),
  limit: cursorQuery(50, 1).optional(),
  mode: z.enum(["discovery", "all", "bookmarks", "hidden"]).default("discovery"),
  q: z.string().max(200, "Search text must be at most 200 characters.").optional(),
});
export const resourceDetailSchema = z.object({
  card: resourceCardSchema,
  assessmentId: z.string().uuid().nullable(),
  snapshotId: z.string().uuid(),
  body: z.string(),
  evidence: z.string(),
  novelty: z.string().nullable(),
  limitations: z.string().nullable(),
  retrievedAt: z.string(),
  assessmentRevision: z.object({ intent: z.number().int(), decision: z.number().int() }),
});
export const workspaceActivitySchema = z.object({
  runs: z.array(explorationTaskSchema),
  leads: z.array(leadSchema),
  requirements: z.array(z.object({ id: z.string().uuid(), text: z.string(), createdAt: z.string() })),
});
// Voice output (DEVELOPMENT §6.2 POST /api/tts, §6.3 sentence-at-a-time synthesis).
// The browser receives one complete, independently playable segment per sentence and
// hands it to the audio queue; it never stitches arbitrary byte chunks of a stream.
export const ttsRequestSchema = z.object({
  text: z.string().trim().min(1).max(500),
  textLang: z.string().min(2).max(16).default("zh"),
  promptLang: z.string().min(2).max(16).default("zh"),
  speedFactor: z.number().min(0.5).max(2).default(1),
});
export const ttsErrorSchema = z.object({ error: z.string() });
export type TtsRequest = z.infer<typeof ttsRequestSchema>;
export type SubmitAssessment = z.infer<typeof submitAssessmentSchema>;
export type PlanInput = z.infer<typeof planInputSchema>;
export type FeedbackInput = z.infer<typeof feedbackInputSchema>;
export type ResourceQuery = z.infer<typeof resourceQuerySchema>;
export type RunResultSummary = z.infer<typeof runResultSummarySchema>;

// ─────────────────────────────────────────────────────────────────────────────
// GalaGame: the knowledge-learning module inside Mote (docs/engineering/
// GALAGAME_INTEGRATION.md). One contract source for HTTP, Pi tools and the UI.
// ─────────────────────────────────────────────────────────────────────────────

// Roles are the only lever that keeps vendored trees (Mote's 4,087-file Python
// voice service) out of the teaching outline; nothing else may silently grade them.
export const galaFileRoleSchema = z.enum([
  "source",
  "doc",
  "config",
  "test",
  "generated",
  "vendor",
  "asset",
  "unknown",
]);
export const galaLanguageSchema = z.enum([
  "ts",
  "tsx",
  "js",
  "jsx",
  "json",
  "md",
  "python",
  "css",
  "yaml",
  // Plain-text and HTML corpora are first-class learning material: a book, a notes
  // folder or an exported manual has no package.json and must still be teachable.
  "text",
  "html",
  // Container formats whose text is extracted at import time (line numbers then refer to
  // the extracted text; the file hash still covers the original bytes).
  "pdf",
  "docx",
  "epub",
  "other",
]);
// "ast" = symbols extracted, "structure" = headings/keys only, "file" = name+size only,
// "extracted" = text extracted from a container (DOCX/EPUB/PDF).
export const galaAnalysisLevelSchema = z.enum(["ast", "structure", "extracted", "file"]);
export const galaProjectStatusSchema = z.enum(["importing", "ready", "failed"]);
export const galaUnitKindSchema = z.enum([
  "orientation",
  "run",
  "structure",
  "chapter",
  "data",
  "flow",
  "mechanism",
  "quality",
  "gap",
]);
export const galaChunkKindSchema = z.enum(["symbol", "doc_section", "file_head"]);

// The single citation unit for the whole module: a file range plus the hash that
// proves which version was read. Verification is fail-closed (see teach/evidence).
export const galaEvidenceRefSchema = z.object({
  kind: z.enum(["file", "symbol", "doc_section"]),
  path: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  sha256: z.string().length(64),
  excerpt: z.string().max(600).optional(),
});
export const galaCitationSchema = z.object({
  path: z.string(),
  startLine: z.number().int(),
  endLine: z.number().int(),
  valid: z.boolean(),
  reason: z.enum(["ok", "hash_changed", "out_of_range", "missing"]).optional(),
  // Mote-sourced files carry their library identity so the UI can show a human
  // title instead of the synthetic `mote/<resourceId>/<slug>.md` path.
  resourceTitle: z.string().optional(),
  sourceWorkspace: z.string().optional(),
});

export const galaProjectStatsSchema = z.object({
  files: z.number().int().nonnegative(),
  ignored: z.number().int().nonnegative(),
  byRole: z.record(z.string(), z.number().int().nonnegative()),
  byLanguage: z.record(z.string(), z.number().int().nonnegative()),
  symbols: z.number().int().nonnegative(),
  docSections: z.number().int().nonnegative(),
  imports: z.number().int().nonnegative(),
  chunks: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
  indexDurationMs: z.number().int().nonnegative(),
  // Only present for mote_workspace corpora: honest accounting of what the
  // workspace library contributed and what was skipped (never silently dropped).
  mote: z
    .object({
      resources: z.number().int().nonnegative(),
      indexed: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
      workspaceId: z.string().uuid(),
    })
    .optional(),
});
export const galaModuleSchema = z.object({
  name: z.string(),
  kind: z.enum(["app", "package", "service", "scripts", "docs", "root"]),
  rootRelPath: z.string(),
  layer: z.enum(["api", "worker", "ui", "contracts", "tooling", "external", "unknown"]),
  fileCount: z.number().int().nonnegative(),
});
export const galaEntrypointSchema = z.object({
  path: z.string(),
  origin: z.enum(["bin", "main", "script", "convention"]),
  detail: z.string(),
});
// Every profile field comes from structured facts (file paths, package.json,
// import graph). No model judgement is allowed into this object.
export const galaProfileSchema = z.object({
  modules: z.array(galaModuleSchema),
  entrypoints: z.array(galaEntrypointSchema),
  dependencies: z.array(z.object({ name: z.string(), category: z.string(), source: z.string() })),
  capabilities: z.array(
    z.object({ id: z.string(), label: z.string(), evidence: z.array(galaEvidenceRefSchema) }),
  ),
  scripts: z.array(z.object({ name: z.string(), command: z.string(), module: z.string() })),
  importGraph: z.object({
    edges: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    external: z.number().int().nonnegative(),
    completeness: z.number().min(0).max(1),
  }),
  languages: z.record(z.string(), z.number().int().nonnegative()),
});
export const galaProjectSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  rootPath: z.string(),
  // Where the learning materials came from: an independent local directory or a
  // read-only projection of one Mote workspace's library snapshots.
  sourceKind: z.enum(["directory", "mote_workspace"]),
  status: galaProjectStatusSchema,
  schemaVersion: z.number().int().positive(),
  stats: galaProjectStatsSchema,
  profile: galaProfileSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const galaProjectInputSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("directory").default("directory"),
    rootPath: z.string().trim().min(1).max(1000),
    name: z.string().trim().min(1).max(120).optional(),
  }),
  z.object({
    source: z.literal("mote_workspace"),
    // One GalaGame learning project per Mote workspace: re-importing the same
    // workspace is an idempotent rebuild, never a second project.
    workspaceId: z.string().uuid(),
    name: z.string().trim().min(1).max(120).optional(),
  }),
]);

export const galaUnitSchema = z.object({
  id: z.string().uuid(),
  order: z.number().int().nonnegative(),
  kind: galaUnitKindSchema,
  title: z.string(),
  summary: z.string(),
  learningGoals: z.array(z.string()),
  evidenceRefs: z.array(galaEvidenceRefSchema),
  dependsOn: z.array(z.string().uuid()),
  source: z.enum(["deterministic"]),
});
export const galaOutlineSchema = z.object({
  projectId: z.string().uuid(),
  units: z.array(galaUnitSchema),
});

export const galaFileEntrySchema = z.object({
  path: z.string(),
  role: galaFileRoleSchema,
  language: galaLanguageSchema,
  bytes: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
  analysisLevel: galaAnalysisLevelSchema,
  parseError: z.string().nullable(),
});
export const galaFilesSchema = z.object({
  projectId: z.string().uuid(),
  total: z.number().int().nonnegative(),
  groups: z.array(z.object({ role: galaFileRoleSchema, count: z.number().int().nonnegative() })),
  files: z.array(galaFileEntrySchema),
});

export const galaSearchHitSchema = z.object({
  kind: galaChunkKindSchema,
  path: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  score: z.number(),
  matched: z.array(z.string()),
  excerpt: z.string().max(700),
  sha256: z.string().length(64),
});
export const galaSearchSchema = z.object({
  query: z.string(),
  totalCandidates: z.number().int().nonnegative(),
  hits: z.array(galaSearchHitSchema),
});

export const galaEvidenceSchema = z.object({
  path: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  sha256: z.string(),
  expected: z.string(),
  stale: z.boolean(),
  fileLines: z.number().int().nonnegative(),
  content: z.string(),
  // Present only for container documents: which extractor produced the text and where
  // the cited lines sit in the original (page range / chapter title).
  extractor: z.string().optional(),
  locator: z.string().optional(),
  // Mote-sourced files: the library resource title and the workspace it came from.
  resourceTitle: z.string().optional(),
  sourceWorkspace: z.string().optional(),
});
export const galaEvidenceQuerySchema = z.object({
  path: z.string().min(1).max(1000),
  start: z.string().regex(/^\d+$/).optional(),
  end: z.string().regex(/^\d+$/).optional(),
});

// Model availability is part of the UI contract: the view shows a real degradation banner
// instead of discovering a missing key by clicking "explain".
export const galaStatusSchema = z.object({
  llm: z.discriminatedUnion("available", [
    z.object({
      available: z.literal(true),
      model: z.object({ provider: z.string(), id: z.string() }),
    }),
    z.object({ available: z.literal(false), reason: z.string() }),
  ]),
});

export const galaLessonSchema = z.object({
  id: z.string().uuid(),
  unitId: z.string().uuid(),
  body: z.string(),
  citations: z.array(galaCitationSchema),
  model: z.object({ provider: z.string(), id: z.string() }).nullable(),
  // A degraded lesson is still a lesson: it lists verified evidence and says so,
  // rather than presenting unverified prose as teaching.
  degradedFrom: z.enum(["llm_failed", "citation_invalid", "no_api_key"]).nullable(),
  createdAt: z.string(),
});
export const galaLessonRequestSchema = z.object({
  unitId: z.string().uuid(),
  regenerate: z.boolean().optional(),
});

export const galaMessageSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  citations: z.array(galaCitationSchema),
  toolCalls: z.array(z.object({ name: z.string(), input: z.string(), resultSummary: z.string() })),
  createdAt: z.string(),
});
export const galaConversationSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  unitId: z.string().uuid().nullable(),
  messages: z.array(galaMessageSchema),
  createdAt: z.string(),
});
export const galaConversationInputSchema = z.object({
  unitId: z.string().uuid().optional(),
});
export const galaAskInputSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  unitId: z.string().uuid().optional(),
});

// Retrieval tools exposed to the teaching agent. Their JSON Schema is derived with
// z.toJSONSchema, exactly like Explorer's tools, so there is one contract source.
export const galaSearchToolSchema = z.object({
  query: z.string().trim().min(1).max(160),
  limit: z.number().int().min(1).max(12).optional(),
});
export const galaSymbolToolSchema = z.object({
  name: z.string().trim().min(1).max(160),
  limit: z.number().int().min(1).max(12).optional(),
});
export const galaSliceToolSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});

export const galaErrorCodeSchema = z.enum([
  "invalid_input",
  "not_found",
  "evidence_stale",
  "import_failed",
  "llm_unavailable",
  // The index is being rebuilt right now (or a previous rebuild failed): teaching
  // against a half-built index would cite line numbers that no longer exist.
  "project_not_ready",
  "internal",
]);
export const galaErrorSchema = z.object({
  error: z.object({ code: galaErrorCodeSchema, message: z.string() }),
});

// ─────────────────────────────────────────────────────────────────────────────
// Unified memory (DESIGN.md §14, docs/engineering/MEMORY_FRAMEWORK.md).
// Four layers with hard scope rules; provenance and replacement chains are part
// of the contract so the UI can show where a memory came from and what replaced it.
// ─────────────────────────────────────────────────────────────────────────────
export const memoryLayerSchema = z.enum(["global", "workspace", "learning", "session"]);
export const memoryKindSchema = z.enum([
  "fact",
  "preference",
  "goal",
  "progress",
  "understanding",
  "question",
  "note",
  // A diagnosed wrong belief about the material (from model assessment when a key is
  // configured, or user speech). Drives the "misconceived" understanding state.
  "misconception",
]);
export const memoryOriginSchema = z.enum(["user", "ai", "derived", "shared"]);
export const memorySourceTypeSchema = z.enum([
  "manual",
  "qa",
  "lesson",
  "progress_mark",
  "share",
  "promote",
  "extraction",
]);
export const memoryStatusSchema = z.enum(["active", "superseded", "expired", "archived"]);
export const memorySchema = z.object({
  id: z.string().uuid(),
  layer: memoryLayerSchema,
  kind: memoryKindSchema,
  content: z.string(),
  status: memoryStatusSchema,
  workspaceId: z.string().uuid().nullable(),
  projectId: z.string().uuid().nullable(),
  unitId: z.string().uuid().nullable(),
  sessionKey: z.string().nullable(),
  origin: memoryOriginSchema,
  sourceType: memorySourceTypeSchema,
  sourceId: z.string().uuid().nullable(),
  conversationId: z.string().uuid().nullable(),
  confidence: z.number().int().min(0).max(100),
  conflictKey: z.string().nullable(),
  supersededBy: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string().nullable(),
});
// What record/update surface when a new memory collided with existing ones:
// superseded=true → the old row was replaced (chain kept); superseded=false → the
// collision was NOT resolved automatically (blocked inferred write, or a mid-band
// similarity the system cannot confirm) and both rows stay. similarity (0–1, when
// lexical comparison applied) lets the UI explain why.
export const memoryConflictSchema = z.object({
  id: z.string().uuid(),
  content: z.string(),
  origin: memoryOriginSchema,
  superseded: z.boolean(),
  similarity: z.number().min(0).max(1).optional(),
});
export const memoryCreateInputSchema = z
  .object({
    layer: memoryLayerSchema,
    kind: memoryKindSchema,
    content: z.string().trim().min(1).max(2000),
    workspaceId: z.string().uuid().optional(),
    projectId: z.string().uuid().optional(),
    unitId: z.string().uuid().optional(),
    sessionKey: z.string().trim().min(1).max(200).optional(),
  })
  .refine(
    (input) =>
      input.layer === "global" ||
      (input.layer === "workspace" && !!input.workspaceId) ||
      (input.layer === "learning" && !!input.projectId) ||
      (input.layer === "session" && !!input.sessionKey),
    { message: "Layer and scope keys do not match." },
  );
export const memoryUpdateInputSchema = z.object({
  content: z.string().trim().min(1).max(2000).optional(),
  status: z.enum(["active", "archived"]).optional(),
});
export const memoryShareInputSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("global") }),
  z.object({ target: z.literal("workspace"), workspaceId: z.string().uuid() }),
]);
export const memoryListSchema = z.object({
  items: z.array(memorySchema),
  total: z.number().int(),
});
export const memoryStatsSchema = z.object({
  layers: z.array(
    z.object({
      layer: memoryLayerSchema,
      active: z.number().int(),
      superseded: z.number().int(),
      archived: z.number().int(),
    }),
  ),
});
// GalaGame learning progress: user-explicit unit marks kept as LEARNING memories.
export const teachingStrategyLabelSchema: Record<TeachingStrategy, string> = {
  direct: "直接讲解",
  layered: "分层拆解",
  analogy: "类比解释",
  case: "实际案例",
  derivation: "数学推导",
  counterexample: "反例与边界",
  socratic: "引导式提问",
  exercise: "练习与复盘",
};
export const galaProgressMarkSchema = z.object({
  status: z.enum(["learning", "understood", "confused"]),
  note: z.string().trim().max(2000).optional(),
});
// Evidence-driven understanding states (DESIGN.md §14 companion, tutor engine).
// "misconceived" requires actual misconception records — never inferred from a mark alone.
export const understandingStateSchema = z.enum([
  "unexposed",
  "learning",
  "partial",
  "misconceived",
  "mastered",
  "transferable",
]);
export type UnderstandingState = z.infer<typeof understandingStateSchema>;
export const teachingStrategySchema = z.enum([
  "direct",
  "layered",
  "analogy",
  "case",
  "derivation",
  "counterexample",
  "socratic",
  "exercise",
]);
export type TeachingStrategy = z.infer<typeof teachingStrategySchema>;
export const nextStepSchema = z.object({
  unitId: z.string().uuid(),
  reason: z.enum(["misconception", "clarify", "review", "continue", "start"]),
});
export const galaUnitProgressSchema = z.object({
  unitId: z.string().uuid(),
  status: z.enum(["not_started", "learning", "understood", "confused"]),
  understanding: understandingStateSchema,
  misconceptionCount: z.number().int(),
  note: z.string().nullable(),
  markedAt: z.string().nullable(),
  lessonGenerated: z.boolean(),
  questionCount: z.number().int(),
  conversationCount: z.number().int(),
  // True when this unit was marked understood long enough ago to deserve review.
  reviewDue: z.boolean(),
});
// Where the learner left off (deterministic, from real activity) and the questions
// still open — the "continue learning" anchor and the visible blind-spot list.
export const galaLastActivitySchema = z.object({
  unitId: z.string().uuid().nullable(),
  reason: z.enum(["progress", "question", "conversation"]),
  at: z.string(),
});
export const galaOpenQuestionSchema = z.object({
  unitId: z.string().uuid().nullable(),
  content: z.string(),
  askedAt: z.string(),
});
export const galaProgressSchema = z.object({
  projectId: z.string().uuid(),
  units: z.array(galaUnitProgressSchema),
  lastActivity: galaLastActivitySchema.nullable(),
  openQuestions: z.array(galaOpenQuestionSchema),
  // The tutor engine's recommendation for what to study next, with its reason.
  nextStep: nextStepSchema.nullable(),
});

export type GalaFileRole = z.infer<typeof galaFileRoleSchema>;
export type GalaLanguage = z.infer<typeof galaLanguageSchema>;
export type GalaAnalysisLevel = z.infer<typeof galaAnalysisLevelSchema>;
export type GalaUnitKind = z.infer<typeof galaUnitKindSchema>;
export type GalaChunkKind = z.infer<typeof galaChunkKindSchema>;
export type GalaEvidenceRef = z.infer<typeof galaEvidenceRefSchema>;
export type GalaCitation = z.infer<typeof galaCitationSchema>;
export type GalaProject = z.infer<typeof galaProjectSchema>;
export type GalaProjectStats = z.infer<typeof galaProjectStatsSchema>;
export type GalaProfile = z.infer<typeof galaProfileSchema>;
export type GalaUnit = z.infer<typeof galaUnitSchema>;
export type GalaOutline = z.infer<typeof galaOutlineSchema>;
export type GalaFileEntry = z.infer<typeof galaFilesSchema>["files"][number];
export type GalaSearchHit = z.infer<typeof galaSearchHitSchema>;
export type GalaSearch = z.infer<typeof galaSearchSchema>;
export type GalaEvidence = z.infer<typeof galaEvidenceSchema>;
export type GalaLesson = z.infer<typeof galaLessonSchema>;
export type GalaMessage = z.infer<typeof galaMessageSchema>;
export type GalaConversation = z.infer<typeof galaConversationSchema>;
export type GalaErrorCode = z.infer<typeof galaErrorCodeSchema>;
export type MemoryLayer = z.infer<typeof memoryLayerSchema>;
export type MemoryKind = z.infer<typeof memoryKindSchema>;
export type MemoryOrigin = z.infer<typeof memoryOriginSchema>;
export type MemorySourceType = z.infer<typeof memorySourceTypeSchema>;
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;
export type Memory = z.infer<typeof memorySchema>;
export type MemoryConflict = z.infer<typeof memoryConflictSchema>;
export type MemoryCreateInput = z.infer<typeof memoryCreateInputSchema>;
export type MemoryUpdateInput = z.infer<typeof memoryUpdateInputSchema>;
export type MemoryShareInput = z.infer<typeof memoryShareInputSchema>;
export type MemoryStats = z.infer<typeof memoryStatsSchema>;
export type GalaProgressMark = z.infer<typeof galaProgressMarkSchema>;
export type GalaUnitProgress = z.infer<typeof galaUnitProgressSchema>;
export type GalaProgress = z.infer<typeof galaProgressSchema>;
