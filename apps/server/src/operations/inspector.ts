import { readMaterialKinds } from "./read-evidence.js";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import {
  inspectorExplorationPageSchema,
  inspectorOverviewSchema,
  inspectorRunSchema,
  runResultSummarySchema,
  type InspectorComponent,
  type InspectorRun,
} from "@mote/contracts";
import { db } from "../db/client.js";
import {
  actionRecords,
  assessments,
  snapshots,
  tasks,
  workerHeartbeats,
  workspaceResources,
  workspaces,
} from "../db/schema.js";
import { EXPLORATION_QUEUE } from "./exploration.js";

const operations = {
  "explorer.search": "Search",
  "explorer.fetch": "Read",
  "explorer.assess": "评价",
  "explorer.plan": "Plan",
  "explorer.explore": "Explore",
  "explorer.lookup_history": "历史检索",
  "explorer.model": "Explorer 模型",
  "explorer.finish": "结束判断",
};
const runQuery = () =>
  db
    .select({ task: tasks, workspace: workspaces })
    .from(tasks)
    .innerJoin(workspaces, eq(tasks.workspaceId, workspaces.id));
type RunRow = Awaited<ReturnType<typeof runQuery>>[number];

function redact(value: string) {
  for (const key of ["MOTE_DEV_TOKEN", "MOTE_LLM_API_KEY", "DEEPSEEK_SEARCH_API_KEY", "DATABASE_URL"]) {
    const secret = process.env[key];
    if (secret) value = value.replaceAll(secret, "[redacted]");
  }
  return value.replace(/(Bearer\s+)\S+/gi, "$1[redacted]");
}
function clean(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]));
  return value;
}
function summarize({ task, workspace }: RunRow) {
  return {
    id: task.id,
    workspaceId: workspace.id,
    workspaceTitle: redact(workspace.informationGoalText ?? workspace.needText ?? "未命名主题"),
    intentRevision: task.intentRevision,
    state: task.state,
    createdAt: task.createdAt.toISOString(),
    completedAt: task.completedAt?.toISOString() ?? null,
  };
}

export async function listInspectorExplorations({
  workspaceId,
  cursor,
  limit,
}: {
  workspaceId: string | undefined;
  cursor: string | undefined;
  limit: number;
}) {
  const scope = and(
    eq(tasks.kind, "exploration"),
    workspaceId ? eq(tasks.workspaceId, workspaceId) : undefined,
  );
  const cursorLimit = cursor
    ? sql`(${tasks.createdAt}, ${tasks.id}) < (select created_at, id from tasks where ${scope} and id = ${cursor})`
    : undefined;
  const rows = await runQuery()
    .where(and(scope, cursorLimit))
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .limit(limit + 1);
  return inspectorExplorationPageSchema.parse({
    items: rows.slice(0, limit).map(summarize),
    nextCursor: rows[limit] ? rows[limit - 1]?.task.id : null,
  });
}

const readHeartbeat = () => db.select().from(workerHeartbeats).where(eq(workerHeartbeats.id, "worker"));
const isFresh = (heart: typeof workerHeartbeats.$inferSelect | undefined) =>
  !!heart && Date.now() - heart.updatedAt.getTime() < 45_000;

async function projectRuns(rows: RunRow[], boss: PgBoss, workerReady: boolean) {
  if (!rows.length) return [];
  const ids = rows.map(({ task }) => task.id);
  const [actions, materials, judgments, publications, execution] = await Promise.all([
    db
      .select()
      .from(actionRecords)
      .where(inArray(actionRecords.taskId, ids))
      .orderBy(actionRecords.startedAt, actionRecords.id),
    db
      .select({
        taskId: snapshots.taskId,
        resourceId: snapshots.resourceId,
        contentId: snapshots.contentId,
        snapshotId: snapshots.id,
        at: snapshots.retrievedAt,
        materialKind: snapshots.materialKind,
        completeness: snapshots.completeness,
      })
      .from(snapshots)
      .where(inArray(snapshots.taskId, ids)),
    db
      .select({
        taskId: assessments.taskId,
        resourceId: assessments.resourceId,
        contentId: sql<
          string | null
        >`(select content_id from snapshots where id = ${assessments.snapshotId})`,
        snapshotId: assessments.snapshotId,
        at: assessments.createdAt,
      })
      .from(assessments)
      .where(inArray(assessments.taskId, ids)),
    // Publication belongs to the committing Action, never the mutable current-assessment pointer.
    Promise.all([
      db
        .select({
          taskId: actionRecords.taskId,
          resourceId: sql<string>`${actionRecords.resultSummary}->>'resourceId'`,
          contentId: sql<string | null>`null`,
          snapshotId: sql<string>`${actionRecords.inputSummary}->>'snapshotId'`,
          at: actionRecords.endedAt,
        })
        .from(actionRecords)
        .where(
          and(
            inArray(actionRecords.taskId, ids),
            eq(actionRecords.operation, "explorer.assess"),
            sql`${actionRecords.resultSummary} @> '{"firstPublished":true}'::jsonb`,
          ),
        ),
      db
        .select({
          taskId: workspaceResources.taskId,
          resourceId: workspaceResources.resourceId,
          contentId: sql<string | null>`null`,
          snapshotId: workspaceResources.snapshotId,
          at: workspaceResources.firstPublishedAt,
        })
        .from(workspaceResources)
        .where(
          and(
            inArray(workspaceResources.taskId, ids),
            isNotNull(workspaceResources.firstPublishedSeq),
            sql`${workspaceResources.assessmentId} is null`,
          ),
        ),
    ]).then((parts) => parts.flat()),
    Promise.all(
      rows.map(async ({ task }) => {
        if (task.state !== "open") return "finished";
        if (!task.jobId) return "unconfirmed";
        const [job] = await boss.findJobs(EXPLORATION_QUEUE, { id: task.jobId, limit: 1 }).catch(() => []);
        if (job?.state === "active" && workerReady) return "running";
        return job?.state === "created" || job?.state === "retry" ? "queued" : "unconfirmed";
      }),
    ),
  ]);
  const materialById = new Map(materials.map((m) => [m.snapshotId, m]));
  return rows.map((row, index) =>
    inspectorRunSchema.parse({
      execution: execution[index],
      ...summarize(row),
      resultSummary: clean(row.task.resultSummary),
      // Typed outcome for the Run header; unparseable legacy payloads stay raw only.
      summary: runResultSummarySchema.safeParse(clean(row.task.resultSummary)).data ?? null,
      actions: actions
        .filter(({ taskId }) => taskId === row.task.id)
        .map((action) => ({
          ...action,
          inputSummary: clean(action.inputSummary),
          resultSummary: clean(action.resultSummary),
          error: action.error && redact(action.error),
          startedAt: action.startedAt.toISOString(),
          endedAt: action.endedAt?.toISOString() ?? null,
        })),
      transfers: (
        [
          ["snapshot", materials],
          ["assessment", judgments],
          ["publication", publications],
        ] as const
      )
        .flatMap(([kind, items]) =>
          items.flatMap(({ taskId, resourceId, contentId, snapshotId, at }) => {
            const ref = resourceId
              ? { kind: "resource", id: resourceId, snapshotId }
              : contentId
                ? { kind: "content", id: contentId, snapshotId }
                : null;
            if (taskId !== row.task.id || !at || !ref) return [];
            const base = { kind, ref, at: at.toISOString() };
            const material = kind === "snapshot" && snapshotId ? materialById.get(snapshotId) : undefined;
            return [
              {
                ...base,
                ...(material && {
                  evidence: readMaterialKinds.some((k) => k === material.materialKind)
                    ? "read"
                    : "historical_candidate",
                  completeness: material.completeness,
                }),
              },
            ];
          }),
        )
        .sort((a, b) => a.at.localeCompare(b.at) || a.ref.id.localeCompare(b.ref.id)),
    }),
  );
}

export async function getInspectorOverview(boss: PgBoss, workspaceId?: string) {
  const scope = and(
    eq(tasks.kind, "exploration"),
    workspaceId ? eq(tasks.workspaceId, workspaceId) : undefined,
  );
  const [recent, open, [heart], queue] = await Promise.all([
    runQuery().where(scope).orderBy(desc(tasks.createdAt), desc(tasks.id)).limit(30),
    runQuery().where(and(scope, eq(tasks.state, "open"))),
    readHeartbeat(),
    boss.getQueue(EXPLORATION_QUEUE).catch(() => null),
  ]);
  const now = new Date();
  const observedAt = now.toISOString();
  const fresh = isFresh(heart);
  const workerReady = fresh && !!heart?.healthy;
  const runs = await projectRuns(
    [...new Map([...recent, ...open].map((row) => [row.task.id, row])).values()],
    boss,
    workerReady,
  );
  const components: InspectorComponent[] = [
    {
      id: "web",
      label: "前端",
      status: "not_instrumented",
      observedAt: null,
      detail: "尚未接入前端运行观测",
    },
    { id: "api", label: "业务 API", status: "healthy", observedAt, detail: "当前总览请求已响应" },
    { id: "postgres", label: "PostgreSQL", status: "healthy", observedAt, detail: "当前业务查询已成功" },
    {
      id: "queue",
      label: "pg-boss",
      status: !queue ? "unknown" : queue.activeCount ? "active" : "healthy",
      observedAt: queue ? observedAt : null,
      detail: queue ? `${queue.queuedCount} 排队 · ${queue.activeCount} 执行` : "当前未取得探索队列状态",
    },
    {
      id: "worker",
      label: "Worker",
      status: !heart ? "unknown" : !fresh ? "stale" : workerReady ? "healthy" : "unavailable",
      observedAt: heart?.updatedAt.toISOString() ?? null,
      detail: !heart
        ? "尚无 Worker 心跳"
        : !fresh
          ? "超过 45 秒未收到心跳"
          : workerReady
            ? "Worker 最近心跳正常"
            : "Worker 上报已停止",
    },
    ...Object.entries(operations).map(([operation, label]): InspectorComponent => {
      const matching = runs.flatMap((run) =>
        run.actions.filter((action) => action.operation === operation).map((action) => ({ action, run })),
      );
      const active =
        workerReady &&
        matching.find(({ action, run }) => action.status === "running" && run.execution === "running");
      const latest = matching.sort((a, b) =>
        (b.action.endedAt ?? b.action.startedAt).localeCompare(a.action.endedAt ?? a.action.startedAt),
      )[0];
      const action = (active || latest)?.action;
      const at = action ? (action.endedAt ?? action.startedAt) : null;
      return {
        id: operation,
        label,
        status: active
          ? "active"
          : !action
            ? "unknown"
            : action.status === "running"
              ? "stale"
              : action.status === "failed"
                ? "degraded"
                : "healthy",
        observedAt: at,
        detail: !action
          ? "暂无调用记录"
          : active
            ? "已记录开始，等待结果"
            : action.status === "running"
              ? "调用没有终态，当前执行状态未确认"
              : (action.error ?? "最近一次调用已完成"),
      };
    }),
  ];
  return inspectorOverviewSchema.parse({ observedAt, components, runs });
}

export async function getInspectorRun(
  boss: PgBoss,
  taskId: string,
  workspaceId?: string,
): Promise<InspectorRun | null> {
  const [rows, [heart]] = await Promise.all([
    runQuery()
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.kind, "exploration"),
          workspaceId ? eq(tasks.workspaceId, workspaceId) : undefined,
        ),
      )
      .limit(1),
    readHeartbeat(),
  ]);
  return (await projectRuns(rows, boss, isFresh(heart) && !!heart?.healthy))[0] ?? null;
}

// One row that changes whenever an Action, Snapshot, Assessment or Publication is
// committed, so the SSE loop can skip the full projection while nothing happened.
export async function inspectorRunSignature(taskId: string) {
  const rows = await db.execute(sql`select concat_ws('|',
    ${tasks.state},
    coalesce(${tasks.completedAt}::text, ''),
    (select count(*) from ${actionRecords} a where a.task_id = ${tasks.id}),
    coalesce((select max(a.ended_at)::text from ${actionRecords} a where a.task_id = ${tasks.id}), ''),
    (select count(*) from ${snapshots} s where s.task_id = ${tasks.id}),
    (select count(*) from ${assessments} a where a.task_id = ${tasks.id}),
    (select count(*) from ${workspaceResources} w where w.task_id = ${tasks.id} and w.first_published_seq is not null)
  ) as signature from ${tasks} where ${tasks.id} = ${taskId}`);
  return (rows.rows[0]?.signature as string | undefined) ?? null;
}
