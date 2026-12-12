import "./config.js";
import { mkdir, writeFile } from "node:fs/promises";
import { PgBoss } from "pg-boss";
import { eq } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { assessments, snapshots, tasks } from "./db/schema.js";
import {
  createWorkspaceAndExplore,
  EXPLORATION_QUEUE,
  getExplorationTask,
} from "./operations/exploration.js";
import { runExploration, failExploration } from "./operations/exploration-worker.js";
import { resourcePage } from "./operations/workbench.js";

if (!process.env.MOTE_SEARCH_SPEND_KEY || !EXPLORATION_QUEUE.startsWith("mote.verify."))
  throw new Error("Explicit isolated queue and spend key are required.");
const goals = [
  "我想改进 Coding Agent 在真实代码仓库里的可靠性。请找有源码、测试方法或一线失败复盘的具体实践，少一点泛泛清单。希望能直接拿来改自己的 Agent；沿优质材料里的真实链接找进一步值得读的内容。",
  "我想用 ComfyUI 做风格一致的插画，尤其是同一个角色在不同场景里保持外观。请找可复用工作流或开源实现，以及讲清局限的实操材料；不要只给好看的示例图和空泛提示词。",
];
const onlyGoal = process.env.MOTE_VERIFY_GOAL;
if (onlyGoal !== undefined && !["0", "1"].includes(onlyGoal))
  throw new Error("MOTE_VERIFY_GOAL must be 0 or 1.");
const boundedBudget = {
  search: Number(process.env.MOTE_VERIFY_SEARCH_BUDGET ?? 6),
  read: Number(process.env.MOTE_VERIFY_READ_BUDGET ?? 12),
  explore: 3,
  model: Number(process.env.MOTE_VERIFY_MODEL_BUDGET ?? 24),
  seconds: 600,
};
if (
  !Number.isInteger(boundedBudget.search) ||
  boundedBudget.search < 1 ||
  boundedBudget.search > 6 ||
  !Number.isInteger(boundedBudget.read) ||
  boundedBudget.read < 1 ||
  boundedBudget.read > 12 ||
  !Number.isInteger(boundedBudget.model) ||
  boundedBudget.model < 1 ||
  boundedBudget.model > 24
)
  throw new Error("Verification budget must not exceed 6 Search, 12 Read, or 24 model calls.");
const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, migrate: false });
boss.on("error", (e) => console.error(e.message));
await boss.start();
await boss.createQueue(EXPLORATION_QUEUE, { heartbeatSeconds: 30, retryLimit: 0, expireInSeconds: 900 });
try {
  await mkdir("verification", { recursive: true });
  for (const [index, goal] of goals.entries()) {
    if (onlyGoal !== undefined && Number(onlyGoal) !== index) continue;
    const created = await createWorkspaceAndExplore(boss, {
      informationGoalText: goal,
      idempotencyKey:
        process.env.MOTE_SEARCH_SPEND_KEY + ":" + (process.env.MOTE_VERIFY_ROUND ?? "v1") + ":goal:" + index,
    });
    await db.update(tasks).set({ budget: boundedBudget }).where(eq(tasks.id, created.taskId));
    const existing = await getExplorationTask(created.taskId);
    if (existing?.state !== "open") {
      console.info(JSON.stringify({ skipped: true, taskId: created.taskId, state: existing?.state }));
      continue;
    }
    const [claimed] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
    if (!claimed) throw new Error("No isolated verification job to claim.");
    const job = { id: claimed.id, retryCount: claimed.retryCount, signal: AbortSignal.timeout(900000) };
    const timer = setInterval(
      () => void boss.touch(EXPLORATION_QUEUE, job).catch((e) => console.error(e.message)),
      10000,
    );
    console.info(
      JSON.stringify({
        started: new Date().toISOString(),
        goal: index,
        workspaceId: created.workspace.id,
        taskId: created.taskId,
      }),
    );
    try {
      await runExploration(boss, job, created.taskId);
    } catch (error) {
      console.error("Verification Run:", error instanceof Error ? error.message : error);
      await failExploration(boss, job, created.taskId, error);
    } finally {
      clearInterval(timer);
    }
    const task = await getExplorationTask(created.taskId);
    const materials = await db.select().from(snapshots).where(eq(snapshots.taskId, created.taskId));
    const judgments = await db.select().from(assessments).where(eq(assessments.taskId, created.taskId));
    const discoveries = await resourcePage(created.workspace.id);
    const evidence = {
      observedAt: new Date().toISOString(),
      mode: "real-network-real-Explorer",
      budget: boundedBudget,
      goal,
      workspaceId: created.workspace.id,
      task,
      materials,
      judgments,
      discoveries,
    };
    await writeFile(
      "verification/live-" + (process.env.MOTE_VERIFY_ROUND ?? "v1") + "-goal-" + index + ".json",
      JSON.stringify(evidence, null, 2),
    );
    console.info(
      JSON.stringify({
        goal: index,
        taskId: created.taskId,
        state: task?.state,
        actions: task?.actions.length,
        decisions: judgments.map((j) => ({
          verdict: j.verdict,
          summary: j.summary,
          whyUseful: j.whyUseful,
          limitations: j.limitations,
        })),
        published: discoveries?.items.map((c) => ({ title: c.title, url: c.sourceUrl })),
      }),
    );
  }
  const spend = await db
    .select()
    .from(tasks)
    .where(eq(tasks.idempotencyKey, "search-spend:" + process.env.MOTE_SEARCH_SPEND_KEY));
  console.info(JSON.stringify({ spendEnvelope: spend[0]?.resultSummary }));
} finally {
  await boss.stop({ graceful: false });
  await pool.end();
}
