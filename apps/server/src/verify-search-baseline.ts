import "./config.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { db, pool } from "./db/client.js";
import { tasks } from "./db/schema.js";
import { eq } from "drizzle-orm";
import {
  createWorkspaceAndExplore,
  EXPLORATION_QUEUE,
  getExplorationTask,
} from "./operations/exploration.js";
import { upsertPlan, searchMaterials, readMaterial } from "./operations/explorer-operations.js";
import { finishExploration, failExploration } from "./operations/exploration-worker.js";

// Explicitly requested evaluation only. Real Search/HTTPS, no LLM, no assessments/publications.
// Same per-goal ceiling as the autonomous run (6 Search/12 Read); DeepSeek still ranks
// each result. This comparator fixes the query schedule and selects top unseen results,
// isolating a non-adaptive policy rather than comparing against keyword-only search.
if (!EXPLORATION_QUEUE.startsWith("mote.verify.baseline.") || !process.env.MOTE_SEARCH_SPEND_KEY)
  throw new Error("Use an isolated baseline queue and explicit spend envelope.");
const queries = [
  [
    "Coding Agent 真实代码仓库 可靠性 源码 测试 失败复盘",
    "coding agent reliability repository tests open source failure postmortem",
    "coding agent SWE-bench evaluation harness reproducible source code",
    "coding agent context compaction failure engineering experience",
    "site:github.com coding agent reliability test harness",
    "site:aider.chat repository map tests engineering",
  ],
  [
    "ComfyUI 同一角色 不同场景 风格一致 插画 开源 工作流",
    "ComfyUI character consistency illustration workflow github limitations",
    "ComfyUI IPAdapter PuLID InstantID 工作流 局限",
    "site:github.com ComfyUI character consistency workflow",
    "ComfyUI 风格一致 角色一致 IPAdapter 实操",
    "ComfyUI StoryDiffusion workflow limitations",
  ],
];
const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, migrate: false });
boss.on("error", (e) => console.error(e.message));
await boss.start();
await boss.createQueue(EXPLORATION_QUEUE, { heartbeatSeconds: 30, retryLimit: 0 });
try {
  await mkdir("verification", { recursive: true });
  for (const [index, fixedQueries] of queries.entries()) {
    const reference = JSON.parse(await readFile(`verification/live-v3-goal-${index}.json`, "utf8")) as {
      goal: string;
      task: { id: string };
    };
    const created = await createWorkspaceAndExplore(boss, {
      informationGoalText: reference.goal,
      idempotencyKey: "baseline-" + randomUUID(),
    });
    const [claim] = await boss.fetch<{ taskId: string }>(EXPLORATION_QUEUE, { includeMetadata: true });
    if (!claim || claim.data.taskId !== created.taskId) throw new Error("Expected isolated claim.");
    const job = { id: claim.id, retryCount: claim.retryCount, signal: AbortSignal.timeout(600_000) };
    const ctx = { boss, job, taskId: created.taskId };
    const timer = setInterval(() => void boss.touch(EXPLORATION_QUEUE, job).catch(() => undefined), 10000);
    const seen = new Set<string>();
    const materials = [];
    console.info(
      JSON.stringify({ started: index, workspaceId: created.workspace.id, taskId: created.taskId }),
    );
    try {
      for (const query of fixedQueries) {
        const lead = await upsertPlan(ctx, {
          kind: "query",
          target: query,
          reason: "Predeclared query schedule; provider-ranked results, no adaptive selection",
          evidenceRefs: [{ kind: "workspace", id: created.workspace.id }],
        });
        if (!lead?.id) throw new Error("Missing query Lead.");
        const results = await searchMaterials(ctx, query, lead.id);
        const selected = results.candidates.filter((c) => !seen.has(c.url)).slice(0, 2);
        for (const candidate of selected) {
          seen.add(candidate.url);
          const material = await readMaterial(ctx, candidate.contentId);
          materials.push({ query, candidate, material });
          console.info(JSON.stringify({ goal: index, url: candidate.url, status: material.accessStatus }));
        }
      }
      await finishExploration(ctx, {
        reason: "budget_limit",
        explanation:
          "Naive baseline completed predeclared search/read envelope; no quality decisions or publications.",
      });
    } catch (error) {
      await failExploration(boss, job, created.taskId, error);
      throw error;
    } finally {
      clearInterval(timer);
    }
    await writeFile(
      `verification/baseline-goal-${index}-${created.taskId}.json`,
      JSON.stringify(
        {
          observedAt: new Date().toISOString(),
          mode: "real DeepSeek Search/HTTPS; fixed queries and top two unseen provider-ranked candidates; no Explorer model decisions or recommendations",
          goal: reference.goal,
          comparisonTaskId: reference.task.id,
          workspaceId: created.workspace.id,
          task: await getExplorationTask(created.taskId),
          materials,
        },
        null,
        2,
      ),
    );
  }
  const [spend] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.idempotencyKey, "search-spend:" + process.env.MOTE_SEARCH_SPEND_KEY));
  console.info(JSON.stringify({ spendEnvelope: spend?.resultSummary }));
} finally {
  await boss.stop({ graceful: false });
  await pool.end();
}
