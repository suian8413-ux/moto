/** Typed row access for the few queries drizzle's builder cannot express. */
import type { SQL } from "drizzle-orm";
import { db } from "../../db/client.js";

export async function rawRows<T>(query: SQL): Promise<T[]> {
  const result = (await db.execute(query)) as unknown as { rows?: T[] };
  return Array.isArray(result?.rows) ? result.rows : [];
}
