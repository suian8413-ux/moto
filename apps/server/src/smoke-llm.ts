import "./config.js";
import assert from "node:assert/strict";
import { Agent } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";
import { createMoteModels } from "./llm/provider.js";

if (!process.env.MOTE_LLM_API_KEY)
  throw new Error("Set MOTE_LLM_API_KEY in the project .env before running this explicit smoke command.");
const { models, model } = createMoteModels();
let toolCalls = 0;
const agent = new Agent({
  initialState: {
    systemPrompt:
      "This is a bounded integration check. Call verify_local_runtime exactly once with marker READY. Do not call any other tools.",
    model,
    thinkingLevel: "off",
    tools: [
      {
        name: "verify_local_runtime",
        label: "Verify local runtime",
        description: "Returns a fixed local integration marker.",
        parameters: obj({ marker: str({ description: "The marker requested by the test." }) }),
        execute: async (_toolCallId, params) => {
          toolCalls += 1;
          assert.equal(params.marker, "READY");
          return {
            content: [{ type: "text", text: "MOTE_PI_TOOL_CALL_OK" }],
            details: { marker: "MOTE_PI_TOOL_CALL_OK" },
            terminate: true,
          };
        },
      },
    ],
    messages: [],
  },
  streamFn: models.streamSimple.bind(models),
});
await agent.prompt("Call verify_local_runtime now.");
assert.equal(toolCalls, 1, `Expected exactly one tool call, received ${toolCalls}.`);
console.info(`Pi tool-call smoke passed for model ${model.id} via the configured OpenAI-compatible gateway.`);
