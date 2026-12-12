// Cross-PROCESS closed-loop proof for the unified memory (DESIGN.md §14).
//   tsx src/cross-session-check.ts write    → process A: seed a workspace-scope
//     correction (AI claim first, user correction second), persist state, EXIT.
//   tsx src/cross-session-check.ts verify   → process B (fresh connections, fresh
//     module state): retrieve what a NEW conversation would see, assert only the
//     user's fact is visible, clean up.
// This is the process-level form of the in-process closed-loop tests: the memory
// must come back through real database round-trips with no shared in-memory state.
import "./config.js";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { workspaces } from "./db/schema.js";
import { recordMemory, retrieveForContext } from "./operations/memory.js";

const MARK = "CROSSSESSION";
const statePath = new URL("../../../.local/cross-session-state.json", import.meta.url);

async function write() {
  const [ws] = await db
    .insert(workspaces)
    .values({ needText: `${MARK} 闭环验证主题` })
    .returning();
  const aiClaim = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: `${MARK} 该主题结论：验收脚本默认运行在 8787 端口`,
    origin: "ai",
    sourceType: "extraction",
    workspaceId: ws!.id,
    confidence: 70,
  });
  const correction = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: `${MARK} 该主题结论：验收脚本默认运行在 8787 端口，实际是 8788`,
    origin: "user",
    sourceType: "manual",
    workspaceId: ws!.id,
  });
  console.info(
    `CROSSSESSION_WRITE ${JSON.stringify({
      workspaceId: ws!.id,
      aiSuperseded: aiClaim.memory === null || (aiClaim.conflicts.some((c) => c.superseded) ?? false),
      correctionId: correction.memory?.id,
    })}`,
  );
  writeFileSync(statePath, JSON.stringify({ workspaceId: ws!.id }), "utf8");
  await pool.end();
}

async function verify() {
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { workspaceId: string };
  // A brand-new conversation: retrieve exactly what the explorer's get_context
  // would inject — no in-memory state survives from the writing process.
  const seen = await retrieveForContext({ kind: "explorer", workspaceId: state.workspaceId });
  const hits = seen.items.filter((item) => item.content.includes("验收脚本默认运行在"));
  const failures: string[] = [];
  if (hits.length !== 1) failures.push(`期望仅 1 条该结论，实际 ${hits.length}`);
  if (hits[0]?.origin !== "user") failures.push(`上下文中的结论 origin=${hits[0]?.origin}，期望 user`);
  if (hits[0] && !hits[0]!.content.includes("8788")) failures.push("上下文中的结论不是用户纠正后的版本");
  // The superseded AI claim must NOT be visible anywhere in active context.
  const staleAi = seen.items.filter((item) => item.origin === "ai" && item.content.includes("8787 端口"));
  if (staleAi.length) failures.push("被纠正的 AI 结论仍出现在上下文中");
  // Cleanup: cascade removes scoped memories.
  await db.delete(workspaces).where(and(eq(workspaces.id, state.workspaceId)));
  console.info(
    failures.length
      ? `CROSSSESSION_VERIFY FAIL ${JSON.stringify(failures)}`
      : `CROSSSESSION_VERIFY PASS items=${seen.items.length} visible=${hits.length} origin=${hits[0]?.origin}`,
  );
  rmSync(statePath, { force: true });
  await pool.end();
  if (failures.length) process.exit(1);
}

const mode = process.argv[2] ?? "";
if (mode === "write") await write();
else if (mode === "verify") await verify();
else {
  console.error("usage: tsx src/cross-session-check.ts write|verify");
  process.exit(1);
}
void randomUUID;
