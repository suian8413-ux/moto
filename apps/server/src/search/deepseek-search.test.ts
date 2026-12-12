import assert from "node:assert/strict";
import test from "node:test";
import { deepSeekSearch, SearchAccessError, searchResponseSchema } from "./deepseek-search.js";

test("search adapter tolerates unknown optional dates without relaxing result identity", () => {
  const result = {
    title: "Primary implementation",
    url: "https://example.org/repository",
    snippet: "Actual search excerpt",
    summary: "",
    content: "",
    rerank_score: 1,
    authority: 0,
    site_name: null,
    site_icon: null,
    date: "unknown upstream date",
  };
  const parse = (value: unknown) => searchResponseSchema.parse({ results: [value] }).results[0]!;
  assert.equal(parse(result).date, null);
  const date = "2026-12-08T01:00:00+08:00";
  assert.equal(parse({ ...result, date }).date, date);
  assert.equal(parse({ ...result, date: null }).date, null);
  assert.throws(() => parse({ ...result, url: "not a URL" }));
});

// Provider HTTP states are access facts: quota and credential failures must not arrive
// as one generic "failed" that reads like an empty result set.
test("provider access states are classified and never leak request details", async () => {
  const original = globalThis.fetch;
  process.env.DEEPSEEK_SEARCH_API_URL = "https://search.example.invalid/v1/tools/search";
  process.env.DEEPSEEK_SEARCH_API_KEY = "test-key-never-sent";
  const cases = [
    [429, "rate_limited"],
    [401, "login_required"],
    [403, "login_required"],
    [500, "failed"],
  ] as const;
  try {
    for (const [status, expected] of cases) {
      globalThis.fetch = async () => new Response("{}", { status });
      await assert.rejects(
        () => deepSeekSearch({ query: "mote" }),
        (error: unknown) =>
          error instanceof SearchAccessError &&
          error.status === expected &&
          error.message === `DeepSeek Search returned HTTP ${status}.` &&
          !error.message.includes("test-key-never-sent"),
        String(status),
      );
    }
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              title: "Real result",
              url: "https://example.org/a",
              snippet: "kept",
              summary: "",
              content: "",
              rerank_score: 2,
              authority: 1,
              site_name: "example",
              site_icon: null,
              date: null,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const results = await deepSeekSearch({ query: "mote", count: 1, needContent: false });
    assert.equal(results.length, 1);
    assert.equal(results[0]!.url, "https://example.org/a");
    globalThis.fetch = async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 });
    await assert.rejects(() => deepSeekSearch({ query: "mote" }), /unexpected response shape/);
  } finally {
    globalThis.fetch = original;
    delete process.env.DEEPSEEK_SEARCH_API_URL;
    delete process.env.DEEPSEEK_SEARCH_API_KEY;
  }
});
