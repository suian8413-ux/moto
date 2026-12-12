import "./config.js";
import { serve } from "@hono/node-server";
import { PgBoss } from "pg-boss";
import { pool } from "./db/client.js";
import { createApp } from "./app.js";
import { EXPLORATION_QUEUE } from "./operations/exploration.js";
import { ttsProviderFromEnv } from "./voice/tts.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? "8787");
const apiToken = process.env.MOTE_API_TOKEN;
if (host !== "127.0.0.1" && host !== "localhost") {
  // Beyond loopback the product API must not rely on the development default.
  if (!apiToken) throw new Error("MOTE_API_TOKEN is required when the API listens on a non-loopback host.");
}

const boss = new PgBoss({ connectionString, schema: "pgboss", migrate: false });
boss.on("error", (error: Error) => console.error("pg-boss:", error.message));
await boss.start();
await boss.createQueue(EXPLORATION_QUEUE);

const app = createApp({
  boss,
  devMode: process.env.MOTE_DEV_MODE === "true",
  devToken: process.env.MOTE_DEV_TOKEN,
  apiToken,
  // The GPT-SoVITS process is external inference; without a configured reference voice
  // /api/tts answers 503 and every text path keeps working.
  tts: ttsProviderFromEnv(),
});
const server = serve({ fetch: app.fetch, hostname: host, port }, (info) =>
  console.info(`Mote API listening on http://${info.address}:${info.port}`),
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.close();
  await boss.stop({ timeout: 10_000 });
  await pool.end();
}
process.once("SIGINT", () => void close());
process.once("SIGTERM", () => void close());
