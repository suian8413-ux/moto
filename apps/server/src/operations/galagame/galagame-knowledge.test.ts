/**
 * GalaGame 离线单测：tokens/切片（验收 U6）与证据/引用（U7）。
 *
 * 说明：`teach/citations.ts` 在模块加载期会经 `knowledge/search.ts` 间接引入
 * `db/client.ts` —— 那里只构造一个惰性的 `pg.Pool`，不会建立连接、不会执行任何 SQL；
 * 本文件只调用纯函数，测试进程结束时没有悬挂句柄，因此仍然完全离线。
 * `store.ts` / `llm.ts` / `api.ts` 不在此导入。
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { MAX_CHUNKS, buildChunks, truncateChunkText } from "./knowledge/chunker.js";
import {
  clampLine,
  makeEvidence,
  readEvidence,
  resolveInside,
  verifyEvidence,
} from "./knowledge/evidence.js";
import { nameParts, tokenize } from "./knowledge/tokens.js";
import { citationKey, invalidSummary, parseCitations } from "./teach/citations.js";
import { sha256 } from "./ingest/fingerprint.js";
import { parseFile } from "./parse/registry.js";
import { scanProject } from "./ingest/scanner.js";

const FIXTURE_DIR = fileURLToPath(new URL("./__fixtures__/mini-ts/", import.meta.url));

// ---------------------------------------------------------------------------
// U6 — tokens 与切片
// ---------------------------------------------------------------------------

test("U6 tokenize 大小写归一、CJK 产出 bigram、去重与上限", () => {
  assert.deepEqual(tokenize("Hello World"), ["hello", "world"]);
  assert.deepEqual(tokenize("Hello hello"), ["hello"], "同一 token 只出现一次");
  // CJK 没有空格：整段 + 相邻 bigram 都要产出，索引与查询才能命中。
  assert.deepEqual(tokenize("知识图谱"), ["知识图谱", "知识", "识图", "图谱"]);
  assert.deepEqual(tokenize("知识 图谱"), ["知识", "图谱"]);
  assert.deepEqual(tokenize("知"), ["知"]);
  assert.deepEqual(tokenize(""), []);
  // 超长 token 丢弃；单次最多 400 个 token。
  assert.deepEqual(tokenize("a".repeat(65)), []);
  const many = tokenize(Array.from({ length: 500 }, (_, index) => `word${index}`).join(" "));
  assert.equal(many.length, 400);
  assert.equal(new Set(many).size, 400);

  assert.deepEqual(nameParts("GreetingService"), ["greeting", "service"]);
  assert.deepEqual(nameParts("parse_package_json"), ["parse", "package", "json"]);
  assert.deepEqual(nameParts("MAX_UNITS"), ["max", "units"]);
  assert.deepEqual(nameParts("run-state"), ["run", "state"]);
});

test("U6 truncateChunkText 不超 1200 字符且保留首尾", () => {
  assert.equal(truncateChunkText(["a", "b", "c", "d"], 2, 4), "b\nc\nd");
  const exact = "y".repeat(1200);
  assert.equal(truncateChunkText([exact], 1, 1), exact, "恰好 1200 字符不截断");

  const long = truncateChunkText(["x".repeat(3000), "tail"], 1, 2);
  assert.ok(long.length <= 1200, "截断后必须 ≤ 1200 字符");
  assert.equal(long.length, 1198, "头部 720 + 分隔 3 + 尾部 475");
  assert.ok(long.startsWith("x".repeat(720)));
  assert.ok(long.endsWith("tail"));
  assert.ok(long.includes("\n…\n"));
});

test("U6 切片行号来自真实文件范围，符号与文档 section 各自成块", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const chunks = buildChunks(scan.files, parsed);
  const byPath = new Map(scan.files.map((file) => [file.relPath, file]));

  assert.ok(chunks.length > 0);
  assert.ok(chunks.length < MAX_CHUNKS);
  for (const chunk of chunks) {
    const file = byPath.get(chunk.relPath);
    assert.ok(file, `${chunk.relPath} 必须来自扫描结果`);
    assert.ok(chunk.startLine >= 1, `${chunk.relPath}:${chunk.startLine} 行号必须 1-based`);
    assert.ok(chunk.endLine >= chunk.startLine);
    assert.ok(chunk.text.length <= 1200);
    assert.ok(chunk.tokens.length > 0);
  }

  // 符号切片文本正好是它声明的行范围。
  const appFile = byPath.get("src/app.ts");
  assert.ok(appFile?.text);
  const appLines = appFile.text.split(/\r?\n/);
  const budgetChunk = chunks.find(
    (chunk) => chunk.relPath === "src/app.ts" && chunk.symbolName === "validateBudget",
  );
  assert.ok(budgetChunk);
  assert.equal(budgetChunk.kind, "symbol");
  assert.equal(budgetChunk.symbolKind, "function");
  assert.equal(budgetChunk.startLine, 25);
  assert.equal(budgetChunk.text, appLines.slice(24, 27).join("\n"));

  // Markdown 每个 section 一个切片；围栏里的 # 没有多出 section。
  const docChunks = chunks.filter((chunk) => chunk.relPath === "docs/README.md");
  assert.deepEqual(
    docChunks.map((chunk) => [chunk.kind, chunk.startLine, chunk.endLine, chunk.symbolName]),
    [
      ["doc_section", 1, 4, "Mini TS fixture"],
      ["doc_section", 5, 14, "Getting started"],
      ["doc_section", 15, 18, "Configuration"],
      ["doc_section", 19, 25, "Architecture"],
      ["doc_section", 26, 28, "Maintenance"],
    ],
  );

  // 既无符号也无 section 的文件用头部兜底，仍然可检索。
  const packageChunk = chunks.find((chunk) => chunk.relPath === "package.json");
  assert.ok(packageChunk);
  assert.equal(packageChunk.kind, "file_head");
  assert.equal(packageChunk.startLine, 1);
});

test("U6 切片不越界：任何切片的 endLine 都不得超过该文件的行数", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const chunks = buildChunks(scan.files, parsed);
  const byPath = new Map(scan.files.map((file) => [file.relPath, file]));

  // `scannedFile.lines` 由 countLines 给出（结尾换行不额外算一行），切片行号必须落在同一坐标系内。
  const offenders = chunks
    .filter((chunk) => {
      const file = byPath.get(chunk.relPath);
      return file !== undefined && chunk.endLine > file.lines;
    })
    .map(
      (chunk) =>
        `${chunk.relPath}:${chunk.startLine}-${chunk.endLine}（扫描行数 ${byPath.get(chunk.relPath)?.lines}）`,
    );
  assert.deepEqual(offenders, []);
});

// ---------------------------------------------------------------------------
// U7 — 证据与引用
// ---------------------------------------------------------------------------

test("U7 makeEvidence 行号被 clamp 到文件行数内、sha256 长度 64", () => {
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256(Buffer.from("abc")), sha256("abc"));
  assert.equal(sha256("").length, 64);

  const source = { relPath: "src/x.ts", sha256: sha256("abc"), lines: 10 };
  const clamped = makeEvidence(source, "symbol", 50, 99);
  assert.equal(clamped.path, "src/x.ts");
  assert.equal(clamped.startLine, 10, "超出文件行数的 startLine 收到最后一行");
  assert.equal(clamped.endLine, 10);
  assert.equal(clamped.sha256, source.sha256);
  assert.equal(clamped.sha256.length, 64);
  assert.equal(clamped.excerpt, undefined);

  const low = makeEvidence(source, "file", -5, 0);
  assert.equal(low.startLine, 1);
  assert.equal(low.endLine, 1);
  // endLine 早于 startLine 时被抬到 startLine，绝不产生反向区间。
  const reversed = makeEvidence(source, "file", 8, 3);
  assert.equal(reversed.startLine, 8);
  assert.equal(reversed.endLine, 8);

  assert.equal(clampLine(0, 10), 1);
  assert.equal(clampLine(99, 10), 10);
  assert.equal(clampLine(Number.NaN, 10), 1);
  assert.equal(clampLine(2.7, 10), 2);
  assert.equal(clampLine(1, 0), 1);

  const excerpted = makeEvidence(source, "doc_section", 1, 2, "z".repeat(500));
  assert.equal(excerpted.excerpt?.length, 400);
  assert.ok(excerpted.excerpt?.endsWith("…"));
});

test("U7 resolveInside 拒绝 ../ 逃逸", () => {
  const root = path.join(os.tmpdir(), "gala-root");
  assert.equal(resolveInside(root, "src/app.ts"), path.resolve(root, "src/app.ts"));
  for (const escape of ["../secret", "a/../../b", "..\\secret", "  "]) {
    assert.throws(
      () => resolveInside(root, escape),
      { name: "GalaError", code: "invalid_input" },
      `${JSON.stringify(escape)} 必须被拒绝`,
    );
  }
});

test("U7 verifyEvidence 在原文被篡改后返回 hash_changed，缺失/越界各有 reason", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gala-evidence-"));
  const file = path.join(root, "src", "app.ts");
  const original = "export const a = 1;\nexport const b = 2;\n";
  const ref = {
    kind: "file" as const,
    path: "src/app.ts",
    startLine: 1,
    endLine: 2,
    sha256: sha256(original),
  };
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, original, "utf8");
    assert.deepEqual(await verifyEvidence(root, ref), { ok: true });

    const read = await readEvidence(root, "src/app.ts", 1, 2, ref.sha256);
    assert.equal(read.stale, false);
    assert.equal(read.expected, ref.sha256);
    assert.equal(read.content, "export const a = 1;\nexport const b = 2;");
    assert.equal(read.fileLines, 3);

    assert.deepEqual(await verifyEvidence(root, { ...ref, endLine: 99 }), {
      ok: false,
      reason: "out_of_range",
    });

    await fs.writeFile(file, `${original}export const c = 3;\n`, "utf8");
    assert.deepEqual(await verifyEvidence(root, ref), { ok: false, reason: "hash_changed" });

    await fs.rm(file);
    assert.deepEqual(await verifyEvidence(root, ref), { ok: false, reason: "missing" });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("U7 parseCitations 能解析 [a/b.ts:12-34] 与 [a/b.ts:12] 并去重", () => {
  const text = "见 [a/b.ts:12-34] 与 [a/b.ts:12]，重复引用 [a/b.ts:12-34]，反斜杠 [src\\app.ts:3-4]。";
  const citations = parseCitations(text);
  assert.deepEqual(citations, [
    { path: "a/b.ts", startLine: 12, endLine: 34 },
    { path: "a/b.ts", startLine: 12, endLine: 12 },
    { path: "src/app.ts", startLine: 3, endLine: 4 },
  ]);
  assert.equal(citationKey(citations[0]!), "a/b.ts:12-34");
  assert.deepEqual(parseCitations("没有引用的正文"), []);
  // 结束行早于起始行时归一到单行，不产生反向区间。
  assert.deepEqual(parseCitations("[a/b.ts:34-12]"), [{ path: "a/b.ts", startLine: 34, endLine: 34 }]);

  const summary = invalidSummary([
    { path: "a/b.ts", startLine: 1, endLine: 2, valid: false, reason: "missing" },
    { path: "c/d.ts", startLine: 3, endLine: 4, valid: true, reason: "ok" },
    { path: "e/f.ts", startLine: 5, endLine: 6, valid: false },
  ]);
  assert.equal(summary, "a/b.ts:1-2（missing）、e/f.ts:5-6（invalid）");
});
