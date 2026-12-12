import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";
import {
  compactToolResult,
  createTurnPolicy,
  finishRunOrderGuard,
  materialContext,
} from "./exploration-worker.js";

const text = (value: string) => [{ type: "text" as const, text: value }];

test("finish_run is rejected unless it is the last tool call of the message", () => {
  const finishCall = { type: "toolCall" as const, id: "call-finish", name: "finish_run", arguments: {} };
  const submitCall = {
    type: "toolCall" as const,
    id: "call-submit",
    name: "submit_assessment",
    arguments: {},
  };
  const context = (toolCallId: string, content: unknown[]) =>
    ({
      assistantMessage: { role: "assistant", content, timestamp: 0, usage: {}, stopReason: "toolUse" },
      toolCall: content.find((part) => (part as { id?: string }).id === toolCallId),
      args: {},
      context: { messages: [] },
    }) as never;
  assert.deepEqual(finishRunOrderGuard(context("call-finish", [finishCall, submitCall])), {
    block: true,
    reason:
      "finish_run must be the last tool call in the message. Run the remaining tools first, then call finish_run again.",
  });
  assert.equal(finishRunOrderGuard(context("call-finish", [submitCall, finishCall])), undefined);
  assert.equal(finishRunOrderGuard(context("call-submit", [submitCall, finishCall])), undefined);
});

test("a turn without tool calls is nudged once, then ends instead of paying again", () => {
  const nudges: string[] = [];
  const policy = createTurnPolicy({ isFinished: () => false, steer: (text) => nudges.push(text) });
  const turn = (toolResults: unknown[]) => ({ toolResults }) as never;
  assert.deepEqual(policy.finishTurn(turn([]), undefined), { action: "continue" });
  assert.equal(nudges.length, 1);
  assert.match(nudges[0]!, /called no tool/);
  assert.equal(policy.stalled(), false);
  assert.deepEqual(policy.finishTurn(turn([]), undefined), { action: "end" });
  assert.equal(policy.stalled(), true);
  // A real tool call resets the counter.
  const afterTool = createTurnPolicy({ isFinished: () => false, steer: () => assert.fail("no nudge") });
  assert.deepEqual(afterTool.finishTurn(turn([{}]), undefined), { action: "continue" });
  assert.equal(afterTool.stalled(), false);
  const finished = createTurnPolicy({ isFinished: () => true, steer: () => assert.fail("no nudge") });
  assert.deepEqual(finished.finishTurn(turn([]), undefined), { action: "end" });
});

test("context compaction covers every tool payload, not only page bodies", async () => {
  const payload = (value: unknown) => ({ role: "toolResult", content: text(JSON.stringify(value)) }) as never;
  const messages: AgentMessage[] = [
    { role: "user", content: text("prompt"), timestamp: 0 } as never,
    payload({
      actionId: "a1",
      candidates: Array.from({ length: 40 }, (_, i) => ({
        contentId: "c" + i,
        title: "T" + i,
        url: "https://e/" + i,
        snippet: "S".repeat(1200),
      })),
    }),
    payload({
      actionId: "a2",
      relations: Array.from({ length: 120 }, (_, i) => ({ contentId: "r" + i, note: "N".repeat(500) })),
    }),
    payload({ actionId: "a3", snapshotId: "s3", body: "B".repeat(60_000) }),
    payload({ actionId: "a4", snapshotId: "s4", body: "C".repeat(60_000) }),
  ];
  const compacted = await materialContext(messages, undefined);
  const [first, second, third, fourth] = compacted.slice(1);
  const firstText = (first as { content: { text: string }[] }).content[0]!.text;
  const secondText = (second as { content: { text: string }[] }).content[0]!.text;
  // The two newest bodies fit the budget, so they stay verbatim; the older payloads shrink.
  assert.ok(firstText.length < 4000, "older search payload shrank");
  assert.ok(secondText.length < 4000, "older relationship payload shrank");
  assert.ok(!firstText.includes("S".repeat(200)), "older search snippets are dropped");
  assert.match(firstText, /contextNotice/);
  assert.match(firstText, /c39/, "every candidate id stays addressable");
  assert.equal(JSON.parse(secondText).relations.length, 40);
  assert.match(secondText, /r0/);
  assert.ok((third as { content: { text: string }[] }).content[0]!.text.includes("B".repeat(60_000)));
  assert.ok((fourth as { content: { text: string }[] }).content[0]!.text.includes("C".repeat(60_000)));
  const total = compacted.reduce((sum, message) => sum + JSON.stringify(message.content).length, 0);
  assert.ok(total < 140_000, "the transcript now fits the context budget");
  assert.equal(JSON.parse(compactToolResult(JSON.stringify({ body: "x".repeat(5000) }))).body.length, 400);
});

test("the real Pi loop ends after two empty turns instead of looping on paid requests", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  assert.ok(model);
  // Two plain-text replies: nothing is recorded, so the Run must stop by itself.
  faux.setResponses([
    fauxAssistantMessage([fauxText("thinking out loud")]),
    fauxAssistantMessage([fauxText("still thinking")]),
  ]);
  const nudges: string[] = [];
  const runtime: { agent?: Agent } = {};
  const policy = createTurnPolicy({
    isFinished: () => false,
    steer: (value) => {
      nudges.push(value);
      runtime.agent!.steer({ role: "user", content: text(value), timestamp: Date.now() });
    },
  });
  let executed = 0;
  const agent = new Agent({
    initialState: {
      systemPrompt: "Test harness.",
      model,
      thinkingLevel: "off",
      messages: [],
      tools: [
        {
          name: "probe",
          label: "Probe",
          description: "A process-local probe.",
          parameters: obj({ value: str() }),
          execute: async () => {
            executed += 1;
            return { content: text("ok"), details: {} };
          },
        },
      ],
    },
    streamFn: models.streamSimple.bind(models),
    finishTurn: policy.finishTurn,
  });
  runtime.agent = agent;
  await agent.prompt("start");
  assert.equal(executed, 0);
  assert.equal(faux.state.callCount, 2, "one nudge, then a deterministic stop");
  assert.equal(policy.stalled(), true);
  assert.ok(
    agent.state.messages.some((message) => {
      if (message.role !== "user" || !Array.isArray(message.content)) return false;
      return message.content.some((part) => part.type === "text" && part.text.includes("called no tool"));
    }),
    "the corrective message is really part of the transcript",
  );
});
