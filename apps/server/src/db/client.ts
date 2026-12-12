import "../config.js";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required. Copy .env.example to .env.");
export const pool = new pg.Pool({ connectionString, max: 10, application_name: "mote" });
export const db = drizzle(pool, { schema });
