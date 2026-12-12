import { inArray } from "drizzle-orm";
import { snapshots } from "../db/schema.js";

// Read is the only writer of these kinds. Older search/plan/relation placeholders
// remain available to Inspector as history, never as evidence for a new decision.
export const readMaterialKinds = ["page_text", "structured"] as const;
export const isReadMaterial = inArray(snapshots.materialKind, readMaterialKinds);
