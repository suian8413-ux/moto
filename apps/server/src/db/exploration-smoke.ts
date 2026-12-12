import "../config.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { createModels, type JsonObject } from "@earendil-works/pi-ai";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { eq } from "drizzle-orm";
import { db, pool } from "./client.js";
import { actionRecords, contents, snapshots, workspaces, tasks } from "./schema.js";
import {
  createWorkspaceAndExplore,
  EXPLORATION_QUEUE,
  getExplorationTask,
} from "../operations/exploration.js";
import { runExploration, finishExploration } from "../operations/exploration-worker.js";
import {
  submitAssessment,
  runContext,
  readMaterial,
  savedMaterial,
  searchMaterials,
  upsertPlan,
  exploreRelations,
} from "../operations/explorer-operations.js";
import {
  controlRun,
  enqueueRun,
  giveFeedback,
  resourcePage,
  resourceDetail,
  setResourceFlags,
  reconcileRuns,
  getRunView,
  workspaceActivity,
} from "../operations/workbench.js";
import { guarded, reserveAction } from "../operations/run-state.js";
import { lookupHistory } from "../operations/topic-history.js";
import { getInspectorRun } from "../operations/inspector.js";

if (!EXPLORATION_QUEUE.startsWith("mote.test."))
  throw new Error("Use a dedicated MOTE_EXPLORATION_QUEUE=mote.test.<unique> for this test.");
const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, migrate: false });
boss.on("error", (e) => console.error(e.message));
await boss.start();
await boss.createQueue(EXPLORATION_QUEUE, { retryLimit: 1, heartbeatSeconds: 30 });
const prefix = "https://mote-fixture.example.org/" + randomUUID();
const body =
  "A reproducible harness stores task inputs, runs repository tests and records actual failures. Evidence: run the benchmark script against a pinned source revision. The implementation and limitations are documented. ".repeat(
    3,
  );
const fixture = {
  search: async () =>
    [0, 1, 2].map((i) => ({
      url: prefix + "/" + i,
      title: i === 0 ? "Thin marketing list" : "Reproducible engineering " + i,
      snippet: "Candidate snippet",
      summary: "",
      rerank_score: 3 - i,
      content: "",
      site_name: "Frozen fixture",
      site_icon: null,
      date: null,
      authority: 0,
    })),
  read: async () => ({
    body,
    title: "Actual material",
    materialKind: "page_text" as const,
    completeness: "unknown" as const,
    metadata: {
      relations: [{ url: prefix + "/related", label: "Source implementation notes", relation: "links_to" }],
    },
  }),
};
let workspaceId = "";
let foreignWorkspaceId = "";
try {
  const request = {
    informationGoalText: "  Frozen fixture: find reproducible coding agent engineering, not marketing.\n  ",
    idempotencyKey: randomUUID(),
  };
  const created = await createWorkspaceAndExplore(boss, request);
  workspaceId = created.workspace.id;
  assert.equal(created.workspace.informationGoalText, request.informationGoalText);
  const replay = await createWorkspaceAndExplore(boss, request);
  assert.equal(replay.taskId, created.taskId);
  const [claimed] = await boss.fetch<{ taskId: string }>(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(claimed);
  const job = { id: claimed.id, retryCount: claimed.retryCount, signal: new AbortController().signal };
  const ctx = { boss, job, taskId: created.taskId };
  // The exact same job ID with an invalid retryCount must roll back every write.
  await assert.rejects(
    () => reserveAction({ ...ctx, job: { ...job, retryCount: job.retryCount + 1 } }, "forged.attempt", {}),
    /attempt/,
  );
  assert.equal(
    (await db.select().from(actionRecords).where(eq(actionRecords.taskId, created.taskId))).length,
    0,
  );

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let selectedContent = "";
  let snapshotId = "";
  let resourceId = "";
  let relatedContent = "";
  let assessmentInput: Parameters<typeof submitAssessment>[1];
  const tool = (name: string, args: Record<string, unknown>) =>
    fauxAssistantMessage([fauxToolCall(name, args as JsonObject)], { stopReason: "toolUse" });
  const last = (context: Parameters<FauxResponseFactory>[0]) => {
    const message = [...context.messages].reverse().find((m) => m.role === "toolResult");
    assert.ok(message);
    const text = message.content.find((c) => c.type === "text");
    assert.ok(text && text.type === "text");
    return JSON.parse(text.text) as Record<string, unknown>;
  };
  faux.setResponses([
    tool("plan_upsert", {
      kind: "query",
      target: "reproducible coding agent tests",
      reason: "Need working evidence",
      evidenceRefs: [{ kind: "workspace", id: workspaceId }],
    }),
    (context) => tool("search", { leadId: last(context).id, query: "reproducible coding agent tests" }),
    (context) => {
      const results = last(context).candidates as Array<{ contentId: string }>;
      selectedContent = results[1]!.contentId;
      return tool("read", { contentId: selectedContent });
    },
    (context) => {
      snapshotId = String(last(context).snapshotId);
      assessmentInput = {
        logicalKey: "fixture-first-" + snapshotId,
        snapshotId,
        verdict: "accept",
        retain: true,
        publish: true,
        kind: "article",
        title: "Reproducible engineering",
        summary: "A pinned harness and test workflow.",
        whyUseful: "Concrete commands and failure records meet the goal.",
        evidence: "runs repository tests and records actual failures",
        novelty: "Includes reproduction and failure evidence rather than claims.",
        limitations: "Frozen material; quality was not judged by this fake model.",
      };
      return tool("submit_assessment", assessmentInput);
    },
    async (context) => {
      resourceId = String(last(context).resourceId);
      assert.equal(
        (await getExplorationTask(created.taskId))!.state,
        "open",
        "first result committed before Run finishes",
      );
      const page = await resourcePage(workspaceId);
      assert.equal(page!.items.length, 1);
      const inspector = await getInspectorRun(boss, created.taskId);
      assert.ok(inspector?.transfers.some((t) => t.kind === "publication"));
      assert.equal((await resourceDetail(workspaceId, resourceId))!.body, body);
      const productRun = (await getRunView(created.taskId))!;
      assert.equal(
        productRun.actions.find((a) => a.operation === "explorer.search")!.resultSummary?.candidates,
        undefined,
      );
      assert.equal(
        productRun.actions.find((a) => a.operation === "explorer.assess")!.inputSummary?.evidence,
        undefined,
      );
      const duplicate = await submitAssessment(ctx, assessmentInput);
      assert.equal(duplicate.replayed, true);
      await assert.rejects(
        () => submitAssessment(ctx, { ...assessmentInput, title: "Conflicting replay" }),
        /different decision/,
      );
      await assert.rejects(() =>
        submitAssessment(ctx, { ...assessmentInput, logicalKey: "whitespace", evidence: "  " }),
      );
      await assert.rejects(
        () =>
          submitAssessment(ctx, {
            ...assessmentInput,
            logicalKey: "fabricated",
            evidence: "fabricated unsupported claim",
          }),
        /quote/,
      );
      await setResourceFlags(workspaceId, resourceId, { bookmarked: true, read: true, hidden: true });
      assert.equal((await resourcePage(workspaceId))!.items.length, 0);
      assert.equal((await resourcePage(workspaceId, { mode: "hidden" }))!.items[0]!.flags.bookmarked, true);
      await setResourceFlags(workspaceId, resourceId, { hidden: false });
      return tool("explore", { snapshotId });
    },
    (context) => {
      const relations = last(context).relations as Array<{
        contentId: string;
        snapshotId?: string;
        fromSnapshotId: string;
      }>;
      assert.equal(relations.length, 1);
      assert.equal(relations[0]!.snapshotId, undefined);
      assert.equal(relations[0]!.fromSnapshotId, snapshotId);
      relatedContent = relations[0]!.contentId;
      return tool("finish_run", {
        reason: "goal_satisfied",
        explanation: "Frozen Agent wiring scenario completed; related source is a pending opportunity.",
      });
    },
  ]);
  await runExploration(boss, job, created.taskId, {
    acquisition: fixture,
    agent: { model: faux.getModel(), streamFn: models.streamSimple.bind(models) },
  });
  assert.equal((await getExplorationTask(created.taskId))!.state, "succeeded");
  assert.equal(faux.state.callCount, 6);
  assert.equal((await resourcePage(workspaceId))!.latestSeq, 1, "replay never republishes");

  // Simulate a lost worker heartbeat in this isolated queue; pg-boss itself expires/reclaims it.
  // This covers real queue recovery/fencing, not an actual OS process crash.
  const retry = await enqueueRun(boss, workspaceId, { idempotencyKey: randomUUID() });
  const [firstAttempt] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(firstAttempt);
  await pool.query("update pgboss.job set heartbeat_on=now()-interval '2 minutes' where id=$1 and name=$2", [
    firstAttempt.id,
    EXPLORATION_QUEUE,
  ]);
  await pool.query("update pgboss.queue set monitor_on=null where name=$1", [EXPLORATION_QUEUE]);
  await boss.supervise(EXPLORATION_QUEUE, { reindex: false });
  const expired = await boss.getJobById(EXPLORATION_QUEUE, firstAttempt.id);
  assert.equal(expired!.state, "retry", "pg-boss requeues heartbeat-expired claim");
  await pool.query("update pgboss.job set start_after=now() where id=$1", [firstAttempt.id]);
  const [secondAttempt] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(secondAttempt);
  assert.equal(secondAttempt.id, firstAttempt.id);
  assert.equal(secondAttempt.retryCount, firstAttempt.retryCount + 1);
  const retryCtx = {
    boss,
    taskId: retry.taskId,
    job: { id: secondAttempt.id, retryCount: secondAttempt.retryCount, signal: new AbortController().signal },
  };
  await assert.rejects(
    () =>
      reserveAction(
        { ...retryCtx, job: { ...retryCtx.job, retryCount: firstAttempt.retryCount } },
        "stale.same.job",
        {},
      ),
    /attempt/,
  );
  await assert.rejects(
    () =>
      guarded(retryCtx, async (tx) => {
        await tx.update(workspaces).set({ publicationCount: 999 }).where(eq(workspaces.id, workspaceId));
        throw new Error("forced rollback");
      }),
    /rollback/,
  );
  assert.equal((await resourcePage(workspaceId))!.latestSeq, 1);
  const dateLead = await upsertPlan(retryCtx, {
    kind: "query",
    target: "supplier invalid date",
    reason: "Invalid optional metadata must not discard otherwise usable search results",
    evidenceRefs: [{ kind: "workspace", id: workspaceId }],
  });
  assert.ok(dateLead?.id);
  const dateSearch = await searchMaterials(retryCtx, "supplier invalid date", dateLead.id, {
    ...fixture,
    search: async () => (await fixture.search()).map((r) => ({ ...r, date: "unknown upstream date" })),
  });
  assert.equal(dateSearch.candidates.length, 3);
  assert.ok(dateSearch.candidates.every((candidate) => !("snapshotId" in candidate) && candidate.snippet));
  // A later search must never overwrite the document's own title with a supplier snippet title.
  await searchMaterials(retryCtx, "supplier invalid date", dateLead.id, {
    ...fixture,
    search: async () => (await fixture.search()).map((r) => ({ ...r, title: "Truncated supplier title" })),
  });
  const [keptTitle] = await db
    .select({ title: contents.title, sourceName: contents.sourceName })
    .from(contents)
    .where(eq(contents.canonicalUrl, prefix + "/1"))
    .limit(1);
  assert.equal(keptTitle!.title, "Reproducible engineering 1", "search never rewrites a stored title");
  assert.equal(keptTitle!.sourceName, "Frozen fixture");
  const [legacy] = await db
    .insert(snapshots)
    .values({
      taskId: retry.taskId,
      contentId: selectedContent,
      materialKind: "search_result",
      completeness: "snippet",
      body: "Candidate snippet",
      fingerprint: "legacy-candidate:" + retry.taskId,
    })
    .returning();
  assert.ok(legacy);
  await assert.rejects(() => savedMaterial(retryCtx, legacy.id), /Read Snapshot/);
  await assert.rejects(
    () =>
      submitAssessment(retryCtx, {
        ...assessmentInput!,
        logicalKey: "legacy-reject",
        snapshotId: legacy.id,
        verdict: "reject",
        retain: false,
        publish: false,
        evidence: legacy.body,
      }),
    /Read Snapshot/,
  );
  assert.equal((await resourceDetail(workspaceId, resourceId))?.snapshotId, snapshotId);
  assert.ok(
    (await getInspectorRun(boss, retry.taskId))?.transfers.some(
      (t) => t.kind === "snapshot" && t.evidence === "historical_candidate" && t.ref.snapshotId === legacy.id,
    ),
  );
  assert.deepEqual((await lookupHistory(retryCtx, { kind: "material", id: legacy.id })).items, []);
  assert.ok(
    (await getInspectorRun(boss, created.taskId))?.transfers.some(
      (t) => t.kind === "snapshot" && t.evidence === "read" && t.ref.snapshotId === snapshotId,
    ),
  );
  assert.equal((await db.select().from(snapshots).where(eq(snapshots.taskId, created.taskId))).length, 1);
  const relatedRead = await readMaterial(retryCtx, relatedContent, undefined, fixture);
  assert.equal(relatedRead.accessStatus, "ok", "a recorded relation from the previous Run authorizes Read");
  const aborted = new AbortController();
  await assert.rejects(
    () =>
      guarded({ ...retryCtx, job: { ...retryCtx.job, signal: aborted.signal } }, async (tx) => {
        await tx.update(workspaces).set({ publicationCount: 999 }).where(eq(workspaces.id, workspaceId));
        aborted.abort(new Error("aborted before commit"));
      }),
    /aborted before commit/,
  );
  assert.equal((await resourcePage(workspaceId))!.latestSeq, 1, "aborted transaction rolls back");

  // Persist a directly supplied URL direction, actually read it, then independently retain/publish.
  const direction = await upsertPlan(retryCtx, {
    kind: "url",
    target: prefix + "/direct",
    reason: "User-relevant primary material; proposed, not a link claim",
    evidenceRefs: [{ kind: "workspace", id: workspaceId }],
  });
  assert.ok(direction && "contentId" in direction);
  assert.equal(
    (await db.select().from(snapshots).where(eq(snapshots.contentId, direction.contentId))).length,
    0,
  );
  const foreign = await createWorkspaceAndExplore(boss, {
    informationGoalText: "Independent fixture topic",
    idempotencyKey: randomUUID(),
  });
  foreignWorkspaceId = foreign.workspace.id;
  const [foreignJob] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(foreignJob);
  const foreignCtx = {
    boss,
    taskId: foreign.taskId,
    job: { ...job, id: foreignJob.id, retryCount: foreignJob.retryCount },
  };
  for (const id of [direction.contentId, selectedContent, relatedContent])
    await assert.rejects(() => readMaterial(foreignCtx, id, undefined, fixture), /this workspace/);
  await assert.rejects(() => savedMaterial(foreignCtx, snapshotId), /Read Snapshot/);
  assert.deepEqual((await lookupHistory(foreignCtx, { kind: "resource", id: resourceId })).items, []);
  assert.deepEqual((await lookupHistory(foreignCtx, { kind: "material", id: snapshotId })).items, []);
  await controlRun(boss, foreign.taskId, "cancel");
  const direct = await readMaterial(retryCtx, direction.contentId, direction!.id, fixture);
  assert.ok("snapshotId" in direct);
  assert.deepEqual((await savedMaterial(retryCtx, direct.snapshotId)).metadata, direct.metadata);
  const changed = await readMaterial(retryCtx, direction.contentId, direction!.id, {
    ...fixture,
    read: async () => ({ ...(await fixture.read()), body: body + "A new material version." }),
  });
  assert.ok("snapshotId" in changed);
  assert.notEqual(changed.snapshotId, direct.snapshotId, "changed source creates an immutable new version");
  const retained = await submitAssessment(retryCtx, {
    ...assessmentInput!,
    logicalKey: "retained-only",
    snapshotId: direct.snapshotId,
    publish: false,
  });
  assert.equal((await resourcePage(workspaceId))!.items.length, 1);
  assert.equal((await resourcePage(workspaceId, { mode: "all" }))!.items.length, 2);
  const publishDirect = {
    ...assessmentInput!,
    title: "Topic-specific implementation review",
    logicalKey: "publish-direct",
    snapshotId: direct.snapshotId,
  };
  const concurrent = await Promise.all([
    submitAssessment(retryCtx, publishDirect),
    submitAssessment(retryCtx, publishDirect),
  ]);
  assert.equal(concurrent.filter((r) => r.firstPublished).length, 1);
  assert.equal((await resourcePage(workspaceId))!.latestSeq, 2);
  assert.equal(retained.resourceId, concurrent[0]!.resourceId);
  assert.equal(
    (await runContext(retryCtx)).existingResources.find((r) => r.resourceId === retained.resourceId)?.title,
    publishDirect.title,
    "Explorer sees the topic-specific current assessment title",
  );

  await assert.rejects(() => exploreRelations(retryCtx, randomUUID()), /Snapshot/);
  const failedExplore = (await getExplorationTask(retry.taskId))!.actions.find(
    (a) => a.operation === "explorer.explore",
  );
  assert.equal(failedExplore?.status, "failed", "invalid tool attempt leaves a terminal Action");
  const failedRead = await readMaterial(retryCtx, direction.contentId, direction!.id, {
    ...fixture,
    read: async () => {
      throw new Error("origin failed after early publication");
    },
  });
  assert.equal(failedRead.accessStatus, "failed");
  await controlRun(boss, retry.taskId, "cancel");
  assert.equal(
    (await resourcePage(workspaceId))!.items.length,
    2,
    "cancel/failure preserves early committed items",
  );
  await assert.rejects(
    () => submitAssessment(retryCtx, { ...publishDirect, logicalKey: "late-canceled" }),
    /canceled/,
  );

  // A new current rejection withdraws the old card without erasing user flags or first-publication facts.
  const reevaluate = await enqueueRun(boss, workspaceId, { idempotencyKey: randomUUID() });
  const [reevaluateJob] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(reevaluateJob);
  const reevaluateCtx = {
    boss,
    taskId: reevaluate.taskId,
    job: { ...job, id: reevaluateJob.id, retryCount: reevaluateJob.retryCount },
  };
  await submitAssessment(reevaluateCtx, {
    ...assessmentInput!,
    logicalKey: "new-rejection",
    verdict: "reject",
    retain: false,
    publish: false,
  });
  assert.equal((await resourcePage(workspaceId))!.items.length, 1);
  const historical = (await resourcePage(workspaceId, { mode: "bookmarks" }))!.items[0]!;
  assert.equal(historical.current, false);
  assert.equal(historical.flags.readAt !== null, true);
  // The withdrawal keeps the text the user actually saved and the first-publication facts.
  assert.equal(historical.summary, "A pinned harness and test workflow.");
  assert.equal(historical.whyUseful, "Concrete commands and failure records meet the goal.");
  assert.equal(historical.feed?.firstPublishedSeq, 1);
  assert.equal((await resourcePage(workspaceId))!.latestSeq, 2);
  // Re-assessing the same snapshot as accept without publish keeps the published card.
  const quiet = await submitAssessment(reevaluateCtx, {
    ...assessmentInput!,
    logicalKey: "same-revision-no-publish",
    snapshotId: direct.snapshotId,
    publish: false,
    summary: "Refreshed summary for the same revision",
  });
  assert.equal(quiet.firstPublished, false);
  const stillListed = (await resourcePage(workspaceId))!.items;
  assert.equal(stillListed.length, 1, "accept without a new publish does not retract the card");
  assert.equal(stillListed[0]!.resourceId, quiet.resourceId);
  assert.equal(stillListed[0]!.summary, "Refreshed summary for the same revision");
  assert.equal((await resourcePage(workspaceId))!.latestSeq, 2, "no second first-publication");
  await controlRun(boss, reevaluate.taskId, "cancel");
  assert.ok(
    (await getInspectorRun(boss, created.taskId))!.transfers.some((t) => t.kind === "publication"),
    "original publication remains on its committing Run after reevaluation",
  );

  // Continue is a new idempotent Run. Pause/resume keeps its identity and budget.
  const runKey = { idempotencyKey: randomUUID() };
  const next = await enqueueRun(boss, workspaceId, runKey);
  assert.notEqual(next.taskId, created.taskId);
  assert.equal((await enqueueRun(boss, workspaceId, runKey)).taskId, next.taskId);
  const [nextJob] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(nextJob);
  const nextCtx = {
    boss,
    taskId: next.taskId,
    job: { id: nextJob.id, retryCount: nextJob.retryCount, signal: new AbortController().signal },
  };
  await reserveAction(nextCtx, "explorer.model", {}, "model");
  await controlRun(boss, next.taskId, "pause");
  await assert.rejects(() => reserveAction(nextCtx, "late.write", {}), /paused/);
  await controlRun(boss, next.taskId, "resume");
  await assert.rejects(() => reserveAction(nextCtx, "late.write", {}), /different job/);
  const [resumedJob] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(resumedJob);
  const resumed = {
    ...nextCtx,
    job: { ...nextCtx.job, id: resumedJob.id, retryCount: resumedJob.retryCount },
  };
  assert.equal((await runContext(resumed)).usage.find((u) => u.operation === "explorer.model")!.count, 1);
  assert.ok((await runContext(resumed)).frontier.length > 0);
  const feedbackId = randomUUID();
  await giveFeedback(workspaceId, {
    userActionId: feedbackId,
    kind: "requirement",
    text: "Only open source code with real test evidence",
    expectedDecisionRevision: 1,
  });
  await giveFeedback(workspaceId, {
    userActionId: feedbackId,
    kind: "requirement",
    text: "Only open source code with real test evidence",
    expectedDecisionRevision: 1,
  });
  await assert.rejects(() => guarded(resumed, async () => "obsolete decision"), /requirements changed/);
  assert.equal(
    (await resourcePage(workspaceId))!.items.length,
    0,
    "outdated recommendations are no longer current",
  );
  assert.equal(
    (await resourcePage(workspaceId, { mode: "bookmarks" }))!.items.length,
    1,
    "user bookmark survives",
  );
  await controlRun(boss, next.taskId, "cancel");
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, next.taskId)))[0]!.state, "canceled");
  const terminal = await enqueueRun(boss, workspaceId, { idempotencyKey: randomUUID() });
  const [terminalJob] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(terminalJob);
  await reserveAction(
    {
      boss,
      taskId: terminal.taskId,
      job: { ...job, id: terminalJob.id, retryCount: terminalJob.retryCount },
    },
    "interrupted.fixture",
    {},
  );
  await pool.query("update tasks set created_at=now()-interval '1 minute' where id=$1", [terminal.taskId]);
  await boss.cancel(EXPLORATION_QUEUE, terminalJob.id);
  await reconcileRuns();
  assert.equal((await getExplorationTask(terminal.taskId))!.state, "failed");
  assert.equal((await getExplorationTask(terminal.taskId))!.actions[0]!.status, "interrupted");
  // A task created for another queue is owned by that queue; this worker must not end it.
  const [foreignQueueTask] = await db
    .insert(tasks)
    .values({
      kind: "exploration",
      workspaceId,
      queueName: "mote.test.other." + randomUUID(),
      idempotencyKey: "foreign-queue:" + randomUUID(),
      jobId: randomUUID(),
      state: "open",
    })
    .returning();
  assert.ok(foreignQueueTask);
  await pool.query("update tasks set created_at=now()-interval '1 minute' where id=$1", [
    foreignQueueTask.id,
  ]);
  await reconcileRuns();
  assert.equal(
    (await db.select().from(tasks).where(eq(tasks.id, foreignQueueTask.id)))[0]!.state,
    "open",
    "cross-queue reconciliation is refused",
  );
  await db.delete(tasks).where(eq(tasks.id, foreignQueueTask.id));
  const paged = await enqueueRun(boss, workspaceId, { idempotencyKey: randomUUID() });
  const [pagedJob] = await boss.fetch(EXPLORATION_QUEUE, { includeMetadata: true });
  assert.ok(pagedJob);
  const pagedCtx = {
    boss,
    taskId: paged.taskId,
    job: { ...job, id: pagedJob.id, retryCount: pagedJob.retryCount },
  };
  await guarded(pagedCtx, async (tx) => {
    await tx
      .update(tasks)
      .set({ budget: { read: 50, seconds: 600 } })
      .where(eq(tasks.id, paged.taskId));
  });
  for (let i = 0; i < 43; i++) {
    const direction = await upsertPlan(pagedCtx, {
      kind: "url",
      target: prefix + "/page-" + i,
      reason: "Pagination fixture with literal C++ and 两字 search",
      evidenceRefs: [{ kind: "workspace", id: workspaceId }],
    });
    assert.ok(direction && "contentId" in direction);
    const material = await readMaterial(pagedCtx, direction.contentId, direction.id, fixture);
    assert.ok("snapshotId" in material);
    await submitAssessment(pagedCtx, {
      ...assessmentInput!,
      logicalKey: "page-" + i + "-publish",
      snapshotId: material.snapshotId,
      title: "分页样本 " + i + " C++ 两字",
      publish: i < 23,
    });
  }
  const preview = await runContext(pagedCtx);
  assert.equal(preview.existingResources.length, 40);
  assert.ok(!preview.existingResources.some((r) => r.resourceId === resourceId));
  assert.ok(!preview.materials.some((m) => m.snapshotId === snapshotId));
  const old = await lookupHistory(pagedCtx, { kind: "resource", id: resourceId });
  assert.equal(old.items[0]?.id, resourceId);
  const oldMaterials = await lookupHistory(pagedCtx, { kind: "material", id: snapshotId });
  assert.equal(oldMaterials.items[0]?.id, snapshotId);
  assert.equal((await savedMaterial(pagedCtx, snapshotId)).body, body);
  const oldAssessmentId = (await getExplorationTask(created.taskId))!.actions.find(
    (a) => a.operation === "explorer.assess",
  )!.resultSummary!.assessmentId as string;
  const judgments = await lookupHistory(pagedCtx, { kind: "assessment", id: oldAssessmentId });
  assert.equal(judgments.items[0]?.id, oldAssessmentId);
  assert.ok("sameRevision" in judgments.items[0]! && judgments.items[0].sameRevision === false);
  assert.match(
    JSON.stringify((await lookupHistory(pagedCtx, { kind: "feedback", query: "Only open source" })).items),
    /Only open source/,
  );
  assert.equal(
    (await lookupHistory(pagedCtx, { kind: "lead", query: "supplier invalid date" })).items[0]?.id,
    dateLead.id,
  );
  const actionHistory = await lookupHistory(pagedCtx, { kind: "action", query: "Pagination fixture" });
  assert.match(JSON.stringify(actionHistory.items), /"operation":"explorer\.plan"/);
  await assert.rejects(() => lookupHistory(pagedCtx, { kind: "action" }));
  assert.equal((await lookupHistory(pagedCtx, { kind: "resource", query: "两字" })).items.length, 6);
  const literal = await lookupHistory(pagedCtx, { kind: "resource", query: "c++", limit: 2 });
  assert.equal(literal.items.length, 2);
  assert.equal(literal.truncated, true);
  assert.deepEqual((await lookupHistory(pagedCtx, { kind: "resource", query: "%_" })).items, []);
  assert.deepEqual((await lookupHistory(pagedCtx, { kind: "resource", query: "' OR TRUE --" })).items, []);
  await finishExploration(pagedCtx, {
    reason: "goal_satisfied",
    explanation: "Frozen pagination fixture; not real recommendation quality.",
  });
  const firstPage = (await resourcePage(workspaceId))!;
  assert.equal(firstPage.items.length, 20);
  assert.ok(firstPage.nextBefore);
  const secondPage = (await resourcePage(workspaceId, {
    upper: firstPage.upperSeq,
    before: firstPage.nextBefore,
  }))!;
  assert.equal(secondPage.items.length, 3);
  assert.equal(new Set([...firstPage.items, ...secondPage.items].map((c) => c.resourceId)).size, 23);
  assert.equal((await resourcePage(workspaceId, { query: "C++" }))!.items.length, 20);
  assert.equal((await resourcePage(workspaceId, { query: "两字" }))!.items.length, 20);
  assert.equal(
    (await resourcePage(workspaceId, { query: "%_" }))!.items.length,
    0,
    "wildcards remain literal",
  );
  // The batched activity projection must equal the single-Run projection it replaced.
  const activity = (await workspaceActivity(workspaceId))!;
  const firstRun = (await getRunView(created.taskId))!;
  assert.deepEqual(
    activity.runs.find((run) => run.id === created.taskId),
    firstRun,
    "workspace activity and Run view share one projection",
  );
  assert.ok(
    activity.runs.every((run) => run.actions.every((action) => !("evidence" in (action.inputSummary ?? {})))),
  );
  console.info(
    JSON.stringify({
      evidence: "frozen model choices + frozen acquisition + real PostgreSQL and pg-boss",
      workspaceId,
      taskId: created.taskId,
      assertions: [
        "attempt rollback",
        "early publication",
        "Inspector facts",
        "quote rejection",
        "first publish idempotence",
        "orthogonal flags",
        "continue replay",
        "pause/resume fences",
        "cumulative model usage",
        "requirements revision",
        "historical bookmarks",
        "real same-job retry fencing",
        "pg-boss heartbeat expiry (test-controlled timestamp)",
        "independent retention",
        "concurrent first publication",
        "transaction rollback",
        "immutable material versions",
        "rejection withdraws current pointer",
        "publication retains original Run",
        "partial results survive failed read and cancellation",
        "terminal queue reconciliation",
        "candidate identity and cross-topic authorization",
        "literal topic history beyond recent context, with revision status",
        "supplier titles never overwrite stored content titles",
        "withdrawal keeps the published summary and first-publication facts",
        "accept without a new publish keeps the published card",
        "cross-queue reconciliation is refused",
        "batched activity projection equals the single-Run projection",
      ],
    }),
  );
} finally {
  if (foreignWorkspaceId) await db.delete(workspaces).where(eq(workspaces.id, foreignWorkspaceId));
  if (process.env.MOTE_KEEP_TEST_WORKSPACE !== "1") {
    if (workspaceId) await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await pool.query("delete from resources where canonical_url like $1", [prefix + "%"]);
    await pool.query("delete from contents where canonical_url like $1", [prefix + "%"]);
  } else console.info(JSON.stringify({ retainedUiFixture: workspaceId, prefix }));
  await boss.deleteQueue(EXPLORATION_QUEUE);
  await boss.stop({ graceful: false });
  await pool.end();
}
