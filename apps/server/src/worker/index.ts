import "../config.js";
import { PgBoss } from "pg-boss";
import { EXPLORATION_ATTEMPT, EXPLORATION_QUEUE } from "../operations/exploration.js";
import { failExploration, runExploration } from "../operations/exploration-worker.js";
import { pool, db } from "../db/client.js";
import { workerHeartbeats } from "../db/schema.js";
import { reconcileRuns } from "../operations/workbench.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");
const boss = new PgBoss({ connectionString, schema: "pgboss", migrate: false });
boss.on("error", (error: Error) => console.error("pg-boss worker:", error.message));
await boss.start();
await boss.createQueue(EXPLORATION_QUEUE);
await boss.updateQueue(EXPLORATION_QUEUE, { heartbeatSeconds: 30, ...EXPLORATION_ATTEMPT });
await reconcileRuns();
// One process, several bounded Explorer slots: a slow Run must not block every topic.
// pg-boss still owns claim eligibility and retries; this only controls local parallelism.
const explorationConcurrency = Math.min(
  4,
  Math.max(1, Number(process.env.MOTE_WORKER_CONCURRENCY ?? 3) || 3),
);
await boss.work<{ taskId: string }>(
  EXPLORATION_QUEUE,
  { batchSize: 1, localConcurrency: explorationConcurrency },
  async ([job]) => {
    if (!job) return;
    try {
      await runExploration(boss, job, job.data.taskId);
    } catch (error) {
      console.error("Exploration failed:", error instanceof Error ? error.message : "unknown error");
      await failExploration(boss, job, job.data.taskId, error);
    }
  },
);
const updateHeartbeat = async (healthy: boolean) =>
  db
    .insert(workerHeartbeats)
    .values({ id: "worker", healthy, updatedAt: new Date() })
    .onConflictDoUpdate({ target: workerHeartbeats.id, set: { healthy, updatedAt: new Date() } });
await updateHeartbeat(true);
const heartbeatTimer = setInterval(
  () =>
    void updateHeartbeat(true).catch((error: unknown) => console.error("Worker heartbeat failed:", error)),
  10_000,
);
const reconcileTimer = setInterval(
  () => void reconcileRuns().catch((error) => console.error("Run reconciliation failed:", error)),
  30000,
);
console.info("Mote worker is ready.");
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(heartbeatTimer);
  clearInterval(reconcileTimer);
  await updateHeartbeat(false).catch(() => undefined);
  await boss.stop({ timeout: 10_000 });
  await pool.end();
}
process.once("SIGINT", () => void close());
process.once("SIGTERM", () => void close());
