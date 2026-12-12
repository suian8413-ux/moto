import { createModels, createProvider, envApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

const providerId = "mote-openai-compatible";
const baseUrl = process.env.MOTE_LLM_BASE_URL;
const modelId = process.env.MOTE_LLM_MODEL;
if (!baseUrl) throw new Error("MOTE_LLM_BASE_URL must be configured in the project .env.");
if (!modelId) throw new Error("MOTE_LLM_MODEL must be configured in the project .env.");

const model: Model<"openai-completions"> = {
  id: modelId,
  // Label follows the configured id; a hardcoded product name would misreport a changed gateway model.
  name: `${modelId} (OpenAI-compatible gateway)`,
  api: "openai-completions",
  provider: providerId,
  baseUrl,
  reasoning: false,
  input: ["text"],
  // The gateway's price and context limits are not established; Mote does not use
  // these placeholder metadata values to quote or enforce billing limits.
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
  compat: { supportsStore: false, maxTokensField: "max_tokens" },
};

const provider = createProvider({
  id: providerId,
  name: "Mote OpenAI-compatible gateway",
  baseUrl,
  auth: { apiKey: envApiKeyAuth("Mote LLM gateway", ["MOTE_LLM_API_KEY"]) },
  models: [model],
  api: openAICompletionsApi(),
});

export function createMoteModels() {
  const models = createModels();
  models.setProvider(provider);
  const configured = models.getModel(providerId, model.id);
  if (!configured) throw new Error(`Configured model ${modelId} is missing from the provider catalog.`);
  return { models, model: configured };
}
