/**
 * HTTP surface of the unified memory (DESIGN.md §14). Mounted inside Mote's existing
 * Hono app so it inherits the same auth middleware and error envelope, like the
 * GalaGame routes. User-visible management: create/edit/archive/delete/share/promote,
 * with every conflict response naming what collided instead of silently overwriting.
 */
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  memoryCreateInputSchema,
  memoryLayerSchema,
  memoryListSchema,
  memorySchema,
  memoryShareInputSchema,
  memoryStatsSchema,
  memoryUpdateInputSchema,
} from "@mote/contracts";
import {
  deleteMemory,
  ensureMemoryScopeRefs,
  getMemoryChain,
  listMemories,
  memoryStats,
  promoteSession,
  recordMemory,
  sessionExpiry,
  shareMemory,
  updateMemory,
} from "./memory.js";
import { GalaError, invalidInput } from "./galagame/errors.js";

function errorResponse(c: Context, error: unknown) {
  if (error instanceof GalaError)
    return c.json(
      { error: { code: error.code, message: error.message, detail: error.detail } },
      error.status as 400,
    );
  if (error instanceof z.ZodError)
    return c.json(
      {
        error: {
          code: "invalid_input",
          message: "Request did not match the contract.",
          detail: error.issues[0]?.message,
        },
      },
      400,
    );
  console.error("Memory request failed:", (error as Error).message);
  return c.json({ error: { code: "internal", message: "The memory request could not be completed." } }, 500);
}

function handle(fn: (c: Context) => Promise<Response>) {
  return async (c: Context) => {
    try {
      return await fn(c);
    } catch (error) {
      return errorResponse(c, error);
    }
  };
}

async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw invalidInput("Request did not match the contract.", parsed.error.issues[0]?.message);
  return parsed.data;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function memoryIdOf(c: Context): string {
  const id = c.req.param("id") ?? "";
  if (!UUID.test(id)) throw invalidInput("Invalid memory id.");
  return id;
}

const listQuerySchema = z.object({
  layer: memoryLayerSchema.optional(),
  status: z.enum(["active", "superseded", "expired", "archived", "all"]).optional(),
  workspaceId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  sessionKey: z.string().max(200).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(10000).optional(),
});

export function registerMemoryRoutes(app: Hono) {
  app.get(
    "/api/memory",
    handle(async (c) => {
      const parsed = listQuerySchema.safeParse({
        ...(c.req.query("layer") ? { layer: c.req.query("layer") } : {}),
        ...(c.req.query("status") ? { status: c.req.query("status") } : {}),
        ...(c.req.query("workspaceId") ? { workspaceId: c.req.query("workspaceId") } : {}),
        ...(c.req.query("projectId") ? { projectId: c.req.query("projectId") } : {}),
        ...(c.req.query("sessionKey") ? { sessionKey: c.req.query("sessionKey") } : {}),
        ...(c.req.query("q") ? { q: c.req.query("q") } : {}),
        ...(c.req.query("limit") ? { limit: c.req.query("limit") } : {}),
        ...(c.req.query("offset") ? { offset: c.req.query("offset") } : {}),
      });
      if (!parsed.success)
        throw invalidInput("Memory list query did not match the contract.", parsed.error.issues[0]?.message);
      const { layer, status, workspaceId, projectId, sessionKey, q, limit, offset } = parsed.data;
      const result = await listMemories({
        ...(layer ? { layer } : {}),
        ...(status ? { status } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(q ? { query: q } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
      });
      return c.json(memoryListSchema.parse(result) as never);
    }),
  );

  app.get(
    "/api/memory/stats",
    handle(async (c) => c.json(memoryStatsSchema.parse(await memoryStats()) as never)),
  );

  app.post(
    "/api/memory",
    handle(async (c) => {
      const input = await readJson(c, memoryCreateInputSchema);
      // Unknown scope references must fail as 404 here, not as an FK violation (500)
      // after travelling all the way to INSERT.
      await ensureMemoryScopeRefs(input);
      // Manual writes are user speech: origin=user with full provenance. Session rows
      // get their TTL here so no caller can create a session memory that never expires.
      const outcome = await recordMemory({
        layer: input.layer,
        kind: input.kind,
        content: input.content,
        origin: "user",
        sourceType: "manual",
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        unitId: input.unitId,
        sessionKey: input.sessionKey,
        ...(input.layer === "session" ? { expiresAt: sessionExpiry() } : {}),
      });
      if (!outcome.memory) return c.json({ conflicts: outcome.conflicts, created: false } as never, 409);
      return c.json(
        {
          memory: memorySchema.parse(outcome.memory),
          conflicts: outcome.conflicts,
          created: outcome.created,
        } as never,
        outcome.created ? 201 : 200,
      );
    }),
  );

  app.get(
    "/api/memory/:id",
    handle(async (c) => c.json((await getMemoryChain(memoryIdOf(c))) as never)),
  );

  app.patch(
    "/api/memory/:id",
    handle(async (c) => {
      const id = memoryIdOf(c);
      const patch = await readJson(c, memoryUpdateInputSchema);
      const outcome = await updateMemory(id, patch);
      if (!outcome.memory) return c.json({ conflicts: outcome.conflicts, created: false } as never, 409);
      return c.json({ memory: memorySchema.parse(outcome.memory), conflicts: outcome.conflicts } as never);
    }),
  );

  app.delete(
    "/api/memory/:id",
    handle(async (c) => {
      await deleteMemory(memoryIdOf(c));
      return c.json({ deleted: true } as never);
    }),
  );

  app.post(
    "/api/memory/:id/share",
    handle(async (c) => {
      const id = memoryIdOf(c);
      const input = await readJson(c, memoryShareInputSchema);
      const outcome = await shareMemory(id, input);
      if (!outcome.memory) return c.json({ conflicts: outcome.conflicts, created: false } as never, 409);
      return c.json(
        {
          memory: memorySchema.parse(outcome.memory),
          conflicts: outcome.conflicts,
          created: outcome.created,
        } as never,
        outcome.created ? 201 : 200,
      );
    }),
  );

  const promoteSchema = z.discriminatedUnion("layer", [
    z.object({ layer: z.literal("global") }),
    z.object({ layer: z.literal("workspace"), workspaceId: z.string().uuid() }),
    z.object({ layer: z.literal("learning"), projectId: z.string().uuid() }),
  ]);
  app.post(
    "/api/memory/:id/promote",
    handle(async (c) => {
      const id = memoryIdOf(c);
      const input = await readJson(c, promoteSchema);
      await ensureMemoryScopeRefs(
        input.layer === "workspace"
          ? { workspaceId: input.workspaceId }
          : input.layer === "learning"
            ? { projectId: input.projectId }
            : {},
      );
      const outcome = await promoteSession(
        id,
        input.layer === "global"
          ? { layer: "global" }
          : input.layer === "workspace"
            ? { layer: "workspace", workspaceId: input.workspaceId }
            : { layer: "learning", projectId: input.projectId },
      );
      if (!outcome.memory) return c.json({ conflicts: outcome.conflicts, created: false } as never, 409);
      return c.json(
        {
          memory: memorySchema.parse(outcome.memory),
          conflicts: outcome.conflicts,
          created: outcome.created,
        } as never,
        outcome.created ? 201 : 200,
      );
    }),
  );

  return app;
}
