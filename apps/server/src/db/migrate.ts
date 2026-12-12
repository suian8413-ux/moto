import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, pool } from "./client.js";
try {
  const migrationsFolder = fileURLToPath(new URL("../../drizzle/", import.meta.url));
  await migrate(db, { migrationsFolder });
  console.info("Drizzle migrations applied.");
} finally {
  await pool.end();
}
