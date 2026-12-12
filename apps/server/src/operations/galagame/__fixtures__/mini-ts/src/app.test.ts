import assert from "node:assert/strict";
import { test } from "node:test";
import { GreetingService } from "./app.js";

test("the fixture greeting service validates and formats one name", () => {
  const service = new GreetingService(1);
  const greeting = service.greet("  Ada Lovelace ");
  assert.equal(greeting.id, "ada-lovelace");
  assert.match(greeting.message, /ada-lovelace/);
  assert.equal(service.remaining, 0);
});
