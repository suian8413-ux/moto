import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { eq } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { createApp, tokenMatches } from "./app.js";
import { db, pool } from "./db/client.js";
import { tasks, workspaces } from "./db/schema.js";

// Real Hono routes; pg-boss answers only the two reads these cases exercise. Routes
// that would send or settle a job are not reachable without their validation.
const boss = { getQueue: async () => null, findJobs: async () => [] } as unknown as PgBoss;
const workspace = "123e4567-e89b-42d3-a456-426614174000";
const request = (app: ReturnType<typeof createApp>, path: string, headers: Record<string, string> = {}) =>
  app.request(path, { headers });

after(() => pool.end());

test("the developer surface needs its own switch and credential", async () => {
  const disabled = createApp({ boss, devMode: false, devToken: "dev-secret", apiToken: undefined });
  assert.equal((await request(disabled, "/api/dev/auth", { "x-mote-dev-token": "dev-secret" })).status, 404);

  const enabled = createApp({ boss, devMode: true, devToken: "dev-secret", apiToken: "api-secret" });
  assert.equal((await request(enabled, "/api/dev/auth")).status, 401);
  assert.equal((await request(enabled, "/api/dev/auth", { "x-mote-dev-token": "dev-secreu" })).status, 401);
  assert.equal((await request(enabled, "/api/dev/auth", { "x-mote-dev-token": "short" })).status, 401);
  // The product token is not a developer credential.
  assert.equal((await request(enabled, "/api/dev/auth", { "x-mote-api-token": "api-secret" })).status, 401);
  assert.equal((await request(enabled, "/api/dev/auth", { "x-mote-dev-token": "dev-secret" })).status, 200);
  // No configured development token never authenticates.
  const unset = createApp({ boss, devMode: true, devToken: undefined, apiToken: undefined });
  assert.equal((await request(unset, "/api/dev/auth", { "x-mote-dev-token": "" })).status, 401);
});

test("product routes stay available when development tools are off", async () => {
  const app = createApp({ boss, devMode: false, devToken: undefined, apiToken: undefined });
  const health = await request(app, "/api/health");
  assert.ok([200, 503].includes(health.status), `health responded ${health.status}`);
  // Reachability is decided before any database access, by query validation.
  assert.equal((await request(app, `/api/workspaces/${workspace}/resources?mode=bogus`)).status, 400);
});

test("resource list query bounds are enforced before the database", async () => {
  const app = createApp({ boss, devMode: false, devToken: undefined, apiToken: undefined });
  const cases = [
    "?limit=0",
    "?limit=51",
    "?limit=abc",
    "?offset=10001",
    "?before=-1",
    "?upper=abc",
    `?q=${"x".repeat(201)}`,
    "?mode=everything",
  ];
  for (const query of cases) {
    const response = await request(app, `/api/workspaces/${workspace}/resources${query}`);
    assert.equal(response.status, 400, query);
  }
  assert.equal(
    (await request(app, `/api/workspaces/${workspace}/resources?q=${"x".repeat(200)}`)).status,
    404,
  );
});

test("the optional product token gates user routes without touching dev routes", async () => {
  const app = createApp({ boss, devMode: true, devToken: "dev-secret", apiToken: "api-secret" });
  assert.equal((await request(app, "/api/workspaces")).status, 401);
  assert.equal((await request(app, "/api/workspaces", { authorization: "Bearer nope" })).status, 401);
  assert.notEqual((await request(app, "/api/workspaces", { "x-mote-api-token": "api-secret" })).status, 401);
  assert.notEqual(
    (await request(app, "/api/workspaces", { authorization: "Bearer api-secret" })).status,
    401,
  );
  // Health stays reachable for liveness probes even when the product token is set.
  assert.ok([200, 503].includes((await request(app, "/api/health")).status));
});

test("invalid object IDs are rejected at the HTTP boundary", async () => {
  const app = createApp({ boss, devMode: false, devToken: undefined, apiToken: undefined });
  for (const path of [
    "/api/runs/not-a-uuid",
    "/api/workspaces/42/resources",
    "/api/workspaces/42/resources/also-bad",
  ])
    assert.equal((await request(app, path)).status, 400, path);
});

test("token comparison is constant-time and never matches an absent value", () => {
  assert.equal(tokenMatches("secret", "secret"), true);
  assert.equal(tokenMatches("secret", "secre"), false);
  assert.equal(tokenMatches("secret", "secreu"), false);
  assert.equal(tokenMatches("secret", undefined), false);
  assert.equal(tokenMatches(undefined, "secret"), false);
  assert.equal(tokenMatches("", ""), false);
});

// The Inspector stream must be a projection of committed rows, and it must end once
// the Run is no longer open instead of holding the connection for the poll interval.
test("the Inspector event stream sends the committed Run once and closes", async () => {
  const [row] = await db.insert(workspaces).values({ informationGoalText: "SSE 契约测试" }).returning();
  assert.ok(row);
  const [task] = await db
    .insert(tasks)
    .values({
      kind: "exploration",
      state: "succeeded",
      workspaceId: row.id,
      intentRevision: 1,
      decisionRevision: 1,
      idempotencyKey: `sse:${randomUUID()}`,
      completedAt: new Date(),
      resultSummary: { reason: "goal_satisfied", explanation: "SSE 投影测试结束" },
    })
    .returning();
  try {
    const app = createApp({ boss, devMode: true, devToken: "dev-secret", apiToken: undefined });
    const token = { "x-mote-dev-token": "dev-secret" };
    assert.equal((await request(app, `/api/dev/inspector/runs/${task!.id}/events`)).status, 401);
    const response = await request(app, `/api/dev/inspector/runs/${task!.id}/events`, token);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const body = await response.text();
    assert.match(body, /event: run\.updated/, "the event name is explicit");
    assert.ok(body.includes(task!.id), "the projection carries the Task it belongs to");
    assert.match(body, /goal_satisfied/, "the committed stop reason is projected");
    // A finished Run closes the stream instead of polling a settled Task forever.
    assert.equal((body.match(/event: run\.updated/g) ?? []).length, 1);
  } finally {
    await db.delete(workspaces).where(eq(workspaces.id, row.id));
  }
});
