/**
 * Database access for the learning module. One place that knows the gala_* tables;
 * the HTTP and teaching layers only see contract-shaped objects.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type {
  GalaConversation,
  GalaEvidenceRef,
  GalaFileEntry,
  GalaLesson,
  GalaMessage,
  GalaProfile,
  GalaProject,
  GalaProjectStats,
  GalaUnit,
} from "@mote/contracts";
import { db } from "../../db/client.js";
import {
  galaActions,
  galaChunks,
  galaConversations,
  galaDocs,
  galaFiles,
  galaImports,
  galaLessons,
  galaMessages,
  galaProjects,
  galaSymbols,
  galaTexts,
  galaUnits,
} from "../../db/schema.js";
import { notFound } from "./errors.js";
import { rawRows } from "./raw.js";

export const GALA_SCHEMA_VERSION = 1;

export type ProjectRow = typeof galaProjects.$inferSelect;

function emptyStats(): GalaProjectStats {
  return {
    files: 0,
    ignored: 0,
    byRole: {},
    byLanguage: {},
    symbols: 0,
    docSections: 0,
    imports: 0,
    chunks: 0,
    units: 0,
    indexDurationMs: 0,
  };
}

export function toProject(row: ProjectRow): GalaProject {
  const stats = { ...emptyStats(), ...((row.stats ?? {}) as Partial<GalaProjectStats>) };
  return {
    id: row.id,
    name: row.name,
    rootPath: row.rootPath,
    sourceKind: (row.sourceKind ?? "directory") as GalaProject["sourceKind"],
    status: row.status as GalaProject["status"],
    schemaVersion: row.schemaVersion,
    stats,
    profile: (row.profile as GalaProfile | null) ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getProject(id: string): Promise<GalaProject> {
  const [row] = await db.select().from(galaProjects).where(eq(galaProjects.id, id)).limit(1);
  if (!row) throw notFound("Learning project not found.");
  if (row.schemaVersion !== GALA_SCHEMA_VERSION) {
    // Refuse to read an artifact built by a different index shape instead of mixing them.
    throw notFound(
      `This project was indexed with schema version ${row.schemaVersion}; re-import it with the current version (${GALA_SCHEMA_VERSION}).`,
    );
  }
  return toProject(row);
}

export async function findProjectRow(id: string): Promise<ProjectRow | null> {
  const [row] = await db.select().from(galaProjects).where(eq(galaProjects.id, id)).limit(1);
  return row ?? null;
}

export async function listProjects(): Promise<GalaProject[]> {
  const rows = await db.select().from(galaProjects).orderBy(desc(galaProjects.updatedAt));
  return rows.filter((row) => row.schemaVersion === GALA_SCHEMA_VERSION).map(toProject);
}

export async function findProjectByRoot(rootPath: string): Promise<ProjectRow | null> {
  const [row] = await db.select().from(galaProjects).where(eq(galaProjects.rootPath, rootPath)).limit(1);
  return row ?? null;
}

export async function markProjectStatus(
  id: string,
  status: GalaProject["status"],
  patch: { error?: string | null } = {},
): Promise<void> {
  await db
    .update(galaProjects)
    .set({
      status,
      updatedAt: new Date(),
      ...(patch.error === undefined ? {} : { error: patch.error }),
    })
    .where(eq(galaProjects.id, id));
}

export async function listFiles(projectId: string): Promise<GalaFileEntry[]> {
  const rows = await db
    .select({
      path: galaFiles.relPath,
      role: galaFiles.role,
      language: galaFiles.language,
      bytes: galaFiles.bytes,
      lines: galaFiles.lines,
      analysisLevel: galaFiles.analysisLevel,
      parseError: galaFiles.parseError,
    })
    .from(galaFiles)
    .where(eq(galaFiles.projectId, projectId))
    .orderBy(asc(galaFiles.relPath));
  return rows.map((row) => ({
    path: row.path,
    role: row.role as GalaFileEntry["role"],
    language: row.language as GalaFileEntry["language"],
    bytes: row.bytes,
    lines: row.lines,
    analysisLevel: row.analysisLevel as GalaFileEntry["analysisLevel"],
    parseError: row.parseError,
  }));
}

export async function listUnits(projectId: string): Promise<GalaUnit[]> {
  const rows = await db
    .select()
    .from(galaUnits)
    .where(eq(galaUnits.projectId, projectId))
    .orderBy(asc(galaUnits.order));
  return rows.map((row) => ({
    id: row.id,
    order: row.order,
    kind: row.kind as GalaUnit["kind"],
    title: row.title,
    summary: row.summary,
    learningGoals: (row.learningGoals ?? []) as string[],
    evidenceRefs: (row.evidenceRefs ?? []) as GalaEvidenceRef[],
    dependsOn: (row.dependsOn ?? []) as string[],
    source: "deterministic" as const,
  }));
}

export async function getUnit(projectId: string, unitId: string): Promise<GalaUnit | null> {
  const [row] = await db
    .select()
    .from(galaUnits)
    .where(and(eq(galaUnits.id, unitId), eq(galaUnits.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    order: row.order,
    kind: row.kind as GalaUnit["kind"],
    title: row.title,
    summary: row.summary,
    learningGoals: (row.learningGoals ?? []) as string[],
    evidenceRefs: (row.evidenceRefs ?? []) as GalaEvidenceRef[],
    dependsOn: (row.dependsOn ?? []) as string[],
    source: "deterministic" as const,
  };
}

function toLesson(row: typeof galaLessons.$inferSelect): GalaLesson {
  return {
    id: row.id,
    unitId: row.unitId,
    body: row.body,
    citations: (row.citations ?? []) as GalaLesson["citations"],
    model: (row.model as GalaLesson["model"]) ?? null,
    degradedFrom: (row.degradedFrom as GalaLesson["degradedFrom"]) ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function getLesson(unitId: string): Promise<GalaLesson | null> {
  const [row] = await db.select().from(galaLessons).where(eq(galaLessons.unitId, unitId)).limit(1);
  return row ? toLesson(row) : null;
}

export async function saveLesson(input: {
  projectId: string;
  unitId: string;
  body: string;
  citations: GalaLesson["citations"];
  model: GalaLesson["model"];
  degradedFrom: GalaLesson["degradedFrom"];
}): Promise<GalaLesson> {
  const [row] = await db
    .insert(galaLessons)
    .values({
      projectId: input.projectId,
      unitId: input.unitId,
      body: input.body,
      citations: input.citations,
      model: input.model,
      degradedFrom: input.degradedFrom,
    })
    .onConflictDoUpdate({
      target: galaLessons.unitId,
      set: {
        body: input.body,
        citations: input.citations,
        model: input.model,
        degradedFrom: input.degradedFrom,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw notFound("Lesson could not be stored.");
  return toLesson(row);
}

function toMessage(row: typeof galaMessages.$inferSelect): GalaMessage {
  return {
    id: row.id,
    role: row.role as GalaMessage["role"],
    text: row.text,
    citations: (row.citations ?? []) as GalaMessage["citations"],
    toolCalls: (row.toolCalls ?? []) as GalaMessage["toolCalls"],
    createdAt: row.createdAt.toISOString(),
  };
}

export async function createConversation(projectId: string, unitId: string | null): Promise<string> {
  const [row] = await db
    .insert(galaConversations)
    .values({ projectId, ...(unitId ? { unitId } : {}) })
    .returning({ id: galaConversations.id });
  if (!row) throw notFound("Conversation could not be created.");
  return row.id;
}

export async function getConversation(
  projectId: string,
  conversationId: string,
): Promise<GalaConversation | null> {
  const [row] = await db
    .select()
    .from(galaConversations)
    .where(and(eq(galaConversations.id, conversationId), eq(galaConversations.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  const messages = await db
    .select()
    .from(galaMessages)
    .where(eq(galaMessages.conversationId, conversationId))
    .orderBy(asc(galaMessages.createdAt));
  return {
    id: row.id,
    projectId: row.projectId,
    unitId: row.unitId,
    messages: messages.map(toMessage),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function appendMessage(
  conversationId: string,
  message: Omit<GalaMessage, "id" | "createdAt">,
): Promise<GalaMessage> {
  const [row] = await db
    .insert(galaMessages)
    .values({
      conversationId,
      role: message.role,
      text: message.text,
      citations: message.citations,
      toolCalls: message.toolCalls,
    })
    .returning();
  if (!row) throw notFound("Message could not be stored.");
  return toMessage(row);
}

export async function messageHistory(conversationId: string, limit = 12): Promise<GalaMessage[]> {
  const rows = await db
    .select()
    .from(galaMessages)
    .where(eq(galaMessages.conversationId, conversationId))
    .orderBy(desc(galaMessages.createdAt))
    .limit(limit);
  return rows.reverse().map(toMessage);
}

/** Operation log; failures are recorded with their cause so a stuck import is diagnosable. */
export async function logAction(input: {
  projectId: string | null;
  operation: string;
  status: "running" | "succeeded" | "failed";
  inputSummary?: Record<string, unknown> | null;
  resultSummary?: Record<string, unknown> | null;
  error?: string | null;
  actionId?: string;
}): Promise<string> {
  if (input.actionId) {
    await db
      .update(galaActions)
      .set({
        status: input.status,
        resultSummary: input.resultSummary ?? null,
        error: input.error ?? null,
        endedAt: new Date(),
      })
      .where(eq(galaActions.id, input.actionId));
    return input.actionId;
  }
  const [row] = await db
    .insert(galaActions)
    .values({
      projectId: input.projectId,
      operation: input.operation,
      status: input.status,
      inputSummary: input.inputSummary ?? null,
      resultSummary: input.resultSummary ?? null,
      error: input.error ?? null,
      ...(input.status === "running" ? {} : { endedAt: new Date() }),
    })
    .returning({ id: galaActions.id });
  return row?.id ?? "";
}

/** Counts used by the reindex idempotency assertion and by the profile. */
export async function artifactCounts(projectId: string): Promise<{
  files: number;
  symbols: number;
  docs: number;
  imports: number;
  chunks: number;
  units: number;
}> {
  const [row] = await rawRows<{
    files: number;
    symbols: number;
    docs: number;
    imports: number;
    chunks: number;
    units: number;
  }>(sql`
    select
      (select count(*)::int from gala_files where project_id = ${projectId}) as files,
      (select count(*)::int from gala_symbols where project_id = ${projectId}) as symbols,
      (select count(*)::int from gala_docs where project_id = ${projectId}) as docs,
      (select count(*)::int from gala_imports where project_id = ${projectId}) as imports,
      (select count(*)::int from gala_chunks where project_id = ${projectId}) as chunks,
      (select count(*)::int from gala_units where project_id = ${projectId}) as units
  `);
  return {
    files: Number(row?.files ?? 0),
    symbols: Number(row?.symbols ?? 0),
    docs: Number(row?.docs ?? 0),
    imports: Number(row?.imports ?? 0),
    chunks: Number(row?.chunks ?? 0),
    units: Number(row?.units ?? 0),
  };
}

export {
  galaActions,
  galaChunks,
  galaDocs,
  galaFiles,
  galaImports,
  galaProjects,
  galaSymbols,
  galaTexts,
  galaUnits,
};

export type ExtractedText = {
  path: string;
  text: string;
  extractor: string;
  lineCount: number;
  pages: Array<{ startLine: number; endLine: number; label: string }>;
  /** Set for mote_workspace corpora: no disk root exists (see isVirtualCorpus). */
  virtual?: boolean;
};

/**
 * Extracted text for container documents (DOCX/EPUB/PDF). Files without an entry are
 * plain files whose on-disk bytes are already the text; callers fall back to disk.
 */
export async function extractedTextsFor(
  projectId: string,
  relPaths: string[],
): Promise<Map<string, ExtractedText>> {
  const paths = [...new Set(relPaths)];
  if (!paths.length) return new Map();
  const rows = await rawRows<{
    rel_path: string;
    text: string;
    extractor: string;
    line_count: number;
    pages: Array<{ startLine: number; endLine: number; label: string }> | null;
  }>(sql`
    select f.rel_path, t.text, t.extractor, t.line_count, t.pages
    from gala_texts t
    join gala_files f on f.id = t.file_id
    where t.project_id = ${projectId}
      and f.rel_path = any(${sql`array[${sql.join(
        paths.map((path) => sql`${path}`),
        sql`, `,
      )}]::text[]`})
  `);
  const virtual = await isVirtualCorpus(projectId);
  const out = new Map<string, ExtractedText>();
  for (const row of rows)
    out.set(row.rel_path, {
      path: row.rel_path,
      text: row.text,
      extractor: row.extractor,
      lineCount: Number(row.line_count),
      pages: row.pages ?? [],
      ...(virtual ? { virtual: true } : {}),
    });
  return out;
}

/**
 * A virtual corpus (mote_workspace) has no disk root: every evidence read for it
 * must treat the stored text as the content of record instead of touching disk.
 */
async function isVirtualCorpus(projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ sourceKind: galaProjects.sourceKind })
    .from(galaProjects)
    .where(eq(galaProjects.id, projectId))
    .limit(1);
  return row?.sourceKind === "mote_workspace";
}

export async function extractedTextFor(projectId: string, relPath: string): Promise<ExtractedText | null> {
  const map = await extractedTextsFor(projectId, [relPath]);
  return map.get(relPath) ?? null;
}

/** Symbol signatures for a set of files; gives the teacher structural hints without extra reads. */
export async function symbolsInFiles(
  projectId: string,
  relPaths: string[],
): Promise<
  Array<{ path: string; name: string; kind: string; signature: string; startLine: number; endLine: number }>
> {
  if (!relPaths.length) return [];
  const rows = await rawRows<{
    rel_path: string;
    name: string;
    kind: string;
    signature: string;
    start_line: number;
    end_line: number;
  }>(sql`
    select f.rel_path, s.name, s.kind, s.signature, s.start_line, s.end_line
    from gala_symbols s
    join gala_files f on f.id = s.file_id
    where s.project_id = ${projectId}
      and f.rel_path = any(${sql`array[${sql.join(
        relPaths.map((path) => sql`${path}`),
        sql`, `,
      )}]::text[]`})
    order by f.rel_path asc, s.start_line asc
    limit 40
  `);
  return rows.map((row) => ({
    path: row.rel_path,
    name: row.name,
    kind: row.kind,
    signature: row.signature,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
  }));
}

/** Symbol signatures matching a name fragment; used by the QA tool. */
export async function findSymbolSignatures(
  projectId: string,
  name: string,
  limit = 6,
): Promise<
  Array<{ path: string; name: string; kind: string; signature: string; startLine: number; endLine: number }>
> {
  const needle = name.trim().toLowerCase();
  if (!needle) return [];
  const rows = await rawRows<{
    rel_path: string;
    name: string;
    kind: string;
    signature: string;
    start_line: number;
    end_line: number;
  }>(sql`
    select f.rel_path, s.name, s.kind, s.signature, s.start_line, s.end_line
    from gala_symbols s
    join gala_files f on f.id = s.file_id
    where s.project_id = ${projectId} and lower(s.name) like ${`%${needle}%`}
    order by (lower(s.name) = ${needle}) desc, length(s.name) asc
    limit ${limit}
  `);
  return rows.map((row) => ({
    path: row.rel_path,
    name: row.name,
    kind: row.kind,
    signature: row.signature,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
  }));
}
