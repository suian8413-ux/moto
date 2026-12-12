import { and, desc, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { workspaces } from "../db/schema.js";
import {
  workspaceInputSchema,
  workspaceUpdateSchema,
  type WorkspaceInput,
  type WorkspaceUpdate,
} from "@mote/contracts";

export class RevisionConflictError extends Error {}
export class NotFoundError extends Error {}

export async function createWorkspace(raw: WorkspaceInput) {
  const input = workspaceInputSchema.parse(raw);
  const [row] = await db
    .insert(workspaces)
    .values({
      needText: input.needText ?? null,
      informationGoalText: input.informationGoalText ?? null,
    })
    .returning();
  if (!row) throw new Error("Workspace insert returned no row.");
  return row;
}

export async function listWorkspaces() {
  return db.select().from(workspaces).orderBy(desc(workspaces.updatedAt));
}

export async function getWorkspace(id: string) {
  const [row] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
  return row ?? null;
}

export async function updateWorkspace(id: string, raw: WorkspaceUpdate) {
  const input = workspaceUpdateSchema.parse(raw);
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(workspaces).where(eq(workspaces.id, id)).for("update").limit(1);
    if (!current) return null;
    if (current.intentRevision !== input.expectedIntentRevision)
      throw new RevisionConflictError("Workspace was updated by another request.");
    const [updated] = await tx
      .update(workspaces)
      .set({
        needText: input.needText ?? current.needText,
        informationGoalText: input.informationGoalText ?? current.informationGoalText,
        intentRevision: current.intentRevision + 1,
        updatedAt: new Date(),
      })
      .where(and(eq(workspaces.id, id), eq(workspaces.intentRevision, input.expectedIntentRevision)))
      .returning();
    if (!updated) throw new RevisionConflictError("Workspace revision changed during update.");
    return updated;
  });
}
