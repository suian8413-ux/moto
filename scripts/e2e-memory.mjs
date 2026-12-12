// Browser acceptance for the unified memory (DESIGN.md §14): the /?view=memory
// management page and the /?view=learn progress marks, driven through the real UI,
// real API and real PostgreSQL. Isolation: its own ports (8797/5197), a MEMTEST-E2E
// content marker on every memory row, a fixture-corpus learning project, and a
// finally block that removes everything it created. No Playwright browser download —
// uses the Chrome/Edge already installed on this machine, like scripts/e2e.mjs.
//
// Run: node scripts/e2e-memory.mjs
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../", import.meta.url));
const tsx = `${root}apps/server/node_modules/tsx/dist/cli.mjs`;
const vite = (app) => `${root}apps/${app}/node_modules/vite/bin/vite.js`;
const apiPort = 8797;
const webPort = 5197;
const apiUrl = `http://127.0.0.1:${apiPort}`;
const webUrl = `http://127.0.0.1:${webPort}`;
const MARK = "MEMTEST-E2E";
const fixtureCorpus = `${root}apps/server/src/operations/galagame/__fixtures__/mini-ts`;
const env = {
  ...process.env,
  MOTE_EXPLORATION_QUEUE: "mote.e2e-memory." + randomUUID().replaceAll("-", ""),
  MOTE_API_TOKEN: "",
  MOTE_API_PROXY_TARGET: apiUrl,
  PORT: String(apiPort),
  HOST: "127.0.0.1",
};
const servers = [];
const report = [];
const api = async (path, options = {}) => {
  const response = await fetch(`${apiUrl}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
};
const createdMemoryIds = [];
let galaProjectId = null;
let workspaceId = null;

function pass(name, detail = "") {
  report.push(name);
  console.info(`✔ ${name}${detail ? ` — ${detail}` : ""}`);
}

function start(label, script, cwd, args = []) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  child.on("exit", (code) => {
    if (code && code !== 0 && !child.stopping) console.error(`${label} exited with ${code}`);
  });
  servers.push({ label, child, log });
  return child;
}

async function waitForHttp(url, label, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return;
    } catch {
      /* not ready yet */
    }
    await delay(300);
  }
  const logs = servers.map(({ label: name, log }) => `${name}:\n${log.join("").slice(-2000)}`).join("\n");
  throw new Error(`${label} did not become ready at ${url}\n${logs}`);
}

function browserExecutable() {
  const candidates = [
    process.env.MOTE_CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate));
}

function stopServers() {
  for (const server of servers) {
    server.child.stopping = true;
    server.child.kill();
  }
}

function runSeed(args) {
  const result = spawnSync(process.execPath, [tsx, `${root}apps/server/src/e2e-memory-seed.ts`, ...args], {
    cwd: `${root}apps/server`,
    env,
    encoding: "utf8",
  });
  if (result.status !== 0)
    throw new Error(`e2e-memory-seed ${args[0]} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

async function seedAiMemory(content) {
  const stdout = runSeed(["seed-ai", content]);
  const line = stdout.split("\n").find((row) => row.startsWith("E2E_AI_SEED "));
  if (!line) throw new Error(`AI seed did not report its id:\n${stdout}`);
  return line.slice("E2E_AI_SEED ".length).trim();
}

let browser;
let page = null;
try {
  start("api", tsx, `${root}apps/server`, ["src/index.ts"]);
  start("web", vite("web"), `${root}apps/web`, [
    "--host",
    "127.0.0.1",
    "--port",
    String(webPort),
    "--strictPort",
  ]);
  await waitForHttp(`${apiUrl}/api/health`, "API");
  await waitForHttp(webUrl, "web");

  // Seed: one real workspace (share target) and one fixture-corpus learning project.
  const wsReply = await api("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ idempotencyKey: `e2e-memory-${randomUUID()}`, needText: `${MARK} 共享目标主题` }),
  });
  assert.equal(wsReply.status, 201, `workspace seed failed: ${JSON.stringify(wsReply.body)}`);
  workspaceId = wsReply.body.workspace.id;
  const galaReply = await api("/api/galagame/projects", {
    method: "POST",
    body: JSON.stringify({ source: "directory", rootPath: fixtureCorpus, name: `${MARK} 学习项目` }),
  });
  assert.equal(galaReply.status, 201, `gala import failed: ${JSON.stringify(galaReply.body)}`);
  galaProjectId = galaReply.body.project.id;
  const outline = await api(`/api/galagame/projects/${galaProjectId}/outline`);
  assert.ok(outline.body.units.length >= 2, "fixture corpus must produce units");
  console.info(`seed: workspace ${workspaceId}, gala ${galaProjectId}, units ${outline.body.units.length}`);

  const executablePath = browserExecutable();
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "msedge" });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", (error) => consoleErrors.push(String(error)));

  // ── Memory management page ────────────────────────────────────────────────────
  await page.goto(`${webUrl}/?view=memory`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".mem-stats", { timeout: 15_000 });
  const statsText = await page.locator(".mem-stats").innerText();
  for (const layer of ["全局", "主题", "学习", "会话"])
    assert.ok(statsText.includes(layer), `stats must list the ${layer} layer`);
  pass("memory page loads with per-layer stats");

  async function createMemory(layer, kind, content, scopeId = "") {
    await page.locator(".mem-form-row select").first().selectOption(layer);
    await page.locator(".mem-form-row select").nth(1).selectOption(kind);
    if (layer === "workspace") {
      await page.locator(".mem-form select").nth(2).selectOption(scopeId);
    }
    await page.locator(".mem-form textarea").fill(content);
    await page.locator(".mem-form button[type=submit]").click();
  }

  // 1. Create a global memory; the list must show it with the user badge.
  await createMemory("global", "note", `${MARK} 全局偏好：先结论后细节`);
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".mem-item .mem-content")].some((el) => el.textContent?.includes(text)),
    "全局偏好：先结论后细节",
  );
  const globalItem = page.locator(".mem-item", { hasText: "全局偏好：先结论后细节" });
  assert.match(await globalItem.locator(".mem-badge").first().innerText(), /全局/);
  assert.match(await globalItem.locator(".mem-origin-user").innerText(), /用户/);
  pass("create global memory with user provenance badge");

  // 2. Edit in place: the same row keeps its content updated.
  await globalItem.getByRole("button", { name: "编辑" }).click();
  await page.locator(".mem-edit textarea").fill(`${MARK} 全局偏好：先结论后细节，再给证据`);
  await page.locator(".mem-edit").getByRole("button", { name: "保存" }).click();
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".mem-item .mem-content")].some((el) => el.textContent?.includes(text)),
    "再给证据",
  );
  pass("edit updates the row content in place");

  // 3. Archive → disappears from the active list; restore brings it back.
  await page.locator(".mem-item", { hasText: "再给证据" }).getByRole("button", { name: "归档" }).click();
  await page.waitForFunction(
    () =>
      ![...document.querySelectorAll(".mem-item .mem-content")].some((el) =>
        el.textContent?.includes("再给证据"),
      ),
  );
  await page.locator(".mem-filters select").selectOption("archived");
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".mem-item .mem-content")].some((el) =>
      el.textContent?.includes("再给证据"),
    ),
  );
  await page.locator(".mem-item", { hasText: "再给证据" }).getByRole("button", { name: "恢复" }).click();
  await page.locator(".mem-filters select").selectOption("active");
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".mem-item .mem-content")].some((el) =>
      el.textContent?.includes("再给证据"),
    ),
  );
  pass("archive hides from active list, restore brings it back");

  // 4. Delete removes the row entirely.
  const deleteTarget = `${MARK} 待删除的临时记忆`;
  await createMemory("global", "note", deleteTarget);
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".mem-item .mem-content")].some((el) => el.textContent?.includes(text)),
    deleteTarget,
  );
  await page.locator(".mem-item", { hasText: deleteTarget }).getByRole("button", { name: "删除" }).click();
  await page.waitForFunction(
    (text) =>
      ![...document.querySelectorAll(".mem-item .mem-content")].some((el) => el.textContent?.includes(text)),
    deleteTarget,
  );
  pass("delete removes the row from the list");

  // 5. Workspace-scoped memory + explicit share to global: the shared copy carries
  //    the 共享 provenance badge.
  const wsMemory = `${MARK} 主题事实：验收脚本运行在专用端口`;
  await createMemory("workspace", "fact", wsMemory, workspaceId);
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".mem-item .mem-content")].some((el) => el.textContent?.includes(text)),
    wsMemory,
  );
  await page.locator(".mem-item", { hasText: wsMemory }).getByRole("button", { name: "共享到全局" }).click();
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".mem-item")].filter((el) => el.textContent?.includes(text)).length >= 2,
    "验收脚本运行在专用端口",
  );
  const sharedItem = page
    .locator(".mem-item", { hasText: "验收脚本运行在专用端口" })
    .filter({ hasText: "共享" });
  assert.ok((await sharedItem.count()) >= 1, "shared copy must carry the shared badge");
  pass("explicit share creates a global copy with provenance badge");

  // 6. Mid-band similarity: the second reworded memory is kept AND the UI surfaces
  //    the similarity instead of silently overwriting.
  await createMemory("global", "note", `${MARK} 为什么 pg-boss 独占后台调度`);
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".mem-item .mem-content")].some((el) => el.textContent?.includes(text)),
    "为什么 pg-boss 独占后台调度",
  );
  await createMemory("global", "note", `${MARK} pg-boss 为何独占后台调度`);
  await page.waitForFunction(
    () => {
      const notices = [...document.querySelectorAll(".gala-notice")];
      return notices.some((el) => /相似度/.test(el.textContent ?? ""));
    },
    undefined,
    { timeout: 10_000 },
  );
  const similarityNotice = await page.locator(".gala-notice", { hasText: "相似度" }).first().innerText();
  assert.match(similarityNotice, /两条都已保留/);
  pass("mid-band similarity is reported, both rows kept", similarityNotice.slice(0, 60));

  // 7. Provenance origin is server-authoritative: the HTTP API cannot be talked
  //    into writing an AI-origin memory (client-supplied origin is ignored by
  //    design), so the AI badge is verified against a row written the way the
  //    extraction path would write it.
  const aiReply = await api("/api/memory", {
    method: "POST",
    body: JSON.stringify({
      layer: "global",
      kind: "fact",
      content: `${MARK} AI 记录徽章验收`,
      origin: "ai",
    }),
  });
  assert.equal(aiReply.status, 201);
  const aiRow = aiReply.body.memory;
  assert.equal(aiRow.origin, "user", "client-supplied origin must be overridden to user");
  const seeded = await seedAiMemory(`${MARK} AI 记录徽章验收（真实提取路径）`);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".mem-filters select").selectOption("all");
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".mem-item .mem-content")].some((el) => el.textContent?.includes(text)),
    "真实提取路径",
  );
  assert.ok(
    (await page.locator(".mem-item", { hasText: "真实提取路径" }).locator(".mem-origin-ai").count()) === 1,
    "AI-origin row must show the AI 记录 badge",
  );
  pass("provenance origin is server-authoritative; AI rows render their own badge");
  await api(`/api/memory/${aiRow.id}`, { method: "DELETE" });

  // 8. Layer filter tabs actually filter.
  await page.locator(".mem-tab", { hasText: "主题" }).click();
  await page.waitForFunction(
    () =>
      ![...document.querySelectorAll(".mem-item .mem-content")].some((el) =>
        el.textContent?.includes("全局偏好"),
      ),
  );
  assert.ok(
    (await page.locator(".mem-item", { hasText: "验收脚本运行在专用端口" }).count()) >= 1,
    "workspace filter keeps the workspace memory",
  );
  await page.locator(".mem-tab", { hasText: "全部" }).click();
  pass("layer tabs filter the list");

  // ── Learn view: progress marks ────────────────────────────────────────────────
  const unitId = outline.body.units[0].id;
  await page.goto(`${webUrl}/?view=learn&project=${galaProjectId}&unit=${unitId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector(".gala-outline .gala-unit", { timeout: 20_000 });
  await page.waitForSelector(".gala-progress-marks", { timeout: 15_000 });
  pass("learn view shows the progress marks section for the selected unit");

  // The teaching path is explicit: units whose outline encodes a dependency show it.
  await page.waitForSelector(".gala-prereq", { timeout: 15_000 });
  const prereqText = await page.locator(".gala-prereq").first().innerText();
  assert.match(prereqText, /前置：单元 \d+/, `prerequisite must name its unit (${prereqText})`);
  pass("outline shows the prerequisite chain", prereqText);

  await page.locator(".gala-progress-actions").getByRole("button", { name: "学习中" }).click();
  await page.waitForFunction(
    () => {
      const badge = document.querySelector(".gala-progress-marks .gala-section-head .gala-progress");
      return badge?.textContent === "学习中";
    },
    undefined,
    { timeout: 10_000 },
  );
  pass("mark 学习中 shows the badge");

  await page.locator(".gala-progress-actions").getByRole("button", { name: "已理解" }).click();
  await page.waitForFunction(
    () => {
      const badge = document.querySelector(".gala-progress-marks .gala-section-head .gala-progress");
      return badge?.textContent === "已理解";
    },
    undefined,
    { timeout: 10_000 },
  );
  pass("mark 已理解 replaces 学习中 (newest mark wins)");

  // The continue-learning anchor (deterministic lastActivity) must appear once the
  // learner has any recorded activity, and point at the marked unit.
  await page.waitForFunction(
    () => document.querySelector(".gala-continue")?.textContent?.includes("继续学习"),
    undefined,
    { timeout: 10_000 },
  );
  const continueText = await page.locator(".gala-continue").innerText();
  assert.match(continueText, /去继续/, `continue anchor must offer a resume action (${continueText})`);
  pass("continue-learning anchor renders after activity", continueText.replaceAll("\n", " "));

  // Cross-session: a full reload re-derives the state from the memory store.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".gala-progress-marks", { timeout: 20_000 });
  const persistedBadge = await page
    .locator(".gala-progress-marks .gala-section-head .gala-progress")
    .innerText()
    .catch(() => "");
  assert.equal(persistedBadge, "已理解", "progress must survive a reload (durable LEARNING memory)");
  pass("progress persists across a full page reload");

  // The unit outline badge reflects the same state.
  const outlineBadge = await page
    .locator(".gala-unit.is-active .gala-progress")
    .innerText()
    .catch(() => "");
  assert.equal(outlineBadge, "已理解", "outline badge shows the unit progress");

  assert.deepEqual(
    consoleErrors.filter((error) => !error.includes("favicon")),
    [],
    "no uncaught page errors",
  );
  pass("no uncaught browser errors");

  console.info(`\n${report.length} checks passed`);
} catch (error) {
  console.error(`\nMemory E2E failed: ${error?.stack ?? error}`);
  if (page) {
    try {
      const dump = await page.evaluate(() => ({
        url: location.href,
        notices: [...document.querySelectorAll(".gala-notice")].map((el) => el.textContent?.trim()),
        errors: [...document.querySelectorAll(".gala-error")].map((el) => el.textContent?.trim()),
        items: [...document.querySelectorAll(".mem-item")].map((el) => el.textContent?.trim().slice(0, 90)),
        editing: document.querySelector(".mem-edit")?.textContent?.slice(0, 120) ?? null,
      }));
      console.error(`page dump: ${JSON.stringify(dump, null, 2)}`);
    } catch (dumpError) {
      console.error(`(page dump unavailable: ${dumpError.message})`);
    }
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  stopServers();
  await delay(500);
  // Cleanup runs through the same Operations the product uses (DB-level, via tsx),
  // and FAILS the run if any marker row survives.
  try {
    const stdout = runSeed(["cleanup", MARK, galaProjectId ?? "", workspaceId ?? ""]);
    console.info(stdout.trim());
  } catch (cleanupError) {
    console.error(`cleanup failed: ${cleanupError.message}`);
    process.exitCode = 1;
  }
}
