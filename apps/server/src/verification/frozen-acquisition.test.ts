import assert from "node:assert/strict";
import { test } from "node:test";
import { frozenAcquisition, type Capture } from "./frozen-acquisition.js";

const url = "https://example.org/redirect#method";
const end = "https://example.net/article";
const capture: Capture = {
  goal: "test",
  task: {
    id: "capture-id",
    actions: [
      {
        operation: "explorer.search",
        inputSummary: { query: "known" },
        resultSummary: {
          candidates: [
            {
              contentId: "uncaptured",
              url: "https://unknown.example/item",
              title: "First by provider",
              snippet: "No body captured",
            },
            { contentId: "c", url, title: "Real candidate", snippet: "Only a snippet" },
          ],
        },
      },
      { operation: "explorer.search", inputSummary: { query: "empty" }, resultSummary: { candidates: [] } },
      {
        operation: "explorer.fetch",
        inputSummary: { url },
        resultSummary: { snapshotId: "body-id", accessStatus: "ok" },
      },
    ],
  },
  materials: [
    {
      id: "body-id",
      body: "Actual acquired text",
      materialKind: "page_text",
      completeness: "unknown",
      metadata: { finalUrl: end },
    },
  ],
};
const signal = new AbortController().signal;
const search = (query: string) => ({ query, count: 8, needContent: false, signal });

test("recorded replay distinguishes a recorded empty search from an uncaptured query", async () => {
  const replay = frozenAcquisition(capture, "recorded-queries");
  assert.equal((await replay.acquisition.search(search("known")))[1]?.url, url);
  assert.deepEqual(await replay.acquisition.search(search("empty")), []);
  await assert.rejects(() => replay.acquisition.search(search("not known")), /not recorded/);
  assert.deepEqual(
    replay.requests.map((r) => r.outcome),
    ["hit", "empty", "not_recorded"],
  );
});
test("frozen reading pairs request URL and actual Snapshot; fixed pool preserves captured rank", async () => {
  const replay = frozenAcquisition(capture, "fixed-pool");
  const [left, right] = await Promise.all([
    replay.acquisition.search(search("a")),
    replay.acquisition.search(search("b")),
  ]);
  assert.deepEqual(left, right);
  assert.deepEqual(
    left.map((candidate) => candidate.url),
    ["https://unknown.example/item", url],
  );
  assert.deepEqual(
    replay.fixedPool.map((candidate) => candidate.readableCapture),
    [false, true],
  );
  assert.deepEqual(
    replay.requests.map((r) => r.outcome),
    ["fixed_pool", "fixed_pool"],
  );
  assert.equal((await replay.acquisition.read(url, signal)).body, "Actual acquired text");
  // A different fragment is the same document under current URL identity.
  assert.equal(
    (await replay.acquisition.read(url.replace("#method", "#other"), signal)).body,
    "Actual acquired text",
  );
  await assert.rejects(
    () => replay.acquisition.read(`${url.slice(0, -7)}/elsewhere`, signal),
    /No body captured/,
  );
});
