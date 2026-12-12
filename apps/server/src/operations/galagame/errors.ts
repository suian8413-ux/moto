/**
 * GalaGame error types. Every failure the learning module can produce maps to one
 * of the contract error codes, so the HTTP layer never has to invent a status.
 */
import type { GalaErrorCode } from "@mote/contracts";

export class GalaError extends Error {
  readonly code: GalaErrorCode;
  readonly status: number;
  readonly detail: string | undefined;

  constructor(code: GalaErrorCode, message: string, status: number, detail?: string) {
    super(message);
    this.name = "GalaError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export const invalidInput = (message: string, detail?: string) =>
  new GalaError("invalid_input", message, 400, detail);
export const notFound = (message: string) => new GalaError("not_found", message, 404);
export const evidenceStale = (message: string) => new GalaError("evidence_stale", message, 409);
export const importFailed = (message: string, detail?: string) =>
  new GalaError("import_failed", message, 422, detail);
export const llmUnavailable = (message: string, detail?: string) =>
  new GalaError("llm_unavailable", message, 503, detail);
export const projectNotReady = (message: string, detail?: string) =>
  new GalaError("project_not_ready", message, 409, detail);

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** A bounded, honest description of a provider failure; never includes credentials. */
export function classifyProviderError(error: unknown): {
  kind: "auth" | "rate_limit" | "timeout" | "upstream" | "unknown";
  message: string;
} {
  const message = errorMessage(error);
  if (/401|403|unauthor|invalid token|api key|credentials|authentication/i.test(message))
    return { kind: "auth", message: "Model gateway rejected the configured credentials." };
  if (/429|rate.?limit|quota/i.test(message))
    return { kind: "rate_limit", message: "Model gateway rate limit reached." };
  if (/timeout|timed out|ETIMEDOUT|aborted/i.test(message))
    return { kind: "timeout", message: "Model request timed out." };
  if (/fetch failed|ECONN|ENOTFOUND|socket|502|503|500/i.test(message))
    return { kind: "upstream", message: "Model gateway is unreachable or failing." };
  return { kind: "unknown", message: "Model request failed." };
}
