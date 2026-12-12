import { z } from "zod";

export const searchResponseSchema = z.object({
  results: z.array(
    z.object({
      rerank_score: z.number().min(0).max(3),
      title: z.string(),
      url: z.string().url(),
      snippet: z.string(),
      summary: z.string(),
      content: z.string(),
      site_name: z.string().nullable(),
      site_icon: z.string().url().nullable(),
      // Optional supplier metadata must not discard an otherwise usable result batch.
      date: z.string().datetime({ offset: true }).nullable().catch(null),
      authority: z.number().int().min(-1).max(4),
    }),
  ),
});

export type DeepSeekSearchResult = z.infer<typeof searchResponseSchema>["results"][number];

export interface DeepSeekSearchInput {
  query: string;
  count?: number;
  originalQuestion?: string;
  needContent?: boolean;
  signal?: AbortSignal;
}

// Search failures are access states, not one undifferentiated "failed": a quota or
// credential problem must stay visible instead of reading like an empty result.
export type SearchAccessStatus = "rate_limited" | "login_required" | "failed";
export class SearchAccessError extends Error {
  constructor(
    public status: SearchAccessStatus,
    message: string,
  ) {
    super(message);
  }
}

export async function deepSeekSearch(input: DeepSeekSearchInput): Promise<DeepSeekSearchResult[]> {
  // Read configuration per call so long-lived processes and tests honour the current environment.
  const endpoint = process.env.DEEPSEEK_SEARCH_API_URL;
  const apiKey = process.env.DEEPSEEK_SEARCH_API_KEY;
  if (!endpoint) throw new Error("DEEPSEEK_SEARCH_API_URL must be configured in the project .env.");
  if (!apiKey) throw new Error("DEEPSEEK_SEARCH_API_KEY must be configured in the project .env.");
  if (!input.query.trim() || [...input.query].length > 128)
    throw new Error("DeepSeek Search query must contain 1 to 128 non-whitespace characters.");
  const count = input.count ?? 5;
  if (!Number.isInteger(count) || count < 1 || count > 50)
    throw new Error("DeepSeek Search count must be an integer from 1 to 50.");
  if (input.originalQuestion && [...input.originalQuestion].length > 128)
    throw new Error("DeepSeek Search originalQuestion must be at most 128 characters.");

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: input.query,
      count,
      ...(input.originalQuestion ? { ori_question: input.originalQuestion } : {}),
      need_content: input.needContent ?? false,
    }),
    signal: input.signal ?? AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    // Avoid including response headers or request data in errors; they may contain credentials.
    const status: SearchAccessStatus =
      response.status === 429
        ? "rate_limited"
        : response.status === 401 || response.status === 403
          ? "login_required"
          : "failed";
    throw new SearchAccessError(status, `DeepSeek Search returned HTTP ${response.status}.`);
  }
  const parsed = searchResponseSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("DeepSeek Search returned an unexpected response shape.");
  return parsed.data.results;
}
