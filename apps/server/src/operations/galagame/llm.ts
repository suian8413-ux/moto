/**
 * Model access for the learning module.
 *
 * Mote's llm/provider.ts throws at import time when it is not configured. That is
 * correct for the Explorer worker (a Run without a model cannot do its job) but wrong
 * here: importing, scanning, the outline and evidence browsing must keep working with
 * no model at all. So the provider is imported lazily and availability is a value.
 */
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { classifyProviderError, llmUnavailable } from "./errors.js";

export type LlmStatus =
  { available: true; model: { provider: string; id: string } } | { available: false; reason: string };

type PiRuntime = {
  model: NonNullable<NonNullable<ConstructorParameters<typeof Agent>[0]["initialState"]>["model"]>;
  streamFn: typeof Agent.prototype.streamFunction;
  modelInfo: { provider: string; id: string };
};

let runtime: Promise<PiRuntime> | null = null;

/**
 * Verification-only scripted model.
 *
 * `GALAGAME_FAKE_MODEL=valid|invalid` replaces the model call with a deterministic
 * scripted answer so the citation/verification/tool pipeline can be proven on a
 * machine with no model credentials (this one). It is never on by default and every
 * artifact it produces is labelled `verification-fake`; it is not a teaching model and
 * must not be reported as real model output.
 */
export type FakeModelMode = "valid" | "invalid" | "repair" | null;

export function fakeModelMode(): FakeModelMode {
  const value = process.env.GALAGAME_FAKE_MODEL;
  if (value === "valid" || value === "invalid" || value === "repair") return value;
  return null;
}

export const FAKE_MODEL = { provider: "verification-fake", id: "scripted" } as const;

async function loadRuntime(): Promise<PiRuntime> {
  const baseUrl = process.env.MOTE_LLM_BASE_URL;
  const modelId = process.env.MOTE_LLM_MODEL;
  const apiKey = process.env.MOTE_LLM_API_KEY;
  if (!baseUrl || !modelId)
    throw llmUnavailable(
      "No model is configured for this Mote instance.",
      "MOTE_LLM_BASE_URL/MOTE_LLM_MODEL are unset.",
    );
  // Mote's provider authenticates with MOTE_LLM_API_KEY; reporting "available" without it
  // would turn a missing credential into a 401 at the first click instead of an honest
  // degradation notice up front.
  if (!apiKey)
    throw llmUnavailable(
      "The model gateway is configured but no API key is set, so teaching is unavailable.",
      "MOTE_LLM_API_KEY is empty.",
    );
  const provider = await import("../../llm/provider.js");
  const { models, model } = provider.createMoteModels();
  return {
    model,
    streamFn: models.streamSimple.bind(models) as unknown as PiRuntime["streamFn"],
    modelInfo: { provider: model.provider, id: model.id },
  };
}

async function getRuntime(): Promise<PiRuntime> {
  if (!runtime) {
    runtime = loadRuntime().catch((error: unknown) => {
      // Do not cache a failed load: a restarted process with a fixed .env must recover.
      runtime = null;
      throw error;
    });
  }
  return runtime;
}

export async function llmStatus(): Promise<LlmStatus> {
  if (fakeModelMode())
    return { available: true, model: { provider: FAKE_MODEL.provider, id: FAKE_MODEL.id } };
  try {
    const loaded = await getRuntime();
    return { available: true, model: loaded.modelInfo };
  } catch (error) {
    return { available: false, reason: (error as Error).message };
  }
}

function textParts(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
  }
  return parts.join("\n").trim();
}

function textOfAssistant(message: unknown): string {
  return textParts((message as { content?: unknown }).content);
}

export type AskOptions = {
  system: string;
  user: string;
  tools?: AgentTool[];
  onToolCall?: (name: string, input: string, resultSummary: string) => void;
  maxToolCalls?: number;
  signal?: AbortSignal;
};

export type AskResult = {
  text: string;
  model: { provider: string; id: string };
  toolCalls: Array<{ name: string; input: string; resultSummary: string }>;
};

/**
 * One teaching turn: a single Agent with optional retrieval tools. The same loop
 * primitive Mote's Explorer uses, without the queue, budget and fencing machinery —
 * a lesson or a question is foreground work, not a background Run.
 */
export async function ask(input: AskOptions): Promise<AskResult> {
  let loaded: PiRuntime;
  try {
    loaded = await getRuntime();
  } catch (error) {
    if (error instanceof Error && error.name === "GalaError") throw error;
    const failure = classifyProviderError(error);
    throw llmUnavailable("The model could not be loaded.", failure.message);
  }

  const toolCalls: AskResult["toolCalls"] = [];
  const maxToolCalls = input.maxToolCalls ?? 6;
  let executed = 0;
  let finalText = "";

  const guardedTools: AgentTool[] = (input.tools ?? []).map((tool) => ({
    ...tool,
    execute: async (id, raw) => {
      if (executed >= maxToolCalls) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error:
                  "Retrieval budget exhausted for this question. Answer with the evidence you already have, or say plainly that the material does not contain it.",
              }),
            },
          ],
          details: { error: "budget_exhausted" },
        };
      }
      executed += 1;
      const result = await tool.execute(id, raw);
      const summary = textParts(result.content);
      const record = { name: tool.name, input: JSON.stringify(raw), resultSummary: summary.slice(0, 400) };
      toolCalls.push(record);
      input.onToolCall?.(record.name, record.input, record.resultSummary);
      return result;
    },
  }));

  const agent = new Agent({
    initialState: {
      systemPrompt: input.system,
      model: loaded.model,
      thinkingLevel: "off",
      messages: [],
      tools: guardedTools,
    },
    streamFn: loaded.streamFn,
    toolExecution: "sequential",
  });
  agent.subscribe((event) => {
    const type = (event as { type?: string }).type;
    if (type === "message_end") {
      const message = (event as { message?: { role?: string } }).message;
      if (message?.role === "assistant") {
        const text = textOfAssistant(message);
        if (text) finalText = text;
      }
    }
  });

  const abort = () => agent.abort();
  input.signal?.addEventListener("abort", abort, { once: true });
  try {
    await agent.prompt(input.user);
  } catch (error) {
    if (input.signal?.aborted) throw llmUnavailable("The request was cancelled.");
    const failure = classifyProviderError(error);
    throw llmUnavailable("The model request failed.", failure.message);
  } finally {
    input.signal?.removeEventListener("abort", abort);
  }

  const stateError = (agent.state as { errorMessage?: string | null }).errorMessage;
  if (!finalText.trim()) {
    const failure = classifyProviderError(stateError ?? "empty response");
    throw llmUnavailable("The model returned no answer.", failure.message);
  }
  return { text: finalText, model: loaded.modelInfo, toolCalls };
}
