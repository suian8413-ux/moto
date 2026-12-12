import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";

test("locked Pi runtime executes its app-defined tool through the Agent loop", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  assert.ok(model);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("local_probe", { value: "probe" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("tool result received")]),
  ]);
  let executions = 0;
  const agent = new Agent({
    initialState: {
      systemPrompt: "Test harness.",
      model,
      thinkingLevel: "off",
      messages: [],
      tools: [
        {
          name: "local_probe",
          label: "Local probe",
          description: "A process-local test tool.",
          parameters: obj({ value: str() }),
          execute: async (_toolCallId, params) => {
            executions += 1;
            assert.equal(params.value, "probe");
            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        },
      ],
    },
    streamFn: models.streamSimple.bind(models),
  });
  await agent.prompt("test");
  assert.equal(executions, 1);
  assert.equal(faux.state.callCount, 2, "the agent requests a follow-up after the tool result");
  assert.ok(agent.state.messages.some((message) => message.role === "toolResult"));
  assert.ok(
    agent.state.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.content.some((block) => block.type === "text" && block.text === "tool result received"),
    ),
  );
});
