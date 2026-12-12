// Browser regression against the real API, PostgreSQL and both front ends, using the
// Chrome/Edge already installed on this machine (no Playwright browser download).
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
const apiPort = 8799;
const webPort = 5199;
const inspectorPort = 5198;
const apiUrl = `http://127.0.0.1:${apiPort}`;
const webUrl = `http://127.0.0.1:${webPort}`;
const inspectorUrl = `http://127.0.0.1:${inspectorPort}`;
const devToken = randomUUID();
const queue = "mote.test." + randomUUID().replaceAll("-", "");
const env = {
  ...process.env,
  MOTE_EXPLORATION_QUEUE: queue,
  MOTE_DEV_MODE: "true",
  MOTE_DEV_TOKEN: devToken,
  MOTE_API_TOKEN: "",
  MOTE_API_PROXY_TARGET: apiUrl,
  PORT: String(apiPort),
  HOST: "127.0.0.1",
};
const servers = [];
const report = [];
const workspaces = [];

function pass(name, detail = "") {
  report.push(`${name}${detail ? ` — ${detail}` : ""}`);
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
      // Any HTTP answer means the server is up; /api/health is 503 without a worker.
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

function runFixture(args) {
  const result = spawnSync(process.execPath, [tsx, "src/e2e-fixture.ts", ...args], {
    cwd: `${root}apps/server`,
    env,
    encoding: "utf8",
  });
  if (result.status !== 0)
    throw new Error(`e2e-fixture ${args[0]} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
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

let browser;
let fixture;
try {
  const stdout = runFixture(["seed"]);
  const line = stdout.split("\n").find((row) => row.startsWith("E2E_FIXTURE "));
  if (!line) throw new Error(`Fixture did not report its ids:\n${stdout}`);
  fixture = JSON.parse(line.slice("E2E_FIXTURE ".length));
  workspaces.push(fixture.workspaceId);
  console.info(`fixture workspace ${fixture.workspaceId}`);

  start("api", tsx, `${root}apps/server`, ["src/index.ts"]);
  start("web", vite("web"), `${root}apps/web`, [
    "--host",
    "127.0.0.1",
    "--port",
    String(webPort),
    "--strictPort",
  ]);
  start("inspector", vite("inspector"), `${root}apps/inspector`, [
    "--host",
    "127.0.0.1",
    "--port",
    String(inspectorPort),
    "--strictPort",
  ]);

  await waitForHttp(`${apiUrl}/api/health`, "API");
  await waitForHttp(webUrl, "web");
  await waitForHttp(inspectorUrl, "inspector");

  const executablePath = browserExecutable();
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "msedge" });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: webUrl });
  const page = await context.newPage();
  const resourceRequests = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("/resources?")) resourceRequests.push(url);
  });
  const consoleErrors = [];
  page.on("pageerror", (error) => consoleErrors.push(String(error)));

  // 1. The user-facing origin cannot borrow the Inspector credential.
  await page.goto(webUrl, { waitUntil: "domcontentloaded" });
  const webDevStatus = await page.evaluate(() => fetch("/api/dev/auth").then((r) => r.status));
  assert.equal(webDevStatus, 401, "workbench proxy must not authenticate /api/dev");
  const webInspectorStatus = await page.evaluate(() =>
    fetch("/api/dev/inspector/overview").then((r) => r.status),
  );
  assert.equal(webInspectorStatus, 401, "workbench proxy must not reach Inspector queries");
  pass("workbench origin cannot reach /api/dev/*", `status ${webDevStatus}`);

  const inspectorPage = await context.newPage();
  await inspectorPage.goto(`${inspectorUrl}/`, { waitUntil: "domcontentloaded" });
  const inspectorDevStatus = await inspectorPage.evaluate(() => fetch("/api/dev/auth").then((r) => r.status));
  assert.equal(inspectorDevStatus, 200, "Inspector proxy injects the development credential");
  pass("Inspector origin still authenticates", `status ${inspectorDevStatus}`);

  // 2. Create a topic from one natural-language field, then edit its goal.
  const goal = "端到端界面夹具：验证建主题与编辑目标";
  await page.getByLabel("信息需求").fill(goal);
  await page.getByRole("button", { name: /开始探索/ }).click();
  await page.waitForFunction(
    (text) => [...document.querySelectorAll(".workspace-title")].some((el) => el.textContent === text),
    goal,
  );
  const createdUrl = new URL(page.url());
  const createdWorkspace = createdUrl.searchParams.get("workspace");
  assert.ok(createdWorkspace, "creating a topic navigates to it");
  workspaces.push(createdWorkspace);
  pass("topic created from one field", createdWorkspace);

  await page.getByRole("button", { name: "编辑目标", exact: true }).click();
  await page.locator("#goal-edit").fill(goal + "（已修订）");
  await page.getByRole("button", { name: "保存目标", exact: true }).click();
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll(".workspace")].some(
        (el) =>
          el.querySelector(".workspace-title")?.textContent === text &&
          el.querySelector(".workspace-subtitle")?.textContent?.includes("需求 2"),
      ),
    goal + "（已修订）",
  );
  pass("goal edit incremented the intent revision");

  // 3. The fixture topic renders published cards and stops polling when idle.
  await page.goto(`${webUrl}/?workspace=${fixture.workspaceId}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".resource", { timeout: 20_000 });
  await page.waitForTimeout(1200);
  const idleStart = resourceRequests.length;
  const detailStart = resourceRequests.filter((url) => url.includes("/resources/")).length;
  await page.waitForTimeout(3200);
  assert.equal(resourceRequests.length, idleStart, "no polling while the Run is finished and visible");
  assert.equal(
    resourceRequests.filter((url) => url.includes("/resources/")).length,
    detailStart,
    "no detail polling without an open reading view",
  );
  pass("idle topic sends no periodic requests", `0 requests in 3.2s`);

  // 4. Pagination, reading, code copy and returning to the same position.
  assert.equal(await page.locator(".resource").count(), 20, "first discovery page holds 20 cards");
  await page.getByRole("button", { name: /更早的发现/ }).click();
  await page.waitForFunction(() => document.querySelectorAll(".resource").length === 23);
  pass("older discoveries appended", "23 cards");
  const listScroll = await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    return window.scrollY;
  });
  assert.ok(listScroll > 200, "the list is actually scrollable");
  await page.locator(".resource h2 a").last().click();
  await page.waitForSelector(".reading h1", { timeout: 10_000 });
  await page.waitForSelector(".code-block pre code");
  const code = await page.locator(".code-block pre code").first().innerText();
  assert.match(code, /pnpm run verify --case fixture_014/, "fenced code is rendered verbatim");
  await page.locator(".code-head button").first().click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".code-head button")].some((el) => el.textContent === "已复制"),
  );
  pass("reading view keeps code copyable and one-click copy works");
  assert.ok(new URL(page.url()).searchParams.get("resource"), "reading view is addressable");
  await page.getByRole("button", { name: /返回资料流/ }).click();
  await page.waitForSelector(".discovery-stream");
  await page.waitForTimeout(400);
  const restored = await page.evaluate(() => window.scrollY);
  assert.ok(
    Math.abs(restored - listScroll) <= 40,
    `returning restores the list position (${restored} vs ${listScroll})`,
  );
  pass("returning restores the reading anchor", `${listScroll}px → ${restored}px`);

  // 5. Composing IME input neither searches mid-composition nor jumps the page.
  await page.getByRole("button", { name: "全部资料", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[aria-pressed="true"]')?.textContent === "全部资料",
  );
  await page.waitForTimeout(800);
  await page.waitForSelector(".resource");
  const listY = await page.evaluate(() => {
    window.scrollTo(0, 600);
    return window.scrollY;
  });
  assert.ok(listY >= 500, `the library list is tall enough to hold a position (${listY})`);
  // Focusing the search box may bring it into view; measure after that so this check
  // isolates what the application does with the query itself.
  await page.locator(".library-search").click();
  const settledScroll = await page.evaluate(() => window.scrollY);
  const needle = encodeURIComponent("夹具");
  const count = () => resourceRequests.filter((url) => url.includes(`q=${needle}`)).length;
  const beforeTyping = count();
  await page.evaluate(() => {
    document
      .querySelector(".library-search")
      ?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
  });
  await page.locator(".library-search").fill("夹具");
  await page.waitForTimeout(600);
  assert.equal(count(), beforeTyping, "no search request while the IME is composing");
  await page.evaluate(() => {
    document
      .querySelector(".library-search")
      ?.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "夹具" }));
  });
  await page.waitForTimeout(800);
  assert.equal(count(), beforeTyping + 1, "exactly one debounced search after composition ends");
  assert.equal(new URL(page.url()).searchParams.get("q"), "夹具", "the search term reaches the URL");
  assert.equal(
    await page.evaluate(() => window.scrollY),
    settledScroll,
    "the applied search does not jump the page",
  );
  await page.waitForTimeout(400);
  const filtered = await page.locator(".resource").count();
  assert.ok(filtered > 0, "filtered results remain readable");
  pass("IME composition is debounced into one search without a scroll jump", `${filtered} cards`);

  // 6. The same reading flow holds on a narrow screen without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${webUrl}/?workspace=${fixture.workspaceId}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".resource h2 a", { timeout: 20_000 });
  const overflow = (target) =>
    target.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const listOverflow = await overflow(page);
  assert.ok(listOverflow <= 1, `the discovery list fits 390px (overflow ${listOverflow}px)`);
  await page.locator(".resource h2 a").first().click();
  await page.waitForSelector(".reading h1", { timeout: 10_000 });
  const readingOverflow = await overflow(page);
  assert.ok(readingOverflow <= 1, `the reading view fits 390px (overflow ${readingOverflow}px)`);
  await page.getByRole("button", { name: /返回资料流/ }).click();
  await page.waitForSelector(".discovery-stream");
  pass("narrow viewport reads the same cards without horizontal overflow");
  await page.setViewportSize({ width: 1280, height: 900 });

  // 7. Inspector shows the real Run stream for the fixture, not legacy fields.
  await inspectorPage.goto(
    `${inspectorUrl}/?workspace=${fixture.workspaceId}&view=explorer&task=${fixture.taskId}`,
    { waitUntil: "domcontentloaded" },
  );
  await inspectorPage.waitForSelector(".action-card", { timeout: 20_000 });
  const runState = await inspectorPage.locator(".run-state").first().innerText();
  assert.match(runState, /目标已满足/, `run state shows the real stop reason (${runState})`);
  const cards = await inspectorPage.locator(".action-card summary").allInnerTexts();
  assert.ok(
    cards.some((text) => text.includes("搜索资料")),
    "search action is listed",
  );
  assert.ok(
    cards.some((text) => text.includes("单项材料判断 · 推荐")),
    "assessment subtitle is explicit",
  );
  assert.ok(
    cards.some((text) => text.includes("结束探索")),
    "finish action is listed",
  );
  assert.ok(
    cards.some((text) => text.includes("fixture verification command")),
    "search subtitle carries the recorded query",
  );
  pass("Inspector renders real stop reason and action subtitles", runState.replaceAll("\n", " "));

  assert.deepEqual(consoleErrors, [], "no uncaught page errors");
  pass("no uncaught browser errors");

  console.info(`\n${report.length} checks passed`);
} catch (error) {
  console.error(`\nE2E failed: ${error?.stack ?? error}`);
  if (fixture) console.error(`Fixture to inspect: workspace ${fixture.workspaceId}, task ${fixture.taskId}`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  stopServers();
  await delay(500);
  for (const workspaceId of workspaces) {
    try {
      runFixture(["cleanup", workspaceId, fixture?.urlPrefix ?? ""]);
    } catch (error) {
      console.error(`cleanup failed for ${workspaceId}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
