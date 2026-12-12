// Mote library read surface for GalaGame.
//
// GalaGame treats Mote's library (resources → snapshots) as a possible corpus
// source. The contract is strictly one-directional: this file is the ONLY place
// where the learning module touches Mote tables, and it only ever reads. GalaGame
// materializes what it receives into its own rebuildable index (gala_*); deleting
// a learning project or its learning records never affects Mote data, and a
// workspace's own bookmark/hidden/assessment state stays a Mote concern.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { resources, snapshots, workspaces, workspaceResources } from "../db/schema.js";
import { readMaterialKinds } from "./read-evidence.js";
import { NotFoundError } from "./workspaces.js";

/** One read snapshot of one library resource, ready to become learning material. */
export type WorkspaceMaterial = {
  resourceId: string;
  canonicalUrl: string;
  title: string;
  kind: string;
  materialKind: string;
  snapshotId: string;
  fingerprint: string | null;
  body: string;
  discoveredAt: Date;
};

/** The workspace does not exist at all. */
export class WorkspaceNotFoundError extends NotFoundError {}

/** The workspace exists but its library has no readable material yet. */
export class WorkspaceHasNoMaterialsError extends Error {}

/**
 * The read snapshot this workspace actually received, one per resource, newest
 * discovery first. `workspace_resources.snapshot_id` is the authority — a resource
 * shared across workspaces may have a newer snapshot elsewhere, but each
 * workspace's learning corpus must stay exactly what that workspace was shown.
 * Only genuine read materials (`page_text`/`structured`) qualify; historical
 * search/plan candidate snapshots are never exposed as learning material,
 * mirroring the Explorer read boundary. Hidden/bookmarked flags stay Mote-side:
 * hiding is a reading-flow state, not an existence flag.
 */
export async function readWorkspaceMaterials(workspaceId: string): Promise<WorkspaceMaterial[]> {
  const [workspace] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!workspace) throw new WorkspaceNotFoundError(workspaceId);

  const rows = await db
    .selectDistinctOn([workspaceResources.resourceId], {
      resourceId: workspaceResources.resourceId,
      canonicalUrl: resources.canonicalUrl,
      title: resources.title,
      kind: resources.kind,
      materialKind: snapshots.materialKind,
      snapshotId: snapshots.id,
      fingerprint: snapshots.fingerprint,
      body: snapshots.body,
      discoveredAt: workspaceResources.discoveredAt,
    })
    .from(workspaceResources)
    .innerJoin(snapshots, eq(snapshots.id, workspaceResources.snapshotId))
    .innerJoin(resources, eq(resources.id, workspaceResources.resourceId))
    .where(
      and(
        eq(workspaceResources.workspaceId, workspaceId),
        inArray(snapshots.materialKind, [...readMaterialKinds]),
      ),
    )
    .orderBy(workspaceResources.resourceId, desc(workspaceResources.discoveredAt));

  return rows.map((row) => ({ ...row, resourceId: row.resourceId as string }));
}

/** Material count per workspace, for cheap UI hints and verify-script gating. */
export async function countWorkspaceMaterials(workspaceId: string): Promise<number> {
  const scoped = await db.execute<{ count: string }>(sql`
    select count(*)::text as count from workspace_resources wr
    join snapshots s on s.id = wr.snapshot_id
    where wr.workspace_id = ${workspaceId} and s.material_kind in ('page_text', 'structured')
  `);
  return Number(scoped.rows[0]?.count ?? 0);
}

/**
 * The human workspace title, for evidence/citation display ("来源主题"). Derived
 * exactly like the Mote workbench does (`informationGoalText || needText`) so both
 * products show the same name for the same theme. Read-only like everything in
 * this file; null when the workspace has since been deleted — display degrades,
 * nothing rebinds.
 */
export async function workspaceTitle(workspaceId: string): Promise<string | null> {
  const [row] = await db
    .select({ informationGoalText: workspaces.informationGoalText, needText: workspaces.needText })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!row) return null;
  return row.informationGoalText || row.needText || null;
}
