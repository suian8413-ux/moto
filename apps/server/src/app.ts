import "./config.js";
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { zValidator } from "@hono/zod-validator";
import type { PgBoss } from "pg-boss";
import {
  healthSchema,
  createWorkspaceInputSchema,
  workspaceUpdateSchema,
  runRequestSchema,
  feedbackInputSchema,
  resourceFlagsSchema,
  resourceQuerySchema,
  ttsRequestSchema,
} from "@mote/contracts";
import { pool, db } from "./db/client.js";
import { workerHeartbeats } from "./db/schema.js";
import { eq } from "drizzle-orm";
import { createWorkspaceAndExplore } from "./operations/exploration.js";
import {
  getInspectorOverview,
  getInspectorRun,
  inspectorRunSignature,
  listInspectorExplorations,
} from "./operations/inspector.js";
import {
  getWorkspace,
  listWorkspaces,
  RevisionConflictError,
  NotFoundError,
  updateWorkspace,
} from "./operations/workspaces.js";
import {
  enqueueRun,
  controlRun,
  giveFeedback,
  setResourceFlags,
  resourcePage,
  resourceDetail,
  workspaceActivity,
  getRunView,
} from "./operations/workbench.js";
import type { TtsProvider } from "./voice/tts.js";
import { registerGalaRoutes } from "./operations/galagame/api.js";
import { registerMemoryRoutes } from "./operations/memory-api.js";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Constant-time comparison; an absent or empty configured token never matches.
export function tokenMatches(expected: string | undefined, provided: string | undefined) {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type AppOptions = {
  boss: PgBoss;
  /** Development/Inspector queries; only enabled by explicit MOTE_DEV_MODE. */
  devMode: boolean;
  devToken: string | undefined;
  /** Optional product API token. Absent means the loopback development default. */
  apiToken: string | undefined;
  /** Voice output; absent when the external inference service is not configured. */
  tts?: TtsProvider;
};

export function createApp({ boss, devMode, devToken, apiToken, tts }: AppOptions) {
  const app = new Hono();

  // Developer surface: a separate switch and credential from the product API.
  app.use("/api/dev/*", async (c, next) => {
    if (!devMode) return c.json({ error: "Development API is disabled." }, 404);
    const provided =
      c.req.header("x-mote-dev-token") ?? c.req.header("authorization")?.replace(/^Bearer /i, "");
    if (!tokenMatches(devToken, provided)) return c.json({ error: "Unauthorized." }, 401);
    await next();
  });
  // Product surface: available on the loopback development default, and gated by its
  // own token once one is configured. MOTE_DEV_MODE no longer disables user features.
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/health" || c.req.path.startsWith("/api/dev/")) return next();
    if (apiToken) {
      const provided =
        c.req.header("x-mote-api-token") ?? c.req.header("authorization")?.replace(/^Bearer /i, "");
      if (!tokenMatches(apiToken, provided)) return c.json({ error: "Unauthorized." }, 401);
    }
    await next();
  });
  app.use("/api/*", async (c, next) => {
    const ids = c.req.path.match(/(?:workspaces|runs|resources|tasks|explorations)\/([^/]+)/g) ?? [];
    if (ids.some((part) => !UUID.test(part.slice(part.indexOf("/") + 1))))
      return c.json({ error: "Invalid object ID." }, 400);
    await next();
  });

  app.get("/api/health", async (c) => {
    let database: "ready" | "unavailable" = "unavailable";
    let worker: "ready" | "unavailable" = "unavailable";
    try {
      await pool.query("select 1");
      database = "ready";
      const [heartbeat] = await db
        .select()
        .from(workerHeartbeats)
        .where(eq(workerHeartbeats.id, "worker"))
        .limit(1);
      if (heartbeat && heartbeat.healthy && Date.now() - heartbeat.updatedAt.getTime() < 45_000)
        worker = "ready";
    } catch {
      /* Keep dependency state explicit in the health response. */
    }
    const health = healthSchema.parse({
      status: database === "ready" && worker === "ready" ? "ok" : "degraded",
      database,
      worker,
      devTools: devMode,
    });
    return c.json(health, health.status === "ok" ? 200 : 503);
  });

  app.onError((error, c) => {
    if (error instanceof RevisionConflictError) return c.json({ error: error.message }, 409);
    if (error instanceof NotFoundError) return c.json({ error: error.message }, 404);
    console.error("API request failed:", error.message);
    return c.json({ error: "The request could not be completed." }, 500);
  });

  // Voice output (DEVELOPMENT §6.2/§6.3): one sentence in, one complete, independently
  // playable WAV segment out. The browser audio queue schedules segments and drops stale
  // generations; the server never streams stitched partial bytes.
  app.post("/api/tts", zValidator("json", ttsRequestSchema), async (c) => {
    if (!tts?.available) return c.json({ error: "Voice output is not configured." }, 503);
    try {
      const segment = await tts.synthesize(c.req.valid("json"));
      return c.body(segment.audio, 200, {
        "content-type": segment.contentType,
        "cache-control": "no-store",
      });
    } catch (error) {
      // Upstream detail (endpoint, reference path, upstream body) stays server-side.
      console.error("Voice synthesis failed:", (error as Error).message);
      return c.json({ error: "Voice synthesis failed." }, 502);
    }
  });

  app.post("/api/workspaces", zValidator("json", createWorkspaceInputSchema), async (c) => {
    const result = await createWorkspaceAndExplore(boss, c.req.valid("json"));
    return c.json(result, result.created ? 201 : 200);
  });
  app.get("/api/workspaces", async (c) => c.json(await listWorkspaces()));
  app.post("/api/workspaces/:id/runs", zValidator("json", runRequestSchema), async (c) =>
    c.json(await enqueueRun(boss, c.req.param("id"), c.req.valid("json")), 202),
  );
  app.get("/api/runs/:id", async (c) => {
    const run = await getRunView(c.req.param("id"));
    return run ? c.json(run) : c.json({ error: "Not found." }, 404);
  });
  for (const action of ["pause", "resume", "cancel"] as const)
    app.post(`/api/runs/:id/${action}`, async (c) => {
      const result = await controlRun(boss, c.req.param("id"), action);
      return result ? c.json(result) : c.json({ error: "Not found." }, 404);
    });
  app.get("/api/workspaces/:id/activity", async (c) => {
    const activity = await workspaceActivity(c.req.param("id"));
    return activity ? c.json(activity) : c.json({ error: "Not found." }, 404);
  });
  app.post("/api/workspaces/:id/feedback", zValidator("json", feedbackInputSchema), async (c) =>
    c.json(await giveFeedback(c.req.param("id"), c.req.valid("json"))),
  );
  app.get("/api/workspaces/:id/resources", zValidator("query", resourceQuerySchema), async (c) => {
    const query = c.req.valid("query");
    const result = await resourcePage(c.req.param("id"), {
      upper: query.upper,
      before: query.before,
      mode: query.mode,
      query: query.q,
      limit: query.limit,
      offset: query.offset,
    });
    return result ? c.json(result) : c.json({ error: "Not found." }, 404);
  });
  app.get("/api/workspaces/:id/resources/:resourceId", async (c) => {
    const result = await resourceDetail(c.req.param("id"), c.req.param("resourceId"));
    return result ? c.json(result) : c.json({ error: "Not found." }, 404);
  });
  app.patch(
    "/api/workspaces/:id/resources/:resourceId",
    zValidator("json", resourceFlagsSchema),
    async (c) => {
      const result = await setResourceFlags(
        c.req.param("id"),
        c.req.param("resourceId"),
        c.req.valid("json"),
      );
      return result ? c.json(result) : c.json({ error: "Not found." }, 404);
    },
  );
  app.get("/api/workspaces/:id", async (c) => {
    const row = await getWorkspace(c.req.param("id"));
    return row ? c.json(row) : c.json({ error: "Not found." }, 404);
  });
  app.patch("/api/workspaces/:id", zValidator("json", workspaceUpdateSchema), async (c) => {
    const row = await updateWorkspace(c.req.param("id"), c.req.valid("json"));
    return row ? c.json(row) : c.json({ error: "Not found." }, 404);
  });
  app.get("/api/dev/auth", (c) => c.json({ authenticated: true }));
  app.get("/api/dev/inspector/overview", async (c) => {
    const workspaceId = c.req.query("workspaceId");
    if (workspaceId && !UUID.test(workspaceId)) return c.json({ error: "Invalid workspace." }, 400);
    return c.json(await getInspectorOverview(boss, workspaceId));
  });
  app.get("/api/dev/inspector/runs/:id", async (c) => {
    const id = c.req.param("id");
    const workspaceId = c.req.query("workspaceId");
    if (workspaceId && !UUID.test(workspaceId)) return c.json({ error: "Invalid workspace." }, 400);
    const run = UUID.test(id) ? await getInspectorRun(boss, id, workspaceId) : null;
    return run ? c.json(run) : c.json({ error: "Not found." }, 404);
  });
  app.get("/api/dev/inspector/runs/:id/events", async (c) => {
    const id = c.req.param("id");
    const workspaceId = c.req.query("workspaceId");
    if (workspaceId && !UUID.test(workspaceId)) return c.json({ error: "Invalid workspace." }, 400);
    let run = UUID.test(id) ? await getInspectorRun(boss, id, workspaceId) : null;
    if (!run) return c.json({ error: "Not found." }, 404);
    // A single cheap signature row decides whether the full projection must be rebuilt;
    // recomputing every Action/Transfer snapshot on each tick was pure read amplification.
    let loaded = await inspectorRunSignature(id);
    return streamSSE(c, async (stream) => {
      let sent = "";
      while (!stream.closed && !stream.aborted) {
        if (!run) break;
        const payload = JSON.stringify(run);
        if (payload !== sent) {
          await stream.writeSSE({ event: "run.updated", data: payload });
          sent = payload;
        }
        if (run.state !== "open") break;
        await stream.sleep(900);
        if (stream.closed || stream.aborted) break;
        const next = await inspectorRunSignature(id);
        if (!next) break;
        if (next === loaded) continue;
        const fresh = await getInspectorRun(boss, id, workspaceId);
        if (!fresh) break;
        run = fresh;
        loaded = next;
      }
    });
  });
  app.get("/api/dev/inspector/runs", async (c) => {
    const workspaceId = c.req.query("workspaceId");
    const cursor = c.req.query("cursor");
    if ((workspaceId && !UUID.test(workspaceId)) || (cursor && !UUID.test(cursor)))
      return c.json({ error: "Invalid workspace or cursor." }, 400);
    const limitValue = Number(c.req.query("limit") ?? 30);
    if (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > 50)
      return c.json({ error: "Limit must be an integer from 1 to 50." }, 400);
    return c.json(await listInspectorExplorations({ workspaceId, cursor, limit: limitValue }));
  });
  // GalaGame knowledge-learning module (docs/engineering/GALAGAME_INTEGRATION.md).
  // Additive only: /api/galagame/* shares this app's auth middleware and error envelope.
  registerGalaRoutes(app);
  // Unified memory (DESIGN.md §14): shared by Mote and GalaGame with per-product
  // injection policies. Additive only, same auth middleware and error envelope.
  registerMemoryRoutes(app);
  return app;
}
