/**
 * HTTP surface of the learning module, mounted inside Mote's existing Hono app so it
 * inherits the same auth middleware, error envelope and port. Only /api/galagame/* is
 * added; no existing route changes behaviour.
 */
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  galaAskInputSchema,
  galaConversationInputSchema,
  galaEvidenceQuerySchema,
  galaEvidenceSchema,
  galaFilesSchema,
  galaLessonRequestSchema,
  galaOutlineSchema,
  galaProjectInputSchema,
  galaProjectSchema,
  galaSearchSchema,
  galaStatusSchema,
  type GalaEvidence,
} from "@mote/contracts";
import { db } from "../../db/client.js";
import { galaFiles } from "../../db/schema.js";
import { and, eq } from "drizzle-orm";
import { workspaceTitle } from "../library.js";
import { GalaError, invalidInput, notFound } from "./errors.js";
import { importMoteWorkspace, importProject } from "./import.js";
import { moteResourceTitleOf, workspaceIdOfRoot } from "./mote-source.js";

/**
 * Library identity for a mote evidence read: the resource title from the
 * synthesized document heading, the source workspace name (read-only Mote
 * lookup; a deleted workspace degrades to no name).
 */
async function moteEvidenceDisplay(
  rootPath: string,
  text: string | null,
): Promise<Pick<GalaEvidence, "resourceTitle" | "sourceWorkspace">> {
  const resourceTitle = text ? moteResourceTitleOf(text) : null;
  const workspaceId = workspaceIdOfRoot(rootPath);
  const workspaceName = workspaceId ? await workspaceTitle(workspaceId) : null;
  return {
    ...(resourceTitle ? { resourceTitle } : {}),
    ...(workspaceName ? { sourceWorkspace: workspaceName } : {}),
  };
}
import { llmStatus } from "./llm.js";
import { searchChunks } from "./knowledge/search.js";
import { readEvidence, resolveInside } from "./knowledge/evidence.js";
import { generateLesson } from "./teach/lesson.js";
import { askQuestion } from "./teach/qa.js";
import {
  createConversation,
  extractedTextFor,
  getConversation,
  getLesson,
  getProject,
  listFiles,
  listProjects,
  listUnits,
  markProjectStatus,
} from "./store.js";
// Unified memory (DESIGN.md §14): user-explicit unit progress marks and the
// deterministic learning progress view.
import { learningProgressView, markUnitProgress } from "../memory.js";
import { galaProgressMarkSchema, galaProgressSchema } from "@mote/contracts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function projectIdOf(c: Context): string {
  const id = c.req.param("id") ?? "";
  if (!UUID.test(id)) throw invalidInput("Invalid project id.");
  return id;
}

function errorResponse(c: Context, error: unknown) {
  if (error instanceof GalaError)
    return c.json(
      { error: { code: error.code, message: error.message, detail: error.detail } },
      error.status as 400,
    );
  // Validation errors from zod must read as invalid input, not as a server fault.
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
  console.error("GalaGame request failed:", (error as Error).message);
  return c.json(
    { error: { code: "internal", message: "The learning request could not be completed." } },
    500,
  );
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

export function registerGalaRoutes(app: Hono) {
  // Model availability is part of the UI contract: the browser shows a real degradation
  // banner instead of discovering a missing key by clicking "explain".
  app.get(
    "/api/galagame/status",
    handle(async (c) => {
      const status = await llmStatus();
      return c.json(
        galaStatusSchema.parse({
          llm: status.available
            ? { available: true, model: status.model }
            : { available: false, reason: status.reason },
        }) as never,
      );
    }),
  );

  app.post(
    "/api/galagame/projects",
    handle(async (c) => {
      const input = await readJson(c, galaProjectInputSchema);
      const report =
        input.source === "mote_workspace"
          ? await importMoteWorkspace({
              workspaceId: input.workspaceId,
              ...(input.name === undefined ? {} : { name: input.name }),
            })
          : await importProject({
              rootPath: input.rootPath,
              ...(input.name === undefined ? {} : { name: input.name }),
            });
      return c.json(
        {
          project: galaProjectSchema.parse(report.project),
          durationMs: report.durationMs,
          ignored: report.ignored,
          truncated: report.truncated,
        } as never,
        201,
      );
    }),
  );

  app.get(
    "/api/galagame/projects",
    handle(async (c) =>
      c.json((await listProjects()).map((project) => galaProjectSchema.parse(project)) as never),
    ),
  );

  app.get(
    "/api/galagame/projects/:id",
    handle(async (c) => c.json(galaProjectSchema.parse(await getProject(projectIdOf(c))) as never)),
  );

  app.post(
    "/api/galagame/projects/:id/reindex",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      await markProjectStatus(project.id, "importing", { error: null });
      try {
        const report = await importProject({ rootPath: project.rootPath, name: project.name });
        return c.json({
          project: galaProjectSchema.parse(report.project),
          durationMs: report.durationMs,
        } as never);
      } catch (error) {
        // Without this the row would stay "importing" forever after a failed rebuild
        // (e.g. the directory disappeared), blocking every teaching endpoint.
        await markProjectStatus(project.id, "failed", {
          error: (error as Error).message.slice(0, 500),
        }).catch(() => undefined);
        throw error;
      }
    }),
  );

  app.get(
    "/api/galagame/projects/:id/outline",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const units = await listUnits(project.id);
      return c.json(galaOutlineSchema.parse({ projectId: project.id, units }) as never);
    }),
  );

  app.get(
    "/api/galagame/projects/:id/files",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const files = await listFiles(project.id);
      const counts = new Map<string, number>();
      for (const file of files) counts.set(file.role, (counts.get(file.role) ?? 0) + 1);
      const groups = [...counts.entries()]
        .map(([role, count]) => ({ role: role as (typeof files)[number]["role"], count }))
        .sort((left, right) => left.role.localeCompare(right.role));
      return c.json(
        galaFilesSchema.parse({ projectId: project.id, total: files.length, groups, files }) as never,
      );
    }),
  );

  app.get(
    "/api/galagame/projects/:id/search",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const query = (c.req.query("q") ?? "").trim();
      if (!query) throw invalidInput("A search query is required.");
      if (query.length > 200) throw invalidInput("Search text must be at most 200 characters.");
      const limitValue = Number(c.req.query("limit") ?? "8");
      const limit = Number.isInteger(limitValue) && limitValue > 0 && limitValue <= 20 ? limitValue : 8;
      const result = await searchChunks(project.id, query, limit, project.stats.chunks);
      return c.json(galaSearchSchema.parse({ query, ...result }) as never);
    }),
  );

  app.get(
    "/api/galagame/projects/:id/evidence",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const query = galaEvidenceQuerySchema.safeParse({
        path: c.req.query("path") ?? "",
        ...(c.req.query("start") === undefined ? {} : { start: c.req.query("start") }),
        ...(c.req.query("end") === undefined ? {} : { end: c.req.query("end") }),
      });
      if (!query.success) throw invalidInput("Evidence query must include a path.");
      // A virtual corpus (mote_workspace) has no disk root; the evidence read itself
      // handles the virtual source text, so no path containment check applies.
      if (project.sourceKind !== "mote_workspace") {
        resolveInside(project.rootPath, query.data.path);
      }
      const [file] = await db
        .select({ sha256: galaFiles.sha256, lines: galaFiles.lines })
        .from(galaFiles)
        .where(and(eq(galaFiles.projectId, project.id), eq(galaFiles.relPath, query.data.path)))
        .limit(1);
      if (!file) throw notFound(`File is not indexed: ${query.data.path}`);
      const start = query.data.start ? Number(query.data.start) : 1;
      const end = query.data.end ? Number(query.data.end) : Math.min(file.lines, start + 80);
      const extracted = await extractedTextFor(project.id, query.data.path);
      const read = await readEvidence(
        project.rootPath,
        query.data.path,
        start,
        end,
        file.sha256,
        extracted ?? undefined,
      );
      // Mote-sourced evidence carries its library identity so the UI can show the
      // resource title and source workspace instead of the synthetic path alone.
      const display =
        query.data.path.startsWith("mote/") && project.sourceKind === "mote_workspace"
          ? moteEvidenceDisplay(project.rootPath, extracted?.text ?? null)
          : {};
      return c.json(galaEvidenceSchema.parse({ ...read, ...display }) as never);
    }),
  );

  app.post(
    "/api/galagame/projects/:id/lessons",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const input = await readJson(c, galaLessonRequestSchema);
      const outcome = await generateLesson(project, input.unitId, {
        ...(input.regenerate === undefined ? {} : { regenerate: input.regenerate }),
      });
      return c.json({ lesson: outcome.lesson, cached: outcome.cached } as never);
    }),
  );

  app.get(
    "/api/galagame/projects/:id/lessons/:unitId",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const unitId = c.req.param("unitId") ?? "";
      if (!UUID.test(unitId)) throw invalidInput("Invalid unit id.");
      const lesson = await getLesson(unitId);
      if (!lesson) throw notFound("No lesson has been generated for this unit yet.");
      return c.json({ lesson, projectId: project.id } as never);
    }),
  );

  app.post(
    "/api/galagame/projects/:id/conversations",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const input = await readJson(c, galaConversationInputSchema);
      const id = await createConversation(project.id, input.unitId ?? null);
      const conversation = await getConversation(project.id, id);
      if (!conversation) throw notFound("Conversation could not be created.");
      return c.json(conversation as never, 201);
    }),
  );

  app.get(
    "/api/galagame/projects/:id/conversations/:conversationId",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const conversationId = c.req.param("conversationId") ?? "";
      if (!UUID.test(conversationId)) throw invalidInput("Invalid conversation id.");
      const conversation = await getConversation(project.id, conversationId);
      if (!conversation) throw notFound("Conversation not found.");
      return c.json(conversation as never);
    }),
  );

  app.post(
    "/api/galagame/projects/:id/conversations/:conversationId/messages",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const conversationId = c.req.param("conversationId") ?? "";
      if (!UUID.test(conversationId)) throw invalidInput("Invalid conversation id.");
      const input = await readJson(c, galaAskInputSchema);
      const outcome = await askQuestion(project, conversationId, input.text);
      return c.json(outcome as never);
    }),
  );

  // Learning progress (DESIGN.md §14.2): one user-explicit mark per unit, stored as a
  // LEARNING memory with a structured conflict key so the newest mark wins and the
  // replacement chain stays auditable.
  app.post(
    "/api/galagame/projects/:id/units/:unitId/progress",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const unitId = c.req.param("unitId") ?? "";
      if (!UUID.test(unitId)) throw invalidInput("Invalid unit id.");
      const mark = await readJson(c, galaProgressMarkSchema);
      const outcome = await markUnitProgress(project.id, unitId, mark);
      if (!outcome.memory) return c.json({ conflicts: outcome.conflicts, created: false } as never, 409);
      return c.json(
        { memory: outcome.memory, conflicts: outcome.conflicts, created: outcome.created } as never,
        outcome.created ? 201 : 200,
      );
    }),
  );

  app.get(
    "/api/galagame/projects/:id/progress",
    handle(async (c) => {
      const project = await getProject(projectIdOf(c));
      const view = await learningProgressView(project.id);
      return c.json(galaProgressSchema.parse(view) as never);
    }),
  );

  return app;
}
