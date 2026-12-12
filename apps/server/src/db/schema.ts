import {
  pgTable,
  text,
  timestamp,
  uuid,
  integer,
  jsonb,
  boolean,
  bigint,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const workspaces = pgTable("workspaces", {
  id: uuid("id").defaultRandom().primaryKey(),
  needText: text("need_text"),
  informationGoalText: text("information_goal_text"),
  intentRevision: integer("intent_revision").notNull().default(1),
  decisionRevision: integer("decision_revision").notNull().default(1),
  publicationCount: integer("publication_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: text("kind").notNull(),
    state: text("state").notNull().default("open"),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    intentRevision: integer("intent_revision"),
    decisionRevision: integer("decision_revision"),
    // Which pg-boss queue owns this task. Isolated verification queues must not be
    // reconciled or judged by the long-running development worker.
    queueName: text("queue_name"),
    budget: jsonb("budget")
      .$type<Record<string, number>>()
      .notNull()
      .default({ search: 6, read: 12, explore: 6, model: 24, seconds: 600 }),
    idempotencyKey: text("idempotency_key").notNull(),
    jobId: text("job_id"),
    resultSummary: jsonb("result_summary").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("tasks_idempotency_key_uq").on(table.idempotencyKey),
    index("tasks_workspace_kind_state_created_idx").on(
      table.workspaceId,
      table.kind,
      table.state,
      table.createdAt,
    ),
    index("tasks_kind_state_queue_idx").on(table.kind, table.state, table.queueName),
  ],
);
export const actionRecords = pgTable(
  "action_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    operation: text("operation").notNull(),
    jobId: text("job_id"),
    retryCount: integer("retry_count"),
    leadId: uuid("lead_id"),
    status: text("status").notNull(),
    inputSummary: jsonb("input_summary").$type<Record<string, unknown>>(),
    resultSummary: jsonb("result_summary").$type<Record<string, unknown>>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    index("action_records_task_operation_started_idx").on(table.taskId, table.operation, table.startedAt),
    index("action_records_task_status_idx").on(table.taskId, table.status),
  ],
);
export const workerHeartbeats = pgTable("worker_heartbeats", {
  id: text("id").primaryKey(),
  healthy: boolean("healthy").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const resources = pgTable("resources", {
  id: uuid("id").defaultRandom().primaryKey(),
  canonicalUrl: text("canonical_url").notNull().unique(),
  contentId: uuid("content_id").references(() => contents.id),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  sourceName: text("source_name"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export const snapshots = pgTable(
  "snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    contentId: uuid("content_id").references(() => contents.id),
    fingerprint: text("fingerprint"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    resourceId: uuid("resource_id").references(() => resources.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    materialKind: text("material_kind").notNull(),
    completeness: text("completeness").notNull(),
    body: text("body").notNull(),
    retrievedAt: timestamp("retrieved_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("snapshots_content_fingerprint_uq").on(table.contentId, table.fingerprint),
    index("snapshots_task_idx").on(table.taskId),
    index("snapshots_content_idx").on(table.contentId),
  ],
);
export const assessments = pgTable(
  "assessments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    resourceId: uuid("resource_id").references(() => resources.id, { onDelete: "cascade" }),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => snapshots.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    verdict: text("verdict").notNull(),
    logicalKey: text("logical_key"),
    intentRevision: integer("intent_revision"),
    decisionRevision: integer("decision_revision"),
    summary: text("summary"),
    title: text("title"),
    kind: text("kind"),
    whyUseful: text("why_useful"),
    novelty: text("novelty"),
    limitations: text("limitations"),
    retain: boolean("retain").notNull().default(false),
    publish: boolean("publish").notNull().default(false),
    evidence: text("evidence").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("assessments_task_logical_key_uq").on(table.taskId, table.logicalKey),
    index("assessments_workspace_created_idx").on(table.workspaceId, table.createdAt),
  ],
);
export const workspaceResources = pgTable(
  "workspace_resources",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    resourceId: uuid("resource_id")
      .notNull()
      .references(() => resources.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => snapshots.id, { onDelete: "cascade" }),
    summary: text("summary").notNull(),
    assessmentId: uuid("assessment_id").references(() => assessments.id),
    intentRevision: integer("intent_revision"),
    decisionRevision: integer("decision_revision"),
    bookmarked: boolean("bookmarked").notNull().default(false),
    hidden: boolean("hidden").notNull().default(false),
    readAt: timestamp("read_at", { withTimezone: true }),
    whyUseful: text("why_useful").notNull(),
    firstPublishedSeq: integer("first_published_seq"),
    firstPublishedAt: timestamp("first_published_at", { withTimezone: true }),
    discoveredAt: timestamp("discovered_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("workspace_resources_pk").on(table.workspaceId, table.resourceId),
    uniqueIndex("workspace_resources_publication_seq_uq").on(table.workspaceId, table.firstPublishedSeq),
  ],
);

export const contents = pgTable("contents", {
  id: uuid("id").defaultRandom().primaryKey(),
  canonicalUrl: text("canonical_url").notNull().unique(),
  title: text("title").notNull(),
  provider: text("provider").notNull(),
  sourceName: text("source_name"),
  externalPublishedAt: timestamp("external_published_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export const leads = pgTable(
  "leads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    target: text("target").notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("pending"),
    evidenceRefs: jsonb("evidence_refs")
      .$type<Array<{ kind: "workspace" | "action" | "snapshot"; id: string }>>()
      .notNull(),
    yield: integer("yield").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("leads_workspace_target_uq").on(t.workspaceId, t.kind, t.target),
    index("leads_workspace_status_updated_idx").on(t.workspaceId, t.status, t.updatedAt),
  ],
);
export const feedback = pgTable(
  "feedback",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userActionId: uuid("user_action_id").notNull().unique(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    resourceId: uuid("resource_id").references(() => resources.id),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    decisionRevision: integer("decision_revision").notNull(),
    intentRevision: integer("intent_revision"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("feedback_workspace_kind_intent_idx").on(table.workspaceId, table.kind, table.intentRevision),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// GalaGame: the knowledge-learning module (docs/engineering/GALAGAME_INTEGRATION.md).
// These tables are additive: no existing table, migration or index is altered.
// Raw source files are never copied here — only the read-only manifest (path, hash,
// size) and derived analysis. Deleting every gala_* row rebuilds from the directory.
// ─────────────────────────────────────────────────────────────────────────────

export const galaProjects = pgTable("gala_projects", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  // The imported directory is the identity of a learning project: re-importing the
  // same root is an idempotent rebuild, never a second project.
  // For Mote-sourced corpora the same column carries a virtual identity
  // ("mote-workspace:<workspaceId>") and sourceKind says where materials came from.
  rootPath: text("root_path").notNull().unique(),
  // "directory": files imported from a local folder (independent import path).
  // "mote_workspace": a read-only projection of one Mote workspace's library
  // snapshots. GalaGame never writes Mote tables; the index here is a rebuildable
  // materialized copy and learning records live only in gala_*.
  sourceKind: text("source_kind").notNull().default("directory"),
  status: text("status").notNull().default("importing"),
  schemaVersion: integer("schema_version").notNull().default(1),
  stats: jsonb("stats").$type<Record<string, unknown>>().notNull().default({}),
  profile: jsonb("profile").$type<Record<string, unknown> | null>(),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export const galaFiles = pgTable(
  "gala_files",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    // POSIX separators, relative to the project root; the absolute path lives only on
    // the project row and is never returned to the browser.
    relPath: text("rel_path").notNull(),
    role: text("role").notNull(),
    language: text("language").notNull(),
    bytes: integer("bytes").notNull(),
    lines: integer("lines").notNull(),
    sha256: text("sha256").notNull(),
    mtimeMs: bigint("mtime_ms", { mode: "number" }).notNull(),
    analysisLevel: text("analysis_level").notNull(),
    parseError: text("parse_error"),
  },
  (table) => [
    uniqueIndex("gala_files_project_path_uq").on(table.projectId, table.relPath),
    index("gala_files_project_role_idx").on(table.projectId, table.role),
  ],
);
export const galaSymbols = pgTable(
  "gala_symbols",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => galaFiles.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    exported: boolean("exported").notNull().default(false),
    // 1-based, inclusive; derived from the TypeScript AST, never guessed.
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    signature: text("signature").notNull(),
    docSummary: text("doc_summary"),
    parent: text("parent"),
  },
  (table) => [
    index("gala_symbols_project_name_idx").on(table.projectId, table.name),
    index("gala_symbols_file_idx").on(table.fileId),
  ],
);
export const galaDocs = pgTable(
  "gala_docs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => galaFiles.id, { onDelete: "cascade" }),
    level: integer("level").notNull(),
    title: text("title").notNull(),
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
  },
  (table) => [
    index("gala_docs_project_idx").on(table.projectId),
    index("gala_docs_file_idx").on(table.fileId),
  ],
);
// Extracted text of documents whose own bytes are not readable text (DOCX, EPUB, PDF).
// The line numbers in every citation for such a file refer to THIS text; `sha256` on
// gala_files still hashes the original bytes, so a changed file is detected as stale.
export const galaTexts = pgTable(
  "gala_texts",
  {
    fileId: uuid("file_id")
      .primaryKey()
      .references(() => galaFiles.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    extractor: text("extractor").notNull(),
    text: text("text").notNull(),
    lineCount: integer("line_count").notNull(),
    // Page/chapter boundaries over the extracted text, so a citation can also say
    // "第 12–13 页" or "第 3 章" without inventing a locator.
    pages: jsonb("pages")
      .$type<Array<{ startLine: number; endLine: number; label: string }>>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("gala_texts_project_idx").on(table.projectId)],
);
export const galaImports = pgTable(
  "gala_imports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    fromFileId: uuid("from_file_id")
      .notNull()
      .references(() => galaFiles.id, { onDelete: "cascade" }),
    specifier: text("specifier").notNull(),
    toFileId: uuid("to_file_id").references(() => galaFiles.id, { onDelete: "cascade" }),
    external: text("external"),
    resolved: boolean("resolved").notNull().default(false),
    confidence: text("confidence").notNull(),
  },
  (table) => [
    index("gala_imports_project_idx").on(table.projectId),
    index("gala_imports_from_idx").on(table.fromFileId),
    index("gala_imports_to_idx").on(table.toFileId),
  ],
);
export const galaChunks = pgTable(
  "gala_chunks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    fileId: uuid("file_id")
      .notNull()
      .references(() => galaFiles.id, { onDelete: "cascade" }),
    symbolId: uuid("symbol_id").references(() => galaSymbols.id, { onDelete: "cascade" }),
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    text: text("text").notNull(),
    // Normalised tokens (lowercase, CJK bigrams). The GIN index below is the inverted
    // index; scoring stays in application code so the result stays explainable.
    tokens: text("tokens").array().notNull(),
  },
  (table) => [
    index("gala_chunks_project_kind_idx").on(table.projectId, table.kind),
    index("gala_chunks_file_idx").on(table.fileId),
    index("gala_chunks_tokens_gin").using("gin", table.tokens),
  ],
);
export const galaUnits = pgTable(
  "gala_units",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    order: integer("order").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    learningGoals: jsonb("learning_goals").$type<string[]>().notNull().default([]),
    evidenceRefs: jsonb("evidence_refs").$type<unknown[]>().notNull().default([]),
    dependsOn: jsonb("depends_on").$type<string[]>().notNull().default([]),
    source: text("source").notNull().default("deterministic"),
  },
  (table) => [uniqueIndex("gala_units_project_order_uq").on(table.projectId, table.order)],
);
export const galaLessons = pgTable(
  "gala_lessons",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => galaProjects.id, { onDelete: "cascade" }),
    unitId: uuid("unit_id")
      .notNull()
      .references(() => galaUnits.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    citations: jsonb("citations").$type<unknown[]>().notNull().default([]),
    model: jsonb("model").$type<Record<string, string> | null>(),
    degradedFrom: text("degraded_from"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("gala_lessons_unit_uq").on(table.unitId)],
);
export const galaConversations = pgTable("gala_conversations", {
  id: uuid("id").defaultRandom().primaryKey(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => galaProjects.id, { onDelete: "cascade" }),
  unitId: uuid("unit_id").references(() => galaUnits.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export const galaMessages = pgTable(
  "gala_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => galaConversations.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    text: text("text").notNull(),
    citations: jsonb("citations").$type<unknown[]>().notNull().default([]),
    toolCalls: jsonb("tool_calls").$type<unknown[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("gala_messages_conversation_idx").on(table.conversationId, table.createdAt)],
);
// Learning-side operation log: the recovery and debugging evidence for imports,
// lessons and questions. Separate from action_records, which is bound to explorer Tasks.
export const galaActions = pgTable(
  "gala_actions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id").references(() => galaProjects.id, { onDelete: "cascade" }),
    operation: text("operation").notNull(),
    status: text("status").notNull(),
    inputSummary: jsonb("input_summary").$type<Record<string, unknown> | null>(),
    resultSummary: jsonb("result_summary").$type<Record<string, unknown> | null>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [index("gala_actions_project_started_idx").on(table.projectId, table.startedAt)],
);

// ─────────────────────────────────────────────────────────────────────────────
// Unified memory (DESIGN.md §14, docs/engineering/MEMORY_FRAMEWORK.md).
// One table, four layers with hard scope invariants enforced by CHECK constraints:
//   global   — user-level long-term memory; no scope keys; user-explicit writes only.
//   workspace — one Mote topic (workspaceId); visible to that topic only.
//   learning  — one GalaGame project (projectId, optional unitId).
//   session   — one conversation (sessionKey) with a TTL; expired, not silently lost.
// Superseded rows are kept with supersededBy so every replacement stays auditable,
// and origin/sourceType/sourceId carry where a memory came from (user vs AI vs share).
// ─────────────────────────────────────────────────────────────────────────────
export const memories = pgTable(
  "memories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // "global" | "workspace" | "learning" | "session" — validated against the scope
    // columns by the memories_layer_scope_check constraint below.
    layer: text("layer").notNull(),
    kind: text("kind").notNull(),
    content: text("content").notNull(),
    // "active" | "superseded" | "expired" | "archived"; hard deletion is a real DELETE.
    status: text("status").notNull().default("active"),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => galaProjects.id, { onDelete: "cascade" }),
    unitId: uuid("unit_id").references(() => galaUnits.id, { onDelete: "set null" }),
    sessionKey: text("session_key"),
    // Provenance: who produced this memory and from which real row.
    origin: text("origin").notNull(),
    sourceType: text("source_type").notNull(),
    sourceId: uuid("source_id"),
    conversationId: uuid("conversation_id"),
    confidence: integer("confidence").notNull().default(100),
    // Tokenised content (gala_tokens.ts tokenize) — the GIN index is the retrieval path;
    // scoring stays in application code so results stay explainable.
    keywords: text("keywords").array().notNull().default([]),
    // Structured conflict identity (e.g. "progress:<unitId>"); equal keys supersede.
    conflictKey: text("conflict_key"),
    supersededBy: uuid("superseded_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    index("memories_layer_status_idx").on(table.layer, table.status),
    index("memories_workspace_layer_idx").on(table.workspaceId, table.layer, table.status),
    index("memories_project_layer_idx").on(table.projectId, table.layer, table.status),
    index("memories_session_idx").on(table.sessionKey, table.status),
    index("memories_keywords_gin").using("gin", table.keywords),
    index("memories_superseded_idx").on(table.supersededBy),
    // Layer/scope integrity: application code must not be the only guard.
    check(
      "memories_layer_scope_check",
      sql`(
        (layer = 'global' and workspace_id is null and project_id is null and session_key is null)
        or (layer = 'workspace' and workspace_id is not null and project_id is null and session_key is null)
        or (layer = 'learning' and project_id is not null)
        or (layer = 'session' and session_key is not null and expires_at is not null)
      )`,
    ),
  ],
);
