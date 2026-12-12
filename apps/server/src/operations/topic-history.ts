import { and, desc, eq, sql, type SQLWrapper } from "drizzle-orm";
import { historyLookupSchema } from "@mote/contracts";
import type { z } from "zod";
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
} from "../db/schema.js";
import { isReadMaterial } from "./read-evidence.js";
import { guarded, type RunContext } from "./run-state.js";

// Literal substring semantics on the topic's stored facts, including C++, short Chinese
// terms and SQL wildcard characters. Keep this independent of recent context limits.
export async function lookupHistory(ctx: RunContext, raw: z.infer<typeof historyLookupSchema>) {
  const input = historyLookupSchema.parse(raw);
  const limit = input.limit ?? 6;
  const textMatches = (...fields: SQLWrapper[]) =>
    input.query
      ? sql`strpos(lower(concat_ws(' ', ${sql.join(fields, sql`, `)})), lower(${input.query}::text)) > 0`
      : undefined;
  const idMatches = (field: SQLWrapper) => (input.id ? sql`${field} = ${input.id}` : undefined);
  return guarded(ctx, async (tx, task, workspace) => {
    const result = async <T extends { id: string }>(rows: T[]) => {
      const output = {
        kind: input.kind,
        query: input.query ?? null,
        id: input.id ?? null,
        revisions: { intent: workspace.intentRevision, decision: workspace.decisionRevision },
        truncated: rows.length > limit,
        items: rows.slice(0, limit),
      };
      await tx.insert(actionRecords).values({
        taskId: task.id,
        jobId: ctx.job.id,
        retryCount: ctx.job.retryCount,
        operation: "explorer.lookup_history",
        status: "succeeded",
        inputSummary: { ...input, limit },
        resultSummary: {
          kind: output.kind,
          revisions: output.revisions,
          truncated: output.truncated,
          matchedIds: output.items.map(({ id }) => id),
        },
        endedAt: new Date(),
      });
      return output;
    };
    switch (input.kind) {
      case "resource": {
        const title = sql<string>`coalesce(${assessments.title}, ${resources.title})`;
        const kind = sql<string>`coalesce(${assessments.kind}, ${resources.kind})`;
        return result(
          await tx
            .select({
              id: resources.id,
              contentId: snapshots.contentId,
              snapshotId: workspaceResources.snapshotId,
              assessmentId: workspaceResources.assessmentId,
              title,
              kind,
              url: resources.canonicalUrl,
              summary: sql<string>`left(${workspaceResources.summary}, 500)`,
              verdict: assessments.verdict,
              intentRevision: workspaceResources.intentRevision,
              decisionRevision: workspaceResources.decisionRevision,
              hidden: workspaceResources.hidden,
              current: sql<boolean>`(${workspaceResources.intentRevision} = ${workspace.intentRevision}
              and ${workspaceResources.decisionRevision} = ${workspace.decisionRevision}
              and ${assessments.verdict} = 'accept' and ${assessments.retain}) is true`,
            })
            .from(workspaceResources)
            .innerJoin(resources, eq(resources.id, workspaceResources.resourceId))
            .innerJoin(snapshots, eq(snapshots.id, workspaceResources.snapshotId))
            .leftJoin(assessments, eq(assessments.id, workspaceResources.assessmentId))
            .where(
              and(
                eq(workspaceResources.workspaceId, workspace.id),
                isReadMaterial,
                idMatches(resources.id),
                textMatches(title, kind, resources.canonicalUrl, workspaceResources.summary),
              ),
            )
            .orderBy(desc(workspaceResources.discoveredAt), resources.id)
            .limit(limit + 1),
        );
      }
      case "assessment": {
        const sameRevision = sql<boolean>`(${assessments.intentRevision} = ${workspace.intentRevision}
          and ${assessments.decisionRevision} = ${workspace.decisionRevision}) is true`;
        return result(
          await tx
            .select({
              id: assessments.id,
              resourceId: assessments.resourceId,
              snapshotId: assessments.snapshotId,
              title: assessments.title,
              verdict: assessments.verdict,
              summary: sql<string | null>`left(${assessments.summary}, 500)`,
              evidence: sql<string>`left(${assessments.evidence}, 350)`,
              whyUseful: sql<string | null>`left(${assessments.whyUseful}, 350)`,
              intentRevision: assessments.intentRevision,
              decisionRevision: assessments.decisionRevision,
              sameRevision,
              currentResourceAssessment: sql<boolean>`(${sameRevision} and ${workspaceResources.assessmentId} = ${assessments.id}) is true`,
            })
            .from(assessments)
            .innerJoin(snapshots, eq(snapshots.id, assessments.snapshotId))
            .innerJoin(contents, eq(contents.id, snapshots.contentId))
            .leftJoin(
              workspaceResources,
              and(
                eq(workspaceResources.workspaceId, workspace.id),
                eq(workspaceResources.resourceId, assessments.resourceId),
              ),
            )
            .where(
              and(
                eq(assessments.workspaceId, workspace.id),
                isReadMaterial,
                idMatches(assessments.id),
                textMatches(
                  assessments.title,
                  contents.canonicalUrl,
                  assessments.kind,
                  assessments.verdict,
                  assessments.summary,
                  assessments.whyUseful,
                  assessments.evidence,
                ),
              ),
            )
            .orderBy(desc(assessments.createdAt), assessments.id)
            .limit(limit + 1),
        );
      }
      case "material":
        return result(
          await tx
            .select({
              id: snapshots.id,
              contentId: contents.id,
              title: contents.title,
              url: contents.canonicalUrl,
              materialKind: snapshots.materialKind,
              completeness: snapshots.completeness,
              retrievedAt: snapshots.retrievedAt,
            })
            .from(snapshots)
            .innerJoin(contents, eq(contents.id, snapshots.contentId))
            .innerJoin(tasks, eq(tasks.id, snapshots.taskId))
            .where(
              and(
                eq(tasks.workspaceId, workspace.id),
                isReadMaterial,
                idMatches(snapshots.id),
                textMatches(contents.title, contents.canonicalUrl, snapshots.body),
              ),
            )
            .orderBy(desc(snapshots.retrievedAt), snapshots.id)
            .limit(limit + 1),
        );
      case "lead":
        return result(
          await tx
            .select({
              id: leads.id,
              kind: leads.kind,
              target: leads.target,
              contentId: contents.id,
              reason: leads.reason,
              status: leads.status,
              evidenceRefs: sql<
                typeof leads.$inferSelect.evidenceRefs
              >`(select coalesce(jsonb_agg(ref), '[]'::jsonb)
              from (select ref from jsonb_array_elements(${leads.evidenceRefs}) as ref limit 12) as refs)`,
              updatedAt: leads.updatedAt,
            })
            .from(leads)
            .leftJoin(
              contents,
              and(eq(contents.canonicalUrl, leads.target), sql`${leads.kind} in ('url', 'source')`),
            )
            .where(
              and(
                eq(leads.workspaceId, workspace.id),
                idMatches(leads.id),
                textMatches(leads.target, leads.reason),
              ),
            )
            .orderBy(desc(leads.updatedAt), leads.id)
            .limit(limit + 1),
        );
      case "action": {
        // Action payloads evolve with tools. Search their stored JSON as literal text so
        // history lookup does not silently miss fields added by a newer operation.
        const input = sql<string>`${actionRecords.inputSummary}::text`;
        const output = sql<string>`concat_ws(' ', ${actionRecords.resultSummary}::text, ${actionRecords.error})`;
        return result(
          await tx
            .select({
              id: actionRecords.id,
              operation: actionRecords.operation,
              status: actionRecords.status,
              leadId: actionRecords.leadId,
              input: sql<string>`jsonb_build_object(
                'query', ${actionRecords.inputSummary}->'query',
                'url', ${actionRecords.inputSummary}->'url',
                'reason', ${actionRecords.inputSummary}->'reason')`,
              accessStatus: sql<string | null>`${actionRecords.resultSummary}->>'accessStatus'`,
              error: sql<
                string | null
              >`left(coalesce(${actionRecords.error}, ${actionRecords.resultSummary}->>'error'), 350)`,
              startedAt: actionRecords.startedAt,
            })
            .from(actionRecords)
            .where(
              and(
                eq(actionRecords.taskId, task.id),
                idMatches(actionRecords.id),
                textMatches(actionRecords.operation, actionRecords.status, input, output),
              ),
            )
            .orderBy(desc(actionRecords.startedAt), actionRecords.id)
            .limit(limit + 1),
        );
      }
      case "feedback":
        return result(
          await tx
            .select({
              id: feedback.id,
              resourceId: feedback.resourceId,
              kind: feedback.kind,
              excerpt: sql<string>`left(${feedback.text}, 500)`,
              excerptTruncated: sql<boolean>`length(${feedback.text}) > 500`,
              intentRevision: feedback.intentRevision,
              decisionRevision: feedback.decisionRevision,
              sameIntent: sql<boolean>`(${feedback.intentRevision} = ${workspace.intentRevision}) is true`,
              createdAt: feedback.createdAt,
            })
            .from(feedback)
            .where(
              and(eq(feedback.workspaceId, workspace.id), idMatches(feedback.id), textMatches(feedback.text)),
            )
            .orderBy(desc(feedback.createdAt), feedback.id)
            .limit(limit + 1),
        );
    }
  });
}
