import { and, eq, sql } from "drizzle-orm";
import { fromDrizzle, type PgBoss } from "pg-boss";
import { createWorkspaceInputSchema, type CreateWorkspaceInput } from "@mote/contracts";
import { db } from "../db/client.js";
import { actionRecords, tasks, workspaces } from "../db/schema.js";
import { RevisionConflictError } from "./workspaces.js";

export const EXPLORATION_QUEUE = process.env.MOTE_EXPLORATION_QUEUE ?? "mote.exploration.v1";
// One Explorer attempt policy. The worker registers the same values on the queue, so a
// send and the queue definition cannot drift into different retry behaviour.
export const EXPLORATION_ATTEMPT = { retryLimit: 1, retryDelay: 5, expireInSeconds: 660 } as const;

export async function createWorkspaceAndExplore(boss: PgBoss, raw: CreateWorkspaceInput) {
  const input = createWorkspaceInputSchema.parse(raw);
  const idempotencyKey = `explore:${input.idempotencyKey}`;
  return db.transaction(async (tx) => {
    const [task] = await tx
      .insert(tasks)
      .values({ kind: "exploration", queueName: EXPLORATION_QUEUE, idempotencyKey })
      .onConflictDoNothing({ target: tasks.idempotencyKey })
      .returning();
    if (!task) {
      const [existing] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.idempotencyKey, idempotencyKey))
        .limit(1);
      if (!existing?.workspaceId) throw new Error("Idempotent exploration is missing its workspace.");
      const [workspace] = await tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, existing.workspaceId))
        .limit(1);
      if (!workspace) throw new Error("Idempotent exploration is missing its workspace.");
      if (
        workspace.needText !== (input.needText ?? null) ||
        workspace.informationGoalText !== (input.informationGoalText ?? null)
      )
        throw new RevisionConflictError("Creation key already belongs to a different topic payload.");
      return { workspace, taskId: existing.id, created: false };
    }
    const [workspace] = await tx
      .insert(workspaces)
      .values({ needText: input.needText ?? null, informationGoalText: input.informationGoalText ?? null })
      .returning();
    if (!workspace) throw new Error("Workspace insert returned no row.");
    await tx
      .update(tasks)
      .set({
        workspaceId: workspace.id,
        intentRevision: workspace.intentRevision,
        decisionRevision: workspace.decisionRevision,
      })
      .where(eq(tasks.id, task.id));
    const jobId = await boss.send(
      EXPLORATION_QUEUE,
      { taskId: task.id },
      { db: fromDrizzle(tx, sql), singletonKey: task.id, ...EXPLORATION_ATTEMPT },
    );
    if (!jobId) throw new Error("pg-boss did not create an exploration job.");
    await tx.update(tasks).set({ jobId }).where(eq(tasks.id, task.id));
    return { workspace, taskId: task.id, created: true };
  });
}

export async function getExplorationTask(taskId: string) {
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.kind, "exploration")))
    .limit(1);
  if (!task) return null;
  const actions = await db
    .select()
    .from(actionRecords)
    .where(eq(actionRecords.taskId, task.id))
    .orderBy(actionRecords.startedAt);
  return { ...task, actions };
}
