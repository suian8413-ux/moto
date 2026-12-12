import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { fromDrizzle, type PgBoss } from "pg-boss";
import { z } from "zod";
import {
  discoveryPageSchema,
  resourceDetailSchema,
  resourceFlagsSchema,
  feedbackInputSchema,
  runRequestSchema,
  workspaceActivitySchema,
  explorationTaskSchema,
} from "@mote/contracts";
import { db } from "../db/client.js";
import { actionRecords, feedback, leads, tasks, workspaceResources, workspaces } from "../db/schema.js";
import { EXPLORATION_ATTEMPT, EXPLORATION_QUEUE, getExplorationTask } from "./exploration.js";
import { NotFoundError, RevisionConflictError } from "./workspaces.js";

export async function enqueueRun(boss: PgBoss, workspaceId: string, raw: z.infer<typeof runRequestSchema>) {
  const input = runRequestSchema.parse(raw);
  return db.transaction(async (tx) => {
    const [workspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("update");
    if (!workspace) throw new NotFoundError("Workspace not found.");
    const key = `continue:${workspaceId}:${input.idempotencyKey}`;
    const [existing] = await tx.select().from(tasks).where(eq(tasks.idempotencyKey, key));
    if (existing) return { taskId: existing.id, created: false };
    const [active] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.kind, "exploration"), eq(tasks.state, "open")));
    if (active)
      throw new RevisionConflictError("An exploration is already running; pause or cancel it first.");
    const [task] = await tx
      .insert(tasks)
      .values({
        kind: "exploration",
        workspaceId,
        queueName: EXPLORATION_QUEUE,
        intentRevision: workspace.intentRevision,
        decisionRevision: workspace.decisionRevision,
        idempotencyKey: key,
      })
      .returning();
    const jobId = await boss.send(
      EXPLORATION_QUEUE,
      { taskId: task!.id },
      { db: fromDrizzle(tx, sql), ...EXPLORATION_ATTEMPT },
    );
    if (!jobId) throw new Error("Run could not be queued.");
    await tx.update(tasks).set({ jobId }).where(eq(tasks.id, task!.id));
    return { taskId: task!.id, created: true };
  });
}

export async function controlRun(boss: PgBoss, id: string, action: "pause" | "resume" | "cancel") {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, id), eq(tasks.kind, "exploration")))
      .for("update");
    if (!task || !task.workspaceId) return null;
    if (action === "resume") {
      if (task.state === "open") return task;
      if (task.state !== "paused")
        throw new RevisionConflictError(
          "Only a paused Run can resume. Ended Runs require a new exploration.",
        );
      const [workspace] = await tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, task.workspaceId))
        .for("update");
      if (
        !workspace ||
        workspace.intentRevision !== task.intentRevision ||
        workspace.decisionRevision !== task.decisionRevision
      )
        throw new RevisionConflictError("Requirements changed; start a new Run.");
      const [active] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.workspaceId, workspace.id), eq(tasks.state, "open")));
      if (active) throw new RevisionConflictError("Another Run is already active.");
      const jobId = await boss.send(
        EXPLORATION_QUEUE,
        { taskId: id },
        { db: fromDrizzle(tx, sql), ...EXPLORATION_ATTEMPT },
      );
      if (!jobId) throw new Error("Resume could not be queued.");
      const [updated] = await tx
        .update(tasks)
        .set({ state: "open", jobId })
        .where(eq(tasks.id, id))
        .returning();
      return updated;
    }
    if (task.state !== "open" && task.state !== "paused") return task;
    if (task.jobId) await boss.cancel(EXPLORATION_QUEUE, task.jobId, { db: fromDrizzle(tx, sql) });
    await tx
      .update(actionRecords)
      .set({
        status: "canceled",
        endedAt: new Date(),
        error: action === "pause" ? "Run paused by user." : "Run canceled by user.",
      })
      .where(and(eq(actionRecords.taskId, id), eq(actionRecords.status, "running")));
    const [updated] = await tx
      .update(tasks)
      .set({
        state: action === "pause" ? "paused" : "canceled",
        completedAt: action === "cancel" ? new Date() : null,
      })
      .where(eq(tasks.id, id))
      .returning();
    return updated;
  });
}

// Reconcile terminal/missing queue facts without inventing a second scheduler.
export async function reconcileRuns() {
  const open = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.kind, "exploration"), eq(tasks.state, "open")));
  for (const candidate of open) {
    if (Date.now() - candidate.createdAt.getTime() < 30000) continue;
    // A task created for an isolated verification queue has its own lifecycle.
    if (candidate.queueName && candidate.queueName !== EXPLORATION_QUEUE) continue;
    await db.transaction(async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, candidate.id)).for("update");
      if (!task || task.state !== "open" || !task.jobId) return;
      const job = await tx.execute(
        sql`select state, name from pgboss.job where id = ${task.jobId}::uuid for update`,
      );
      const state = job.rows[0]?.state;
      // Another explicitly isolated verification queue owns its own lifecycle.
      if (job.rows[0]?.name && job.rows[0].name !== EXPLORATION_QUEUE) return;
      if (state && !["failed", "cancelled", "completed"].includes(String(state))) return;
      const error = `Queue job ${state ?? "missing"} without a committed Run completion. Partial results preserved.`;
      await tx
        .update(tasks)
        .set({ state: "failed", resultSummary: { error }, completedAt: new Date() })
        .where(eq(tasks.id, task.id));
      await tx
        .update(actionRecords)
        .set({ status: "interrupted", error, endedAt: new Date() })
        .where(and(eq(actionRecords.taskId, task.id), eq(actionRecords.status, "running")));
    });
  }
}

export async function giveFeedback(workspaceId: string, raw: z.infer<typeof feedbackInputSchema>) {
  const input = feedbackInputSchema.parse(raw);
  return db.transaction(async (tx) => {
    const [workspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("update");
    if (!workspace) throw new NotFoundError("Workspace not found.");
    const [existing] = await tx.select().from(feedback).where(eq(feedback.userActionId, input.userActionId));
    if (existing) {
      if (
        existing.workspaceId !== workspaceId ||
        existing.text !== input.text ||
        existing.kind !== input.kind ||
        existing.resourceId !== (input.resourceId ?? null)
      )
        throw new RevisionConflictError("User action ID already has a different payload.");
      return { feedback: existing, decisionRevision: workspace.decisionRevision };
    }
    if (input.kind === "requirement" && input.expectedDecisionRevision !== workspace.decisionRevision)
      throw new RevisionConflictError("Requirements were updated by another request.");
    if (input.resourceId) {
      const [resource] = await tx
        .select()
        .from(workspaceResources)
        .where(
          and(
            eq(workspaceResources.workspaceId, workspaceId),
            eq(workspaceResources.resourceId, input.resourceId),
          ),
        );
      if (!resource) throw new NotFoundError("Resource not available in this workspace.");
    }
    const decisionRevision = workspace.decisionRevision + (input.kind === "requirement" ? 1 : 0);
    const [row] = await tx
      .insert(feedback)
      .values({
        userActionId: input.userActionId,
        workspaceId,
        resourceId: input.resourceId ?? null,
        kind: input.kind,
        text: input.text,
        decisionRevision,
        intentRevision: workspace.intentRevision,
      })
      .returning();
    if (input.kind === "requirement")
      await tx
        .update(workspaces)
        .set({ decisionRevision, updatedAt: new Date() })
        .where(eq(workspaces.id, workspaceId));
    return { feedback: row, decisionRevision };
  });
}

export async function setResourceFlags(
  workspaceId: string,
  resourceId: string,
  raw: z.infer<typeof resourceFlagsSchema>,
) {
  const input = resourceFlagsSchema.parse(raw);
  const [row] = await db
    .update(workspaceResources)
    .set({
      ...(input.bookmarked === undefined ? {} : { bookmarked: input.bookmarked }),
      ...(input.hidden === undefined ? {} : { hidden: input.hidden }),
      ...(input.read === undefined ? {} : { readAt: input.read ? new Date() : null }),
    })
    .where(
      and(eq(workspaceResources.workspaceId, workspaceId), eq(workspaceResources.resourceId, resourceId)),
    )
    .returning();
  return row ?? null;
}

function card(row: Record<string, unknown>) {
  return {
    resourceId: row.resource_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    whyUseful: row.why_useful,
    sourceName: row.source_name,
    sourceUrl: row.canonical_url,
    discoveredAt: new Date(String(row.discovered_at)).toISOString(),
    material: { kind: row.material_kind, completeness: row.completeness },
    feed: row.first_published_seq
      ? {
          firstPublishedSeq: row.first_published_seq,
          firstPublishedAt: new Date(String(row.first_published_at)).toISOString(),
        }
      : null,
    flags: {
      bookmarked: row.bookmarked,
      hidden: row.hidden,
      readAt: row.read_at ? new Date(String(row.read_at)).toISOString() : null,
    },
    current: row.current,
    externalPublishedAt: row.external_published_at
      ? new Date(String(row.external_published_at)).toISOString()
      : null,
    evidenceCount: row.assessment_id ? 1 : 0,
    taskId: row.task_id,
  };
}
const selectCard = sql`select r.id resource_id, wr.*, coalesce(a.title,r.title) title, coalesce(a.kind,r.kind) kind, a.verdict assessment_status, r.source_name, r.canonical_url, c.external_published_at, s.material_kind, s.completeness, (wr.intent_revision = w.intent_revision and wr.decision_revision = w.decision_revision and a.verdict='accept' and a.retain) is true as current`;
// Topic-specific titles and kinds come from the immutable current Assessment.
const fromCard = sql`from workspace_resources wr join workspaces w on w.id=wr.workspace_id join resources r on r.id=wr.resource_id join snapshots s on s.id=wr.snapshot_id left join contents c on c.id=r.content_id left join assessments a on a.id=wr.assessment_id`;

export async function resourcePage(
  workspaceId: string,
  options: {
    upper?: number | undefined;
    before?: number | undefined;
    mode?: string;
    query?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  } = {},
) {
  // Cursor/revision metadata and rows must describe the same database snapshot.
  return db.transaction(
    async (tx) => {
      const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, workspaceId));
      if (!workspace) return null;
      const upper = Math.min(options.upper ?? workspace.publicationCount, workspace.publicationCount);
      const mode = options.mode ?? "discovery";
      const limit = Math.min(options.limit ?? 20, 50);
      const needle = options.query ?? "";
      const filter =
        mode === "hidden"
          ? sql`wr.hidden`
          : mode === "bookmarks"
            ? sql`wr.bookmarked and not wr.hidden`
            : sql`not wr.hidden`;
      // Discovery lists what was actually published and is still accepted and retained
      // under the current revisions. A later re-assessment without publish intent keeps
      // the card: publish means "occupy attention now", not "un-publish".
      const published =
        mode === "discovery"
          ? sql`and wr.first_published_seq is not null and wr.first_published_seq <= ${upper} and wr.first_published_seq < ${options.before ?? upper + 1} and wr.intent_revision=w.intent_revision and wr.decision_revision=w.decision_revision and a.verdict='accept' and a.retain`
          : sql``;
      const rows = await tx.execute(
        sql`${selectCard} ${fromCard} where wr.workspace_id=${workspaceId} and ${filter} ${published} and (${needle}='' or strpos(lower(coalesce(a.title,r.title)), lower(${needle})) > 0 or strpos(lower(wr.summary), lower(${needle})) > 0 or strpos(lower(s.body), lower(${needle})) > 0) order by wr.first_published_seq desc nulls last, wr.discovered_at desc, r.id limit ${limit + 1} offset ${mode === "discovery" ? 0 : (options.offset ?? 0)}`,
      );
      return discoveryPageSchema.parse({
        intentRevision: workspace.intentRevision,
        decisionRevision: workspace.decisionRevision,
        items: rows.rows.slice(0, limit).map(card),
        upperSeq: upper,
        latestSeq: workspace.publicationCount,
        nextBefore:
          mode === "discovery" && rows.rows.length > limit ? rows.rows[limit - 1]?.first_published_seq : null,
        nextOffset: mode !== "discovery" && rows.rows.length > limit ? (options.offset ?? 0) + limit : null,
      });
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function resourceDetail(workspaceId: string, resourceId: string) {
  const rows = await db.execute(
    sql`${selectCard}, s.body, s.retrieved_at, a.evidence, a.novelty, a.limitations ${fromCard} where wr.workspace_id=${workspaceId} and r.id=${resourceId}`,
  );
  const row = rows.rows[0];
  if (!row) return null;
  return resourceDetailSchema.parse({
    card: card(row),
    assessmentId: row.assessment_id ?? null,
    snapshotId: row.snapshot_id,
    body: row.body,
    evidence: row.evidence ?? "Historical evidence unavailable.",
    novelty: row.novelty,
    limitations: row.limitations,
    retrievedAt: new Date(String(row.retrieved_at)).toISOString(),
    assessmentRevision: { intent: row.intent_revision ?? 0, decision: row.decision_revision ?? 0 },
  });
}

// The ordinary product surface never exposes Inspector tool payloads.
function productAction(action: typeof actionRecords.$inferSelect) {
  return {
    id: action.id,
    operation: action.operation,
    status: action.status,
    inputSummary: {
      query: action.inputSummary?.query,
      url: action.inputSummary?.url,
      reason: action.inputSummary?.reason,
      whyUseful: action.inputSummary?.whyUseful,
    },
    resultSummary: {
      accessStatus: action.resultSummary?.accessStatus,
      characters: action.resultSummary?.characters,
      count: Array.isArray(action.resultSummary?.candidates)
        ? action.resultSummary.candidates.length
        : Array.isArray(action.resultSummary?.relations)
          ? action.resultSummary.relations.length
          : undefined,
    },
    error: action.error,
    startedAt: action.startedAt.toISOString(),
    endedAt: action.endedAt?.toISOString() ?? null,
  };
}
// One whitelist projection for both the single-Run view and the topic activity list.
function toRun(task: typeof tasks.$inferSelect, actions: Array<typeof actionRecords.$inferSelect>) {
  return explorationTaskSchema.parse({
    id: task.id,
    kind: task.kind,
    state: task.state,
    workspaceId: task.workspaceId,
    createdAt: task.createdAt.toISOString(),
    completedAt: task.completedAt?.toISOString() ?? null,
    resultSummary: task.resultSummary ?? null,
    actions: actions.map(productAction),
  });
}

export async function getRunView(id: string) {
  const run = await getExplorationTask(id);
  if (!run) return null;
  return toRun(run, run.actions);
}
export async function workspaceActivity(workspaceId: string) {
  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) return null;
  const [runs, frontier, requirements] = await Promise.all([
    db
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.kind, "exploration")))
      .orderBy(desc(tasks.createdAt))
      .limit(20),
    db
      .select()
      .from(leads)
      .where(eq(leads.workspaceId, workspaceId))
      .orderBy(desc(leads.updatedAt))
      .limit(100),
    db
      .select()
      .from(feedback)
      .where(
        and(
          eq(feedback.workspaceId, workspaceId),
          eq(feedback.kind, "requirement"),
          eq(feedback.intentRevision, workspace.intentRevision),
        ),
      )
      .orderBy(feedback.createdAt),
  ]);
  // One IN query for every Run's actions instead of one query set per Run.
  const actions = runs.length
    ? await db
        .select()
        .from(actionRecords)
        .where(
          inArray(
            actionRecords.taskId,
            runs.map(({ id }) => id),
          ),
        )
        .orderBy(actionRecords.startedAt)
    : [];
  return workspaceActivitySchema.parse({
    runs: runs.map((run) =>
      toRun(
        run,
        actions.filter(({ taskId }) => taskId === run.id),
      ),
    ),
    leads: frontier.map((lead) => ({
      id: lead.id,
      workspaceId: lead.workspaceId,
      kind: lead.kind,
      target: lead.target,
      reason: lead.reason,
      status: lead.status,
      evidenceRefs: lead.evidenceRefs,
      yield: lead.yield,
      updatedAt: lead.updatedAt.toISOString(),
    })),
    requirements: requirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text,
      createdAt: requirement.createdAt.toISOString(),
    })),
  });
}
