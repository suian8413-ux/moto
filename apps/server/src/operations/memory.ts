/**
 * Unified memory operations (DESIGN.md §14, docs/engineering/MEMORY_FRAMEWORK.md).
 *
 * One store, four layers (global / workspace / learning / session), shared by Mote
 * and GalaGame with product-specific injection policies. Every memory carries its
 * provenance (origin/sourceType/sourceId) and its replacement chain
 * (status='superseded' + supersededBy), so nothing is ever silently overwritten.
 *
 * Authority rules:
 *  - user-initiated memories (origin user/shared) outrank inferred ones (ai/derived);
 *    an inferred write colliding with a user memory is refused and reported, not stored.
 *  - SESSION rows carry an expiry and become status='expired' (auditable), never dropped.
 *  - GLOBAL rows are only created by explicit user actions (manual writes, explicit
 *    shares) — no automatic flow may write the global layer.
 */
import { and, asc, desc, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import type {
  Memory,
  MemoryConflict,
  MemoryKind,
  MemoryLayer,
  MemorySourceType,
  MemoryUpdateInput,
} from "@mote/contracts";
import { memoryCreateInputSchema, memoryKindSchema } from "@mote/contracts";
import { db } from "../db/client.js";
import {
  galaConversations,
  galaFiles,
  galaLessons,
  galaProjects,
  galaUnits,
  memories,
  workspaces as workspacesTable,
} from "../db/schema.js";
import { invalidInput, notFound } from "./galagame/errors.js";
import { tokenize } from "./galagame/knowledge/tokens.js";
import {
  assessUnitState,
  knowledgeKindOf,
  nextStepOf,
  type KnowledgeKind,
  type NextStepCandidate,
} from "./galagame/tutor/engine.js";

export type MemoryRow = typeof memories.$inferSelect;
export type MemoryOrigin = "user" | "ai" | "derived" | "shared";

// Free-text conflict handling is three-banded, calibrated on real Chinese memory
// pairs measured with the actual tokenizer (docs/engineering/MEMORY_FRAMEWORK.md
// §2.5). The tokenizer keeps whole CJK runs as tokens alongside bigrams, which
// shifts every score: measured pairs — same-fact rewording 0.68–0.78, a fact plus
// one detail 0.60–0.78, same question reworded 0.53, unrelated-but-same-topic
// 0.22–0.40, opposite preferences on short texts 0.50–0.54 at only 9–10 tokens.
// A single threshold cannot separate that last group from the supersede band, so:
//   ≥ SUPERSEDE (0.60) — replace (replacement chain kept); inferred writes refused.
//   ≥ SIMILAR   (0.45) — cannot confirm: BOTH rows stay active, the response
//     reports the similarity, the user resolves it in the management UI.
//   below              — unrelated.
// Texts shorter than CONFLICT_MIN_TOKENS keywords are excluded from the free-text
// path entirely (bigram+run tokens on tiny texts are noise; the 9–10-token
// opposite-preference pairs score as high as real rewordings).
// Lexical similarity cannot detect opposite-meaning conflicts on longer texts at
// all; surfacing similar pairs for manual review is the honest bound of what this
// signal can do. Thresholds must be re-measured if the tokenizer changes.
export const CONFLICT_SUPERSEDE = 0.6;
export const CONFLICT_SIMILAR = 0.45;
export const CONFLICT_MIN_TOKENS = 11;
export const RETRIEVE_DEFAULT_LIMIT = 12;
export const RETRIEVE_MAX_LIMIT = 30;
export const MEMORY_CONTEXT_MAX_CHARS = 1200;
export const MEMORY_ITEM_MAX_CHARS = 400;

const ttlHours = () => {
  const raw = Number(process.env.MOTE_SESSION_MEMORY_TTL_HOURS ?? 24);
  if (!Number.isFinite(raw)) return 24;
  return Math.min(720, Math.max(1, Math.round(raw)));
};

export function sessionExpiry(now = new Date()): Date {
  return new Date(now.getTime() + ttlHours() * 3_600_000);
}

const userLike = (origin: MemoryOrigin) => origin === "user" || origin === "shared";

export function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setB = new Set(b);
  let inter = 0;
  for (const token of new Set(a)) if (setB.has(token)) inter += 1;
  return inter / new Set([...a, ...b]).size;
}

export function rowToMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    layer: row.layer as MemoryLayer,
    kind: memoryKindSchema.parse(row.kind),
    content: row.content,
    status: row.status as Memory["status"],
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    unitId: row.unitId,
    sessionKey: row.sessionKey,
    origin: row.origin as MemoryOrigin,
    sourceType: row.sourceType as MemorySourceType,
    sourceId: row.sourceId,
    conversationId: row.conversationId,
    confidence: row.confidence,
    conflictKey: row.conflictKey,
    supersededBy: row.supersededBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  };
}

/** Session rows past their TTL become 'expired' — kept for audit, excluded from retrieval. */
export async function expireSessions(): Promise<number> {
  const expired = await db
    .update(memories)
    .set({ status: "expired" })
    .where(
      and(eq(memories.layer, "session"), eq(memories.status, "active"), lt(memories.expiresAt, new Date())),
    )
    .returning({ id: memories.id });
  return expired.length;
}

export type RecordMemoryInput = {
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  origin: MemoryOrigin;
  sourceType: MemorySourceType;
  workspaceId?: string | undefined;
  projectId?: string | undefined;
  unitId?: string | undefined;
  sessionKey?: string | undefined;
  sourceId?: string | undefined;
  conversationId?: string | undefined;
  confidence?: number | undefined;
  conflictKey?: string | null | undefined;
  expiresAt?: Date | undefined;
  // Questions accumulate: a re-asked similar question must not retire the old one.
  skipFreeTextConflict?: boolean | undefined;
};

export type RecordOutcome = {
  memory: Memory | null;
  conflicts: MemoryConflict[];
  created: boolean;
};

function scopeWhere(input: RecordMemoryInput) {
  switch (input.layer) {
    case "global":
      return eq(memories.layer, "global");
    case "workspace":
      return and(eq(memories.layer, "workspace"), eq(memories.workspaceId, input.workspaceId!));
    case "learning":
      return and(eq(memories.layer, "learning"), eq(memories.projectId, input.projectId!));
    case "session":
      return and(eq(memories.layer, "session"), eq(memories.sessionKey, input.sessionKey!));
  }
}

/**
 * Conflict candidates: active memories in the same layer/scope/kind that either share
 * the structured conflictKey or reach the free-text similarity band. Returns each
 * candidate with its lexical similarity so callers can apply the three-band policy.
 * Callers that accumulate instead of replace (questions) pass skipFreeTextConflict.
 */
export type ConflictCandidate = { row: MemoryRow; similarity: number };

async function conflictCandidates(
  input: RecordMemoryInput,
  keywords: string[],
  excludeId?: string,
): Promise<ConflictCandidate[]> {
  const keyOnly = input.skipFreeTextConflict === true;
  if (keyOnly && !input.conflictKey) return [];
  const keywordMatch = keywords.length
    ? sql`${memories.keywords} && ${sql`array[${sql.join(
        [...new Set(keywords)].map((k) => sql`${k}`),
        sql`, `,
      )}]::text[]`}`
    : sql`false`;
  const rows = await db
    .select()
    .from(memories)
    .where(
      and(
        scopeWhere(input),
        eq(memories.kind, input.kind),
        eq(memories.status, "active"),
        excludeId ? sql`${memories.id} <> ${excludeId}` : undefined,
        input.conflictKey
          ? keyOnly
            ? sql`${memories.conflictKey} = ${input.conflictKey}`
            : sql`(${memories.conflictKey} = ${input.conflictKey} or ${keywordMatch})`
          : keywordMatch,
      ),
    )
    .orderBy(desc(memories.updatedAt))
    .limit(20);
  const out: ConflictCandidate[] = [];
  for (const row of rows) {
    if (input.conflictKey !== null && row.conflictKey !== null && row.conflictKey === input.conflictKey) {
      out.push({ row, similarity: 1 });
      continue;
    }
    if (keyOnly) continue;
    // Short texts are excluded from the free-text path: bigram Jaccard on tiny
    // keyword sets is noise, so only exact-duplicate idempotency applies there.
    if (keywords.length < CONFLICT_MIN_TOKENS || row.keywords.length < CONFLICT_MIN_TOKENS) continue;
    const similarity = jaccard(keywords, row.keywords);
    if (similarity >= CONFLICT_SIMILAR) out.push({ row, similarity });
  }
  return out;
}

/**
 * The single write path for every layer. Idempotent on identical content, transparent
 * about conflicts, and refuses inferred writes that would override user memories.
 */
export async function recordMemory(input: RecordMemoryInput, excludeId?: string): Promise<RecordOutcome> {
  const parsed = memoryCreateInputSchema.parse({
    layer: input.layer,
    kind: input.kind,
    content: input.content,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.unitId ? { unitId: input.unitId } : {}),
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
  });
  const content = parsed.content.trim();
  const keywords = tokenize(content);
  if (input.layer === "session" && !input.expiresAt)
    throw invalidInput("Session memories require an expiry.");

  // Lazily retire stale session rows; cheap and keeps every read path honest.
  await expireSessions().catch(() => 0);

  const normalized = content.toLowerCase();
  const existing = await db
    .select()
    .from(memories)
    .where(
      and(
        scopeWhere(input),
        eq(memories.kind, input.kind),
        eq(memories.status, "active"),
        excludeId ? sql`${memories.id} <> ${excludeId}` : undefined,
        sql`lower(${memories.content}) = ${normalized}`,
      ),
    )
    .limit(1);
  if (existing.length) {
    const [row] = existing;
    if (!userLike(input.origin) && userLike(row!.origin as MemoryOrigin)) {
      return {
        memory: null,
        conflicts: [
          { id: row!.id, content: row!.content, origin: row!.origin as MemoryOrigin, superseded: false },
        ],
        created: false,
      };
    }
    const [touched] = await db
      .update(memories)
      .set({ updatedAt: new Date() })
      .where(eq(memories.id, row!.id))
      .returning();
    return { memory: rowToMemory(touched!), conflicts: [], created: false };
  }

  const candidates = await conflictCandidates(input, keywords, excludeId);
  // Inferred (ai/derived) writes never override user-grade memories at ANY similarity
  // level, even the uncertain band: refusing to store is always safer than diluting
  // what the user explicitly said.
  const blocking = candidates.filter(
    (candidate) => userLike(candidate.row.origin as MemoryOrigin) && !userLike(input.origin),
  );
  if (blocking.length) {
    return {
      memory: null,
      conflicts: blocking.map((candidate) => ({
        id: candidate.row.id,
        content: candidate.row.content,
        origin: candidate.row.origin as MemoryOrigin,
        superseded: false,
        similarity: candidate.similarity,
      })),
      created: false,
    };
  }
  // User-grade writes: only high-confidence collisions (structured key or Jaccard
  // ≥ CONFLICT_SUPERSEDE) are replaced. Mid-band similarities stay untouched —
  // both rows remain active and the response names them for the user to resolve.
  const replacements = candidates.filter((candidate) => candidate.similarity >= CONFLICT_SUPERSEDE);
  const uncertain = candidates.filter((candidate) => candidate.similarity < CONFLICT_SUPERSEDE);

  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(memories)
      .values({
        layer: input.layer,
        kind: input.kind,
        content,
        status: "active",
        workspaceId: input.workspaceId ?? null,
        projectId: input.projectId ?? null,
        unitId: input.unitId ?? null,
        sessionKey: input.sessionKey ?? null,
        origin: input.origin,
        sourceType: input.sourceType,
        sourceId: input.sourceId ?? null,
        conversationId: input.conversationId ?? null,
        confidence: input.confidence ?? (input.origin === "ai" ? 70 : 100),
        keywords,
        conflictKey: input.conflictKey ?? null,
        expiresAt: input.expiresAt ?? null,
      })
      .returning();
    const conflicts: MemoryConflict[] = [];
    for (const candidate of replacements) {
      await tx
        .update(memories)
        .set({ status: "superseded", supersededBy: inserted!.id, updatedAt: new Date() })
        .where(and(eq(memories.id, candidate.row.id), eq(memories.status, "active")));
      conflicts.push({
        id: candidate.row.id,
        content: candidate.row.content,
        origin: candidate.row.origin as MemoryOrigin,
        superseded: true,
        similarity: candidate.similarity,
      });
    }
    // Mid-band similar rows stay active; the caller sees them and the UI surfaces
    // them for a manual decision instead of an automatic overwrite.
    for (const candidate of uncertain) {
      conflicts.push({
        id: candidate.row.id,
        content: candidate.row.content,
        origin: candidate.row.origin as MemoryOrigin,
        superseded: false,
        similarity: candidate.similarity,
      });
    }
    return { memory: rowToMemory(inserted!), conflicts, created: true };
  });
}

/** Explicit cross-topic share: a copy in the target scope with a full provenance chain. Never automatic. */
export async function shareMemory(
  id: string,
  target: { target: "global" } | { target: "workspace"; workspaceId: string },
) {
  const [original] = await db.select().from(memories).where(eq(memories.id, id)).limit(1);
  if (!original) throw notFound("Memory not found.");
  if (original.status !== "active") throw invalidInput("Only an active memory can be shared.");
  if (target.target === "workspace") {
    const [workspace] = await db
      .execute(sql`select 1 from workspaces where id = ${target.workspaceId}`)
      .then((r) => r.rows);
    if (!workspace) throw notFound("Target workspace not found.");
  }
  const outcome = await recordMemory({
    layer: target.target === "global" ? "global" : "workspace",
    kind: memoryKindSchema.parse(original.kind),
    content: original.content,
    // Sharing is a user action, so the copy carries user-grade authority and shares
    // provenance back to the original row.
    origin: "shared",
    sourceType: "share",
    ...(target.target === "workspace" ? { workspaceId: target.workspaceId } : {}),
    sourceId: original.id,
    confidence: original.confidence,
  });
  return outcome;
}

/** Promote a (still unexpired) session memory into a durable layer, keeping the trace. */
export async function promoteSession(
  id: string,
  target:
    | { layer: "workspace"; workspaceId: string }
    | { layer: "learning"; projectId: string }
    | { layer: "global" },
) {
  const [original] = await db.select().from(memories).where(eq(memories.id, id)).limit(1);
  if (!original) throw notFound("Memory not found.");
  if (original.layer !== "session") throw invalidInput("Only session memories can be promoted.");
  if (original.status !== "active") throw invalidInput("Only an active memory can be promoted.");
  if (original.expiresAt && original.expiresAt.getTime() < Date.now())
    throw invalidInput("This session memory has expired; re-create it instead.");
  const outcome = await recordMemory({
    layer: target.layer,
    kind: memoryKindSchema.parse(original.kind),
    content: original.content,
    origin: "derived",
    sourceType: "promote",
    ...(target.layer === "workspace" ? { workspaceId: target.workspaceId } : {}),
    ...(target.layer === "learning" ? { projectId: target.projectId } : {}),
    sourceId: original.id,
    conversationId: original.conversationId ?? undefined,
    confidence: original.confidence,
  });
  return outcome;
}

export type ListMemoryFilter = {
  layer?: MemoryLayer;
  status?: Memory["status"] | "all";
  workspaceId?: string;
  projectId?: string;
  sessionKey?: string;
  query?: string;
  limit?: number;
  offset?: number;
};

export async function listMemories(
  filter: ListMemoryFilter = {},
): Promise<{ items: Memory[]; total: number }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const offset = Math.max(filter.offset ?? 0, 0);
  const where = and(
    filter.layer ? eq(memories.layer, filter.layer) : undefined,
    filter.status && filter.status !== "all" ? eq(memories.status, filter.status) : undefined,
    filter.workspaceId ? eq(memories.workspaceId, filter.workspaceId) : undefined,
    filter.projectId ? eq(memories.projectId, filter.projectId) : undefined,
    filter.sessionKey ? eq(memories.sessionKey, filter.sessionKey) : undefined,
    filter.query
      ? sql`${memories.keywords} && ${sql`array[${sql.join(
          [...new Set(tokenize(filter.query))].map((k) => sql`${k}`),
          sql`, `,
        )}]::text[]`}`
      : undefined,
  );
  const rows = await db
    .select()
    .from(memories)
    .where(where)
    .orderBy(desc(memories.updatedAt))
    .limit(limit + 1)
    .offset(offset);
  const counted = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(memories)
    .where(where);
  return { items: rows.slice(0, limit).map(rowToMemory), total: Number(counted[0]?.count ?? 0) };
}

export async function getMemoryChain(id: string) {
  const [row] = await db.select().from(memories).where(eq(memories.id, id)).limit(1);
  if (!row) throw notFound("Memory not found.");
  const [replacedBy] = row.supersededBy
    ? await db.select().from(memories).where(eq(memories.id, row.supersededBy)).limit(1)
    : [];
  const replaces = await db
    .select()
    .from(memories)
    .where(eq(memories.supersededBy, id))
    .orderBy(asc(memories.updatedAt));
  return {
    memory: rowToMemory(row),
    ...(replacedBy ? { replacedBy: rowToMemory(replacedBy) } : {}),
    replaces: replaces.map(rowToMemory),
  };
}

export async function updateMemory(id: string, patch: MemoryUpdateInput): Promise<RecordOutcome> {
  const [row] = await db.select().from(memories).where(eq(memories.id, id)).limit(1);
  if (!row) throw notFound("Memory not found.");
  if (patch.content !== undefined) {
    // Editing updates the row IN PLACE. Running recordMemory here would insert a
    // second row and duplicate the memory; instead, detect conflicts against other
    // active rows, refuse if a user-grade memory blocks an inferred edit, apply the
    // edit, supersede high-confidence collisions and report mid-band ones.
    const content = patch.content.trim();
    const keywords = tokenize(content);
    const conflictInput: RecordMemoryInput = {
      layer: row.layer as MemoryLayer,
      kind: memoryKindSchema.parse(row.kind),
      content,
      origin: row.origin as MemoryOrigin,
      sourceType: row.sourceType as MemorySourceType,
      workspaceId: row.workspaceId ?? undefined,
      projectId: row.projectId ?? undefined,
      unitId: row.unitId ?? undefined,
      sessionKey: row.sessionKey ?? undefined,
      conflictKey: row.conflictKey,
    };
    const candidates = await conflictCandidates(conflictInput, keywords, id);
    const blocking = candidates.filter(
      (candidate) => userLike(candidate.row.origin as MemoryOrigin) && !userLike(row.origin as MemoryOrigin),
    );
    if (blocking.length) {
      return {
        memory: null,
        conflicts: blocking.map((candidate) => ({
          id: candidate.row.id,
          content: candidate.row.content,
          origin: candidate.row.origin as MemoryOrigin,
          superseded: false,
          similarity: candidate.similarity,
        })),
        created: false,
      };
    }
    const replacements = candidates.filter((candidate) => candidate.similarity >= CONFLICT_SUPERSEDE);
    const uncertain = candidates.filter((candidate) => candidate.similarity < CONFLICT_SUPERSEDE);
    return db.transaction(async (tx) => {
      const [updated] = await tx
        .update(memories)
        .set({ content, keywords, updatedAt: new Date() })
        .where(eq(memories.id, id))
        .returning();
      const conflicts: MemoryConflict[] = [];
      for (const candidate of replacements) {
        await tx
          .update(memories)
          .set({ status: "superseded", supersededBy: id, updatedAt: new Date() })
          .where(and(eq(memories.id, candidate.row.id), eq(memories.status, "active")));
        conflicts.push({
          id: candidate.row.id,
          content: candidate.row.content,
          origin: candidate.row.origin as MemoryOrigin,
          superseded: true,
          similarity: candidate.similarity,
        });
      }
      for (const candidate of uncertain) {
        conflicts.push({
          id: candidate.row.id,
          content: candidate.row.content,
          origin: candidate.row.origin as MemoryOrigin,
          superseded: false,
          similarity: candidate.similarity,
        });
      }
      return { memory: rowToMemory(updated!), conflicts, created: false };
    });
  }
  if (patch.status !== undefined) {
    const [updated] = await db
      .update(memories)
      .set({ status: patch.status, updatedAt: new Date() })
      .where(eq(memories.id, id))
      .returning();
    return { memory: rowToMemory(updated!), conflicts: [], created: false };
  }
  return { memory: rowToMemory(row), conflicts: [], created: false };
}

export async function deleteMemory(id: string): Promise<void> {
  const deleted = await db.delete(memories).where(eq(memories.id, id)).returning({ id: memories.id });
  if (!deleted.length) throw notFound("Memory not found.");
  // Keep replacement chains resolvable when their target disappears.
  await db.update(memories).set({ supersededBy: null }).where(eq(memories.supersededBy, id));
}

export type MemoryScopeContext =
  | { kind: "teaching"; projectId: string; conversationId?: string }
  | { kind: "explorer"; workspaceId: string }
  | {
      kind: "manual";
      layers: MemoryLayer[];
      workspaceId?: string;
      projectId?: string;
      sessionKey?: string;
    };

/**
 * Retrieval with product policies baked in: teaching sees this project's learning
 * memories + global + the session; the explorer sees this workspace's memories +
 * global. Nothing else leaks in — cross-topic context arrives only through the
 * global layer or an explicit share.
 */
export async function retrieveForContext(
  context: MemoryScopeContext,
  query?: string,
  limit = RETRIEVE_DEFAULT_LIMIT,
): Promise<{ items: Memory[]; expired: number }> {
  const expired = await expireSessions().catch(() => 0);
  const capped = Math.min(Math.max(limit, 1), RETRIEVE_MAX_LIMIT);
  // Per-layer scope conditions: global rows carry no scope keys, so scope filters
  // must only apply to the layers that actually own those keys.
  const clauses: SQL[] = [];
  if (context.kind === "teaching") {
    clauses.push(
      sql`(${eq(memories.layer, "learning")} and ${eq(memories.projectId, context.projectId)})`,
      sql`${eq(memories.layer, "global")}`,
    );
    if (context.conversationId)
      clauses.push(
        sql`(${eq(memories.layer, "session")} and ${eq(memories.sessionKey, context.conversationId)})`,
      );
  } else if (context.kind === "explorer") {
    clauses.push(
      sql`(${eq(memories.layer, "workspace")} and ${eq(memories.workspaceId, context.workspaceId)})`,
      sql`${eq(memories.layer, "global")}`,
    );
  } else {
    for (const layer of context.layers) {
      if (layer === "workspace") {
        if (!context.workspaceId) continue;
        clauses.push(
          sql`(${eq(memories.layer, "workspace")} and ${eq(memories.workspaceId, context.workspaceId)})`,
        );
      } else if (layer === "learning") {
        if (!context.projectId) continue;
        clauses.push(
          sql`(${eq(memories.layer, "learning")} and ${eq(memories.projectId, context.projectId)})`,
        );
      } else if (layer === "session") {
        if (!context.sessionKey) continue;
        clauses.push(
          sql`(${eq(memories.layer, "session")} and ${eq(memories.sessionKey, context.sessionKey)})`,
        );
      } else {
        clauses.push(sql`${eq(memories.layer, "global")}`);
      }
    }
  }
  if (!clauses.length) return { items: [], expired };
  const keywords = query ? [...new Set(tokenize(query))].slice(0, 24) : [];
  const queryMatch = keywords.length
    ? sql`${memories.keywords} && ${sql`array[${sql.join(
        keywords.map((k) => sql`${k}`),
        sql`, `,
      )}]::text[]`}`
    : null;
  const rows = await db
    .select()
    .from(memories)
    .where(
      and(eq(memories.status, "active"), sql`(${sql.join(clauses, sql` or `)})`, queryMatch ?? undefined),
    )
    .orderBy(desc(memories.updatedAt))
    .limit(capped);
  return { items: rows.map(rowToMemory), expired };
}

/**
 * Prompt-facing rendering: explicitly labelled as background, never evidence.
 * Caller decides the character budget; items keep newest first and are cut hard.
 */
export function memoryContextBlock(items: Memory[], maxChars = MEMORY_CONTEXT_MAX_CHARS): string {
  if (!items.length) return "";
  const labels: Record<MemoryLayer, string> = {
    global: "全局",
    workspace: "主题",
    learning: "学习",
    session: "本次会话",
  };
  const lines: string[] = [];
  let used = 0;
  for (const item of items) {
    const content =
      item.content.length > MEMORY_ITEM_MAX_CHARS
        ? `${item.content.slice(0, MEMORY_ITEM_MAX_CHARS)}…`
        : item.content;
    const line = `- [${labels[item.layer]}·${item.origin === "ai" ? "AI记录" : item.origin === "shared" ? "共享" : "用户"}] ${content}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length;
  }
  if (!lines.length) return "";
  return [
    "[记忆背景] 以下是关于这位用户/本项目的历史记录，仅作讲解方式与背景参考，不是可引用的证据；与原文冲突时一律以原文为准。",
    ...lines,
  ].join("\n");
}

export async function memoryStats() {
  const rows = await db
    .select({
      layer: memories.layer,
      status: memories.status,
      count: sql<number>`count(*)::int`,
    })
    .from(memories)
    .groupBy(memories.layer, memories.status);
  const layers = (["global", "workspace", "learning", "session"] as const).map((layer) => ({
    layer,
    active: rows.find((r) => r.layer === layer && r.status === "active")?.count ?? 0,
    superseded: rows.find((r) => r.layer === layer && r.status === "superseded")?.count ?? 0,
    archived: rows.find((r) => r.layer === layer && r.status === "archived")?.count ?? 0,
  }));
  return { layers };
}

// ── GalaGame learning-layer operations ────────────────────────────────────────

async function unitOfProject(projectId: string, unitId: string) {
  const [unit] = await db
    .select()
    .from(galaUnits)
    .where(and(eq(galaUnits.id, unitId), eq(galaUnits.projectId, projectId)))
    .limit(1);
  if (!unit) throw notFound("Unit not found in this project.");
  return unit;
}

/** User-explicit progress mark: one active LEARNING memory per unit (structured conflict key). */
export async function markUnitProgress(
  projectId: string,
  unitId: string,
  mark: { status: "learning" | "understood" | "confused"; note?: string | undefined },
) {
  const unit = await unitOfProject(projectId, unitId);
  const label = mark.status === "understood" ? "已理解" : mark.status === "confused" ? "有疑问" : "学习中";
  const content = mark.note
    ? `单元「${unit.title}」：${label}。${mark.note}`
    : `单元「${unit.title}」：${label}。`;
  return recordMemory({
    layer: "learning",
    kind: "progress",
    content,
    origin: "user",
    sourceType: "progress_mark",
    projectId,
    unitId,
    conflictKey: `progress:${unitId}`,
  });
}

/** Verbatim user question from a teaching turn, deduplicated per unit (no Jaccard supersede: questions accumulate). */
export async function recordLearningQuestion(projectId: string, unitId: string | null, question: string) {
  return recordMemory({
    layer: "learning",
    kind: "question",
    content: question,
    origin: "user",
    sourceType: "qa",
    projectId,
    ...(unitId ? { unitId } : {}),
    conflictKey: null,
    skipFreeTextConflict: true,
  });
}

/**
 * Teaching-side memory injection with fault tolerance. A memory-system outage must
 * degrade to "no memory background", never to a failed lesson or Q&A turn — the same
 * contract the explorer side already has. The retrieve function is injectable so the
 * degradation path is testable offline. Returns both the rendered block (for the
 * prompt) and the raw items (for provenance UI).
 */
export type TeachingMemory = {
  block: string;
  items: Array<{ layer: string; origin: string; content: string }>;
};

export async function teachingMemory(
  projectId: string,
  conversationId?: string | undefined,
  query?: string | undefined,
  retrieveFn: typeof retrieveForContext = retrieveForContext,
): Promise<TeachingMemory> {
  try {
    const memory = await retrieveFn(
      { kind: "teaching", projectId, ...(conversationId ? { conversationId } : {}) },
      query,
    );
    return {
      block: memoryContextBlock(memory.items),
      items: memory.items.map((item) => ({
        layer: item.layer,
        origin: item.origin,
        content: item.content.slice(0, 160),
      })),
    };
  } catch (error) {
    console.error("Memory retrieval failed; teaching continues without it:", (error as Error).message);
    return { block: "", items: [] };
  }
}

/**
 * Existence check for scope references supplied through the HTTP surface. Without
 * it, an unknown workspace/project id would travel to INSERT and surface as an FK
 * violation (500); with it, callers get a precise 404.
 */
export async function ensureMemoryScopeRefs(input: {
  workspaceId?: string | undefined;
  projectId?: string | undefined;
  unitId?: string | undefined;
}): Promise<void> {
  if (input.workspaceId) {
    const [workspace] = await db
      .select({ id: workspacesTable.id })
      .from(workspacesTable)
      .where(eq(workspacesTable.id, input.workspaceId))
      .limit(1);
    if (!workspace) throw notFound("Target workspace not found.");
  }
  if (input.projectId) {
    const [project] = await db
      .select({ id: galaProjects.id })
      .from(galaProjects)
      .where(eq(galaProjects.id, input.projectId))
      .limit(1);
    if (!project) throw notFound("Target learning project not found.");
  }
  if (input.unitId) {
    const [unit] = await db
      .select({ id: galaUnits.id, projectId: galaUnits.projectId })
      .from(galaUnits)
      .where(eq(galaUnits.id, input.unitId))
      .limit(1);
    if (!unit) throw notFound("Target unit not found.");
    if (input.projectId && unit.projectId !== input.projectId)
      throw invalidInput("The unit does not belong to the given learning project.");
  }
}

/** Learning progress view: per-unit marks + deterministic teaching facts. */
export async function learningProgressView(projectId: string) {
  const units = await db
    .select()
    .from(galaUnits)
    .where(eq(galaUnits.projectId, projectId))
    .orderBy(asc(galaUnits.order));
  const progressRows = await db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.layer, "learning"),
        eq(memories.projectId, projectId),
        eq(memories.kind, "progress"),
        eq(memories.status, "active"),
      ),
    )
    .orderBy(desc(memories.updatedAt));
  const questionRows = await db
    .select({ unitId: memories.unitId, count: sql<number>`count(*)::int` })
    .from(memories)
    .where(
      and(
        eq(memories.layer, "learning"),
        eq(memories.projectId, projectId),
        eq(memories.kind, "question"),
        eq(memories.status, "active"),
      ),
    )
    .groupBy(memories.unitId);
  const lessonRows = await db
    .select({ unitId: galaLessons.unitId })
    .from(galaLessons)
    .where(
      and(
        eq(galaLessons.projectId, projectId),
        inArray(
          galaLessons.unitId,
          units.map((unit) => unit.id).length
            ? units.map((unit) => unit.id)
            : ["00000000-0000-0000-0000-000000000000"],
        ),
      ),
    );
  const conversationRows = await db
    .select({ unitId: galaConversations.unitId, count: sql<number>`count(*)::int` })
    .from(galaConversations)
    .where(eq(galaConversations.projectId, projectId))
    .groupBy(galaConversations.unitId);
  // Diagnosed wrong beliefs: active misconception memories per unit. These are the
  // tutor engine's "misconceived" evidence (model assessment when configured).
  const misconceptionRows = await db
    .select({ unitId: memories.unitId, content: memories.content })
    .from(memories)
    .where(
      and(
        eq(memories.layer, "learning"),
        eq(memories.projectId, projectId),
        eq(memories.kind, "misconception"),
        eq(memories.status, "active"),
      ),
    );
  const languageRows = await db
    .select({ language: sql<string>`distinct language` })
    .from(galaFiles)
    .where(eq(galaFiles.projectId, projectId));
  const knowledgeKind: KnowledgeKind = knowledgeKindOf(languageRows.map((row) => row.language));
  const progressByUnit = new Map<string, MemoryRow>();
  for (const row of progressRows)
    if (row.unitId && !progressByUnit.has(row.unitId)) progressByUnit.set(row.unitId, row);
  const questionsByUnit = new Map(questionRows.map((row) => [row.unitId ?? "none", Number(row.count)]));
  const conversationsByUnit = new Map(
    conversationRows.map((row) => [row.unitId ?? "none", Number(row.count)]),
  );
  const lessonUnits = new Set(lessonRows.map((row) => row.unitId));
  // Spaced-review reminder: a unit marked "understood" long enough ago is due for
  // review (learning-science default 7 days, operator-tunable). Deterministic from
  // the mark timestamps — no model, no fabrication.
  const reviewIntervalDays = Math.max(1, Number(process.env.MOTE_REVIEW_INTERVAL_DAYS ?? 7) || 7);
  const reviewDeadline = Date.now() - reviewIntervalDays * 86_400_000;
  const unitsOut = units.map((unit) => {
    const progress = progressByUnit.get(unit.id);
    // The status is parsed from the anchored prefix markUnitProgress writes; a note
    // that happens to contain the label cannot flip the state.
    const match = progress ? progress.content.match(/^单元「.*?」：(已理解|有疑问|学习中)。/) : null;
    const status = match
      ? match[1] === "已理解"
        ? "understood"
        : match[1] === "有疑问"
          ? "confused"
          : "learning"
      : "not_started";
    const markedAt = progress ? progress.updatedAt.toISOString() : null;
    const reviewDue =
      status === "understood" && markedAt !== null && new Date(markedAt).getTime() < reviewDeadline;
    const misconceptions = misconceptionRows.filter((row) => row.unitId === unit.id);
    const openQuestionCount = questionsByUnit.get(unit.id) ?? 0;
    // The tutor engine decides the understanding state from all evidence at once.
    const understanding = assessUnitState({
      mark: status === "not_started" ? null : (status as "learning" | "understood" | "confused"),
      openQuestions: openQuestionCount,
      misconceptions: misconceptions.map((row) => ({ content: row.content })),
      transferEvidence: false,
    });
    return {
      unitId: unit.id,
      status: status as "not_started" | "learning" | "understood" | "confused",
      understanding,
      misconceptionCount: misconceptions.length,
      note: progress ? progress.content : null,
      markedAt,
      lessonGenerated: lessonUnits.has(unit.id),
      questionCount: openQuestionCount,
      conversationCount: conversationsByUnit.get(unit.id) ?? 0,
      reviewDue,
    };
  });
  const stepCandidates: NextStepCandidate[] = unitsOut.map((unit) => ({
    unitId: unit.unitId,
    understanding: unit.understanding,
    openQuestions: unit.questionCount,
    misconceptions: unit.misconceptionCount,
    reviewDue: unit.reviewDue,
    lastMarkedAt: unit.markedAt,
    order: units.find((row) => row.id === unit.unitId)?.order ?? 0,
  }));
  return {
    projectId,
    units: unitsOut,
    knowledgeKind,
    ...(await lastActivityOf(projectId, unitsOut)),
    nextStep: nextStepOf(stepCandidates),
  };
}

/**
 * Where the learner left off, derived deterministically from real activity: the most
 * recent progress mark or question memory, or the most recent conversation. This is
 * the "continue learning" anchor — no model needed, no fabrication.
 */
async function lastActivityOf(
  projectId: string,
  unitsOut: Array<{ unitId: string; status: string }>,
): Promise<{
  lastActivity: {
    unitId: string | null;
    reason: "progress" | "question" | "conversation";
    at: string;
  } | null;
  openQuestions: Array<{ unitId: string | null; content: string; askedAt: string }>;
}> {
  const latestActivity = await db
    .select({ unitId: memories.unitId, kind: memories.kind, updatedAt: memories.updatedAt })
    .from(memories)
    .where(
      and(
        eq(memories.layer, "learning"),
        eq(memories.projectId, projectId),
        inArray(memories.kind, ["progress", "question"]),
        eq(memories.status, "active"),
      ),
    )
    .orderBy(desc(memories.updatedAt))
    .limit(1);
  const latestConversation = await db
    .select({ unitId: galaConversations.unitId, createdAt: galaConversations.createdAt })
    .from(galaConversations)
    .where(eq(galaConversations.projectId, projectId))
    .orderBy(desc(galaConversations.createdAt))
    .limit(1);
  const knownUnits = new Set(unitsOut.map((unit) => unit.unitId));
  let lastActivity: {
    unitId: string | null;
    reason: "progress" | "question" | "conversation";
    at: string;
  } | null = null;
  const activityCandidates: Array<{
    unitId: string | null;
    reason: "progress" | "question" | "conversation";
    at: string;
  }> = latestActivity.map((row) => ({
    unitId: row.unitId && knownUnits.has(row.unitId) ? row.unitId : null,
    reason: (row.kind === "question" ? "question" : "progress") as "question" | "progress",
    at: row.updatedAt.toISOString(),
  }));
  if (latestConversation[0])
    activityCandidates.push({
      unitId:
        latestConversation[0].unitId && knownUnits.has(latestConversation[0].unitId)
          ? latestConversation[0].unitId
          : null,
      reason: "conversation" as const,
      at: latestConversation[0].createdAt.toISOString(),
    });
  for (const candidate of activityCandidates) {
    if (!lastActivity || candidate.at > lastActivity.at) lastActivity = candidate;
  }
  const openQuestionRows = await db
    .select({ unitId: memories.unitId, content: memories.content, updatedAt: memories.updatedAt })
    .from(memories)
    .where(
      and(
        eq(memories.layer, "learning"),
        eq(memories.projectId, projectId),
        eq(memories.kind, "question"),
        eq(memories.status, "active"),
      ),
    )
    .orderBy(desc(memories.updatedAt))
    .limit(10);
  return {
    lastActivity,
    openQuestions: openQuestionRows.map((row) => ({
      unitId: row.unitId,
      content: row.content,
      askedAt: row.updatedAt.toISOString(),
    })),
  };
}

const EXTRACT_SYSTEM_PROMPT = `You extract durable learning memories from a teaching dialogue. Output ONLY a JSON array (max 3 items) of objects {"kind":"fact"|"understanding"|"preference","content":"..."} in the user's language. Include only durable, reusable information about the learner or the topic (progress, misunderstandings, preferences, established facts). Exclude one-off wording, citations and pleasantries. If nothing durable exists, output [].`;

export type ExtractionOutcome = {
  recorded: Memory[];
  skipped: string;
};

/**
 * AI insight extraction for a teaching turn. Deterministic question recording is
 * separate (recordLearningQuestion); this path needs the model and degrades
 * honestly: no key → skipped='llm_unavailable', no fabricated memories.
 */
export async function extractLearningInsights(
  projectId: string,
  unitId: string | null,
  turns: Array<{ role: "user" | "assistant"; text: string }>,
  options: {
    ask: (input: { system: string; user: string; maxToolCalls: number }) => Promise<{ text: string }>;
  },
): Promise<ExtractionOutcome> {
  const transcript = turns
    .map((turn) => `${turn.role === "user" ? "用户" : "老师"}：${turn.text.slice(0, 600)}`)
    .join("\n")
    .slice(0, 4000);
  if (!transcript.trim()) return { recorded: [], skipped: "empty_transcript" };
  let parsed: Array<{ kind?: string; content?: string }>;
  try {
    const answer = await options.ask({ system: EXTRACT_SYSTEM_PROMPT, user: transcript, maxToolCalls: 0 });
    const jsonText = answer.text
      .trim()
      .replace(/^```(?:json)?|```$/g, "")
      .trim();
    const value: unknown = JSON.parse(jsonText);
    if (!Array.isArray(value)) throw new Error("not an array");
    parsed = value as Array<{ kind?: string; content?: string }>;
  } catch (error) {
    return { recorded: [], skipped: `extraction_failed: ${(error as Error).message.slice(0, 120)}` };
  }
  const recorded: Memory[] = [];
  for (const item of parsed.slice(0, 3)) {
    const kind =
      item.kind === "fact" || item.kind === "understanding" || item.kind === "preference"
        ? item.kind
        : "fact";
    const content = (item.content ?? "").trim();
    if (content.length < 4 || content.length > 500) continue;
    const outcome = await recordMemory({
      layer: "learning",
      kind,
      content,
      origin: "ai",
      sourceType: "extraction",
      projectId,
      ...(unitId ? { unitId } : {}),
      confidence: 70,
    });
    if (outcome.memory) recorded.push(outcome.memory);
  }
  return { recorded, skipped: recorded.length ? "" : "no_durable_items" };
}
