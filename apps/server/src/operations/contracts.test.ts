import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { workspaceInputSchema } from "@mote/contracts";

test("Hono validates local workspace inputs without database or model access", async () => {
  const app = new Hono();
  app.post("/workspaces", zValidator("json", workspaceInputSchema), (c) => c.json(c.req.valid("json"), 201));
  const invalid = await app.request("/workspaces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(invalid.status, 400);
  const valid = await app.request("/workspaces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ needText: "Find reliable engineering sources" }),
  });
  assert.equal(valid.status, 201);
  assert.equal((await valid.json()).needText, "Find reliable engineering sources");
  const raw = "  用户原始需求\n保留换行与空格  ";
  assert.equal(workspaceInputSchema.parse({ needText: raw }).needText, raw);
  assert.equal(workspaceInputSchema.safeParse({ needText: " \n " }).success, false);
});
