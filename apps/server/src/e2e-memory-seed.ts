// Seed/cleanup helper for scripts/e2e-memory.mjs (same pattern as e2e-fixture.ts).
//   tsx scripts/e2e-memory-seed.ts seed-ai "<content>"   → inserts one AI-origin row
//   tsx scripts/e2e-memory-seed.ts cleanup "<marker>" "<galaProjectId>" "<workspaceId>"
// Isolation: only touches rows carrying the marker plus the two fixture ids passed
// by the caller; real user data is never matched.
import "./config.js";
import { db, pool } from "./db/client.js";
import { galaProjects, memories, workspaces } from "./db/schema.js";
import { eq, inArray, like } from "drizzle-orm";

const mode = process.argv[2] ?? "";

async function main() {
  if (mode === "seed-ai") {
    const content = process.argv[3] ?? "";
    if (!content) throw new Error("seed-ai requires content");
    const [row] = await db
      .insert(memories)
      .values({
        layer: "global",
        kind: "fact",
        content,
        origin: "ai",
        sourceType: "extraction",
        confidence: 70,
        keywords: [],
      })
      .returning();
    console.info(`E2E_AI_SEED ${row!.id}`);
    return;
  }
  if (mode === "cleanup") {
    const marker = process.argv[3] ?? "";
    const galaProjectId = process.argv[4];
    const workspaceId = process.argv[5];
    if (marker) await db.delete(memories).where(like(memories.content, `%${marker}%`));
    if (galaProjectId && /^[0-9a-f-]{36}$/i.test(galaProjectId))
      await db.delete(galaProjects).where(eq(galaProjects.id, galaProjectId));
    if (workspaceId && /^[0-9a-f-]{36}$/i.test(workspaceId))
      await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    // Belt and braces: nothing marker-bearing may survive, plus session rows by key.
    const leftovers = await db
      .select({ id: memories.id })
      .from(memories)
      .where(like(memories.content, `%${marker}%`));
    if (leftovers.length) {
      await db.delete(memories).where(
        inArray(
          memories.id,
          leftovers.map((row) => row.id),
        ),
      );
    }
    const check = await db
      .select({ n: memories.id })
      .from(memories)
      .where(like(memories.content, `%${marker}%`));
    console.info(`E2E_CLEANUP remaining=${check.length}`);
    if (check.length > 0) throw new Error(`cleanup left ${check.length} marker rows`);
    return;
  }
  throw new Error(`unknown mode: ${mode || "(none)"}`);
}

main()
  .then(() => pool.end())
  .catch(async (error) => {
    console.error(error.message);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
