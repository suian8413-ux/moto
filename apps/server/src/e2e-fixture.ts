import "./config.js";
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { and, eq } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { tasks, workspaces } from "./db/schema.js";
import { createWorkspaceAndExplore, EXPLORATION_QUEUE } from "./operations/exploration.js";
import { finishExploration } from "./operations/exploration-worker.js";
import {
  readMaterial,
  searchMaterials,
  submitAssessment,
  upsertPlan,
  type Acquisition,
} from "./operations/explorer-operations.js";
import { guarded } from "./operations/run-state.js";

// Fixture for the browser regression only. It writes through the real Operations and
// real PostgreSQL, with a frozen acquisition stub: no Search provider, no model calls.
if (!EXPLORATION_QUEUE.startsWith("mote.test."))
  throw new Error("E2E fixture requires an isolated MOTE_EXPLORATION_QUEUE=mote.test.<unique>.");
const [mode, ...rest] = process.argv.slice(2);
const prefix = rest[1] ?? "";

async function cleanup() {
  if (rest[0]) await db.delete(workspaces).where(eq(workspaces.id, rest[0]));
  if (prefix) {
    await pool.query("delete from resources where canonical_url like $1", [prefix + "%"]);
    await pool.query("delete from contents where canonical_url like $1", [prefix + "%"]);
  }
  console.info(JSON.stringify({ cleaned: true }));
}

async function seed() {
  const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, migrate: false });
  boss.on("error", (error: Error) => console.error("e2e fixture:", error.message));
  await boss.start();
  await boss.createQueue(EXPLORATION_QUEUE, { retryLimit: 1 });
  const urlPrefix = "https://mote-e2e.example.org/" + randomUUID();
  const body = [
    "固定夹具材料：这里记录可复现的验证命令，以及实际失败边界，不代表任何真实推荐质量。",
    "",
    "```bash",
    "pnpm run verify --case fixture_014",
    "```",
    "",
    "材料标明了固定修订；验证脚本失败时会保留原始输出，便于人工复核。",
  ].join("\n");
  const acquisition: Acquisition = {
    search: async () =>
      [0, 1, 2].map((index) => ({
        url: `${urlPrefix}/search-${index}`,
        title: `夹具搜索结果 ${index}`,
        snippet: "Frozen candidate snippet",
        summary: "",
        rerank_score: 3 - index,
        content: "",
        site_name: "Frozen fixture",
        site_icon: null,
        date: null,
        authority: 0,
      })),
    read: async () => ({
      body,
      title: "夹具材料",
      materialKind: "page_text" as const,
      completeness: "unknown" as const,
      metadata: { relations: [] },
    }),
  };
  const created = await createWorkspaceAndExplore(boss, {
    informationGoalText: "端到端夹具：只验证界面与读写链路，不评估内容质量。",
    idempotencyKey: randomUUID(),
  });
  const [claimed] = await boss.fetch<{ taskId: string }>(EXPLORATION_QUEUE, { includeMetadata: true });
  if (!claimed) throw new Error("Fixture Run could not be claimed.");
  const ctx = {
    boss,
    taskId: created.taskId,
    job: { id: claimed.id, retryCount: claimed.retryCount, signal: new AbortController().signal },
  };
  await guarded(ctx, async (tx) => {
    await tx
      .update(tasks)
      .set({ budget: { search: 6, read: 40, explore: 6, model: 24, seconds: 600 } })
      .where(eq(tasks.id, created.taskId));
  });
  const queryLead = await upsertPlan(ctx, {
    kind: "query",
    target: "fixture verification command",
    reason: "Fixture direction recorded through the real Plan operation",
    evidenceRefs: [{ kind: "workspace", id: created.workspace.id }],
  });
  await searchMaterials(ctx, "fixture verification command", queryLead!.id, acquisition);
  for (let index = 0; index < 23; index++) {
    const direction = await upsertPlan(ctx, {
      kind: "url",
      target: `${urlPrefix}/item-${index}`,
      reason: "Fixture resource for pagination and reading",
      evidenceRefs: [{ kind: "workspace", id: created.workspace.id }],
    });
    if (!direction || !("contentId" in direction)) throw new Error("Fixture direction failed.");
    const material = await readMaterial(ctx, direction.contentId, direction.id, acquisition);
    if (!("snapshotId" in material)) throw new Error("Fixture read failed.");
    await submitAssessment(ctx, {
      logicalKey: `fixture-${index}`,
      snapshotId: material.snapshotId,
      verdict: "accept",
      retain: true,
      publish: true,
      kind: "article",
      title: `夹具资料 ${index}`,
      summary: "夹具摘要：包含可复制命令与失败边界。",
      whyUseful: "用于验证分页、阅读、复制与状态同步。",
      evidence: "pnpm run verify --case fixture_014",
      novelty: "夹具材料，不代表真实信息增量。",
      limitations: "仅为界面回归夹具，未由真实 Explorer 评价。",
    });
  }
  await finishExploration(ctx, {
    reason: "goal_satisfied",
    explanation: "端到端夹具写入完成：真实 Operations 与 PostgreSQL，冻结获取，无模型与搜索调用。",
  });
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.id, created.workspace.id)));
  await boss.deleteQueue(EXPLORATION_QUEUE);
  await boss.stop({ graceful: false });
  await pool.end();
  console.info(
    "E2E_FIXTURE " +
      JSON.stringify({
        workspaceId: created.workspace.id,
        taskId: created.taskId,
        urlPrefix,
        goal: workspace?.informationGoalText,
      }),
  );
}

try {
  if (mode === "seed") await seed();
  else if (mode === "cleanup") await cleanup();
  else throw new Error("Use `seed` or `cleanup <workspaceId> <urlPrefix>`.");
  if (mode !== "seed") await pool.end();
  process.exit(0);
} catch (error) {
  console.error(error);
  await pool.end().catch(() => undefined);
  process.exit(1);
}
