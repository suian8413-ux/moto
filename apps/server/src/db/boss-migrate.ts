import "../config.js";
import { PgBoss } from "pg-boss";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");
const boss = new PgBoss({ connectionString, schema: "pgboss", migrate: true });
boss.on("error", (error: Error) => console.error("pg-boss migration error:", error.message));
try {
  await boss.start();
  console.info("pg-boss migrations applied.");
} finally {
  await boss.stop({ graceful: false, timeout: 5_000 });
}
