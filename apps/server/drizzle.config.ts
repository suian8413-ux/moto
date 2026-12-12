import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { defineConfig } from "drizzle-kit";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set to generate or apply migrations.");
export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL },
  strict: true,
  verbose: true,
});
