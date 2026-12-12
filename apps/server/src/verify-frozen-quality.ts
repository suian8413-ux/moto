import "./config.js";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { eq } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { assessments, tasks } from "./db/schema.js";
import {
  createWorkspaceAndExplore,
  EXPLORATION_QUEUE,
  getExplorationTask,
} from "./operations/exploration.js";
import { failExploration, runExploration } from "./operations/exploration-worker.js";
import { enqueueRun, giveFeedback, resourcePage } from "./operations/workbench.js";
import { frozenAcquisition, type Capture } from "./verification/frozen-acquisition.js";
import type { Acquisition } from "./operations/explorer-operations.js";

// Explicit opt-in: actual configured LLM, but NO Search/Fetch provider or network acquisition.
// Input files are local, ignored real-run captures from verify-exploration.ts.
if (!EXPLORATION_QUEUE.startsWith("mote.verify.frozen."))
  throw new Error("Use an isolated mote.verify.frozen.<unique> queue.");
const mode = process.env.MOTE_FROZEN_MODE ?? "recorded-queries";
if (mode !== "recorded-queries" && mode !== "fixed-pool")
  throw new Error("MOTE_FROZEN_MODE must be recorded-queries or fixed-pool.");
const captureRound = process.env.MOTE_FROZEN_CAPTURE_ROUND;
if (captureRound && !/^[a-zA-Z0-9_-]+$/.test(captureRound)) throw new Error("Invalid capture round.");
const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, migrate: false });
boss.on("error", (e) => console.error(e.message));
await boss.start();
await boss.createQueue(EXPLORATION_QUEUE, { heartbeatSeconds: 30, retryLimit: 0 });
const reports = [];
async function execute(taskId: string, acquisition: Acquisition) {
  await db
    .update(tasks)
    .set({ budget: { search: 3, read: 6, explore: 3, model: 20, seconds: 360 } })
    .where(eq(tasks.id, taskId));
  const [claim] = await boss.fetch<{ taskId: string }>(EXPLORATION_QUEUE, { includeMetadata: true });
  if (!claim || claim.data.taskId !== taskId) throw new Error("Expected isolated claim");
  const job = { id: claim.id, retryCount: claim.retryCount, signal: AbortSignal.timeout(420_000) };
  const timer = setInterval(() => void boss.touch(EXPLORATION_QUEUE, job).catch(() => undefined), 10000);
  try {
    await runExploration(boss, job, taskId, { acquisition });
  } catch (e) {
    await failExploration(boss, job, taskId, e);
  } finally {
    clearInterval(timer);
  }
  const run = await getExplorationTask(taskId);
  const decisions = await db.select().from(assessments).where(eq(assessments.taskId, taskId));
  const report = {
    taskId,
    state: run?.state,
    reason: run?.resultSummary,
    usage: run?.actions.filter((a) => a.operation === "explorer.model").map((a) => a.resultSummary),
    decisions: decisions.map((d) => ({
      verdict: d.verdict,
      publish: d.publish,
      title: d.title,
      summary: d.summary,
      whyUseful: d.whyUseful,
      novelty: d.novelty,
      limitations: d.limitations,
    })),
  };
  console.info(JSON.stringify(report));
  return report;
}
try {
  for (const index of [0, 1]) {
    if (process.env.MOTE_FROZEN_GOAL !== undefined && Number(process.env.MOTE_FROZEN_GOAL) !== index)
      continue;
    const captureFile = `verification/live-${captureRound ? captureRound + "-" : ""}goal-${index}.json`;
    const capture = JSON.parse(await readFile(captureFile, "utf8")) as Capture;
    const replay = frozenAcquisition(capture, mode);
    const { acquisition } = replay;
    if (process.env.MOTE_FROZEN_WORKSPACE) {
      const next = await enqueueRun(boss, process.env.MOTE_FROZEN_WORKSPACE, {
        idempotencyKey: randomUUID(),
      });
      const regression = await execute(next.taskId, acquisition);
      await writeFile(
        `verification/frozen-revision-${next.taskId}.json`,
        JSON.stringify(
          {
            workspaceId: process.env.MOTE_FROZEN_WORKSPACE,
            captureFile,
            captureTaskId: capture.task.id,
            mode,
            requests: replay.requests,
            regression,
            current: await resourcePage(process.env.MOTE_FROZEN_WORKSPACE),
          },
          null,
          2,
        ),
      );
      continue;
    }
    const created = await createWorkspaceAndExplore(boss, {
      informationGoalText: capture.goal,
      idempotencyKey: "frozen-quality-" + randomUUID(),
    });
    const before = await execute(created.taskId, acquisition);
    const beforeRequests = replay.requests.splice(0);
    let after = null;
    if (index === 0) {
      await giveFeedback(created.workspace.id, {
        userActionId: randomUUID(),
        kind: "requirement",
        text: "这轮只推荐直接可查看源码和复现命令的开源仓库；文章只作为寻源线索，不要作为推荐发布。README 的自报结果必须注明未独立复现。",
        expectedDecisionRevision: 1,
      });
      const next = await enqueueRun(boss, created.workspace.id, { idempotencyKey: randomUUID() });
      after = await execute(next.taskId, acquisition);
    }
    reports.push({
      goal: capture.goal,
      workspaceId: created.workspace.id,
      captureFile,
      captureTaskId: capture.task.id,
      recordedQueryCount: replay.recordedQueryCount,
      capturedCandidateCount: replay.capturedCandidateCount,
      capturedBodyCount: replay.capturedBodyCount,
      ...(mode === "fixed-pool" ? { fixedPool: replay.fixedPool } : {}),
      before: { ...before, requests: beforeRequests },
      after: after && { ...after, requests: replay.requests },
      current: await resourcePage(created.workspace.id),
    });
    await writeFile(
      `verification/frozen-quality-${created.taskId}.json`,
      JSON.stringify(
        {
          observedAt: new Date().toISOString(),
          mode,
          scope:
            "Actual model, frozen acquisition: neither replay mode measures live search coverage or ranking.",
          reports,
        },
        null,
        2,
      ),
    );
  }
} finally {
  await boss.stop({ graceful: false });
  await pool.end();
}
