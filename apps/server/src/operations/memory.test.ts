/**
 * Unified memory operations against the real database (DESIGN.md §14).
 *
 * Isolation: every test creates its own workspace / gala project / units with random
 * UUIDs and deletes them in after() — cascade removes their memories. Global-layer
 * rows created here carry a MEMTEST marker and are deleted explicitly. No user data
 * is read or touched.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { GalaUnit } from "@mote/contracts";
import { db, pool } from "../db/client.js";
import { galaConversations, galaProjects, galaUnits, memories, workspaces } from "../db/schema.js";
import { lessonUserPrompt, qaUserPrompt } from "./galagame/teach/prompts.js";
import { eq, inArray, like } from "drizzle-orm";
import {
  CONFLICT_MIN_TOKENS,
  CONFLICT_SIMILAR,
  CONFLICT_SUPERSEDE,
  deleteMemory,
  ensureMemoryScopeRefs,
  extractLearningInsights,
  getMemoryChain,
  learningProgressView,
  listMemories,
  markUnitProgress,
  memoryContextBlock,
  memoryStats,
  promoteSession,
  recordLearningQuestion,
  recordMemory,
  retrieveForContext,
  sessionExpiry,
  shareMemory,
  teachingMemory,
  updateMemory,
} from "./memory.js";

const workspaceIds: string[] = [];
const projectIds: string[] = [];
const globalMemoryIds: string[] = [];
const sessionKeys: string[] = [];

async function fixtureWorkspace(): Promise<string> {
  const [row] = await db
    .insert(workspaces)
    .values({ needText: "MEMTEST 主题", informationGoalText: null })
    .returning();
  workspaceIds.push(row!.id);
  return row!.id;
}

async function fixtureProject(): Promise<{ projectId: string; units: GalaUnit[] }> {
  const [project] = await db
    .insert(galaProjects)
    .values({
      name: "MEMTEST 学习项目",
      rootPath: `mem-test:${randomUUID()}`,
      status: "ready",
      stats: {},
    })
    .returning();
  projectIds.push(project!.id);
  const units = await db
    .insert(galaUnits)
    .values([
      {
        projectId: project!.id,
        order: 1,
        kind: "module",
        title: "入口与生命周期",
        summary: "MEMTEST 单元一",
        learningGoals: ["理解启动顺序"],
        evidenceRefs: [],
        dependsOn: [],
      },
      {
        projectId: project!.id,
        order: 2,
        kind: "module",
        title: "状态管理",
        summary: "MEMTEST 单元二",
        learningGoals: ["理解状态流转"],
        evidenceRefs: [],
        dependsOn: [],
      },
    ])
    .returning();
  return { projectId: project!.id, units: units as GalaUnit[] };
}

after(async () => {
  // Cascades remove workspace/learning memories; global rows have no scope key.
  if (workspaceIds.length) await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
  if (projectIds.length) await db.delete(galaProjects).where(inArray(galaProjects.id, projectIds));
  if (globalMemoryIds.length) await db.delete(memories).where(inArray(memories.id, globalMemoryIds));
  if (sessionKeys.length) await db.delete(memories).where(inArray(memories.sessionKey, sessionKeys));
  // Belt and braces: nothing MEMTEST-marked may survive.
  await db.delete(memories).where(like(memories.content, "%MEMTEST%"));
  await pool.end();
});

test("层与作用域强约束：global 不带键、workspace 带 workspaceId", async () => {
  const outcome = await recordMemory({
    layer: "global",
    kind: "preference",
    content: "MEMTEST 用户偏好：解释先给结论再给细节",
    origin: "user",
    sourceType: "manual",
  });
  assert.ok(outcome.memory);
  assert.equal(outcome.memory.layer, "global");
  assert.equal(outcome.created, true);
  globalMemoryIds.push(outcome.memory.id);

  // A global write with scope keys violates the CHECK constraint and must fail.
  await assert.rejects(
    () =>
      recordMemory({
        layer: "global",
        kind: "note",
        content: "MEMTEST 非法作用域",
        origin: "user",
        sourceType: "manual",
        projectId: "00000000-0000-0000-0000-000000000000",
      }),
    /layer_scope_check|Failed query/i,
  );
});

test("幂等：同层同域同内容只 touch 不新增", async () => {
  const ws = await fixtureWorkspace();
  const first = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 该主题的核心口径是 PostgreSQL 17",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  const second = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 该主题的核心口径是 PostgreSQL 17",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(first.memory && second.memory);
  assert.equal(second.memory.id, first.memory.id);
  assert.equal(second.created, false);
});

test("自由文本冲突：高重叠同 kind 记忆被新记忆取代且链可查", async () => {
  const ws = await fixtureWorkspace();
  const old = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 本主题使用 PostgreSQL 数据库存储全部业务事实",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(old.memory);
  const fresh = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 本主题使用 PostgreSQL 数据库存储全部业务事实与索引",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(fresh.memory);
  assert.equal(fresh.created, true);
  const replaced = fresh.conflicts.find((c) => c.id === old.memory!.id && c.superseded);
  assert.ok(replaced, "旧记忆应被标记取代");
  assert.ok((replaced!.similarity ?? 0) >= CONFLICT_SUPERSEDE, "取代必须发生在高置信档");
  const [stillOld] = await db.select().from(memories).where(eq(memories.id, old.memory.id));
  assert.equal(stillOld!.status, "superseded");
  assert.equal(stillOld!.supersededBy, fresh.memory.id);
  const chain = await getMemoryChain(old.memory.id);
  assert.equal(chain.replacedBy?.id, fresh.memory.id);
});

test("相似带：无法确认语义一致时两条都保留并报告，绝不自动取代", async () => {
  const ws = await fixtureWorkspace();
  // Calibration pair (real tokenizer): same question reworded, Jaccard ≈0.53 with
  // 12/11 tokens — inside the uncertain band, above the token floor.
  const first = await recordMemory({
    layer: "workspace",
    kind: "note",
    content: "MEMTEST 为什么 pg-boss 独占后台调度",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(first.memory);
  const reworded = await recordMemory({
    layer: "workspace",
    kind: "note",
    content: "MEMTEST pg-boss 为何独占后台调度",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(reworded.memory, "相似带必须写入而不是拒绝或取代");
  assert.equal(reworded.created, true);
  const similar = reworded.conflicts.find((c) => c.id === first.memory!.id);
  assert.ok(similar, "相似带冲突必须出现在响应中供用户核对");
  assert.equal(similar!.superseded, false, "相似带绝不自动取代");
  assert.ok(
    (similar!.similarity ?? 0) >= CONFLICT_SIMILAR && (similar!.similarity ?? 0) < CONFLICT_SUPERSEDE,
    `相似度应落在不确定带：${similar!.similarity}`,
  );
  const active = await listMemories({ layer: "workspace", workspaceId: ws, status: "active" });
  assert.equal(active.items.length, 2, "相似带两条记录都保持 active");
});

test("短文本保护：关键词过少的自由文本不进入冲突路径", async () => {
  const ws = await fixtureWorkspace();
  // Calibration pair: opposite preferences, Jaccard ≈0.50 at only 9 tokens each —
  // exactly the misfire the token floor exists to prevent.
  const dark = await recordMemory({
    layer: "workspace",
    kind: "preference",
    content: "MEMTEST 用户喜欢深色主题",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(dark.memory);
  const light = await recordMemory({
    layer: "workspace",
    kind: "preference",
    content: "MEMTEST 用户喜欢浅色主题",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(light.memory);
  assert.equal(light.created, true);
  assert.equal(light.conflicts.length, 0, "短文本不得触发自由文本冲突");
  const active = await listMemories({ layer: "workspace", workspaceId: ws, status: "active" });
  assert.equal(active.items.length, 2);
});

test("语义不同不冲突：相关但不同主题的两条记忆互不影响", async () => {
  const ws = await fixtureWorkspace();
  // Calibration pair: Jaccard ≈0.37 — below the similarity floor.
  const index = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 用户正在学习 PostgreSQL 的索引原理",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(index.memory);
  const txn = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 用户正在学习 PostgreSQL 的事务隔离级别",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(txn.memory);
  assert.equal(txn.conflicts.length, 0, "语义不同的记录不得报告冲突");
  const active = await listMemories({ layer: "workspace", workspaceId: ws, status: "active" });
  assert.equal(active.items.length, 2);
});

test("用户记忆压过 AI：AI 撞用户被拒，用户撞 AI 取代", async () => {
  const ws = await fixtureWorkspace();
  const user = await recordMemory({
    layer: "workspace",
    kind: "preference",
    content: "MEMTEST 检索结果优先中文来源",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(user.memory);
  const refused = await recordMemory({
    layer: "workspace",
    kind: "preference",
    content: "MEMTEST 检索结果优先中文来源，英文也可以",
    origin: "ai",
    sourceType: "extraction",
    workspaceId: ws,
    confidence: 70,
  });
  assert.equal(refused.memory, null, "AI 记忆不得取代用户记忆");
  assert.ok(refused.conflicts.some((c) => c.id === user.memory!.id && !c.superseded));

  const ai = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 该主题社区主要在 Discord 讨论",
    origin: "ai",
    sourceType: "extraction",
    workspaceId: ws,
    confidence: 70,
  });
  assert.ok(ai.memory);
  const override = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 该主题社区主要在 Discord 讨论板",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(override.memory);
  assert.ok(override.conflicts.some((c) => c.id === ai.memory!.id && c.superseded));
  const [oldAi] = await db.select().from(memories).where(eq(memories.id, ai.memory!.id));
  assert.equal(oldAi!.status, "superseded");
});

test("teaching 检索：本项目 learning + global + 会话，其他项目/主题隔离", async () => {
  const a = await fixtureProject();
  const b = await fixtureProject();
  await recordMemory({
    layer: "learning",
    kind: "understanding",
    content: "MEMTEST 项目A：用户已理解事件循环的基本顺序",
    origin: "ai",
    sourceType: "extraction",
    projectId: a.projectId,
    confidence: 70,
  });
  const sessionKey = `conv-${randomUUID()}`;
  sessionKeys.push(sessionKey);
  await recordMemory({
    layer: "session",
    kind: "note",
    content: "MEMTEST 本会话正在讨论单元一",
    origin: "user",
    sourceType: "manual",
    sessionKey,
    expiresAt: sessionExpiry(),
  });
  const seen = await retrieveForContext({
    kind: "teaching",
    projectId: a.projectId,
    conversationId: sessionKey,
  });
  assert.ok(seen.items.some((m) => m.layer === "learning" && m.content.includes("项目A")));
  assert.ok(seen.items.some((m) => m.layer === "session"));
  assert.ok(
    seen.items.some((m) => m.layer === "global"),
    "全局记忆对教学可见",
  );
  assert.ok(!seen.items.some((m) => m.content.includes("项目B")));

  const other = await retrieveForContext({ kind: "teaching", projectId: b.projectId });
  assert.ok(!other.items.some((m) => m.content.includes("项目A")));
  assert.ok(!other.items.some((m) => m.layer === "session"), "其他项目不得看到会话记忆");
});

test("explorer 检索：本主题 workspace + global，其他主题与 learning 隔离", async () => {
  const ws1 = await fixtureWorkspace();
  const ws2 = await fixtureWorkspace();
  await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 主题一已完成三轮探索",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws1,
  });
  const seen = await retrieveForContext({ kind: "explorer", workspaceId: ws1 });
  assert.ok(seen.items.some((m) => m.layer === "workspace" && m.content.includes("主题一")));
  const other = await retrieveForContext({ kind: "explorer", workspaceId: ws2 });
  assert.ok(!other.items.some((m) => m.content.includes("主题一")));
  assert.ok(other.items.some((m) => m.layer === "global"));
  const workspaceOnly = await retrieveForContext({ kind: "explorer", workspaceId: ws1 });
  assert.ok(!workspaceOnly.items.some((m) => m.layer === "learning"));
});

test("SESSION 生命周期：过期标记 expired，无过期时间拒绝写入", async () => {
  const sessionKey = `conv-${randomUUID()}`;
  sessionKeys.push(sessionKey);
  await assert.rejects(
    () =>
      recordMemory({
        layer: "session",
        kind: "note",
        content: "MEMTEST 缺少过期时间",
        origin: "user",
        sourceType: "manual",
        sessionKey,
      }),
    /expiry|expired/i,
  );
  const expiredRow = await recordMemory({
    layer: "session",
    kind: "note",
    content: "MEMTEST 已过期的会话记忆",
    origin: "user",
    sourceType: "manual",
    sessionKey,
    expiresAt: new Date(Date.now() - 1000),
  });
  assert.ok(expiredRow.memory);
  const seen = await retrieveForContext({
    kind: "teaching",
    projectId: (await fixtureProject()).projectId,
    conversationId: sessionKey,
  });
  assert.ok(!seen.items.some((m) => m.id === expiredRow.memory!.id));
  assert.ok(seen.expired >= 1, "惰性过期应至少归档 1 条");
  const [row] = await db.select().from(memories).where(eq(memories.id, expiredRow.memory!.id));
  assert.equal(row!.status, "expired");
});

test("显式共享：workspace→global 与 workspace→workspace 保留来源链", async () => {
  const ws1 = await fixtureWorkspace();
  const ws2 = await fixtureWorkspace();
  const original = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 跨主题事实：DeepSeek 网关的限流是每分钟 30 次",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws1,
  });
  assert.ok(original.memory);
  const promoted = await shareMemory(original.memory.id, { target: "global" });
  assert.ok(promoted.memory);
  assert.equal(promoted.memory.layer, "global");
  assert.equal(promoted.memory.origin, "shared");
  assert.equal(promoted.memory.sourceId, original.memory.id);
  globalMemoryIds.push(promoted.memory.id);

  const copied = await shareMemory(original.memory.id, { target: "workspace", workspaceId: ws2 });
  assert.ok(copied.memory);
  assert.equal(copied.memory.layer, "workspace");
  assert.equal(copied.memory.workspaceId, ws2);
  assert.equal(copied.memory.sourceId, original.memory.id);
});

test("显式提升：session → learning；过期会话拒绝提升", async () => {
  const project = await fixtureProject();
  const sessionKey = `conv-${randomUUID()}`;
  sessionKeys.push(sessionKey);
  const sessionRow = await recordMemory({
    layer: "session",
    kind: "understanding",
    content: "MEMTEST 会话结论：迁移 0010 引入了 memories 表",
    origin: "ai",
    sourceType: "extraction",
    sessionKey,
    expiresAt: sessionExpiry(),
    confidence: 70,
  });
  assert.ok(sessionRow.memory);
  const promoted = await promoteSession(sessionRow.memory.id, {
    layer: "learning",
    projectId: project.projectId,
  });
  assert.ok(promoted.memory);
  assert.equal(promoted.memory.layer, "learning");
  assert.equal(promoted.memory.origin, "derived");
  assert.equal(promoted.memory.sourceId, sessionRow.memory!.id);

  const stale = await recordMemory({
    layer: "session",
    kind: "note",
    content: "MEMTEST 已过期不可提升",
    origin: "user",
    sourceType: "manual",
    sessionKey,
    expiresAt: new Date(Date.now() - 1000),
  });
  assert.ok(stale.memory);
  await assert.rejects(
    () => promoteSession(stale.memory!.id, { layer: "learning", projectId: project.projectId }),
    /expired/i,
  );
});

test("学习进度：新标记取代旧标记，进度视图反映状态与确定性事实", async () => {
  const project = await fixtureProject();
  const unit = project.units[0]!;
  const learning = await markUnitProgress(project.projectId, unit.id, { status: "learning" });
  assert.ok(learning.memory);
  const understood = await markUnitProgress(project.projectId, unit.id, {
    status: "understood",
    note: "MEMTEST 已能独立复述启动顺序",
  });
  assert.ok(understood.memory);
  assert.ok(understood.conflicts.some((c) => c.id === learning.memory!.id && c.superseded));
  const active = await listMemories({ layer: "learning", projectId: project.projectId, status: "active" });
  const progressRows = active.items.filter((m) => m.kind === "progress");
  assert.equal(progressRows.length, 1, "同单元只允许一条 active 进度记忆");
  assert.match(progressRows[0]!.content, /已理解/);
  assert.match(progressRows[0]!.content, /MEMTEST 已能独立复述启动顺序/);

  const question = await recordLearningQuestion(
    project.projectId,
    unit.id,
    "MEMTEST pg-boss 的重试预算怎么算？",
  );
  assert.ok(question.memory);
  const view = await learningProgressView(project.projectId);
  const unitView = view.units.find((u) => u.unitId === unit.id)!;
  assert.equal(unitView.status, "understood");
  assert.equal(unitView.questionCount, 1);
  assert.equal(unitView.lessonGenerated, false);
  assert.equal(unitView.conversationCount, 0);
  const second = view.units.find((u) => u.unitId === project.units[1]!.id)!;
  assert.equal(second.status, "not_started");
  // Continue-learning anchor: the question was recorded AFTER the mark, so the
  // latest activity is the question itself — both point at the same unit.
  assert.ok(view.lastActivity, "进度视图必须携带 lastActivity");
  assert.equal(view.lastActivity!.unitId, unit.id);
  assert.equal(view.lastActivity!.reason, "question");
  // The asked question surfaces in the open-questions blind-spot list.
  assert.equal(view.openQuestions.length, 1);
  assert.match(view.openQuestions[0]!.content, /pg-boss 的重试预算/);
  assert.equal(view.openQuestions[0]!.unitId, unit.id);
  // Fresh "understood" marks are not yet due for review.
  assert.equal(view.units.find((u) => u.unitId === unit.id)!.reviewDue, false);
});

test("间隔复习：已理解超过阈值天数后 reviewDue 翻转", async () => {
  const project = await fixtureProject();
  const unit = project.units[0]!;
  const mark = await markUnitProgress(project.projectId, unit.id, { status: "understood" });
  assert.ok(mark.memory);
  const before = await learningProgressView(project.projectId);
  assert.equal(before.units.find((u) => u.unitId === unit.id)!.reviewDue, false);
  // Age the mark past the 7-day review window.
  await db
    .update(memories)
    .set({ updatedAt: new Date(Date.now() - 8 * 86_400_000) })
    .where(eq(memories.id, mark.memory!.id));
  const after = await learningProgressView(project.projectId);
  assert.equal(after.units.find((u) => u.unitId === unit.id)!.reviewDue, true);
});

test("继续学习锚点：最近会话推动 lastActivity，无活动时为 null", async () => {
  const project = await fixtureProject();
  const empty = await learningProgressView(project.projectId);
  assert.equal(empty.lastActivity, null, "无任何活动时不得虚构继续点");
  assert.equal(empty.openQuestions.length, 0);
  // A conversation without progress marks still anchors the continue point.
  const [conversation] = await db
    .insert(galaConversations)
    .values({ projectId: project.projectId, unitId: project.units[1]!.id })
    .returning();
  const view = await learningProgressView(project.projectId);
  assert.ok(view.lastActivity);
  assert.equal(view.lastActivity!.reason, "conversation");
  assert.equal(view.lastActivity!.unitId, project.units[1]!.id);
  assert.ok(view.lastActivity!.at);
  await db.delete(galaConversations).where(eq(galaConversations.id, conversation!.id));
});

test("疑问累积：重复提问幂等，相似新问题不取代旧问题", async () => {
  const project = await fixtureProject();
  const unit = project.units[0]!;
  const q1 = await recordLearningQuestion(
    project.projectId,
    unit.id,
    "MEMTEST 为什么 pg-boss 独占后台调度？",
  );
  assert.ok(q1.memory);
  assert.equal(q1.created, true);
  const same = await recordLearningQuestion(
    project.projectId,
    unit.id,
    "MEMTEST 为什么 pg-boss 独占后台调度？",
  );
  assert.ok(same.memory);
  assert.equal(same.created, false);
  assert.equal(same.memory.id, q1.memory.id);
  const similar = await recordLearningQuestion(
    project.projectId,
    unit.id,
    "MEMTEST 为什么 pg-boss 必须独占后台调度而不是用 cron？",
  );
  assert.ok(similar.memory);
  assert.equal(similar.created, true, "相似问题应累积而不是取代");
  const active = await listMemories({ layer: "learning", projectId: project.projectId, status: "active" });
  assert.equal(active.items.filter((m) => m.kind === "question").length, 2);
});

test("编辑记忆原地更新：保持同一行，不产生重复内容", async () => {
  const ws = await fixtureWorkspace();
  const a = await recordMemory({
    layer: "workspace",
    kind: "note",
    content: "MEMTEST 编辑前：这是唯一的原始表述",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(a.memory);
  const updated = await updateMemory(a.memory!.id, {
    content: "MEMTEST 编辑后：改写后的唯一表述",
  });
  assert.ok(updated.memory);
  assert.equal(updated.memory.id, a.memory!.id, "编辑必须原地更新同一行");
  const all = await listMemories({ layer: "workspace", workspaceId: ws, status: "all" });
  const matches = all.items.filter((item) => item.content.includes("编辑后：改写后的唯一表述"));
  assert.equal(matches.length, 1, "新内容在库中只能出现一次");
  const stale = all.items.filter(
    (item) => item.content.includes("编辑前：这是唯一的原始表述") && item.status === "active",
  );
  assert.equal(stale.length, 0, "旧内容不应以 active 状态残留");
});

test("更新与删除：内容编辑重跑冲突，硬删后替换链置空", async () => {
  const ws = await fixtureWorkspace();
  const a = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 记录甲：验收脚本在 8788 端口运行",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(a.memory);
  const updated = await updateMemory(a.memory.id, {
    content: "MEMTEST 记录甲：验收脚本在 8788 端口真实运行",
  });
  assert.ok(updated.memory);
  assert.match(updated.memory.content, /真实运行/);
  const archived = await updateMemory(a.memory.id, { status: "archived" });
  assert.equal(archived.memory!.status, "archived");
  const restored = await updateMemory(a.memory.id, { status: "active" });
  assert.equal(restored.memory!.status, "active");

  const b = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 记录甲：验收脚本在 8788 端口真实运行并留下日志",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(b.memory);
  const [rowA] = await db.select().from(memories).where(eq(memories.id, a.memory!.id));
  assert.equal(rowA!.supersededBy, b.memory!.id);
  await deleteMemory(b.memory!.id);
  const [rowAfter] = await db.select().from(memories).where(eq(memories.id, a.memory!.id));
  assert.equal(rowAfter!.supersededBy, null);
  await assert.rejects(() => deleteMemory(b.memory!.id), /not found/i);
});

test("注入渲染：层标签、来源标注与字符预算", () => {
  const block = memoryContextBlock(
    [
      {
        id: randomUUID(),
        layer: "global",
        kind: "preference",
        content: "MEMTEST 全局偏好：先结论后细节",
        status: "active",
        workspaceId: null,
        projectId: null,
        unitId: null,
        sessionKey: null,
        origin: "user",
        sourceType: "manual",
        sourceId: null,
        conversationId: null,
        confidence: 100,
        conflictKey: null,
        supersededBy: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        expiresAt: null,
      },
      {
        id: randomUUID(),
        layer: "learning",
        kind: "progress",
        content: "MEMTEST 单元「入口与生命周期」：学习中。",
        status: "active",
        workspaceId: null,
        projectId: randomUUID(),
        unitId: null,
        sessionKey: null,
        origin: "ai",
        sourceType: "progress_mark",
        sourceId: null,
        conversationId: null,
        confidence: 70,
        conflictKey: null,
        supersededBy: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        expiresAt: null,
      },
    ],
    600,
  );
  assert.match(block, /\[记忆背景\]/);
  assert.match(block, /\[全局·用户\]/);
  assert.match(block, /\[学习·AI记录\]/);
  assert.match(block, /不是可引用的证据/);
  assert.ok(block.length <= 640, "渲染不得超过预算加上头部");
  assert.equal(memoryContextBlock([], 600), "");
});

test("统计与冲突阈值：stats 按层聚合，三档阈值与短文本保护常量有效", async () => {
  const stats = await memoryStats();
  for (const layer of ["global", "workspace", "learning", "session"])
    assert.ok(stats.layers.some((row) => row.layer === layer));
  assert.equal(CONFLICT_SUPERSEDE, 0.6);
  assert.equal(CONFLICT_SIMILAR, 0.45);
  assert.equal(CONFLICT_MIN_TOKENS, 11);
  const identical = ["pg-boss", "调度", "后台"];
  assert.equal(jaccardOf(identical, identical), 1);
  const disjoint = jaccardOf(["pg-boss", "调度"], ["postgres", "迁移"]);
  assert.equal(disjoint, 0);
});

// Local helper mirroring the internal implementation contract.
function jaccardOf(a: string[], b: string[]): number {
  const setB = new Set(b);
  let inter = 0;
  for (const token of new Set(a)) if (setB.has(token)) inter += 1;
  return inter / new Set([...a, ...b]).size;
}

// ── AI insight extraction path (dormant without a key, must still be provable) ──

test("AI 提取：合法 JSON 记录为 origin=ai 且带置信度，不写 GLOBAL", async () => {
  const project = await fixtureProject();
  const unit = project.units[0]!;
  const scripted = async (_input: { system: string; user: string; maxToolCalls: number }) => ({
    text: JSON.stringify([
      { kind: "understanding", content: "MEMTEST 学员已理解 pg-boss 的任务领取语义" },
      { kind: "preference", content: "MEMTEST 学员偏好用图示解释调度流程" },
      { kind: "bogus", content: "MEMTEST 未知 kind 按默认 fact 处理并入库" },
      { kind: "fact", content: "x" }, // beyond the 3-item cap AND too short → skipped
    ]),
  });
  const outcome = await extractLearningInsights(
    project.projectId,
    unit.id,
    [
      { role: "user", text: "MEMTEST 讲讲 pg-boss 的任务领取" },
      { role: "assistant", text: "MEMTEST 领取语义是……（讲解正文）" },
    ],
    { ask: scripted },
  );
  assert.equal(outcome.recorded.length, 3, "过短项跳过，其余 3 条入库");
  assert.equal(outcome.skipped, "");
  for (const memory of outcome.recorded) {
    assert.equal(memory.layer, "learning", "AI 提取只写 learning 层");
    assert.equal(memory.origin, "ai");
    assert.equal(memory.confidence, 70);
    assert.notEqual(memory.kind, undefined);
  }
  const globalRows = await listMemories({ layer: "global", status: "active", query: "MEMTEST" });
  assert.equal(globalRows.items.filter((item) => item.origin === "ai").length, 0, "AI 不得产生 GLOBAL 记忆");
});

test("AI 提取：非 JSON 与空数组诚实跳过，不伪造记忆", async () => {
  const project = await fixtureProject();
  const bad = await extractLearningInsights(
    project.projectId,
    null,
    [{ role: "user", text: "MEMTEST 随便说说" }],
    { ask: async () => ({ text: "这不是 JSON" }) },
  );
  assert.equal(bad.recorded.length, 0);
  assert.match(bad.skipped, /extraction_failed/);
  const empty = await extractLearningInsights(
    project.projectId,
    null,
    [{ role: "user", text: "MEMTEST 随便说说" }],
    { ask: async () => ({ text: "[]" }) },
  );
  assert.equal(empty.recorded.length, 0);
  assert.equal(empty.skipped, "no_durable_items");
  const blank = await extractLearningInsights(project.projectId, null, [], {
    ask: async () => ({ text: "[]" }),
  });
  assert.equal(blank.skipped, "empty_transcript");
});

// ── Closed loop: correction / preference change must change later retrieval ──

test("闭环-用户纠正：AI 错误结论被用户纠正后，检索只返回用户版本", async () => {
  const ws = await fixtureWorkspace();
  // The AI recorded a wrong conclusion first (as it would during exploration).
  const wrong = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 该主题结论：验收脚本默认运行在 8787 端口",
    origin: "ai",
    sourceType: "extraction",
    workspaceId: ws,
    confidence: 70,
  });
  assert.ok(wrong.memory);
  // The user corrects it with the real fact (high overlap → high-confidence band).
  const corrected = await recordMemory({
    layer: "workspace",
    kind: "fact",
    content: "MEMTEST 该主题结论：验收脚本默认运行在 8787 端口，实际是 8788",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(corrected.memory, "用户纠正必须写入");
  assert.ok(
    corrected.conflicts.some((c) => c.id === wrong.memory!.id && c.superseded),
    "纠正必须取代 AI 结论",
  );
  // A brand-new retrieval (the next conversation) must see only the user's version.
  const seen = await retrieveForContext({ kind: "explorer", workspaceId: ws });
  const hits = seen.items.filter((item) => item.content.includes("8787"));
  assert.equal(hits.length, 1, "旧结论不得再出现在上下文中");
  assert.equal(hits[0]!.origin, "user", "上下文中保留的是用户版本");
});

test("闭环-偏好变化：新偏好取代旧偏好，后续检索只见新偏好", async () => {
  const ws = await fixtureWorkspace();
  const v1 = await recordMemory({
    layer: "workspace",
    kind: "preference",
    content: "MEMTEST 用户的输出偏好：先给完整背景再给结论",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(v1.memory);
  const v2 = await recordMemory({
    layer: "workspace",
    kind: "preference",
    content: "MEMTEST 用户的输出偏好：先给结论再给完整背景",
    origin: "user",
    sourceType: "manual",
    workspaceId: ws,
  });
  assert.ok(v2.memory);
  assert.ok(
    v2.conflicts.some((c) => c.id === v1.memory!.id && c.superseded),
    "偏好更新必须取代旧偏好",
  );
  const seen = await retrieveForContext({ kind: "explorer", workspaceId: ws });
  const prefs = seen.items.filter((item) => item.content.includes("输出偏好"));
  assert.equal(prefs.length, 1, "偏好变化后上下文只含当前偏好");
  assert.match(prefs[0]!.content, /先给结论/);
});

// ── Audit fixes (R3): teaching fault-tolerance + HTTP scope-reference checks ──

test("教学注入容错：记忆系统故障降级为空块，绝不带崩教学", async () => {
  const project = await fixtureProject();
  await recordMemory({
    layer: "learning",
    kind: "understanding",
    content: "MEMTEST 学员已理解导入管线",
    origin: "ai",
    sourceType: "extraction",
    projectId: project.projectId,
    confidence: 70,
  });
  const healthy = await teachingMemory(project.projectId, undefined, "导入管线");
  assert.match(healthy.block, /\[记忆背景\]/);
  assert.match(healthy.block, /学员已理解导入管线/);
  const broken = async () => {
    throw new Error("simulated memory outage");
  };
  const degraded = await teachingMemory(project.projectId, undefined, "导入管线", broken);
  assert.equal(degraded.block, "", "注入失败必须是空块而不是抛错");
  assert.deepEqual(degraded.items, [], "注入失败时条目也为空");
});

test("HTTP 引用校验：不存在的 workspace/project 精确 404 语义", async () => {
  const ws = await fixtureWorkspace();
  const project = await fixtureProject();
  await assert.rejects(() => ensureMemoryScopeRefs({ workspaceId: randomUUID() }), /not found/i);
  await assert.rejects(() => ensureMemoryScopeRefs({ projectId: randomUUID() }), /not found/i);
  await assert.doesNotReject(() => ensureMemoryScopeRefs({ workspaceId: ws, projectId: project.projectId }));
  // unitId must belong to the given project.
  await assert.rejects(
    () => ensureMemoryScopeRefs({ projectId: project.projectId, unitId: randomUUID() }),
    /not found/i,
  );
  const [foreignUnit] = await db.select().from(galaUnits).limit(1);
  const other = await fixtureProject();
  await assert.rejects(
    () => ensureMemoryScopeRefs({ projectId: other.projectId, unitId: foreignUnit!.id }),
    /does not belong/i,
  );
});

// ── Injection contract: memory background reaches teaching prompts verbatim ──

test("QA/Lesson 提示注入：记忆块进入 prompt 且声明非证据，不传则不含", async () => {
  const block = "[记忆背景]\n- [学习·用户] MEMTEST 单元「入口」：已理解。";
  const qa = qaUserPrompt({
    question: "MEMTEST 怎么用？",
    projectName: "P",
    history: [],
    memoryBlock: block,
  });
  assert.match(qa, /\[记忆背景\]/);
  assert.match(qa, /MEMTEST 单元「入口」：已理解/);
  const qaWithout = qaUserPrompt({ question: "MEMTEST 怎么用？", projectName: "P", history: [] });
  assert.doesNotMatch(qaWithout, /\[记忆背景\]/);
  const lesson = lessonUserPrompt({
    projectName: "P",
    title: "T",
    kind: "module",
    summary: "S",
    learningGoals: ["G"],
    evidenceBlocks: [{ path: "a.ts", startLine: 1, endLine: 2, content: "code" }],
    symbolHints: [],
    memoryBlock: block,
  });
  assert.match(lesson, /\[记忆背景\]/);
  // The memory block must appear BEFORE the evidence section (background first),
  // and the evidence fence stays intact for citation binding.
  assert.ok(lesson.indexOf("[记忆背景]") < lesson.indexOf("### 证据"), "记忆块在证据之前");
  assert.match(lesson, /### 证据 a\.ts:1-2/);
});
