import { and, eq, sql } from "drizzle-orm";
import { fromDrizzle, type PgBoss } from "pg-boss";
import { db } from "../db/client.js";
import { actionRecords, tasks, workspaces } from "../db/schema.js";
import { EXPLORATION_QUEUE } from "./exploration.js";

export type RunAttempt = { id: string; retryCount: number; signal: AbortSignal };
export type RunContext = { boss: PgBoss; job: RunAttempt; taskId: string };
export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export class RunGuardError extends Error {}
export class BudgetError extends Error {}

// Serialization failures and deadlocks abort a short business transaction without
// touching external IO, so replaying it is safe and leaves no partial write.
const retryableTransaction = new Set(["40001", "40P01"]);

// Task → Workspace → business records → pg-boss attempt, all in a short transaction.
// Never hold this transaction while waiting for network or model output.
export async function guarded<T>(
  ctx: RunContext,
  fn: (
    tx: Transaction,
    task: typeof tasks.$inferSelect,
    workspace: typeof workspaces.$inferSelect,
  ) => Promise<T>,
  complete = false,
) {
  ctx.job.signal.throwIfAborted();
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, ctx.taskId)).for("update");
        if (
          !task ||
          task.kind !== "exploration" ||
          task.state !== "open" ||
          task.jobId !== ctx.job.id ||
          !task.workspaceId
        )
          throw new RunGuardError("Run is paused, canceled, completed, or owned by a different job.");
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
          throw new RunGuardError("The topic or explicit requirements changed. Start a new exploration.");
        const result = await fn(tx, task, workspace);
        ctx.job.signal.throwIfAborted();
        const touched = complete
          ? await ctx.boss.complete(EXPLORATION_QUEUE, ctx.job, null, { db: fromDrizzle(tx, sql) })
          : await ctx.boss.touch(EXPLORATION_QUEUE, ctx.job, { db: fromDrizzle(tx, sql) });
        if (touched.affected !== 1)
          throw new RunGuardError("The pg-boss attempt has expired or been replaced.");
        return result;
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 2 || !code || !retryableTransaction.has(code)) throw error;
    }
  }
}

// The model otherwise spends its last steps discovering that the budget is gone.
// Counts include failed attempts, exactly like reserveAction.
export async function budgetRemaining(ctx: RunContext) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, ctx.taskId)).limit(1);
  if (!task) return null;
  const usage = await db
    .select({ operation: actionRecords.operation, count: sql<number>`count(*)::int` })
    .from(actionRecords)
    .where(eq(actionRecords.taskId, ctx.taskId))
    .groupBy(actionRecords.operation);
  const used = new Map(usage.map(({ operation, count }) => [operation, count]));
  const left = (key: string, operation: string) =>
    Math.max(0, (task.budget[key] ?? 0) - (used.get(operation) ?? 0));
  return {
    search: left("search", "explorer.search"),
    read: left("read", "explorer.fetch"),
    explore: left("explore", "explorer.explore"),
    model: left("model", "explorer.model"),
    note: "Failed attempts also count. A zero budget ends the Run without refunding.",
  };
}

export async function reserveAction(
  ctx: RunContext,
  operation: string,
  input: Record<string, unknown>,
  budgetKey?: string,
  leadId?: string,
) {
  return guarded(ctx, async (tx, task) => {
    const [elapsed] = await tx
      .select({
        seconds: sql<number>`coalesce(sum(extract(epoch from (coalesce(${actionRecords.endedAt}, now()) - ${actionRecords.startedAt}))), 0)::float`,
      })
      .from(actionRecords)
      .where(
        and(
          eq(actionRecords.taskId, task.id),
          sql`${actionRecords.operation} in ('explorer.model', 'explorer.search', 'explorer.fetch', 'explorer.explore')`,
        ),
      );
    if ((elapsed?.seconds ?? 0) > (task.budget.seconds ?? 600))
      throw new BudgetError("Run active-time budget exhausted.");
    if (budgetKey) {
      const [used] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(actionRecords)
        .where(and(eq(actionRecords.taskId, task.id), eq(actionRecords.operation, operation)));
      if ((used?.n ?? 0) >= (task.budget[budgetKey] ?? 0))
        throw new BudgetError(`${budgetKey} budget exhausted; attempts include failures and retries.`);
    }
    // Optional operator-authorized spend envelope for a bounded verification session.
    // Official Search pricing checked 2026-12-08: 5 CNY / 1000 successes.
    // Reserve 5 milli-CNY even on failure; no refund or hidden automatic HTTP retry.
    if (budgetKey === "search" && process.env.MOTE_SEARCH_SPEND_KEY) {
      const key = `search-spend:${process.env.MOTE_SEARCH_SPEND_KEY}`;
      const cap = Number(process.env.MOTE_SEARCH_SPEND_CAP_MILLI_CNY ?? 150);
      await tx
        .insert(tasks)
        .values({
          kind: "provider_budget",
          state: "open",
          idempotencyKey: key,
          resultSummary: { reservedMilliCny: 0, capMilliCny: cap },
        })
        .onConflictDoNothing();
      const [spend] = await tx.select().from(tasks).where(eq(tasks.idempotencyKey, key)).for("update");
      const used = Number(spend!.resultSummary?.reservedMilliCny ?? 0);
      const limit = Number(spend!.resultSummary?.capMilliCny ?? cap);
      if (used + 5 > limit) throw new BudgetError("Search verification spend envelope exhausted.");
      await tx
        .update(tasks)
        .set({ resultSummary: { reservedMilliCny: used + 5, capMilliCny: limit } })
        .where(eq(tasks.id, spend!.id));
    }
    const [action] = await tx
      .insert(actionRecords)
      .values({
        taskId: task.id,
        jobId: ctx.job.id,
        retryCount: ctx.job.retryCount,
        leadId,
        operation,
        status: "running",
        inputSummary: input,
      })
      .returning();
    if (!action) throw new Error("Action reservation failed.");
    return action.id;
  });
}

export async function settleAction(
  ctx: RunContext,
  id: string,
  result: Record<string, unknown> | null,
  error?: string,
) {
  return guarded(ctx, async (tx) => {
    const updated = await tx
      .update(actionRecords)
      .set({
        status: error ? "failed" : "succeeded",
        resultSummary: result,
        error: error ?? null,
        endedAt: new Date(),
      })
      .where(
        and(
          eq(actionRecords.id, id),
          eq(actionRecords.taskId, ctx.taskId),
          eq(actionRecords.jobId, ctx.job.id),
          eq(actionRecords.retryCount, ctx.job.retryCount),
          eq(actionRecords.status, "running"),
        ),
      )
      .returning({ id: actionRecords.id });
    if (!updated.length) throw new RunGuardError("Action is no longer owned by this attempt.");
  });
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Operation failed.";
}
