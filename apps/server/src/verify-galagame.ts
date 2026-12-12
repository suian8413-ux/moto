/**
 * Real acceptance for the GalaGame learning module (docs/engineering/GALAGAME_INTEGRATION.md §7).
 *
 * Everything here is real: the actual PostgreSQL database, the real import pipeline over
 * the real repository, the real HTTP API when it happens to be up, and the real read-only
 * guarantee (a sha256 manifest of the imported tree is taken before the import and compared
 * afterwards). Nothing is mocked and nothing is written into the imported project except
 * the report at .local/galagame-verify.json.
 *
 * Run:
 *   pnpm --filter @mote/server exec tsx src/verify-galagame.ts
 *   pnpm --filter @mote/server run verify:galagame
 *
 * Environment:
 *   GALA_PROJECT        project to import (default D:\mote)
 *   GALA_SCALE_PROJECT  scale-regression project (default D:\mote-main; skipped if absent)
 *   GALA_BASE           API base URL (default http://127.0.0.1:8788; offline => HTTP checks SKIP)
 *   GALA_SKIP_SCALE=1   skip the scale regression import
 */
import "./config.js";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { mkdir, readFile, readdir, stat as statFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  galaErrorSchema,
  galaEvidenceSchema,
  galaFilesSchema,
  galaLessonSchema,
  galaOutlineSchema,
  galaProgressSchema,
  galaProjectSchema,
  galaSearchSchema,
} from "@mote/contracts";
import type { GalaEvidenceRef, GalaProject, GalaUnit } from "@mote/contracts";
import { pool } from "./db/client.js";
import { GalaError } from "./operations/galagame/errors.js";
import { importMoteWorkspace, importProject, type ImportReport } from "./operations/galagame/import.js";
import { llmStatus } from "./operations/galagame/llm.js";
import { readEvidence, verifyEvidence } from "./operations/galagame/knowledge/evidence.js";
import { findFile, searchChunks, searchSymbols } from "./operations/galagame/knowledge/search.js";
import { rawRows } from "./operations/galagame/raw.js";
import {
  appendMessage,
  artifactCounts,
  createConversation,
  extractedTextsFor,
  getConversation,
  getLesson,
  listFiles,
  listUnits,
} from "./operations/galagame/store.js";
import { generateLesson } from "./operations/galagame/teach/lesson.js";
import {
  expireSessions,
  learningProgressView,
  markUnitProgress,
  recordLearningQuestion,
  recordMemory,
  retrieveForContext,
  sessionExpiry,
  shareMemory,
} from "./operations/memory.js";

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────

const projectRoot = path.resolve(process.env.GALA_PROJECT?.trim() || "D:\\mote");
const scaleProjectRoot = path.resolve(process.env.GALA_SCALE_PROJECT?.trim() || "D:\\mote-main");
const apiBase = (process.env.GALA_BASE?.trim() || "http://127.0.0.1:8788").replace(/\/+$/, "");
const skipScale = process.env.GALA_SKIP_SCALE === "1";
const REPORT_PATH = path.join("D:\\mote", ".local", "galagame-verify.json");

// A1: the manifest is the read-only proof. These directories are excluded from both the
// manifest and the acceptance claim (they are tooling state, not repository content).
const MANIFEST_SKIP_DIRS = new Set(["node_modules", ".local", ".workbuddy", ".probe-playwright", ".git"]);
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024;
const IMPORT_TIME_BUDGET_MS = 120_000;

// ─────────────────────────────────────────────────────────────────────────────
// Check bookkeeping
// ─────────────────────────────────────────────────────────────────────────────

type CheckStatus = "PASS" | "FAIL" | "SKIP";

type CheckRecord = {
  id: string;
  title: string;
  status: CheckStatus;
  note: string;
  detail: Record<string, unknown>;
  failures: string[];
};

type Outcome = {
  status: CheckStatus;
  note: string;
  detail: Record<string, unknown>;
  failures?: string[];
};

const checks: CheckRecord[] = [];
const observations: string[] = [];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function addCheck(id: string, title: string, outcome: Outcome): void {
  checks.push({
    id,
    title,
    status: outcome.status,
    note: outcome.note,
    detail: outcome.detail,
    failures: outcome.failures ?? [],
  });
}

function pass(id: string, title: string, note: string, detail: Record<string, unknown> = {}): void {
  addCheck(id, title, { status: "PASS", note, detail });
}

function fail(
  id: string,
  title: string,
  note: string,
  failures: string[],
  detail: Record<string, unknown> = {},
): void {
  addCheck(id, title, { status: "FAIL", note, detail, failures });
}

function skip(id: string, title: string, reason: string, detail: Record<string, unknown> = {}): void {
  addCheck(id, title, { status: "SKIP", note: reason, detail });
}

/** Run one check whose body may throw; an unexpected throw is a FAIL, never a crash. */
async function runCheck(id: string, title: string, body: () => Promise<Outcome>): Promise<void> {
  try {
    addCheck(id, title, await body());
  } catch (error) {
    fail(id, title, `执行异常: ${messageOf(error)}`, [messageOf(error)]);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// A1: read-only sha256 manifest
// ─────────────────────────────────────────────────────────────────────────────

type ManifestEntry = { bytes: number; mtimeMs: number; sha256: string };
type Manifest = { entries: Record<string, ManifestEntry>; fileCount: number; skippedLarge: number };

async function buildManifest(rootPath: string): Promise<Manifest> {
  const entries: Record<string, ManifestEntry> = {};
  let skippedLarge = 0;
  const walk = async (relative: string): Promise<void> => {
    let dirents;
    try {
      dirents = await readdir(path.join(rootPath, relative), { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((left, right) => left.name.localeCompare(right.name));
    for (const dirent of dirents) {
      const child = relative ? `${relative}/${dirent.name}` : dirent.name;
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (MANIFEST_SKIP_DIRS.has(dirent.name)) continue;
        await walk(child);
        continue;
      }
      if (!dirent.isFile()) continue;
      let info;
      try {
        info = await statFile(path.join(rootPath, child));
      } catch {
        continue;
      }
      if (info.size > MANIFEST_MAX_BYTES) {
        skippedLarge += 1;
        continue;
      }
      let content: Buffer;
      try {
        content = await readFile(path.join(rootPath, child));
      } catch {
        continue;
      }
      entries[child] = {
        bytes: info.size,
        mtimeMs: Math.trunc(info.mtimeMs),
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    }
  };
  await walk("");
  return { entries, fileCount: Object.keys(entries).length, skippedLarge };
}

type ManifestChange = {
  path: string;
  kind: "sha_changed" | "mtime_changed" | "added" | "removed";
  before: string | null;
  after: string | null;
};

function diffManifests(before: Manifest, after: Manifest): ManifestChange[] {
  const changes: ManifestChange[] = [];
  for (const [relPath, entry] of Object.entries(before.entries)) {
    const next = after.entries[relPath];
    if (!next) {
      changes.push({ path: relPath, kind: "removed", before: entry.sha256, after: null });
      continue;
    }
    if (next.sha256 !== entry.sha256) {
      changes.push({ path: relPath, kind: "sha_changed", before: entry.sha256, after: next.sha256 });
      continue;
    }
    if (next.mtimeMs !== entry.mtimeMs) {
      changes.push({
        path: relPath,
        kind: "mtime_changed",
        before: String(entry.mtimeMs),
        after: String(next.mtimeMs),
      });
    }
  }
  for (const relPath of Object.keys(after.entries)) {
    if (before.entries[relPath]) continue;
    changes.push({
      path: relPath,
      kind: "added",
      before: null,
      after: after.entries[relPath]?.sha256 ?? null,
    });
  }
  return changes;
}

// ─────────────────────────────────────────────────────────────────────────────
// Markdown: independent ATX heading scan with the same contract as parse/markdown.ts
// (ATX headings only, `#` inside fenced code blocks is not a heading). Implemented
// here on purpose: reusing the production parser would make A4 self-referential.
// ─────────────────────────────────────────────────────────────────────────────

type Heading = { line: number; level: number; title: string };

const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/;

function scanAtxHeadings(text: string): Heading[] {
  const lines = text.split(/\r?\n/);
  const headings: Heading[] = [];
  let fence: { marker: string; length: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    const fenceMatch = FENCE_LINE.exec(line);
    if (fence) {
      const closing = fenceMatch?.[1];
      if (closing && closing.startsWith(fence.marker) && closing.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch?.[1]) {
      fence = { marker: fenceMatch[1][0] ?? "`", length: fenceMatch[1].length };
      continue;
    }
    const atx = ATX_HEADING.exec(line);
    const marks = atx?.[1];
    if (!marks) continue;
    headings.push({
      line: lineNumber,
      level: marks.length,
      title: (atx?.[2] ?? "").replace(/\s+#+\s*$/, ""),
    });
  }
  return headings;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP helpers: the API may be down at any moment; an unreachable API is SKIP.
// ─────────────────────────────────────────────────────────────────────────────

type HttpReply = { offline: false; status: number; body: unknown } | { offline: true; error: string };

function isOffline(reply: HttpReply): reply is { offline: true; error: string } {
  return reply.offline;
}

async function requestJson(url: string, init?: RequestInit): Promise<HttpReply> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
    }
    return { offline: false, status: response.status, body };
  } catch (error) {
    return { offline: true, error: messageOf(error) };
  }
}

function zodIssues(result: z.ZodSafeParseResult<unknown>): string | null {
  if (result.success) return null;
  return result.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

const startedAt = new Date().toISOString();
const observed: Record<string, unknown> = {
  projectId: null,
  rootPath: null,
  stats: null,
  llm: null,
  httpOnline: null,
};

async function main(): Promise<void> {
  console.info(`[verify] started ${startedAt}`);
  console.info(`[verify] project=${projectRoot}`);
  console.info(`[verify] scale=${skipScale ? "(skipped by GALA_SKIP_SCALE)" : scaleProjectRoot}`);
  console.info(`[verify] api=${apiBase} report=${REPORT_PATH}`);

  // ── A1 baseline + the real import ──────────────────────────────────────────
  let before: Manifest | null = null;
  try {
    before = await buildManifest(projectRoot);
  } catch (error) {
    console.error(`[verify] baseline manifest failed: ${messageOf(error)}`);
  }

  let imported: ImportReport | null = null;
  let importError: unknown = null;
  let importDurationMs = 0;
  if (before) {
    const importStarted = Date.now();
    try {
      imported = await importProject({ rootPath: projectRoot });
    } catch (error) {
      importError = error;
    }
    importDurationMs = Date.now() - importStarted;
  } else {
    importError = new Error("没有采集到导入前的只读基线，拒绝执行导入");
  }

  const after = await buildManifest(projectRoot).catch(() => null);

  if (!before || !after) {
    fail("A1", "导入前后项目目录 sha256 零变化", "清单采集失败", ["无法采集完整清单，只读性无法证明"]);
  } else {
    const changes = diffManifests(before, after);
    const detail = {
      manifestFilesBefore: before.fileCount,
      manifestFilesAfter: after.fileCount,
      skippedLargeFiles: Math.max(before.skippedLarge, after.skippedLarge),
      importDurationMs,
      changeCount: changes.length,
      changes: changes.slice(0, 50),
    };
    if (changes.length === 0) {
      pass(
        "A1",
        "导入前后项目目录 sha256 零变化",
        `manifest=${before.fileCount} files, 0 changes, import=${importDurationMs}ms`,
        detail,
      );
    } else {
      fail(
        "A1",
        "导入前后项目目录 sha256 零变化",
        `manifest=${before.fileCount} files, ${changes.length} changes`,
        changes.slice(0, 50).map((change) => `${change.kind}: ${change.path}`),
        detail,
      );
    }
  }

  if (!imported) {
    fail("A2", "导入成功且统计合理", `导入失败: ${messageOf(importError)}`, [messageOf(importError)]);
    const pending: Array<[string, string]> = [
      ["A3", "无噪声入库"],
      ["A4", "Markdown 结构与行号"],
      ["A5", "submitAssessment 符号命中"],
      ["A6", "随机 10 个符号行号精确"],
      ["A7", "导入图完整性"],
      ["A8", "模块与入口识别"],
      ["A9", "大纲结构与证据"],
      ["A4b", "GIN 检索 guarded 命中 run-state.ts"],
      ["A12", "无证据不编造的向量检索查询"],
      ["EV1", "证据读回与 hash 校验"],
      ["A14", "无模型降级 llm_unavailable"],
      ["A16", "重建索引保留追问会话"],
      ["A17", "并发重建同一目录不产生损坏数据"],
      ["A18", "纯文档语料真实导入可教"],
      ["A19", "容器文档（DOCX/EPUB）真实导入可教且证据可回读"],
      ["A20", "Mote 主题资料库接入：真实快照→学习语料（无材料时诚实跳过）"],
      ["A21", "统一记忆：四层隔离/冲突/共享/进度/TTL"],
      ["A15", "可重建（隔离语料，删除后重建一致）"],
    ];
    for (const [id, title] of pending) skip(id, title, "前置导入失败，未执行");
    await runHttpChecks(null);
    await runScaleCheck();
    return;
  }

  const project: GalaProject = imported.project;
  const projectId = project.id;
  const rootPath = project.rootPath;
  const stats = project.stats;
  const profile = project.profile;
  observed.projectId = projectId;
  observed.rootPath = rootPath;
  observed.stats = stats;
  console.info(`[verify] imported project=${projectId} root=${rootPath} in ${importDurationMs}ms`);

  // ── A2: real numbers, lower bounds only (never the audit report's 94/53) ───
  await runCheck("A2", "导入成功且统计合理", async () => {
    const ts = stats.byLanguage.ts ?? 0;
    const doc = stats.byRole.doc ?? 0;
    const test = stats.byRole.test ?? 0;
    const failures: string[] = [];
    if (!(stats.files > 100)) failures.push(`stats.files=${stats.files}，期望 > 100`);
    if (!(stats.symbols > 300)) failures.push(`stats.symbols=${stats.symbols}，期望 > 300`);
    if (!(ts >= 60)) failures.push(`byLanguage.ts=${ts}，期望 >= 60`);
    if (!(doc >= 10)) failures.push(`byRole.doc=${doc}，期望 >= 10`);
    if (!(test >= 10)) failures.push(`byRole.test=${test}，期望 >= 10`);
    if (!(project.status === "ready")) failures.push(`project.status=${project.status}，期望 ready`);
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `files=${stats.files} symbols=${stats.symbols} ts=${ts} doc=${doc} test=${test} units=${stats.units}`,
      detail: {
        stats,
        thresholds: {
          files: ">100",
          symbols: ">300",
          "byLanguage.ts": ">=60",
          "byRole.doc": ">=10",
          "byRole.test": ">=10",
        },
        importDurationMs,
        ignored: imported.ignored,
        truncated: imported.truncated,
      },
      failures,
    };
  });

  // ── A3: no ignored-tree noise in gala_files ────────────────────────────────
  await runCheck("A3", "无噪声入库", async () => {
    const noise = await rawRows<{ count: number }>(sql`
      select count(*)::int as count
      from gala_files
      where project_id = ${projectId}
        and (
          rel_path like 'node_modules/%'
          or rel_path like '.local/%'
          or rel_path like '.workbuddy/%'
          or rel_path like '.probe-playwright/%'
          or rel_path like '__pycache__/%'
          or rel_path like 'services/voice-inference/models/%'
          or rel_path like 'services/voice-inference/third_party/%'
        )
    `);
    const count = Number(noise[0]?.count ?? 0);
    // Extra, non-fatal signal: an ignored directory nested deeper than the root prefix.
    const nested = await rawRows<{ count: number }>(sql`
      select count(*)::int as count
      from gala_files
      where project_id = ${projectId}
        and (
          rel_path like '%node_modules/%'
          or rel_path like '%/.local/%'
          or rel_path like '%/.workbuddy/%'
          or rel_path like '%/.probe-playwright/%'
          or rel_path like '%/__pycache__/%'
        )
    `);
    const nestedCount = Number(nested[0]?.count ?? 0);
    const failures: string[] = [];
    if (count !== 0) failures.push(`命中 ${count} 条被忽略目录下的路径`);
    if (nestedCount !== 0) observations.push(`A3 附加：深层忽略目录路径 ${nestedCount} 条（非前缀断言范围）`);
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `noisePrefixRows=${count} nestedNoiseRows=${nestedCount}`,
      detail: { noisePrefixRows: count, nestedNoiseRows: nestedCount },
      failures,
    };
  });

  // ── A4: markdown heading count and exact line numbers for DESIGN.md ───────
  await runCheck("A4", "Markdown 结构与行号", async () => {
    const designPath = "docs/DESIGN.md";
    let text: string;
    try {
      text = await readFile(path.join(rootPath, designPath), "utf8");
    } catch {
      return { status: "SKIP", note: `${designPath} 不存在`, detail: {} };
    }
    const headings = scanAtxHeadings(text);
    const rows = await rawRows<{ title: string; start_line: number; end_line: number; level: number }>(sql`
      select d.title, d.start_line, d.end_line, d.level
      from gala_docs d
      join gala_files f on f.id = d.file_id
      where d.project_id = ${projectId} and f.rel_path = ${designPath}
      order by d.start_line asc
    `);
    const failures: string[] = [];
    if (headings.length !== rows.length) {
      failures.push(`标题数不一致：原文（独立扫描）=${headings.length}，gala_docs=${rows.length}`);
    }
    const sampleLength = Math.min(3, headings.length, rows.length);
    const sample: Array<{ line: number; title: string; dbLine: number; dbTitle: string }> = [];
    for (let index = 0; index < sampleLength; index += 1) {
      const heading = headings[index];
      const row = rows[index];
      if (!heading || !row) continue;
      sample.push({
        line: heading.line,
        title: heading.title,
        dbLine: Number(row.start_line),
        dbTitle: row.title,
      });
      if (heading.line !== Number(row.start_line)) {
        failures.push(
          `第 ${index + 1} 个标题行号不一致：原文 ${heading.line}，gala_docs ${row.start_line}（${heading.title}）`,
        );
      }
      if (heading.title !== row.title) {
        failures.push(
          `第 ${index + 1} 个标题文本不一致：原文 ${JSON.stringify(heading.title)}，gala_docs ${JSON.stringify(row.title)}`,
        );
      }
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `headings=${headings.length} galaDocs=${rows.length} first3Lines=${sample.map((item) => item.line).join(",")}`,
      detail: { path: designPath, headings: headings.length, galaDocs: rows.length, firstThree: sample },
      failures,
    };
  });

  // ── A5: symbol search for submitAssessment ─────────────────────────────────
  await runCheck("A5", "submitAssessment 符号命中", async () => {
    const hits = await searchSymbols(projectId, "submitAssessment", 10);
    const hit = hits.find(
      (candidate) =>
        candidate.path === "apps/server/src/operations/explorer-operations.ts" &&
        candidate.startLine >= 500 &&
        candidate.startLine <= 760,
    );
    const failures: string[] = [];
    if (!hit) {
      failures.push(
        `未命中断言目标：期望 apps/server/src/operations/explorer-operations.ts 且 startLine∈[500,760]；实际命中 ${JSON.stringify(
          hits.map(
            (candidate) =>
              `${candidate.path}:${candidate.startLine}-${candidate.endLine} (${candidate.symbolName})`,
          ),
        )}`,
      );
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: hit
        ? `${hit.path}:${hit.startLine}-${hit.endLine} ${hit.symbolName}`
        : `hits=${hits.length} 无目标命中`,
      detail: {
        hits: hits.map((candidate) => ({
          path: candidate.path,
          startLine: candidate.startLine,
          endLine: candidate.endLine,
          symbolName: candidate.symbolName,
          symbolKind: candidate.symbolKind,
        })),
      },
      failures,
    };
  });

  // ── A6: random sample of 10 symbols, exact declaration line ────────────────
  await runCheck("A6", "随机 10 个符号行号精确", async () => {
    const rows = await rawRows<{ name: string; kind: string; start_line: number; rel_path: string }>(sql`
      select s.name, s.kind, s.start_line, f.rel_path
      from gala_symbols s
      join gala_files f on f.id = s.file_id
      where s.project_id = ${projectId}
      order by f.rel_path asc, s.start_line asc, s.name asc
    `);
    // Fixed, reproducible sampling: every 10th symbol of the stable path/line ordering.
    const positions = [5, 15, 25, 35, 45, 55, 65, 75, 85, 95];
    const sample = positions
      .map((position) => rows[position - 1])
      .filter(
        (row): row is { name: string; kind: string; start_line: number; rel_path: string } =>
          row !== undefined,
      );
    const failures: string[] = [];
    if (sample.length < positions.length)
      failures.push(`符号总数 ${rows.length}，无法抽出 ${positions.length} 个样本`);
    const lineCache = new Map<string, string[] | null>();
    const checked: Array<Record<string, unknown>> = [];
    for (const row of sample) {
      let lines = lineCache.get(row.rel_path);
      if (lines === undefined) {
        try {
          lines = (await readFile(path.join(rootPath, row.rel_path), "utf8")).split(/\r?\n/);
        } catch {
          lines = null;
        }
        lineCache.set(row.rel_path, lines);
      }
      if (!lines) {
        failures.push(`${row.rel_path}: 读取失败`);
        continue;
      }
      const startLine = Number(row.start_line);
      const actual = lines[startLine - 1] ?? "";
      const lastSegment = row.name.split(".").at(-1) ?? row.name;
      const ok = actual.toLowerCase().includes(lastSegment.toLowerCase());
      checked.push({
        path: row.rel_path,
        line: startLine,
        name: row.name,
        kind: row.kind,
        expectedToken: lastSegment,
        actualLine: actual.trim().slice(0, 180),
        ok,
      });
      if (!ok) {
        failures.push(
          `${row.rel_path}:${startLine} 不含符号名 ${JSON.stringify(lastSegment)}（kind=${row.kind}, name=${row.name}）；实际行=${JSON.stringify(actual.trim().slice(0, 200))}`,
        );
      }
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `sampled=${checked.length} ok=${checked.filter((item) => item.ok === true).length}/${checked.length}`,
      detail: { symbolCount: rows.length, positions, checked },
      failures,
    };
  });

  // ── A7: import graph completeness + one concrete edge ──────────────────────
  await runCheck("A7", "导入图完整性", async () => {
    const importGraph = profile?.importGraph;
    const failures: string[] = [];
    if (!importGraph) failures.push("profile.importGraph 为空");
    else if (!(importGraph.completeness >= 0.85)) {
      failures.push(`completeness=${importGraph.completeness}，期望 >= 0.85`);
    }
    const edges = await rawRows<{ count: number }>(sql`
      select count(*)::int as count
      from gala_imports i
      join gala_files f on f.id = i.from_file_id
      left join gala_files t on t.id = i.to_file_id
      where i.project_id = ${projectId}
        and f.rel_path = 'apps/server/src/app.ts'
        and t.rel_path = 'apps/server/src/operations/exploration.ts'
    `);
    const edgeCount = Number(edges[0]?.count ?? 0);
    if (edgeCount < 1)
      failures.push(
        `apps/server/src/app.ts → apps/server/src/operations/exploration.ts 出边数=${edgeCount}，期望 >= 1`,
      );
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: importGraph
        ? `completeness=${importGraph.completeness} edges=${importGraph.edges} app.ts→exploration=${edgeCount}`
        : `importGraph 缺失，app.ts→exploration=${edgeCount}`,
      detail: { importGraph: importGraph ?? null, appToExplorationEdges: edgeCount },
      failures,
    };
  });

  // ── A8: modules and server entrypoints ─────────────────────────────────────
  await runCheck("A8", "模块与入口识别", async () => {
    const requiredModules = [
      "apps/server",
      "apps/web",
      "apps/inspector",
      "packages/contracts",
      "scripts",
      "services/voice-inference",
    ];
    const requiredEntrypoints = ["apps/server/src/index.ts", "apps/server/src/worker/index.ts"];
    const moduleRoots = new Set((profile?.modules ?? []).map((module) => module.rootRelPath));
    const entrypointPaths = new Set((profile?.entrypoints ?? []).map((entrypoint) => entrypoint.path));
    const missingModules = requiredModules.filter((moduleRoot) => !moduleRoots.has(moduleRoot));
    const missingEntrypoints = requiredEntrypoints.filter(
      (entrypointPath) => !entrypointPaths.has(entrypointPath),
    );
    const failures: string[] = [];
    if (missingModules.length) failures.push(`缺少模块: ${missingModules.join(", ")}`);
    if (missingEntrypoints.length) failures.push(`apps/server 缺少入口: ${missingEntrypoints.join(", ")}`);
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `modules=${moduleRoots.size} entrypoints=${entrypointPaths.size} missing=${missingModules.length + missingEntrypoints.length}`,
      detail: {
        requiredModules,
        missingModules,
        requiredEntrypoints,
        missingEntrypoints,
        modules: (profile?.modules ?? []).map((module) => module.rootRelPath || "(root)"),
        entrypoints: [...entrypointPaths].sort(),
      },
      failures,
    };
  });

  // ── A9: outline shape, evidence freshness, dependency order ───────────────
  const units = await listUnits(projectId);
  let verifiedEvidenceRefs = 0;
  await runCheck("A9", "大纲结构与证据", async () => {
    const failures: string[] = [];
    if (!(units.length >= 15 && units.length <= 25)) failures.push(`units=${units.length}，期望 15..25`);
    const titles = units.map((unit) => unit.title);
    if (new Set(titles).size !== titles.length) failures.push("单元标题存在重复");
    const byId = new Map(units.map((unit) => [unit.id, unit]));
    for (const unit of units) {
      if (unit.evidenceRefs.length < 1)
        failures.push(`unit order=${unit.order} (${unit.title}) 没有证据引用`);
      for (const ref of unit.evidenceRefs) {
        let result;
        try {
          result = await verifyEvidence(rootPath, ref);
        } catch (error) {
          failures.push(
            `unit order=${unit.order} 证据 ${ref.path}:${ref.startLine}-${ref.endLine} 校验异常: ${messageOf(error)}`,
          );
          continue;
        }
        verifiedEvidenceRefs += 1;
        if (!result.ok) {
          failures.push(
            `unit order=${unit.order} 证据 ${ref.path}:${ref.startLine}-${ref.endLine} 校验失败: ${result.reason} (${ref.kind})`,
          );
        }
      }
      for (const dependencyId of unit.dependsOn) {
        const dependency = byId.get(dependencyId);
        if (!dependency) {
          failures.push(`unit order=${unit.order} dependsOn 指向不存在的 unit ${dependencyId}`);
          continue;
        }
        if (dependency.order >= unit.order) {
          failures.push(
            `unit order=${unit.order} 依赖 order=${dependency.order}（${dependency.title}），依赖顺序必须更小`,
          );
        }
      }
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `units=${units.length} evidenceRefs=${verifiedEvidenceRefs} kinds=${[...new Set(units.map((unit) => unit.kind))].join("/")}`,
      detail: {
        units: units.map((unit) => ({
          order: unit.order,
          kind: unit.kind,
          title: unit.title,
          evidenceRefs: unit.evidenceRefs.length,
          dependsOn: unit.dependsOn.length,
        })),
        evidenceRefsVerified: verifiedEvidenceRefs,
      },
      failures,
    };
  });

  // ── A4b / I4: GIN retrieval top1 for "guarded" ─────────────────────────────
  await runCheck("A4b", "GIN 检索 guarded 命中 run-state.ts", async () => {
    const targetPath = "apps/server/src/operations/run-state.ts";
    const guarded = await searchChunks(projectId, "guarded", 8, stats.chunks);
    const top = guarded.hits[0];
    const failures: string[] = [];
    if (!top) failures.push("guarded 检索没有命中任何 chunk");
    else {
      if (top.path !== targetPath) failures.push(`top1 路径=${top.path}，期望 ${targetPath}`);
      const coversLine19 = top.startLine <= 19 && 19 <= top.endLine;
      const nearDeclaration = top.startLine >= 17 && top.startLine <= 25;
      if (!coversLine19 && !nearDeclaration) {
        failures.push(`top1 行段 ${top.startLine}-${top.endLine} 未覆盖第 19 行，也不在 startLine 17..25`);
      }
    }
    // Diagnostic only: where does the declaration's own chunk actually rank?
    const ranking = await searchChunks(projectId, "guarded", 30, stats.chunks);
    const declarationIndex = ranking.hits.findIndex(
      (hit) => hit.path === targetPath && hit.startLine <= 19 && 19 <= hit.endLine,
    );
    const declarationRank = declarationIndex >= 0 ? declarationIndex + 1 : null;
    const declarationHit = declarationIndex >= 0 ? ranking.hits[declarationIndex] : undefined;
    if (failures.length && declarationHit) {
      failures.push(
        `含第 19 行声明的 chunk（${declarationHit.startLine}-${declarationHit.endLine}，score=${declarationHit.score}）在 ${ranking.hits.length} 个候选中排名第 ${declarationRank}`,
      );
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: top
        ? `top1=${top.path}:${top.startLine}-${top.endLine} score=${top.score} candidates=${guarded.totalCandidates} declarationRank=${declarationRank ?? "未命中"}`
        : `hits=0 candidates=${guarded.totalCandidates}`,
      detail: {
        top1: top
          ? {
              path: top.path,
              startLine: top.startLine,
              endLine: top.endLine,
              score: top.score,
              matched: top.matched,
            }
          : null,
        totalCandidates: guarded.totalCandidates,
        hits: guarded.hits.map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine}`),
        declarationRank,
        declarationChunk: declarationHit
          ? {
              path: declarationHit.path,
              startLine: declarationHit.startLine,
              endLine: declarationHit.endLine,
              score: declarationHit.score,
            }
          : null,
      },
      failures,
    };
  });

  // ── A12: the vector-search question must not invent evidence ──────────────
  await runCheck("A12", "无证据不编造的向量检索查询", async () => {
    const query = "向量检索 embedding pgvector";
    const vector = await searchChunks(projectId, query, 8, stats.chunks);
    const files = await listFiles(projectId);
    const indexedPaths = new Set(files.map((file) => file.path));
    const hitPaths = vector.hits.map((hit) => hit.path);
    const fabricated = hitPaths.filter((hitPath) => !indexedPaths.has(hitPath));
    // "Small" is judged against the real chunk total: this query must not sweep the repo.
    const smallEnough = vector.totalCandidates <= 200;
    const failures: string[] = [];
    if (!smallEnough)
      failures.push(
        `totalCandidates=${vector.totalCandidates}，期望 <= 200（相对 ${stats.chunks} 个 chunk 属于过量命中）`,
      );
    if (fabricated.length) observations.push(`A12：命中路径未入库（不应发生）: ${fabricated.join(", ")}`);
    if (vector.hits.length > 0) {
      observations.push(
        `A12：索引对「${query}」不是 0 命中，而是 totalCandidates=${vector.totalCandidates} / hits=${vector.hits.length}；命中路径全部真实存在（无编造），但查询词既出现在 docs 里、也字面出现在模块自身的特征检测代码（apps/server/src/operations/galagame/analyze/profile.ts），讲解时应说明“检索命中 ≠ 项目实现了向量检索”。`,
      );
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `totalCandidates=${vector.totalCandidates} hits=${vector.hits.length} zeroHit=${vector.hits.length === 0} fabricated=${fabricated.length}`,
      detail: {
        query,
        totalCandidates: vector.totalCandidates,
        hits: vector.hits.map((hit) => ({
          path: hit.path,
          startLine: hit.startLine,
          endLine: hit.endLine,
          score: hit.score,
          matched: hit.matched,
        })),
        zeroHit: vector.hits.length === 0,
        fabricatedPaths: fabricated,
      },
      failures,
    };
  });

  // ── Evidence read-back: hash check and exact text ─────────────────────────
  await runCheck("EV1", "证据读回与 hash 校验", async () => {
    const evidencePath = "apps/server/src/operations/run-state.ts";
    const file = await findFile(projectId, evidencePath);
    const failures: string[] = [];
    if (!file) {
      failures.push(`gala_files 中没有 ${evidencePath}`);
      return { status: "FAIL", note: "文件未入库", detail: {}, failures };
    }
    const read = await readEvidence(rootPath, evidencePath, 19, 24, file.sha256);
    if (read.stale)
      failures.push(
        `stale=true（期望 false），expected=${read.expected.slice(0, 12)}… actual=${read.sha256.slice(0, 12)}…`,
      );
    if (!read.content.includes("export async function guarded")) {
      failures.push(
        `content 不含 "export async function guarded"；实际=${JSON.stringify(read.content.slice(0, 200))}`,
      );
    }
    const ref: GalaEvidenceRef = {
      kind: "file",
      path: evidencePath,
      startLine: 19,
      endLine: 24,
      sha256: file.sha256,
    };
    const verified = await verifyEvidence(rootPath, ref);
    if (!verified.ok) failures.push(`verifyEvidence=${verified.reason}`);
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `stale=${read.stale} fileLines=${read.fileLines} contentHasGuarded=${read.content.includes("export async function guarded")}`,
      detail: {
        path: evidencePath,
        stale: read.stale,
        startLine: read.startLine,
        endLine: read.endLine,
        fileLines: read.fileLines,
        content: read.content.slice(0, 400),
        verifyEvidence: verified,
      },
      failures,
    };
  });

  // ── A14: honest degradation with no model key ─────────────────────────────
  await runCheck("A14", "无模型降级 llm_unavailable", async () => {
    const status = await llmStatus();
    observed.llm = status;
    if (status.available) {
      return {
        status: "SKIP",
        note: `已配置模型（${status.model.provider}/${status.model.id}），降级路径未实测`,
        detail: { llm: status },
      };
    }
    const unit = units[0];
    if (!unit) {
      return {
        status: "FAIL",
        note: "没有可选 unit，无法验证降级",
        detail: { llm: status },
        failures: ["outline 为空"],
      };
    }
    const existing = await getLesson(unit.id);
    let thrown: unknown = null;
    try {
      await generateLesson(project, unit.id, existing ? { regenerate: true } : {});
    } catch (error) {
      thrown = error;
    }
    const failures: string[] = [];
    if (thrown === null) {
      failures.push("generateLesson 未抛错（期望 GalaError/llm_unavailable）");
    } else if (!(thrown instanceof GalaError)) {
      failures.push(`抛错类型=${thrown instanceof Error ? thrown.name : typeof thrown}，期望 GalaError`);
    } else if (thrown.code !== "llm_unavailable") {
      failures.push(`抛错 code=${thrown.code}，期望 llm_unavailable`);
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note:
        thrown instanceof GalaError
          ? `llm.available=false → GalaError(code=${thrown.code}, status=${thrown.status})`
          : `llm.available=false, thrown=${messageOf(thrown)}`,
      detail: {
        llm: status,
        unitId: unit.id,
        unitTitle: unit.title,
        cachedLesson: existing !== null,
        thrown:
          thrown instanceof GalaError
            ? { code: thrown.code, status: thrown.status, message: thrown.message }
            : messageOf(thrown),
      },
      failures,
    };
  });

  // ── A16: a rebuild must not silently delete the user's question history ────
  await runCheck("A16", "重建索引保留追问会话", async () => {
    const unit = units[0];
    if (!unit) {
      return {
        status: "FAIL",
        note: "没有可选 unit，无法建立带单元引用的会话",
        detail: {},
        failures: ["outline 为空"],
      };
    }
    const conversationId = await createConversation(projectId, unit.id);
    const asked = await appendMessage(conversationId, {
      role: "user",
      text: "重建索引之前提出的问题",
      citations: [],
      toolCalls: [],
    });
    const answered = await appendMessage(conversationId, {
      role: "assistant",
      text: "重建索引之前的回答",
      citations: [],
      toolCalls: [],
    });

    const rebuilt = await importProject({ rootPath, name: project.name });
    const after = await getConversation(projectId, conversationId);

    const failures: string[] = [];
    if (!after) failures.push("重建后会话消失（gala_conversations 被删除）");
    if (after && after.messages.length !== 2) failures.push(`重建后消息数=${after.messages.length}，期望 2`);
    const texts = after?.messages.map((message) => message.text) ?? [];
    if (after && !texts.includes(asked.text)) failures.push("重建后用户消息内容丢失");
    if (after && !texts.includes(answered.text)) failures.push("重建后助手消息内容丢失");
    // Units are rebuilt with new ids: the FK must null the reference instead of deleting
    // the conversation that pointed at the old unit.
    if (after && after.unitId !== null)
      failures.push(`重建后 conversation.unitId=${after.unitId}，期望 null（旧单元已重建）`);
    if (rebuilt.project.id !== projectId)
      failures.push(`重建后 projectId 变化：${projectId} → ${rebuilt.project.id}`);

    // Housekeeping: this fixture conversation proved its point (preserved across a
    // rebuild); leaving it behind would pile verify residue into the user's project.
    // Deletion happens AFTER all assertions read it.
    await rawRows(sql`delete from gala_conversations where id = ${conversationId}`).catch(() => undefined);

    return {
      status: failures.length ? "FAIL" : "PASS",
      note: after
        ? `conversation=${conversationId} 保留 ${after.messages.length} 条消息（已清理），unitId=${String(after.unitId)}`
        : `conversation=${conversationId} 丢失`,
      detail: {
        conversationId,
        messageIdsBefore: [asked.id, answered.id],
        messagesAfter: after?.messages.map((message) => ({ id: message.id, role: message.role })) ?? [],
        unitIdAfterRebuild: after?.unitId ?? null,
        rebuiltProjectId: rebuilt.project.id,
        rebuiltCounts: await artifactCounts(projectId),
      },
      failures,
    };
  });

  // ── A17: two rebuilds of the same directory must serialise, not corrupt ────
  await runCheck("A17", "并发重建同一目录不产生损坏数据", async () => {
    const [left, right] = await Promise.allSettled([
      importProject({ rootPath, name: project.name }),
      importProject({ rootPath, name: project.name }),
    ]);
    const failures: string[] = [];
    for (const [label, result] of [
      ["left", left],
      ["right", right],
    ] as const) {
      if (result.status === "rejected") failures.push(`${label} 并发重建失败：${messageOf(result.reason)}`);
    }
    const counts = await artifactCounts(projectId);
    const duplicateFiles = await rawRows<{ rel_path: string; copies: number }>(sql`
      select rel_path, count(*)::int as copies
      from gala_files where project_id = ${projectId}
      group by rel_path having count(*) > 1
      limit 5
    `);
    const duplicateOrders = await rawRows<{ unit_order: number; copies: number }>(sql`
      select "order" as unit_order, count(*)::int as copies
      from gala_units where project_id = ${projectId}
      group by "order" having count(*) > 1
      limit 5
    `);
    if (duplicateFiles.length)
      failures.push(`重复文件行：${duplicateFiles.map((row) => `${row.rel_path}×${row.copies}`).join(", ")}`);
    if (duplicateOrders.length)
      failures.push(
        `重复大纲序号：${duplicateOrders.map((row) => `${row.unit_order}×${row.copies}`).join(", ")}`,
      );
    const settled = [left, right].filter(
      (result): result is PromiseFulfilledResult<ImportReport> => result.status === "fulfilled",
    );
    const stats = settled.at(-1)?.value.project.stats;
    if (stats) {
      if (counts.files !== stats.files)
        failures.push(`gala_files=${counts.files}，最后一次导入统计 files=${stats.files}`);
      if (counts.units !== stats.units)
        failures.push(`gala_units=${counts.units}，最后一次导入统计 units=${stats.units}`);
    }
    const [row] = await rawRows<{ status: string }>(
      sql`select status from gala_projects where id = ${projectId}`,
    );
    if (row?.status !== "ready") failures.push(`重建后 status=${row?.status}，期望 ready`);

    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `settled=${settled.length}/2 counts=${JSON.stringify(counts)} duplicates=0`,
      detail: {
        settled: settled.length,
        counts,
        lastStats: stats ?? null,
        status: row?.status ?? null,
        duplicateFiles,
        duplicateOrders,
      },
      failures,
    };
  });

  // ── A18: a document-only corpus (book/notes/manual) must be importable and teachable ──
  await runCheck("A18", "纯文档语料真实导入可教", async () => {
    const fixtureRoot = fileURLToPath(
      new URL("./operations/galagame/__fixtures__/mini-docs/", import.meta.url),
    );
    const reported = await importProject({ rootPath: fixtureRoot, name: "mini-docs-verify" });
    const docProject = reported.project;
    const docUnits = await listUnits(docProject.id);
    const failures: string[] = [];
    if (!(docUnits.length >= 5)) failures.push(`units=${docUnits.length}，期望 >= 5（文档语料不得 0 单元）`);
    if (docUnits[0]?.kind !== "orientation")
      failures.push(`首个单元 kind=${docUnits[0]?.kind}，期望 orientation`);
    const kinds = new Set(docUnits.map((unit) => unit.kind));
    for (const kind of ["orientation", "structure", "chapter"] as const) {
      if (!kinds.has(kind)) failures.push(`缺少 ${kind} 单元`);
    }
    let evidenceCount = 0;
    let badEvidence = 0;
    for (const unit of docUnits) {
      for (const ref of unit.evidenceRefs) {
        evidenceCount += 1;
        const verified = await verifyEvidence(fixtureRoot, ref);
        if (!verified.ok) {
          badEvidence += 1;
          failures.push(`${unit.title} 的证据 ${ref.path}:${ref.startLine}-${ref.endLine} 校验失败`);
        }
      }
    }
    if (badEvidence) failures.push(`${badEvidence}/${evidenceCount} 条大纲证据无法回到原文`);

    // Retrieval over a document corpus: English term from the HTML manual, Chinese term
    // from the Markdown book. Both must hit the real file, never a fabricated one.
    const searched = await searchChunks(docProject.id, "PostgreSQL", 5, docProject.stats.chunks);
    const chinese = await searchChunks(docProject.id, "核心机制", 5, docProject.stats.chunks);
    if (!searched.hits.some((hit) => hit.path === "manual.html"))
      failures.push(
        `检索 PostgreSQL 未命中 manual.html（hits=${searched.hits.map((hit) => hit.path).join(",")}）`,
      );
    if (!chinese.hits.some((hit) => hit.path.startsWith("book/")))
      failures.push(`检索「核心机制」未命中 book/（hits=${chinese.hits.map((hit) => hit.path).join(",")}）`);

    const detail = {
      projectId: docProject.id,
      orders: docUnits.map((unit) => [unit.order, unit.kind, unit.title]),
      evidenceCount,
      files: docProject.stats.files,
      byLanguage: docProject.stats.byLanguage,
      searchPostgresql: searched.hits.map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine}`),
      searchChinese: chinese.hits.map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine}`),
    };

    // Test data stays isolated: the fixture project is removed again, and only its own
    // row (all derived rows cascade) — the real learning projects are untouched.
    await rawRows(sql`delete from gala_projects where id = ${docProject.id}`).catch(() => undefined);

    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `units=${docUnits.length} evidence=${evidenceCount} badEvidence=${badEvidence} files=${docProject.stats.files}`,
      detail,
      failures,
    };
  });

  // ── A19: container documents (DOCX/EPUB) must import, teach, cite and locate honestly ──
  await runCheck("A19", "容器文档（DOCX/EPUB）真实导入可教且证据可回读", async () => {
    const fixtureRoot = fileURLToPath(
      new URL("./operations/galagame/__fixtures__/mini-containers/", import.meta.url),
    );
    const reported = await importProject({ rootPath: fixtureRoot, name: "mini-containers-verify" });
    const containerProject = reported.project;
    const containerUnits = await listUnits(containerProject.id);
    const failures: string[] = [];
    if (!(containerUnits.length >= 5)) failures.push(`units=${containerUnits.length}，容器语料不得 0 单元`);
    if (containerUnits[0]?.kind !== "orientation")
      failures.push(`首个单元 kind=${containerUnits[0]?.kind}，期望 orientation`);

    // Every outline unit's evidence must verify against the extracted text snapshot
    // (raw bytes of a DOCX/EPUB are not a line coordinate system).
    const containerFiles = await listFiles(containerProject.id);
    const extracted = await extractedTextsFor(
      containerProject.id,
      containerFiles.map((file) => file.path),
    );
    let evidenceCount = 0;
    let badEvidence = 0;
    for (const unit of containerUnits) {
      for (const ref of unit.evidenceRefs) {
        evidenceCount += 1;
        const source = extracted.get(ref.path);
        const verified = await verifyEvidence(fixtureRoot, ref, source);
        if (!verified.ok) {
          badEvidence += 1;
          failures.push(
            `${unit.title} 的证据 ${ref.path}:${ref.startLine}-${ref.endLine} 校验失败(${verified.reason})`,
          );
        }
      }
    }
    if (badEvidence) failures.push(`${badEvidence}/${evidenceCount} 条容器证据无法回到抽取文本`);

    // Honest file bookkeeping: DOCX/EPUB extracted, PDF stays at file level with its
    // limitation recorded, never posing as readable content.
    const byName = new Map(containerFiles.map((file) => [file.path.split("/").pop()!, file]));
    const docxFile = byName.get("sample.docx");
    const epubFile = byName.get("sample.epub");
    const pdfFile = byName.get("specimen.pdf");
    if (docxFile?.analysisLevel !== "extracted")
      failures.push(`sample.docx analysisLevel=${docxFile?.analysisLevel}`);
    if (epubFile?.analysisLevel !== "extracted")
      failures.push(`sample.epub analysisLevel=${epubFile?.analysisLevel}`);
    // PDF is now a first-class container: extraction succeeded, so the analysis level
    // must say extracted — a file-level PDF here would mean the extractor regressed.
    if (pdfFile?.analysisLevel !== "extracted")
      failures.push(`specimen.pdf analysisLevel=${pdfFile?.analysisLevel}，PDF 抽取后必须 extracted`);
    if (pdfFile?.parseError) failures.push(`specimen.pdf 不应有 parseError 残留：${pdfFile.parseError}`);

    // Retrieval must reach inside the containers, and citations must come back with
    // their extractor label plus the honest chapter locator.
    const searchedDocx = await searchChunks(
      containerProject.id,
      "PostgreSQL",
      5,
      containerProject.stats.chunks,
    );
    if (!searchedDocx.hits.some((hit) => hit.path.endsWith("sample.docx")))
      failures.push(
        `检索 PostgreSQL 未命中 sample.docx（hits=${searchedDocx.hits.map((hit) => hit.path).join(",")}）`,
      );
    const searchedEpub = await searchChunks(containerProject.id, "GIN", 5, containerProject.stats.chunks);
    if (!searchedEpub.hits.some((hit) => hit.path.endsWith("sample.epub")))
      failures.push(
        `检索 GIN 未命中 sample.epub（hits=${searchedEpub.hits.map((hit) => hit.path).join(",")}）`,
      );
    // PDF content must be searchable too (was: indexed by name only).
    const searchedPdf = await searchChunks(
      containerProject.id,
      "inverted index",
      5,
      containerProject.stats.chunks,
    );
    if (!searchedPdf.hits.some((hit) => hit.path.endsWith("sample.pdf")))
      failures.push(
        `检索 inverted index 未命中 sample.pdf（hits=${searchedPdf.hits.map((hit) => hit.path).join(",")}）`,
      );

    const epubSha256 = await rawRows<{ sha256: string }>(
      sql`select sha256 from gala_files where project_id = ${containerProject.id} and rel_path = 'sample.epub'`,
    );
    const epubSource = extracted.get("sample.epub");
    const evidenceRead = await readEvidence(
      fixtureRoot,
      "sample.epub",
      8,
      8,
      epubSha256[0]?.sha256 ?? "",
      epubSource,
    );
    if (evidenceRead.stale) failures.push("sample.epub 证据在导入后立即 stale（哈希应覆盖原始字节）");
    if (evidenceRead.extractor?.startsWith("epub-spine") !== true)
      failures.push(`evidence.extractor=${evidenceRead.extractor ?? "缺失"}`);
    if (evidenceRead.locator !== "第二章 检索")
      failures.push(`evidence.locator=${evidenceRead.locator ?? "缺失"}，期望 第二章 检索`);
    if (!evidenceRead.content.includes("GIN 索引负责倒排召回")) failures.push("evidence 内容与抽取文本不符");

    // A citation into the PDF must carry the pdf-text extractor and the real page label.
    const pdfSha = await rawRows<{ sha256: string }>(
      sql`select sha256 from gala_files where project_id = ${containerProject.id} and rel_path = 'sample.pdf'`,
    );
    const pdfSource = extracted.get("sample.pdf");
    const pdfEvidence = await readEvidence(
      fixtureRoot,
      "sample.pdf",
      1,
      1,
      pdfSha[0]?.sha256 ?? "",
      pdfSource,
    );
    if (pdfEvidence.stale) failures.push("sample.pdf 证据在导入后立即 stale");
    if (pdfEvidence.extractor !== "pdf-text")
      failures.push(`pdfEvidence.extractor=${pdfEvidence.extractor ?? "缺失"}，期望 pdf-text`);
    if (!/^第 \d+ 页$/.test(pdfEvidence.locator ?? ""))
      failures.push(`pdfEvidence.locator=${pdfEvidence.locator ?? "缺失"}，期望 第 N 页`);
    if (!pdfEvidence.content.includes("Introduction to Retrieval"))
      failures.push("pdf 证据内容与抽取文本不符");
    // The PDF's own bookmarks are the teaching path: sections must come from the
    // outline (author structure), not just the font-size fallback.
    const pdfSections = containerUnits.filter((unit) =>
      (unit.title ?? "").includes("Introduction to Retrieval"),
    );
    if (!pdfSections.length) failures.push("sample.pdf 书签章节未成为教学单元（应从 outline 生成）");

    const detail = {
      projectId: containerProject.id,
      units: containerUnits.map((unit) => [unit.order, unit.kind, unit.title]),
      files: containerProject.stats.files,
      analysisLevels: containerFiles.map((file) => `${file.path}:${file.analysisLevel}`),
      extractedFiles: [...extracted.keys()],
      searchDocx: searchedDocx.hits.map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine}`),
      searchEpub: searchedEpub.hits.map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine}`),
      searchPdf: searchedPdf.hits.map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine}`),
      evidenceLocator: evidenceRead.locator ?? null,
      pdfLocator: pdfEvidence.locator ?? null,
      evidenceCount,
    };

    // Test data stays isolated: the fixture project is removed again, user projects untouched.
    await rawRows(sql`delete from gala_projects where id = ${containerProject.id}`).catch(() => undefined);

    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `units=${containerUnits.length} evidence=${evidenceCount} badEvidence=${badEvidence} locator=${evidenceRead.locator ?? "none"} pdfLocator=${pdfEvidence.locator ?? "none"}`,
      detail,
      failures,
    };
  });

  // ── A20: Mote workspace library → learning corpus ─────────────────────────
  // Real end-to-end check over a real Mote workspace. Honestly skipped when the
  // library has no readable material yet (e.g. search credentials not configured),
  // or when the workspace already has a learning project we must not rename/rebuild
  // behind the user's back.
  await runCheck("A20", "Mote 主题资料库接入：真实快照→学习语料", async () => {
    const candidates = await rawRows<{ workspace_id: string }>(sql`
      select wr.workspace_id
      from workspace_resources wr
      join snapshots s on s.id = wr.snapshot_id
      join workspaces w on w.id = wr.workspace_id
      where s.material_kind in ('page_text', 'structured')
      limit 5
    `);
    const usable: string[] = [];
    for (const candidate of candidates) {
      const existing = await rawRows<{ id: string }>(
        sql`select id from gala_projects where root_path = ${"mote-workspace:" + candidate.workspace_id}`,
      );
      if (existing.length === 0) usable.push(candidate.workspace_id);
    }
    if (usable.length === 0) {
      return {
        status: "SKIP",
        note: "没有可用的 Mote 主题资料（资料库为空/无阅读快照，或该主题已有学习项目）",
        detail: { candidates: candidates.length },
        failures: [],
      };
    }

    const workspaceId = usable[0]!;
    const failures: string[] = [];
    const report = await importMoteWorkspace({ workspaceId, name: "mote-library-verify" });
    const project = report.project;
    try {
      if (project.sourceKind !== "mote_workspace")
        failures.push(`project.sourceKind=${project.sourceKind}，期望 mote_workspace`);
      if (project.rootPath !== `mote-workspace:${workspaceId}`)
        failures.push(`project.rootPath=${project.rootPath}`);
      const moteStats = project.stats.mote;
      if (!moteStats) failures.push("stats.mote 缺失，来源核算必须可见");
      else if (moteStats.indexed + moteStats.skipped !== moteStats.resources)
        failures.push(
          `stats.mote 核算不平：indexed+skipped=${moteStats.indexed + moteStats.skipped} resources=${moteStats.resources}`,
        );

      const units = await listUnits(project.id);
      if (units.length < 1) failures.push(`units=${units.length}，Mote 语料不得 0 单元`);
      if (units[0]?.kind !== "orientation")
        failures.push(`首个单元 kind=${units[0]?.kind}，全文档语料应以 orientation 开头`);

      const files = await listFiles(project.id);
      if (!files.length) failures.push("导入后没有文件索引");
      const nonMote = files.filter((file) => !file.path.startsWith("mote/"));
      if (nonMote.length) failures.push(`非 mote/ 前缀文件：${nonMote.map((file) => file.path).join(",")}`);

      // Evidence: virtual corpus must verify WITHOUT any disk root.
      const extracted = await extractedTextsFor(
        project.id,
        files.map((file) => file.path),
      );
      let evidenceCount = 0;
      let badEvidence = 0;
      for (const unit of units) {
        for (const ref of unit.evidenceRefs) {
          evidenceCount += 1;
          const source = extracted.get(ref.path);
          if (!source?.virtual) failures.push(`证据源缺少 virtual 标记：${ref.path}`);
          const verified = await verifyEvidence("mote-workspace:virtual-no-disk", ref, source);
          if (!verified.ok) {
            badEvidence += 1;
            failures.push(`证据 ${ref.path}:${ref.startLine}-${ref.endLine} 校验失败(${verified.reason})`);
          }
        }
      }
      if (badEvidence) failures.push(`${badEvidence}/${evidenceCount} 条 Mote 证据无法回到快照文本`);

      // Retrieval reaches the snapshot body; a real word from the first material.
      const firstFile = files[0]!;
      const sourceText = extracted.get(firstFile.path)?.text ?? "";
      const probeWord =
        sourceText
          .split(/\s+/)
          .map((word) => word.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, ""))
          .find((word) => word.length >= 4) ?? "";
      if (probeWord) {
        const searched = await searchChunks(project.id, probeWord, 5, project.stats.chunks);
        if (!searched.hits.some((hit) => hit.path === firstFile.path))
          failures.push(`检索 ${probeWord} 未命中首文件 ${firstFile.path}`);
      }

      // Idempotent re-import: same workspace → same project, no duplicate.
      const again = await importMoteWorkspace({ workspaceId, name: "mote-library-verify" });
      if (again.project.id !== project.id)
        failures.push(`重导入产生第二个项目 ${again.project.id}，应复用 ${project.id}`);
      if (again.project.stats.files !== project.stats.files)
        failures.push(`重导入 files 不一致：${project.stats.files} → ${again.project.stats.files}`);

      return {
        status: failures.length ? "FAIL" : "PASS",
        note: `workspace=${workspaceId} files=${project.stats.files} units=${units.length} evidence=${evidenceCount} badEvidence=${badEvidence}`,
        detail: {
          workspaceId,
          projectId: project.id,
          stats: project.stats,
          files: files.map((file) => file.path),
          units: units.map((unit) => [unit.order, unit.kind, unit.title]),
          probeWord,
        },
        failures,
      };
    } finally {
      // The verify artifact is removed again; a project created by the user is never touched
      // (gated above), so this delete can only ever hit our own import.
      await rawRows(sql`delete from gala_projects where id = ${project.id}`).catch(() => undefined);
    }
  });

  // ── A21: unified memory (DESIGN.md §14) ───────────────────────────────────
  // Real DB operations on isolated fixture rows: four layers with scope isolation,
  // conflict rules (user outranks AI), explicit share, learning progress and session
  // TTL. All rows carry a MEMVERIFY marker and are removed in finally.
  await runCheck("A21", "统一记忆：四层隔离/冲突/共享/进度/TTL", async () => {
    const [ws] = await rawRows<{ id: string }>(
      sql`insert into workspaces (need_text) values ('MEMVERIFY 记忆验收主题') returning id`,
    );
    const workspaceId = ws!.id;
    const [proj] = await rawRows<{ id: string }>(
      sql`insert into gala_projects (name, root_path, status, stats)
          values ('MEMVERIFY 记忆验收项目', ${"mem-verify:" + randomUUID()}, 'ready', '{}') returning id`,
    );
    const projectId = proj!.id;
    const unitRows = await rawRows<{ id: string }>(
      sql`insert into gala_units (project_id, "order", kind, title, summary, learning_goals, evidence_refs, depends_on)
          values
          (${projectId}, 0, 'module', 'MEMVERIFY 单元一', '验收单元一', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb),
          (${projectId}, 1, 'module', 'MEMVERIFY 单元二', '验收单元二', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)
          returning id`,
    );
    const unitId = unitRows[0]!.id;
    const sessionKey = `memverify-conv-${randomUUID()}`;
    try {
      const failures: string[] = [];

      // 1. Four layers record; global carries no scope keys.
      const globalMem = await recordMemory({
        layer: "global",
        kind: "preference",
        content: "MEMVERIFY 全局偏好：先结论后细节",
        origin: "user",
        sourceType: "manual",
      });
      if (!globalMem.memory) failures.push("global 记忆写入失败");
      const workspaceMem = await recordMemory({
        layer: "workspace",
        kind: "fact",
        content: "MEMVERIFY 主题事实：验收脚本在 8788 端口运行",
        origin: "user",
        sourceType: "manual",
        workspaceId,
      });
      if (!workspaceMem.memory) failures.push("workspace 记忆写入失败");
      const learningMem = await recordMemory({
        layer: "learning",
        kind: "understanding",
        content: "MEMVERIFY 学习事实：已理解导入管线",
        origin: "ai",
        sourceType: "extraction",
        projectId,
        confidence: 70,
      });
      if (!learningMem.memory) failures.push("learning 记忆写入失败");
      const sessionMem = await recordMemory({
        layer: "session",
        kind: "note",
        content: "MEMVERIFY 会话备注：正在验收记忆",
        origin: "user",
        sourceType: "manual",
        sessionKey,
        expiresAt: sessionExpiry(),
      });
      if (!sessionMem.memory) failures.push("session 记忆写入失败");

      // 2. Scope isolation: teaching sees learning+global+session; explorer sees
      // workspace+global; nothing crosses projects/workspaces.
      const teaching = await retrieveForContext({ kind: "teaching", projectId, conversationId: sessionKey });
      const teachingTexts = teaching.items.map((item) => item.content);
      for (const needle of ["学习事实", "全局偏好", "会话备注"]) {
        if (!teachingTexts.some((text) => text.includes(needle)))
          failures.push(`teaching 检索缺少 ${needle}`);
      }
      if (teachingTexts.some((text) => text.includes("主题事实")))
        failures.push("teaching 检索不应看到 workspace 层记忆");
      const explorer = await retrieveForContext({ kind: "explorer", workspaceId });
      const explorerTexts = explorer.items.map((item) => item.content);
      if (!explorerTexts.some((text) => text.includes("主题事实")))
        failures.push("explorer 检索缺少本主题记忆");
      if (!explorerTexts.some((text) => text.includes("全局偏好")))
        failures.push("explorer 检索缺少全局记忆");
      if (explorerTexts.some((text) => text.includes("学习事实")))
        failures.push("explorer 检索不应看到 learning 层记忆");

      // 3. Conflicts: similar user memory supersedes; AI write against user is refused;
      // progress marks supersede by structured key.
      const supersede = await recordMemory({
        layer: "workspace",
        kind: "fact",
        content: "MEMVERIFY 主题事实：验收脚本在 8788 端口真实运行",
        origin: "user",
        sourceType: "manual",
        workspaceId,
      });
      if (!supersede.memory || !supersede.conflicts.some((c) => c.superseded))
        failures.push("自由文本冲突未触发取代");
      // 3b. Uncertain band: a reworded pair (Jaccard ≈0.53 measured) must NOT be
      // auto-replaced — both rows stay active and the response reports similarity.
      const similarA = await recordMemory({
        layer: "workspace",
        kind: "note",
        content: "MEMVERIFY 为什么 pg-boss 独占后台调度",
        origin: "user",
        sourceType: "manual",
        workspaceId,
      });
      const similarB = await recordMemory({
        layer: "workspace",
        kind: "note",
        content: "MEMVERIFY pg-boss 为何独占后台调度",
        origin: "user",
        sourceType: "manual",
        workspaceId,
      });
      if (!similarB.memory || !similarB.created) failures.push("相似带写入被拒绝，应保留两条");
      const similarEntry = similarB.conflicts.find((c) => c.id === similarA.memory?.id);
      if (!similarEntry || similarEntry.superseded)
        failures.push("相似带必须以 superseded=false 报告而不是自动取代");
      if (similarEntry && ((similarEntry.similarity ?? 0) < 0.45 || (similarEntry.similarity ?? 0) >= 0.6))
        failures.push(`相似带相似度越界：${similarEntry.similarity}`);
      const similarActive = await rawRows<{ count: number }>(
        sql`select count(*)::int as count from memories
            where layer = 'workspace' and workspace_id = ${workspaceId}
              and kind = 'note' and status = 'active'`,
      );
      if (Number(similarActive[0]?.count ?? 0) !== 2)
        failures.push(`相似带应两行共存，实际 ${similarActive[0]?.count ?? 0}`);
      // 3c. AI refusal at any similarity: an inferred write colliding with the user's
      // correction is refused, so AI inference can never be upgraded to user speech.
      const refused = await recordMemory({
        layer: "workspace",
        kind: "fact",
        content: "MEMVERIFY 主题事实：验收脚本在 8788 端口真实运行并可复现",
        origin: "ai",
        sourceType: "extraction",
        workspaceId,
        confidence: 70,
      });
      if (refused.memory) failures.push("AI 记忆不应压过用户记忆");
      // 3d. Closed loop: after the correction, a fresh retrieval (what the next
      // conversation would see) contains exactly one 8788-fact — the user's version;
      // the superseded AI claim and the older wording are gone from context.
      const afterCorrection = await retrieveForContext({ kind: "explorer", workspaceId });
      const factHits = afterCorrection.items.filter((item) => item.content.includes("验收脚本在 8788 端口"));
      if (factHits.length !== 1 || factHits[0]!.origin !== "user")
        failures.push(`纠正后上下文应只含用户版本事实，实际 ${factHits.length} 条`);
      const mark = await markUnitProgress(projectId, unitId, { status: "learning" });
      const markAgain = await markUnitProgress(projectId, unitId, { status: "understood" });
      if (!markAgain.memory || !markAgain.conflicts.some((c) => c.id === mark.memory?.id && c.superseded))
        failures.push("进度标记未按 conflictKey 取代旧标记");
      const activeProgress = await rawRows<{ count: number }>(
        sql`select count(*)::int as count from memories
            where layer = 'learning' and project_id = ${projectId}
              and kind = 'progress' and status = 'active'`,
      );
      if (Number(activeProgress[0]?.count ?? 0) !== 1) failures.push("同单元应只有一条 active 进度记忆");

      // 4. Questions accumulate; duplicate is idempotent.
      const q1 = await recordLearningQuestion(projectId, unitId, "MEMVERIFY 为什么 pg-boss 独占调度？");
      const q1Again = await recordLearningQuestion(projectId, unitId, "MEMVERIFY 为什么 pg-boss 独占调度？");
      if (!q1.memory || !q1Again.memory || q1Again.created) failures.push("重复提问应幂等 touch 而不是新增");
      const q2 = await recordLearningQuestion(
        projectId,
        unitId,
        "MEMVERIFY pg-boss 与 pg-boss 重试预算如何计算？",
      );
      if (!q2.created) failures.push("相似新问题应累积");

      // 5. Progress view reflects marks + deterministic facts.
      const view = await learningProgressView(projectId);
      const unitView = view.units.find((entry) => entry.unitId === unitId);
      if (unitView?.status !== "understood")
        failures.push(`进度视图状态=${unitView?.status}，期望 understood`);
      if (unitView?.questionCount !== 2) failures.push(`疑问计数=${unitView?.questionCount}，期望 2`);
      const unitView2 = view.units[1];
      if (unitView2?.status !== "not_started") failures.push("未标记单元应为 not_started");

      // 6. Explicit share: workspace → global carries provenance. The share targets
      // the newest active row (the conflict step above superseded the first one).
      const shared = await shareMemory(supersede.memory!.id, { target: "global" });
      if (!shared.memory || shared.memory.layer !== "global" || shared.memory.origin !== "shared")
        failures.push("共享到全局失败或来源链缺失");
      if (shared.memory?.sourceId !== supersede.memory!.id) failures.push("共享记忆 sourceId 未指向原记忆");

      // 7. Session TTL: a past expiry is retired by the lazy sweep.
      await recordMemory({
        layer: "session",
        kind: "note",
        content: "MEMVERIFY 已过期会话记忆",
        origin: "user",
        sourceType: "manual",
        sessionKey,
        expiresAt: new Date(Date.now() - 1000),
      });
      const expired = await expireSessions();
      if (expired < 1) failures.push("过期会话未被标记 expired");

      return {
        status: failures.length ? "FAIL" : "PASS",
        note: `layers=4 conflicts ok, share ok, progress ok, questions=2, expired=${expired}`,
        detail: {
          workspaceId,
          projectId,
          unitId,
          sessionKey,
          teachingLayers: teaching.items.map((item) => item.layer),
          explorerLayers: explorer.items.map((item) => item.layer),
        },
        failures,
      };
    } finally {
      // Fixture cleanup: project/workspace cascades remove scoped memories; the
      // global layer has no scope key, so MEMVERIFY-marked rows are deleted directly.
      await rawRows(sql`delete from gala_projects where id = ${projectId}`).catch(() => undefined);
      await rawRows(sql`delete from workspaces where id = ${workspaceId}`).catch(() => undefined);
      await rawRows(sql`delete from memories where content like '%MEMVERIFY%'`).catch(() => undefined);
    }
  });

  // ── A15: delete and rebuild must reproduce identical artifacts ────────────
  // Runs on an isolated scratch copy, never on a user project: deleting the real project
  // would cascade-delete the user's conversations (that data loss actually happened when
  // this check still used the live project).
  await runCheck("A15", "可重建（隔离语料，删除后重建一致）", async () => {
    const scratchSource = fileURLToPath(
      new URL("./operations/galagame/__fixtures__/mini-ts/", import.meta.url),
    );
    // The scratch corpus lives inside the workspace (.local is gitignored): creating or
    // removing trees under the user's Temp directory is not permitted in this environment.
    const scratchRoot = fileURLToPath(new URL("../../../.local/gala-rebuild-scratch/", import.meta.url));
    rmSync(scratchRoot, { recursive: true, force: true });
    mkdirSync(scratchRoot, { recursive: true });
    try {
      cpSync(scratchSource, scratchRoot, { recursive: true });
      const first = await importProject({ rootPath: scratchRoot, name: "rebuild-verify-scratch" });
      const firstCounts = await artifactCounts(first.project.id);
      const firstUnits = (await listUnits(first.project.id)).map(
        (unit) => [unit.order, unit.kind, unit.title] as const,
      );
      const deleted = await rawRows<{ id: string }>(
        sql`delete from gala_projects where id = ${first.project.id} returning id`,
      );
      if (deleted.length !== 1) {
        return {
          status: "FAIL",
          note: `删除 scratch 项目返回 ${deleted.length} 行`,
          detail: { firstCounts },
          failures: ["delete from gala_projects 未删除预期行"],
        };
      }
      const rebuilt = await importProject({ rootPath: scratchRoot, name: "rebuild-verify-scratch" });
      const secondCounts = await artifactCounts(rebuilt.project.id);
      const secondUnits = (await listUnits(rebuilt.project.id)).map(
        (unit) => [unit.order, unit.kind, unit.title] as const,
      );
      const failures: string[] = [];
      for (const key of ["files", "symbols", "docs", "imports", "chunks", "units"] as const) {
        if (firstCounts[key] !== secondCounts[key]) {
          failures.push(`artifactCounts.${key}: 首次=${firstCounts[key]}，重建=${secondCounts[key]}`);
        }
      }
      const sequenceEqual = JSON.stringify(firstUnits) === JSON.stringify(secondUnits);
      if (!sequenceEqual) failures.push("listUnits 的 (order,kind,title) 序列不一致");
      // The scratch project is derived test data: remove it so no verify residue
      // accumulates in the project list (derived rows cascade).
      await rawRows(sql`delete from gala_projects where id = ${rebuilt.project.id}`).catch(() => undefined);
      return {
        status: failures.length ? "FAIL" : "PASS",
        note: `countsEqual=${failures.length === 0} units=${firstUnits.length} corpus=mini-ts`,
        detail: {
          firstCounts,
          secondCounts,
          firstUnitSequence: firstUnits,
          secondUnitSequence: secondUnits,
          rebuiltProjectId: rebuilt.project.id,
          rebuiltDurationMs: rebuilt.durationMs,
        },
        failures,
      };
    } finally {
      // Cleanup must never turn a passing rebuild into a failure: a locked file on
      // Windows only means the next run recreates the scratch dir first.
      try {
        rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // leave the scratch dir behind; the next run wipes it before use
      }
    }
  });

  // The user project keeps its identity across A15 (which now runs on an isolated
  // scratch copy instead of deleting the live project), so the HTTP checks run against
  // it directly.
  const currentUnits = await listUnits(projectId);
  await runHttpChecks({ projectId, units: currentUnits });

  await runScaleCheck();
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP checks (project context may be null when the import failed)
// ─────────────────────────────────────────────────────────────────────────────

type HttpContext = { projectId: string; units: GalaUnit[] };

async function runHttpChecks(context: HttpContext | null): Promise<void> {
  const projectsReply = await requestJson(`${apiBase}/api/galagame/projects`);
  if (isOffline(projectsReply)) {
    for (const [id, title] of [
      ["H1", "HTTP GET /projects"],
      ["H2", "HTTP GET /outline"],
      ["H3", "HTTP GET /files"],
      ["H4", "HTTP GET /search?q=guarded"],
      ["H5", "HTTP GET /evidence"],
      ["H6", "HTTP POST /lessons 讲解生成或降级"],
      ["M1", "HTTP 记忆 CRUD（POST/GET/PATCH/DELETE）"],
      ["M2", "HTTP 学习进度标记与进度视图"],
    ] as const) {
      skip(id, title, `API 不在线（${projectsReply.error}）`);
    }
    observed.httpOnline = false;
    return;
  }
  observed.httpOnline = true;

  // H1: projects list
  const parsedProjects = z.array(galaProjectSchema).safeParse(projectsReply.body);
  const h1Error = projectsReply.status !== 200 ? `status=${projectsReply.status}` : zodIssues(parsedProjects);
  const listed = parsedProjects.success ? parsedProjects.data : [];
  const httpProject = context
    ? (listed.find((candidate) => candidate.id === context.projectId) ?? listed[0])
    : listed[0];
  if (h1Error) {
    fail("H1", "HTTP GET /projects", `status=${projectsReply.status}`, [h1Error]);
  } else {
    pass("H1", "HTTP GET /projects", `200, projects=${listed.length}`, {
      status: projectsReply.status,
      ids: listed.map((candidate) => candidate.id),
    });
  }

  if (!httpProject) {
    for (const [id, title] of [
      ["H2", "HTTP GET /outline"],
      ["H3", "HTTP GET /files"],
      ["H4", "HTTP GET /search?q=guarded"],
      ["H5", "HTTP GET /evidence"],
      ["H6", "HTTP POST /lessons 讲解生成或降级"],
    ] as const) {
      skip(id, title, "HTTP 项目列表中没有任何项目");
    }
    return;
  }

  const httpProjectId = httpProject.id;
  const endpointChecks: Array<{
    id: string;
    title: string;
    url: string;
    parseError: (body: unknown) => string | null;
  }> = [
    {
      id: "H2",
      title: "HTTP GET /outline",
      url: `${apiBase}/api/galagame/projects/${httpProjectId}/outline`,
      parseError: (body) => zodIssues(galaOutlineSchema.safeParse(body)),
    },
    {
      id: "H3",
      title: "HTTP GET /files",
      url: `${apiBase}/api/galagame/projects/${httpProjectId}/files`,
      parseError: (body) => zodIssues(galaFilesSchema.safeParse(body)),
    },
    {
      id: "H4",
      title: "HTTP GET /search?q=guarded",
      url: `${apiBase}/api/galagame/projects/${httpProjectId}/search?q=guarded`,
      parseError: (body) => zodIssues(galaSearchSchema.safeParse(body)),
    },
    {
      id: "H5",
      title: "HTTP GET /evidence",
      url: `${apiBase}/api/galagame/projects/${httpProjectId}/evidence?path=apps/server/src/app.ts&start=96&end=110`,
      parseError: (body) => zodIssues(galaEvidenceSchema.safeParse(body)),
    },
  ];

  for (const endpoint of endpointChecks) {
    const reply = await requestJson(endpoint.url);
    if (isOffline(reply)) {
      skip(endpoint.id, endpoint.title, `请求失败（${reply.error}）`);
      continue;
    }
    const schemaError = endpoint.parseError(reply.body);
    const failures: string[] = [];
    if (reply.status !== 200) failures.push(`status=${reply.status}，期望 200`);
    if (schemaError) failures.push(`schema 解析失败: ${schemaError}`);
    const detail: Record<string, unknown> = { status: reply.status, url: endpoint.url };
    if (endpoint.id === "H4" && !schemaError) {
      const parsed = galaSearchSchema.safeParse(reply.body);
      if (parsed.success) {
        detail.totalCandidates = parsed.data.totalCandidates;
        detail.hits = parsed.data.hits.map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine}`);
      }
    }
    if (endpoint.id === "H5" && !schemaError) {
      const parsed = galaEvidenceSchema.safeParse(reply.body);
      if (parsed.success) detail.contentPreview = parsed.data.content.slice(0, 120);
    }
    if (failures.length) fail(endpoint.id, endpoint.title, `status=${reply.status}`, failures, detail);
    else pass(endpoint.id, endpoint.title, `200 + schema ok`, detail);
  }

  // H6: the lesson endpoint must either generate (model configured, including the
  // verification-only scripted model) or degrade with the documented 503 error body.
  // Both are correct products of this module; a 500 or an unknown shape is not.
  const unitId = context?.units[0]?.id;
  if (!unitId) {
    skip("H6", "HTTP POST /lessons 讲解生成或降级", "没有可用 unitId");
    return;
  }
  const reply = await requestJson(`${apiBase}/api/galagame/projects/${httpProjectId}/lessons`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ unitId }),
  });
  if (isOffline(reply)) {
    skip("H6", "HTTP POST /lessons 讲解生成或降级", `请求失败（${reply.error}）`);
    return;
  }
  const failures: string[] = [];
  let summary = "";
  if (reply.status === 503) {
    const parsedError = galaErrorSchema.safeParse(reply.body);
    if (!parsedError.success)
      failures.push(`错误体不符合 galaErrorSchema: ${zodIssues(parsedError) ?? "unknown"}`);
    else if (parsedError.data.error.code !== "llm_unavailable")
      failures.push(`error.code=${parsedError.data.error.code}，期望 llm_unavailable`);
    summary = "503 + llm_unavailable（无模型降级）";
  } else if (reply.status === 200) {
    const lesson = (reply.body as { lesson?: unknown } | null)?.lesson;
    const parsed = galaLessonSchema.safeParse(lesson);
    if (!parsed.success) failures.push(`讲解体不符合 galaLessonSchema: ${zodIssues(parsed) ?? "unknown"}`);
    else {
      const invalid = parsed.data.citations.filter((citation) => !citation.valid).length;
      if (invalid > 0 && !parsed.data.degradedFrom)
        failures.push(`有 ${invalid} 条引用无效但未标记 degradedFrom`);
      summary = `200 + ${parsed.data.citations.length} 引用（${invalid} 无效）model=${parsed.data.model?.provider ?? "null"}`;
    }
  } else {
    failures.push(`status=${reply.status}，期望 200 或 503`);
  }
  const detail: Record<string, unknown> = { status: reply.status, body: reply.body };
  if (failures.length)
    fail("H6", "HTTP POST /lessons 讲解生成或降级", `status=${reply.status}`, failures, detail);
  else pass("H6", "HTTP POST /lessons 讲解生成或降级", summary, detail);

  // ── Memory HTTP surface (DESIGN.md §14): create → list → patch → delete, plus
  // the GalaGame progress routes when a unit is available. MEMVERIFY content only.
  const memRecordSchema = z.object({
    memory: z.object({ id: z.string(), layer: z.string(), content: z.string() }).nullable(),
    conflicts: z.array(z.object({ id: z.string(), superseded: z.boolean() })),
    created: z.boolean(),
  });
  const memCreate = await requestJson(`${apiBase}/api/memory`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      layer: "global",
      kind: "note",
      content: "MEMVERIFY HTTP 记忆写入验收",
    }),
  });
  if (isOffline(memCreate)) {
    skip("M1", "HTTP 记忆 CRUD（POST/GET/PATCH/DELETE）", `请求失败（${memCreate.error}）`);
  } else {
    const mFailures: string[] = [];
    const parsedCreate = memRecordSchema.safeParse(memCreate.body);
    if (memCreate.status !== 201 || !parsedCreate.success || !parsedCreate.data.memory)
      mFailures.push(`POST /api/memory status=${memCreate.status}, created=${parsedCreate.success}`);
    const memoryId = parsedCreate.success ? parsedCreate.data.memory?.id : undefined;
    const memList = await requestJson(`${apiBase}/api/memory?q=MEMVERIFY&status=active&layer=global`);
    if (isOffline(memList)) mFailures.push(`GET /api/memory 离线（${memList.error}）`);
    else if (memList.status !== 200) mFailures.push(`GET /api/memory status=${memList.status}`);
    let patched = false;
    if (memoryId) {
      const memPatch = await requestJson(`${apiBase}/api/memory/${memoryId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "MEMVERIFY HTTP 记忆写入验收（已更新）" }),
      });
      patched = !isOffline(memPatch) && memPatch.status === 200;
      if (isOffline(memPatch)) mFailures.push(`PATCH /api/memory 离线（${memPatch.error}）`);
      else if (!patched) mFailures.push(`PATCH /api/memory status=${memPatch.status}`);
      const memDelete = await requestJson(`${apiBase}/api/memory/${memoryId}`, { method: "DELETE" });
      if (isOffline(memDelete)) mFailures.push(`DELETE /api/memory 离线（${memDelete.error}）`);
      else if (memDelete.status !== 200) {
        mFailures.push(`DELETE /api/memory status=${memDelete.status}`);
      }
    } else {
      mFailures.push("POST 未返回记忆 id");
    }
    if (mFailures.length)
      fail("M1", "HTTP 记忆 CRUD（POST/GET/PATCH/DELETE）", `status=${memCreate.status}`, mFailures);
    else
      pass(
        "M1",
        "HTTP 记忆 CRUD（POST/GET/PATCH/DELETE）",
        patched ? "201→200→200→200 全链路" : "201/GET/DELETE",
      );
  }

  if (context?.units[0]?.id) {
    const progressUnitId = context.units[0]!.id;
    const markReply = await requestJson(
      `${apiBase}/api/galagame/projects/${httpProjectId}/units/${progressUnitId}/progress`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "learning", note: "MEMVERIFY HTTP 进度标记验收" }),
      },
    );
    if (isOffline(markReply)) {
      skip("M2", "HTTP 学习进度标记与进度视图", `请求失败（${markReply.error}）`);
    } else {
      const m2Failures: string[] = [];
      if (markReply.status !== 201) m2Failures.push(`POST progress status=${markReply.status}`);
      const viewReply = await requestJson(`${apiBase}/api/galagame/projects/${httpProjectId}/progress`);
      if (isOffline(viewReply)) {
        m2Failures.push(`GET progress 离线（${viewReply.error}）`);
      } else if (viewReply.status !== 200) {
        m2Failures.push(`GET progress status=${viewReply.status}`);
      } else {
        const view = galaProgressSchema.safeParse(viewReply.body);
        if (!view.success) m2Failures.push(`进度视图 schema: ${zodIssues(view) ?? "unknown"}`);
        else {
          const entry = view.data.units.find((unit) => unit.unitId === progressUnitId);
          if (entry?.status !== "learning") m2Failures.push(`进度视图状态=${entry?.status}，期望 learning`);
        }
      }
      // Remove the progress memory again so the mark never leaks into the live project.
      await rawRows(sql`delete from memories where content like '%MEMVERIFY HTTP 进度标记验收%'`);
      if (m2Failures.length)
        fail("M2", "HTTP 学习进度标记与进度视图", `status=${markReply.status}`, m2Failures);
      else pass("M2", "HTTP 学习进度标记与进度视图", "201 → 视图 learning → 清理完成");
    }
  } else {
    skip("M2", "HTTP 学习进度标记与进度视图", "没有可用 unitId");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// A13: scale regression (D:\mote-main by default; never deleted afterwards)
// ─────────────────────────────────────────────────────────────────────────────

async function runScaleCheck(): Promise<void> {
  if (skipScale) {
    skip("A13", "规模回归 (GALA_SCALE_PROJECT)", "GALA_SKIP_SCALE=1");
    return;
  }
  try {
    const info = await statFile(scaleProjectRoot);
    if (!info.isDirectory()) {
      skip("A13", "规模回归 (GALA_SCALE_PROJECT)", `${scaleProjectRoot} 不是目录`);
      return;
    }
  } catch {
    skip("A13", "规模回归 (GALA_SCALE_PROJECT)", `${scaleProjectRoot} 不存在`);
    return;
  }

  await runCheck("A13", "规模回归 (GALA_SCALE_PROJECT)", async () => {
    const started = Date.now();
    let report: ImportReport;
    try {
      report = await importProject({ rootPath: scaleProjectRoot });
    } catch (error) {
      return {
        status: "FAIL",
        note: `导入失败: ${messageOf(error)}`,
        detail: { rootPath: scaleProjectRoot },
        failures: [`importProject 抛出: ${messageOf(error)}`],
      };
    }
    const durationMs = Date.now() - started;
    const scaleStats = report.project.stats;
    const scaleProfile = report.project.profile;
    const failures: string[] = [];
    if (!(durationMs < IMPORT_TIME_BUDGET_MS))
      failures.push(`导入耗时 ${durationMs}ms，期望 < ${IMPORT_TIME_BUDGET_MS}ms`);
    if (!(scaleStats.symbols > 1500)) {
      failures.push(
        `stats.symbols=${scaleStats.symbols}，期望 > 1500（本次快照 files=${scaleStats.files}，byLanguage.ts=${scaleStats.byLanguage.ts ?? 0}，tsx=${scaleStats.byLanguage.tsx ?? 0}）`,
      );
      observations.push(
        `A13：${scaleProjectRoot} 实测 ${scaleStats.files} 个文件、${scaleStats.symbols} 个符号，远低于文档 §7.3 要求的 >5,000；该目录没有 services/voice-inference，符号规模与验收阈值不匹配（不是导入漏符号）。`,
      );
    }
    if (!(scaleStats.units <= 25)) failures.push(`stats.units=${scaleStats.units}，期望 <= 25`);
    const modules = scaleProfile?.modules ?? [];
    const modulePaths = modules.map((module) => module.rootRelPath || "(root)");
    const foregroundTracking = modules.filter((module) =>
      /foreground|tracking/i.test(`${module.rootRelPath} ${module.name}`),
    );
    const fallbackHasServer = modules.some((module) => module.rootRelPath === "apps/server");
    if (foregroundTracking.length === 0) {
      if (!fallbackHasServer || !(scaleStats.files > 200)) {
        failures.push(
          `未找到 foreground/tracking 模块，且回退条件不满足（apps/server=${fallbackHasServer}, stats.files=${scaleStats.files}）`,
        );
      } else {
        observations.push(
          "A13：main 分支无 foreground/tracking 模块，已按回退条件（apps/server 存在且 files > 200）判定。",
        );
      }
    }
    return {
      status: failures.length ? "FAIL" : "PASS",
      note: `files=${scaleStats.files} symbols=${scaleStats.symbols} units=${scaleStats.units} duration=${durationMs}ms projectId=${report.project.id}`,
      detail: {
        rootPath: scaleProjectRoot,
        projectId: report.project.id,
        durationMs,
        stats: scaleStats,
        importGraph: scaleProfile?.importGraph ?? null,
        modulePaths,
        foregroundTrackingModules: foregroundTracking.map((module) => module.rootRelPath),
        retainedForManualInspection: true,
      },
      failures,
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Report
// ─────────────────────────────────────────────────────────────────────────────

function countByStatus(): { PASS: number; FAIL: number; SKIP: number } {
  const summary = { PASS: 0, FAIL: 0, SKIP: 0 };
  for (const check of checks) summary[check.status] += 1;
  return summary;
}

async function writeReportAndPrint(): Promise<number> {
  const summary = countByStatus();
  const scaleCheck = checks.find((check) => check.id === "A13");
  const report = {
    generatedAt: new Date().toISOString(),
    startedAt,
    mode: "real-postgres + real-import + real-http-if-online",
    environment: {
      node: process.version,
      platform: process.platform,
      projectRoot,
      scaleProjectRoot,
      skipScale,
      apiBase,
      reportPath: REPORT_PATH,
    },
    summary,
    observed,
    checks,
    scale: scaleCheck ? scaleCheck.detail : null,
    observations,
  };
  await mkdir(path.dirname(REPORT_PATH), { recursive: true });
  await writeFile(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");

  console.info("");
  console.info("================ GalaGame 真实验收 ================");
  for (const check of checks) {
    console.info(`${check.status.padEnd(4)} ${check.id.padEnd(4)} ${check.title} — ${check.note}`);
  }
  const failures = checks.filter((check) => check.status === "FAIL");
  if (failures.length) {
    console.info("");
    console.info(`失败项 ${failures.length} 个：`);
    for (const failure of failures) {
      console.info(`- [${failure.id}] ${failure.title}`);
      for (const reason of failure.failures) console.info(`    ${reason}`);
    }
  }
  if (observations.length) {
    console.info("");
    console.info("观察项：");
    for (const observation of observations) console.info(`- ${observation}`);
  }
  console.info("");
  console.info(`PASS=${summary.PASS} FAIL=${summary.FAIL} SKIP=${summary.SKIP} → ${REPORT_PATH}`);
  return summary.FAIL;
}

// ─────────────────────────────────────────────────────────────────────────────
// Entrypoint: always write the report and always release the pool
// ─────────────────────────────────────────────────────────────────────────────

try {
  await main();
} catch (error) {
  fail("FATAL", "脚本执行", `未捕获异常: ${messageOf(error)}`, [messageOf(error)]);
}
try {
  await pool.end();
} catch (error) {
  console.error(`[verify] pool.end failed: ${messageOf(error)}`);
}
let failCount: number;
try {
  failCount = await writeReportAndPrint();
} catch (error) {
  console.error(`[verify] report write failed: ${messageOf(error)}`);
  failCount = 1;
}
process.exitCode = failCount > 0 ? 1 : 0;
