import { randomUUID } from "node:crypto";
// A fresh queue name must exist before exploration.ts reads it, so that module is
// loaded dynamically below. Static imports are all evaluated before this line.
process.env.MOTE_EXPLORATION_QUEUE ??= "mote.test.smoke." + randomUUID();
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { db, pool } from "./client.js";
import { actionRecords, tasks, workspaces } from "./schema.js";

const { EXPLORATION_QUEUE, createWorkspaceAndExplore } = await import("../operations/exploration.js");
if (!EXPLORATION_QUEUE.startsWith("mote.test."))
  throw new Error("Database smoke requires an isolated mote.test.* exploration queue.");
const { finishExploration } = await import("../operations/exploration-worker.js");
const { RunGuardError } = await import("../operations/run-state.js");
const { createWorkspace, getWorkspace, updateWorkspace, RevisionConflictError } =
  await import("../operations/workspaces.js");

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");
const boss = new PgBoss({ connectionString, schema: "pgboss", migrate: false });
boss.on("error", (error: Error) => console.error("pg-boss smoke:", error.message));
await boss.start();
const observed: string[] = [];
let lastError: unknown;
let workspaceId: string | undefined;
const scratchWorkspaceIds: string[] = [];
try {
  await boss.createQueue(EXPLORATION_QUEUE);
  // The same Operations the worker uses: claim eligibility, settle and complete in one
  // transaction. Nothing here is a parallel implementation of the exploration path.
  await boss.work<{ taskId: string }>(
    EXPLORATION_QUEUE,
    { batchSize: 1, localConcurrency: 1 },
    async ([job]) => {
      if (!job) return;
      try {
        await finishExploration(
          { boss, job, taskId: job.data.taskId },
          {
            reason: "goal_satisfied",
            explanation: "Database and queue smoke: enqueue, claim and settle through real Operations.",
          },
        );
        observed.push(job.data.taskId);
      } catch (error) {
        lastError = error;
        throw error;
      }
    },
  );

  const request = { informationGoalText: "smoke", idempotencyKey: randomUUID() };
  const first = await createWorkspaceAndExplore(boss, request);
  workspaceId = first.workspace.id;
  const duplicate = await createWorkspaceAndExplore(boss, request);
  assert.equal(first.created, true);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.taskId, first.taskId);
  assert.equal(duplicate.workspace.id, first.workspace.id);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !observed.includes(first.taskId)) {
    if (lastError) throw lastError;
    await delay(100);
  }
  assert.ok(observed.includes(first.taskId), "pg-boss worker completes the durable task");
  const [task] = await db.select().from(tasks).where(eq(tasks.id, first.taskId)).limit(1);
  assert.equal(task?.state, "succeeded");
  assert.equal(task?.queueName, EXPLORATION_QUEUE);
  const actions = await db.select().from(actionRecords).where(eq(actionRecords.taskId, first.taskId));
  assert.equal(actions.length, 1, "one logical action is committed");
  assert.equal(actions[0]!.operation, "explorer.finish");

  // A stale or foreign attempt must not write to a settled Run.
  await assert.rejects(
    () =>
      finishExploration(
        {
          boss,
          job: { id: randomUUID(), retryCount: 0, signal: new AbortController().signal },
          taskId: first.taskId,
        },
        { reason: "goal_satisfied", explanation: "stale attempt" },
      ),
    RunGuardError,
  );
  assert.equal(
    (await db.select().from(actionRecords).where(eq(actionRecords.taskId, first.taskId))).length,
    1,
    "a rejected attempt persists no action",
  );

  const workspace = await createWorkspace({ needText: "smoke" });
  scratchWorkspaceIds.push(workspace.id);
  const original = await getWorkspace(workspace.id);
  assert.equal(original?.needText, "smoke");
  const revised = await updateWorkspace(workspace.id, { needText: "revised", expectedIntentRevision: 1 });
  assert.equal(revised?.id, workspace.id);
  assert.equal(revised?.intentRevision, 2);
  await assert.rejects(
    () => updateWorkspace(workspace.id, { needText: "stale", expectedIntentRevision: 1 }),
    RevisionConflictError,
  );
  console.info(
    "Real PostgreSQL + pg-boss smoke passed: atomic enqueue with idempotency, claimed completion, action persistence, stale-attempt rejection, workspace revision guard.",
  );
} finally {
  if (workspaceId) await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  for (const id of scratchWorkspaceIds) await db.delete(workspaces).where(eq(workspaces.id, id));
  await boss.deleteQueue(EXPLORATION_QUEUE);
  await boss.stop({ timeout: 5_000 });
  await pool.end();
}
