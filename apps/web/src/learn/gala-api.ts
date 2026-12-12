/**
 * Typed access to the learning module's HTTP surface. Every response is parsed with
 * the shared contracts in @mote/contracts, so a backend/UI drift surfaces as a named
 * error instead of a runtime `undefined` in the middle of a panel.
 *
 * The server mounts /api/galagame/* on the same origin as the workbench; the Vite dev
 * proxy forwards /api to the local API, so the browser only ever uses relative paths.
 */
import { z } from "zod";
import {
  galaCitationSchema,
  galaConversationSchema,
  galaErrorSchema,
  galaEvidenceSchema,
  galaFilesSchema,
  galaLessonSchema,
  galaMessageSchema,
  galaOutlineSchema,
  galaProgressSchema,
  galaProjectSchema,
  galaSearchSchema,
  type GalaConversation,
  type GalaEvidence,
  type GalaLesson,
  type GalaMessage,
  type GalaOutline,
  type GalaProgress,
  type GalaProject,
  type GalaSearch,
} from "@mote/contracts";

export type GalaFiles = z.infer<typeof galaFilesSchema>;
export type CitationRef = { path: string; startLine: number; endLine: number };

/** /api/galagame/status has no shared schema yet; keep the shape tolerant. */
export const galaStatusSchema = z.object({
  llm: z.union([
    z.object({
      available: z.literal(true),
      model: z.object({ provider: z.string(), id: z.string() }).optional(),
    }),
    z.object({ available: z.literal(false), reason: z.string().optional() }),
  ]),
});
export type GalaStatus = z.infer<typeof galaStatusSchema>;

const galaImportSchema = z.object({
  project: galaProjectSchema,
  durationMs: z.number().optional(),
  ignored: z.record(z.string(), z.number()).optional(),
  truncated: z.boolean().optional(),
});
export type GalaImportReport = z.infer<typeof galaImportSchema>;

const galaReindexSchema = z.object({
  project: galaProjectSchema,
  durationMs: z.number().optional(),
});

const galaLessonResponseSchema = z.object({
  lesson: galaLessonSchema,
  cached: z.boolean().optional(),
  projectId: z.string().optional(),
  memoryUsed: z.number().int().optional(),
});

const galaAskResponseSchema = z.object({
  userMessage: galaMessageSchema,
  assistantMessage: galaMessageSchema,
  citations: z.array(galaCitationSchema).optional(),
  // How many memory rows actually joined this turn's prompt as background.
  memoryUsed: z.number().int().optional(),
  memoryItems: z.array(z.object({ layer: z.string(), origin: z.string(), content: z.string() })).optional(),
});

export class GalaApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: string | undefined;

  constructor(code: string, message: string, status: number, detail?: string) {
    super(message);
    this.name = "GalaApiError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

function errorDetail(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const envelope = (body as { error?: { detail?: unknown } }).error;
  if (!envelope || typeof envelope.detail !== "string" || !envelope.detail) return undefined;
  return envelope.detail;
}

function errorFromBody(body: unknown, status: number): GalaApiError {
  const parsed = galaErrorSchema.safeParse(body);
  if (parsed.success) {
    return new GalaApiError(parsed.data.error.code, parsed.data.error.message, status, errorDetail(body));
  }
  return new GalaApiError("http_error", `请求失败 (${status})`, status, errorDetail(body));
}

async function request<T>(path: string, schema: z.ZodType<T>, options: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...options,
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        ...(options.headers as Record<string, string> | undefined),
      },
    });
  } catch {
    throw new GalaApiError("network", "无法连接学习服务，请确认本地 API 正在运行。", 0);
  }

  const raw = await response.text();
  let body: unknown = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  }

  if (!response.ok) throw errorFromBody(body, response.status);

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "响应体";
    throw new GalaApiError(
      "contract_mismatch",
      `服务响应与契约不一致（${where}）：${issue?.message ?? "未知字段"}`,
      response.status,
    );
  }
  return parsed.data;
}

function post(body: unknown): RequestInit {
  return { method: "POST", body: JSON.stringify(body) };
}

function projectPath(projectId: string, suffix = ""): string {
  return `/api/galagame/projects/${encodeURIComponent(projectId)}${suffix}`;
}

export const galaApi = {
  status: (): Promise<GalaStatus> => request("/api/galagame/status", galaStatusSchema),

  listProjects: (): Promise<GalaProject[]> => request("/api/galagame/projects", z.array(galaProjectSchema)),

  importProject: (rootPath: string, name?: string): Promise<GalaImportReport> =>
    request("/api/galagame/projects", galaImportSchema, post(name ? { rootPath, name } : { rootPath })),

  reindexProject: (projectId: string): Promise<z.infer<typeof galaReindexSchema>> =>
    request(projectPath(projectId, "/reindex"), galaReindexSchema, post({})),

  outline: (projectId: string): Promise<GalaOutline> =>
    request(projectPath(projectId, "/outline"), galaOutlineSchema),

  files: (projectId: string): Promise<GalaFiles> =>
    request(projectPath(projectId, "/files"), galaFilesSchema),

  search: (projectId: string, query: string, limit = 8): Promise<GalaSearch> =>
    request(
      projectPath(projectId, `/search?${new URLSearchParams({ q: query, limit: String(limit) }).toString()}`),
      galaSearchSchema,
    ),

  evidence: (projectId: string, path: string, startLine: number, endLine: number): Promise<GalaEvidence> =>
    request(
      projectPath(
        projectId,
        `/evidence?${new URLSearchParams({
          path,
          start: String(startLine),
          end: String(endLine),
        }).toString()}`,
      ),
      galaEvidenceSchema,
    ),

  lesson: (projectId: string, unitId: string): Promise<GalaLesson> =>
    request(projectPath(projectId, `/lessons/${encodeURIComponent(unitId)}`), galaLessonResponseSchema).then(
      (response) => response.lesson,
    ),

  generateLesson: (
    projectId: string,
    unitId: string,
    regenerate = false,
  ): Promise<{ lesson: GalaLesson; cached: boolean; memoryUsed: number }> =>
    request(projectPath(projectId, "/lessons"), galaLessonResponseSchema, post({ unitId, regenerate })).then(
      (response) => ({
        lesson: response.lesson,
        cached: response.cached ?? false,
        memoryUsed: response.memoryUsed ?? 0,
      }),
    ),

  createConversation: (projectId: string, unitId?: string): Promise<GalaConversation> =>
    request(projectPath(projectId, "/conversations"), galaConversationSchema, post(unitId ? { unitId } : {})),

  conversation: (projectId: string, conversationId: string): Promise<GalaConversation> =>
    request(
      projectPath(projectId, `/conversations/${encodeURIComponent(conversationId)}`),
      galaConversationSchema,
    ),

  sendMessage: (
    projectId: string,
    conversationId: string,
    text: string,
  ): Promise<{
    userMessage: GalaMessage;
    assistantMessage: GalaMessage;
    memoryUsed: number;
    memoryItems: Array<{ layer: string; origin: string; content: string }>;
  }> =>
    request(
      projectPath(projectId, `/conversations/${encodeURIComponent(conversationId)}/messages`),
      galaAskResponseSchema,
      post({ text }),
    ).then((response) => ({
      userMessage: response.userMessage,
      assistantMessage: response.assistantMessage,
      memoryUsed: response.memoryUsed ?? 0,
      memoryItems: response.memoryItems ?? [],
    })),

  // Learning progress (DESIGN.md §14): user-explicit unit marks + deterministic view.
  progress: (projectId: string): Promise<GalaProgress> =>
    request(projectPath(projectId, "/progress"), galaProgressSchema),

  markProgress: (
    projectId: string,
    unitId: string,
    status: "learning" | "understood" | "confused",
    note?: string,
  ): Promise<{ created: boolean }> =>
    request(
      projectPath(projectId, `/units/${encodeURIComponent(unitId)}/progress`),
      z.object({ created: z.boolean() }),
      post({ status, ...(note ? { note } : {}) }),
    ).then((response) => ({ created: response.created })),
};
