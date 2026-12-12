import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
if (!existsSync(".env")) {
  const password = randomBytes(32).toString("base64url");
  const token = randomBytes(32).toString("base64url");
  writeFileSync(
    ".env",
    [
      "POSTGRES_DB=mote",
      "POSTGRES_USER=mote",
      `POSTGRES_PASSWORD=${password}`,
      "POSTGRES_PORT=5432",
      `DATABASE_URL=postgres://mote:${password}@127.0.0.1:5432/mote`,
      "HOST=127.0.0.1",
      "PORT=8787",
      "MOTE_DEV_MODE=true",
      `MOTE_DEV_TOKEN=${token}`,
      "# Optional: gate the product API with its own token; required when HOST is not loopback.",
      "# MOTE_API_TOKEN=",
      "# Optional: authenticated GitHub API requests raise the public rate limit.",
      "# GITHUB_TOKEN=",
      "MOTE_LLM_BASE_URL=https://api.openai-next.com/v1",
      "MOTE_LLM_MODEL=deepseek-v4-1-flash-261017",
      "MOTE_LLM_API_KEY=",
      "DEEPSEEK_SEARCH_API_URL=https://api.deepseek.com/v1/tools/search",
      "# Optional fallback used only when a direct read is blocked or unsupported.",
      "DEEPSEEK_FETCH_API_URL=https://api.deepseek.com/v1/tools/fetch",
      "DEEPSEEK_SEARCH_API_KEY=",
      "",
    ].join("\n"),
    { flag: "wx", mode: 0o600 },
  );
  console.info("Created .env with unique local-only credentials.");
} else console.info("Keeping the existing .env.");

function run(command, args) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && command === "pnpm",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status}).`);
}
run("docker", ["info", "--format", "{{.ServerVersion}}"]);
run("pnpm", ["install", "--frozen-lockfile"]);
run("docker", ["compose", "up", "-d", "--wait", "db"]);
run("pnpm", ["--filter", "@mote/contracts", "build"]);
run("pnpm", ["db:migrate"]);
run("pnpm", ["--filter", "@mote/server", "boss:migrate"]);
console.info("Setup complete. Start the local services with pnpm dev.");
