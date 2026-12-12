import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  planInputSchema,
  planChangeSchema,
  submitAssessmentSchema,
  type PlanInput,
  type SubmitAssessment,
} from "@mote/contracts";
import {
  actionRecords,
  assessments,
  contents,
  feedback,
  leads,
  resources,
  snapshots,
  tasks,
  workspaceResources,
  workspaces,
} from "../db/schema.js";
import { isReadMaterial } from "./read-evidence.js";
import { deepSeekSearch, SearchAccessError, type DeepSeekSearchInput } from "../search/deepseek-search.js";
import { AccessError, fingerprint, publicUrl, readPublicMaterial, type Material } from "./acquisition.js";
import { retrieveForContext } from "./memory.js";
import {
  guarded,
  reserveAction,
  settleAction,
  errorMessage,
  type RunContext,
  type Transaction,
} from "./run-state.js";

export type Acquisition = { search: typeof deepSeekSearch; read: typeof readPublicMaterial };
export const liveAcquisition: Acquisition = { search: deepSeekSearch, read: readPublicMaterial };

export async function savedMaterial(ctx: RunContext, snapshotId: string) {
  return guarded(ctx, async (tx, _task, workspace) => {
    const { snapshot, content } = await ownedSnapshot(tx, workspace.id, snapshotId);
    return {
      snapshotId,
      contentId: content.id,
      url: content.canonicalUrl,
      body: snapshot.body,
      materialKind: snapshot.materialKind,
      completeness: snapshot.completeness,
      metadata: snapshot.metadata,
    };
  });
}

async function finishLead(
  tx: Transaction,
  workspaceId: string,
  leadId: string | undefined,
  count: number,
  failed = false,
) {
  if (!leadId) return;
  await tx
    .update(leads)
    .set({
      status: failed ? "failed" : "completed",
      yield: sql`${leads.yield} + ${count}`,
      updatedAt: new Date(),
    })
    .where(and(eq(leads.id, leadId), eq(leads.workspaceId, workspaceId)));
}

async function ownedSnapshot(tx: Transaction, workspaceId: string, id: string) {
  const [row] = await tx
    .select({ snapshot: snapshots, content: contents })
    .from(snapshots)
    .innerJoin(contents, eq(contents.id, snapshots.contentId))
    .innerJoin(tasks, eq(tasks.id, snapshots.taskId))
    .where(and(eq(snapshots.id, id), eq(tasks.workspaceId, workspaceId), isReadMaterial));
  if (!row) throw new Error("Read Snapshot is not available in this workspace.");
  return row;
}

// Lightweight per-turn facts for prepareRequest: the previous full context cost eight
// table scans on every model step just to record which requirements were in force.
export async function turnSnapshot(ctx: RunContext) {
  return guarded(ctx, async (tx, task, workspace) => ({
    intentRevision: task.intentRevision,
    decisionRevision: task.decisionRevision,
    requirementIds: (
      await tx
        .select({ id: feedback.id })
        .from(feedback)
        .where(
          and(
            eq(feedback.workspaceId, workspace.id),
            eq(feedback.kind, "requirement"),
            eq(feedback.intentRevision, workspace.intentRevision),
          ),
        )
    ).map(({ id }) => id),
    usage: await tx
      .select({ operation: actionRecords.operation, count: sql<number>`count(*)::int` })
      .from(actionRecords)
      .where(eq(actionRecords.taskId, task.id))
      .groupBy(actionRecords.operation),
  }));
}

export async function runContext(ctx: RunContext) {
  const context = await guarded(ctx, async (tx, task, workspace) => ({
    workspace,
    run: {
      id: task.id,
      budget: task.budget,
      intentRevision: task.intentRevision,
      decisionRevision: task.decisionRevision,
    },
    requirements: await tx
      .select()
      .from(feedback)
      .where(
        and(
          eq(feedback.workspaceId, workspace.id),
          eq(feedback.kind, "requirement"),
          eq(feedback.intentRevision, workspace.intentRevision),
        ),
      ),
    samples: await tx
      .select()
      .from(feedback)
      .where(
        and(
          eq(feedback.workspaceId, workspace.id),
          sql`${feedback.kind} <> 'requirement'`,
          eq(feedback.intentRevision, workspace.intentRevision),
        ),
      )
      .orderBy(sql`${feedback.createdAt} desc`)
      .limit(12),
    frontier: await tx
      .select()
      .from(leads)
      .where(eq(leads.workspaceId, workspace.id))
      .orderBy(
        sql`case when ${leads.status} in ('pending', 'running') then 0 else 1 end`,
        sql`${leads.updatedAt} desc`,
      )
      .limit(100),
    existingResources: await tx
      .select({
        resourceId: resources.id,
        contentId: resources.contentId,
        snapshotId: workspaceResources.snapshotId,
        title: sql<string>`coalesce(${assessments.title}, ${resources.title})`,
        url: resources.canonicalUrl,
        summary: workspaceResources.summary,
        hidden: workspaceResources.hidden,
        intentRevision: workspaceResources.intentRevision,
        decisionRevision: workspaceResources.decisionRevision,
        verdict: assessments.verdict,
        current: sql<boolean>`(${workspaceResources.intentRevision}=${workspace.intentRevision} and ${workspaceResources.decisionRevision}=${workspace.decisionRevision} and ${assessments.verdict}='accept' and ${assessments.retain}) is true`,
      })
      .from(workspaceResources)
      .innerJoin(resources, eq(resources.id, workspaceResources.resourceId))
      .leftJoin(assessments, eq(assessments.id, workspaceResources.assessmentId))
      .where(eq(workspaceResources.workspaceId, workspace.id))
      .orderBy(sql`${workspaceResources.discoveredAt} desc`, resources.id)
      .limit(40),
    recentActions: await tx
      .select({
        id: actionRecords.id,
        operation: actionRecords.operation,
        status: actionRecords.status,
        result: sql`jsonb_build_object('accessStatus', ${actionRecords.resultSummary}->'accessStatus', 'error', ${actionRecords.error}, 'fromSnapshotId', ${actionRecords.resultSummary}->'fromSnapshotId', 'objectRefs', ${actionRecords.resultSummary}->'objectRefs', 'assessmentId', ${actionRecords.resultSummary}->'assessmentId', 'firstPublished', ${actionRecords.resultSummary}->'firstPublished')`,
      })
      .from(actionRecords)
      .where(eq(actionRecords.taskId, task.id))
      .orderBy(sql`${actionRecords.startedAt} desc`)
      .limit(15),
    materials: await tx
      .select({
        snapshotId: snapshots.id,
        contentId: snapshots.contentId,
        kind: snapshots.materialKind,
        completeness: snapshots.completeness,
        url: contents.canonicalUrl,
        title: contents.title,
      })
      .from(snapshots)
      .innerJoin(contents, eq(contents.id, snapshots.contentId))
      .innerJoin(tasks, eq(tasks.id, snapshots.taskId))
      .where(and(eq(tasks.workspaceId, workspace.id), isReadMaterial))
      .orderBy(sql`${snapshots.retrievedAt} desc`, snapshots.id)
      .limit(40),
    usage: await tx
      .select({ operation: actionRecords.operation, count: sql<number>`count(*)::int` })
      .from(actionRecords)
      .where(eq(actionRecords.taskId, task.id))
      .groupBy(actionRecords.operation),
  }));
  // Unified memory (DESIGN.md §14): this workspace's memories + the user's global
  // memories, as background. Read outside the guarded transaction (no business write,
  // no lock held) and never fatal: a memory outage must not stop exploration.
  const memory = await retrieveForContext(
    { kind: "explorer", workspaceId: context.workspace.id },
    undefined,
    8,
  ).catch(() => ({ items: [], expired: 0 }));
  return {
    ...context,
    memory: memory.items.map((item) => ({
      layer: item.layer,
      origin: item.origin,
      content: item.content,
      updatedAt: item.updatedAt,
    })),
  };
}

export async function upsertPlan(ctx: RunContext, raw: PlanInput) {
  const input = planInputSchema.parse(raw);
  return guarded(ctx, async (tx, task, workspace) => {
    for (const ref of input.evidenceRefs) {
      if (ref.kind === "workspace") {
        if (ref.id !== workspace.id) throw new Error("Wrong workspace evidence.");
      } else if (ref.kind === "snapshot") await ownedSnapshot(tx, workspace.id, ref.id);
      else {
        const [a] = await tx
          .select({ id: actionRecords.id })
          .from(actionRecords)
          .innerJoin(tasks, eq(tasks.id, actionRecords.taskId))
          .where(and(eq(actionRecords.id, ref.id), eq(tasks.workspaceId, workspace.id)));
        if (!a) throw new Error("Action evidence is not available in this workspace.");
      }
    }
    const target = input.kind === "query" ? input.target : publicUrl(input.target);
    const [existing] = await tx
      .select()
      .from(leads)
      .where(and(eq(leads.workspaceId, workspace.id), eq(leads.kind, input.kind), eq(leads.target, target)));
    if (!existing) {
      const [count] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(leads)
        .where(and(eq(leads.workspaceId, workspace.id), sql`${leads.status} in ('pending', 'running')`));
      if ((count?.n ?? 0) >= 100)
        throw new Error("Active Frontier is full; reuse or close an existing direction.");
    }
    const refs = [
      ...new Map(
        [...(existing?.evidenceRefs ?? []), ...input.evidenceRefs].map((r) => [`${r.kind}:${r.id}`, r]),
      ).values(),
    ];
    const [lead] = await tx
      .insert(leads)
      .values({ ...input, target, evidenceRefs: refs, workspaceId: workspace.id })
      .onConflictDoUpdate({
        target: [leads.workspaceId, leads.kind, leads.target],
        set: { evidenceRefs: refs, reason: input.reason, updatedAt: new Date() },
      })
      .returning();
    let contentId: string | undefined;
    if (input.kind !== "query") {
      const [content] = await tx
        .insert(contents)
        .values({ canonicalUrl: target, title: target, provider: "web" })
        .onConflictDoUpdate({ target: contents.canonicalUrl, set: { canonicalUrl: target } })
        .returning({ id: contents.id });
      if (!content) throw new Error("Proposed Content could not be saved.");
      contentId = content.id;
    }
    await tx.insert(actionRecords).values({
      taskId: task.id,
      jobId: ctx.job.id,
      retryCount: ctx.job.retryCount,
      leadId: lead!.id,
      operation: "explorer.plan",
      status: "succeeded",
      inputSummary: input,
      resultSummary: { leadId: lead!.id, target, contentId, merged: !!existing },
      endedAt: new Date(),
    });
    return contentId ? { ...lead!, contentId } : lead!;
  });
}
export async function changePlan(ctx: RunContext, raw: z.infer<typeof planChangeSchema>) {
  const input = planChangeSchema.parse(raw);
  return guarded(ctx, async (tx, task, workspace) => {
    const [lead] = await tx
      .update(leads)
      .set({ status: input.status, reason: input.reason, updatedAt: new Date() })
      .where(and(eq(leads.id, input.leadId), eq(leads.workspaceId, workspace.id)))
      .returning();
    if (!lead) throw new Error("Unknown lead.");
    await tx.insert(actionRecords).values({
      taskId: task.id,
      jobId: ctx.job.id,
      retryCount: ctx.job.retryCount,
      leadId: lead.id,
      operation: "explorer.plan",
      status: "succeeded",
      inputSummary: input,
      resultSummary: { leadId: lead.id, status: lead.status },
      endedAt: new Date(),
    });
    return lead;
  });
}
async function checkLead(ctx: RunContext, id?: string, query?: string) {
  if (!id) return;
  await guarded(ctx, async (tx, _task, workspace) => {
    const [lead] = await tx
      .select()
      .from(leads)
      .where(and(eq(leads.id, id), eq(leads.workspaceId, workspace.id)));
    if (!lead || (query !== undefined && (lead.kind !== "query" || lead.target !== query)))
      throw new Error("Search must use its persisted query Lead.");
  });
}

export async function searchMaterials(
  ctx: RunContext,
  query: string,
  leadId: string,
  acquisition = liveAcquisition,
) {
  await checkLead(ctx, leadId, query);
  const actionId = await reserveAction(
    ctx,
    "explorer.search",
    { query, count: 8, needContent: false },
    "search",
    leadId,
  );
  try {
    const results = await acquisition.search({
      query,
      count: 8,
      needContent: false,
      signal: AbortSignal.any([ctx.job.signal, AbortSignal.timeout(60000)]),
    } satisfies DeepSeekSearchInput);
    return await guarded(ctx, async (tx, task, workspace) => {
      const candidates = [];
      const skipped = [];
      for (const result of results) {
        let url;
        try {
          url = publicUrl(result.url);
        } catch {
          skipped.push({ url: result.url, reason: "not_public_https" });
          continue;
        }
        const externalPublishedAt =
          result.date && Number.isFinite(Date.parse(result.date)) ? new Date(result.date) : null;
        // A search snippet title never replaces the document's own title; missing
        // source metadata is filled once and never rewritten by later searches.
        const [content] = await tx
          .insert(contents)
          .values({
            canonicalUrl: url,
            title: result.title,
            provider: "web",
            sourceName: result.site_name,
            externalPublishedAt,
          })
          .onConflictDoUpdate({
            target: contents.canonicalUrl,
            set: {
              sourceName: sql`coalesce(${contents.sourceName}, ${result.site_name})`,
              externalPublishedAt: sql`coalesce(${contents.externalPublishedAt}, ${externalPublishedAt})`,
            },
          })
          .returning();
        if (!content) throw new Error("Candidate could not be saved.");
        candidates.push({
          contentId: content.id,
          title: result.title,
          url,
          snippet: [result.snippet, result.summary].filter(Boolean).join("\n").slice(0, 6000),
          rerankScore: result.rerank_score,
        });
      }
      await tx
        .update(actionRecords)
        .set({
          status: "succeeded",
          resultSummary: {
            provider: "deepseek-search",
            accessStatus: results.length ? "ok" : "empty",
            candidates,
            skipped,
          },
          endedAt: new Date(),
        })
        .where(eq(actionRecords.id, actionId));
      await tx
        .update(leads)
        .set({
          status: "completed",
          yield: sql`${leads.yield} + ${candidates.length}`,
          updatedAt: new Date(),
        })
        .where(and(eq(leads.id, leadId), eq(leads.workspaceId, workspace.id)));
      return { actionId, candidates, skipped, accessStatus: results.length ? "ok" : "empty" };
    });
  } catch (error) {
    await settleAction(
      ctx,
      actionId,
      { accessStatus: error instanceof SearchAccessError ? error.status : "failed" },
      errorMessage(error),
    );
    throw error;
  }
}

export async function readMaterial(
  ctx: RunContext,
  contentId: string,
  leadId?: string,
  acquisition = liveAcquisition,
) {
  await checkLead(ctx, leadId);
  const content = await guarded(ctx, async (tx, _task, workspace) => {
    const [row] = await tx
      .select({ content: contents })
      .from(contents)
      .where(
        and(
          eq(contents.id, contentId),
          sql`(
        exists (select 1 from ${leads}
          where ${leads.workspaceId} = ${workspace.id} and ${leads.kind} in ('url', 'source')
            and ${leads.target} = ${contents.canonicalUrl})
        or exists (select 1 from ${actionRecords} join ${tasks} on ${tasks.id} = ${actionRecords.taskId}
          where ${tasks.workspaceId} = ${workspace.id} and ${actionRecords.status} = 'succeeded' and (
            (${actionRecords.operation} = 'explorer.search' and ${actionRecords.resultSummary}->'candidates' @> ${JSON.stringify([{ contentId }])}::jsonb)
            or (${actionRecords.operation} = 'explorer.explore' and ${actionRecords.resultSummary}->'relations' @> ${JSON.stringify([{ contentId }])}::jsonb)
          ))
        or exists (select 1 from ${snapshots} join ${tasks} on ${tasks.id} = ${snapshots.taskId}
          where ${tasks.workspaceId} = ${workspace.id} and ${snapshots.contentId} = ${contents.id} and ${isReadMaterial})
      )`,
        ),
      )
      .limit(1);
    if (!row) throw new Error("Read requires a content identity actually discovered in this workspace.");
    return row.content;
  });
  const actionId = await reserveAction(
    ctx,
    "explorer.fetch",
    { contentId, url: content.canonicalUrl, provider: "public-https" },
    "read",
    leadId,
  );
  try {
    const material: Material = await acquisition.read(content.canonicalUrl, ctx.job.signal);
    return await guarded(ctx, async (tx, task, workspace) => {
      const hash = fingerprint(material.body, material.materialKind, material.completeness);
      // Task-local acquisition provenance; immutable material versions within each task.
      const [snapshot] = await tx
        .insert(snapshots)
        .values({
          taskId: task.id,
          contentId,
          body: material.body,
          materialKind: material.materialKind,
          completeness: material.completeness,
          metadata: material.metadata,
          fingerprint: hash + ":" + task.id,
        })
        .onConflictDoUpdate({ target: [snapshots.contentId, snapshots.fingerprint], set: { contentId } })
        .returning();
      if (!snapshot) throw new Error("Material was not saved.");
      const result = {
        accessStatus: "ok",
        contentId,
        snapshotId: snapshot.id,
        url: content.canonicalUrl,
        title: material.title ?? content.title,
        material: { kind: material.materialKind, completeness: material.completeness },
        body: snapshot.body,
        metadata: snapshot.metadata,
      };
      await tx
        .update(actionRecords)
        .set({
          status: "succeeded",
          resultSummary: {
            ...result,
            body: undefined,
            characters: snapshot.body.length,
            objectRefs: [{ kind: "content", id: contentId, snapshotId: snapshot.id }],
          },
          endedAt: new Date(),
        })
        .where(eq(actionRecords.id, actionId));
      await finishLead(tx, workspace.id, leadId, 1);
      return result;
    });
  } catch (error) {
    const status = error instanceof AccessError ? error.status : "failed";
    await settleAction(ctx, actionId, { contentId, accessStatus: status }, errorMessage(error));
    await guarded(ctx, async (tx, _task, workspace) => finishLead(tx, workspace.id, leadId, 0, true));
    return {
      accessStatus: status,
      contentId,
      error: errorMessage(error),
      instruction:
        "Do not claim full text. Keep uncertainty, try another accessible material or defer this lead.",
    };
  }
}

export async function exploreRelations(ctx: RunContext, snapshotId: string, leadId?: string) {
  await checkLead(ctx, leadId);
  const actionId = await reserveAction(ctx, "explorer.explore", { snapshotId }, "explore", leadId);
  try {
    return await guarded(ctx, async (tx, _task, workspace) => {
      const { snapshot } = await ownedSnapshot(tx, workspace.id, snapshotId);
      const relations = z
        .array(z.object({ url: z.string(), label: z.string(), relation: z.string() }))
        .parse(snapshot.metadata?.relations ?? []);
      const found = [];
      for (const relation of relations) {
        const url = publicUrl(relation.url);
        const [content] = await tx
          .insert(contents)
          .values({ canonicalUrl: url, title: relation.label || new URL(url).hostname, provider: "web" })
          .onConflictDoUpdate({ target: contents.canonicalUrl, set: { canonicalUrl: url } })
          .returning();
        if (!content) throw new Error("Related Content could not be saved.");
        found.push({
          ...relation,
          url,
          contentId: content.id,
          fromSnapshotId: snapshotId,
          verified: "link_present_only",
        });
      }
      await tx
        .update(actionRecords)
        .set({
          status: "succeeded",
          resultSummary: { fromSnapshotId: snapshotId, relations: found },
          endedAt: new Date(),
        })
        .where(eq(actionRecords.id, actionId));
      await finishLead(tx, workspace.id, leadId, found.length);
      return { actionId, relations: found };
    });
  } catch (error) {
    await settleAction(ctx, actionId, { accessStatus: "failed" }, errorMessage(error));
    throw error;
  }
}

export async function submitAssessment(ctx: RunContext, raw: SubmitAssessment) {
  const input = submitAssessmentSchema.parse(raw);
  return guarded(ctx, async (tx, task, workspace) => {
    const [existing] = await tx
      .select()
      .from(assessments)
      .where(and(eq(assessments.taskId, task.id), eq(assessments.logicalKey, input.logicalKey)));
    if (existing) {
      if (
        existing.snapshotId !== input.snapshotId ||
        existing.evidence !== input.evidence ||
        existing.verdict !== input.verdict ||
        existing.summary !== input.summary ||
        existing.whyUseful !== input.whyUseful ||
        existing.title !== input.title ||
        existing.kind !== input.kind ||
        existing.novelty !== input.novelty ||
        existing.limitations !== input.limitations ||
        existing.retain !== input.retain ||
        existing.publish !== input.publish
      )
        throw new Error("Idempotency key was already used for a different decision.");
      // Report the committed publication fact as well; a replay did not publish again,
      // but the caller must not conclude that nothing was ever published.
      const [relation] = existing.resourceId
        ? await tx
            .select({ seq: workspaceResources.firstPublishedSeq })
            .from(workspaceResources)
            .where(
              and(
                eq(workspaceResources.workspaceId, workspace.id),
                eq(workspaceResources.resourceId, existing.resourceId),
              ),
            )
        : [];
      return {
        assessmentId: existing.id,
        resourceId: existing.resourceId,
        firstPublished: false,
        firstPublishedSeq: relation?.seq ?? null,
        replayed: true,
      };
    }
    const { snapshot, content } = await ownedSnapshot(tx, workspace.id, input.snapshotId);
    const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
    if (!normalize(input.evidence) || !normalize(snapshot.body).includes(normalize(input.evidence)))
      throw new Error("Evidence must be a nonempty exact quote from the saved Snapshot.");
    if (input.retain && snapshot.body.length < 120)
      throw new Error("Insufficient material cannot become a confirmed Resource.");
    let resourceId: string | null = null;
    const [knownResource] = await tx
      .select()
      .from(resources)
      .where(eq(resources.canonicalUrl, content.canonicalUrl));
    const [knownRelation] = knownResource
      ? await tx
          .select()
          .from(workspaceResources)
          .where(
            and(
              eq(workspaceResources.workspaceId, workspace.id),
              eq(workspaceResources.resourceId, knownResource.id),
            ),
          )
      : [];
    if (knownRelation) resourceId = knownRelation.resourceId;
    if (input.retain) {
      const [resource] = await tx
        .insert(resources)
        .values({
          contentId: content.id,
          canonicalUrl: content.canonicalUrl,
          kind: input.kind,
          title: input.title,
          sourceName: content.sourceName,
        })
        .onConflictDoUpdate({ target: resources.canonicalUrl, set: { contentId: content.id } })
        .returning();
      resourceId = resource!.id;
    }
    const [assessment] = await tx
      .insert(assessments)
      .values({
        ...input,
        resourceId,
        workspaceId: workspace.id,
        taskId: task.id,
        intentRevision: workspace.intentRevision,
        decisionRevision: workspace.decisionRevision,
      })
      .returning();
    let firstPublished = false;
    let seq: number | null = null;
    if (resourceId && (input.retain || knownRelation)) {
      const [current] = await tx
        .select()
        .from(workspaceResources)
        .where(
          and(
            eq(workspaceResources.workspaceId, workspace.id),
            eq(workspaceResources.resourceId, resourceId),
          ),
        );
      firstPublished = input.publish && !current?.firstPublishedSeq;
      seq = current?.firstPublishedSeq ?? (firstPublished ? workspace.publicationCount + 1 : null);
      // A later rejection or doubt withdraws the current recommendation, but must not
      // erase what the user was shown or overwrite their saved card text and flags.
      const withdraw = !!knownRelation && input.verdict !== "accept";
      if (withdraw) {
        await tx
          .update(workspaceResources)
          .set({
            taskId: task.id,
            assessmentId: assessment!.id,
            intentRevision: workspace.intentRevision,
            decisionRevision: workspace.decisionRevision,
          })
          .where(
            and(
              eq(workspaceResources.workspaceId, workspace.id),
              eq(workspaceResources.resourceId, resourceId),
            ),
          );
      } else {
        await tx
          .insert(workspaceResources)
          .values({
            workspaceId: workspace.id,
            resourceId,
            taskId: task.id,
            snapshotId: snapshot.id,
            assessmentId: assessment!.id,
            intentRevision: workspace.intentRevision,
            decisionRevision: workspace.decisionRevision,
            summary: input.summary,
            whyUseful: input.whyUseful,
            firstPublishedSeq: seq,
            firstPublishedAt: current?.firstPublishedAt ?? (firstPublished ? new Date() : null),
          })
          .onConflictDoUpdate({
            target: [workspaceResources.workspaceId, workspaceResources.resourceId],
            set: {
              taskId: task.id,
              snapshotId: snapshot.id,
              assessmentId: assessment!.id,
              intentRevision: workspace.intentRevision,
              decisionRevision: workspace.decisionRevision,
              summary: input.summary,
              whyUseful: input.whyUseful,
              firstPublishedSeq: seq,
              firstPublishedAt: current?.firstPublishedAt ?? (firstPublished ? new Date() : null),
            },
          });
      }
      if (firstPublished)
        await tx.update(workspaces).set({ publicationCount: seq! }).where(eq(workspaces.id, workspace.id));
    }
    const result = {
      assessmentId: assessment!.id,
      resourceId,
      firstPublished,
      firstPublishedSeq: seq,
      replayed: false,
    };
    await tx.insert(actionRecords).values({
      taskId: task.id,
      jobId: ctx.job.id,
      retryCount: ctx.job.retryCount,
      operation: "explorer.assess",
      status: "succeeded",
      inputSummary: input,
      resultSummary: {
        ...result,
        objectRefs: resourceId
          ? [{ kind: "resource", id: resourceId, snapshotId: snapshot.id }]
          : [{ kind: "content", id: content.id, snapshotId: snapshot.id }],
      },
      endedAt: new Date(),
    });
    return result;
  });
}
