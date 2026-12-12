/**
 * Mote library → GalaGame corpus: synthesis + virtual evidence (offline unit tests).
 *
 * These cover the pure seam between Mote (library.ts, DB-backed) and GalaGame
 * (import.ts). The DB-backed end-to-end path is verified by the acceptance
 * script's A20 check, which honestly SKIPS when no Mote workspace has material.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readEvidence, verifyEvidence } from "./knowledge/evidence.js";
import { verifyCitations } from "./teach/citations.js";
import {
  moteMaterialsToFiles,
  moteResourceTitleOf,
  moteWorkspaceRoot,
  workspaceIdOfRoot,
} from "./mote-source.js";
import type { WorkspaceMaterial } from "../library.js";
import { parseFile } from "./parse/registry.js";
import { buildChunks } from "./knowledge/chunker.js";

function material(overrides: Partial<WorkspaceMaterial> & { resourceId: string }): WorkspaceMaterial {
  return {
    canonicalUrl: "https://example.com/article",
    title: "示例文章",
    kind: "article",
    materialKind: "page_text",
    snapshotId: "00000000-0000-0000-0000-000000000000",
    fingerprint: "abc123",
    body: "正文第一行。\n正文第二行。",
    discoveredAt: new Date("2026-12-12T00:00:00Z"),
    ...overrides,
  };
}

test("M1 moteWorkspaceRoot 是稳定虚拟身份", () => {
  assert.equal(
    moteWorkspaceRoot("7b0e1a1e-1111-4222-8333-444455556666"),
    "mote-workspace:7b0e1a1e-1111-4222-8333-444455556666",
  );
});

test("M2 page_text 语料合成：标题成为文档标题，md 走文档路径", () => {
  const { files, skipped } = moteMaterialsToFiles([material({ resourceId: "r1" })]);
  assert.equal(skipped.length, 0);
  const file = files[0]!;
  assert.match(file.relPath, /^mote\/r1\/示例文章\.md$/);
  assert.equal(file.role, "doc");
  assert.equal(file.language, "md");
  assert.equal(file.analysisLevel, "structure");
  assert.equal(file.lines, 4); // # title + blank + 2 body lines
  assert.ok(file.text !== null);
  assert.equal(file.text.split("\n")[0], "# 示例文章");
  assert.ok(file.documentBytes === null);
  assert.ok(file.sha256.length === 64);

  // It must flow through the document pipeline exactly like a scanned md file.
  const parsedFile = parseFile(file);
  assert.equal(parsedFile.document, null); // plain md is not a container
  assert.ok(parsedFile.sections.length >= 1, "md 标题应产出章节");
  assert.equal(parsedFile.sections[0]!.title, "示例文章");
  const chunks = buildChunks([file], new Map([[file.relPath, parsedFile]]));
  assert.ok(
    chunks.some((chunk) => chunk.kind === "doc_section"),
    "应产出文档章节分块",
  );
  assert.ok(chunks.some((chunk) => chunk.tokens.includes("示例") || chunk.tokens.includes("正文")));
});

test("M3 structured 语料：合法 JSON 记 json，非 JSON 诚实记 text", () => {
  const json = moteMaterialsToFiles([
    material({ resourceId: "r2", materialKind: "structured", body: '{"a":1}' }),
  ]);
  assert.equal(json.files[0]!.language, "json");
  assert.equal(json.files[0]!.role, "config");
  assert.equal(json.files[0]!.text, '{"a":1}', "structured 正文逐字保留，不合成标题");

  const text = moteMaterialsToFiles([
    material({ resourceId: "r3", materialKind: "structured", body: "not json at all" }),
  ]);
  assert.equal(text.files[0]!.language, "text");
});

test("M4 空正文与重复资源被跳过且计数，不伪造覆盖率", () => {
  const { files, skipped } = moteMaterialsToFiles([
    material({ resourceId: "r4", body: "  \n\t " }),
    material({ resourceId: "r5" }),
    material({ resourceId: "r5", body: "again" }),
  ]);
  assert.equal(files.length, 1);
  assert.deepEqual(
    skipped.map((entry) => entry.reason),
    ["empty snapshot body", "duplicate resource"],
  );
});

test("M5 标题 slug 净化路径特殊字符", () => {
  const { files } = moteMaterialsToFiles([
    material({ resourceId: "r6", title: 'a/b:c*d?"<>|e' }),
    material({ resourceId: "r7", title: "   " }),
  ]);
  assert.match(files[0]!.relPath, /^mote\/r6\/a-b-c-d-e\.md$/);
  assert.match(files[1]!.relPath, /^mote\/r7\/untitled\.md$/);
});

test("M6 虚拟证据：无磁盘也可校验，哈希与行界诚实失败", async () => {
  const text = "# 标题\n\n第一行。\n第二行。";
  const sha256 = (await import("./ingest/fingerprint.js")).sha256;
  const hash = sha256(Buffer.from(text, "utf8"));
  const source = { text, extractor: "mote-snapshot", virtual: true as const };

  // rootPath 是无意义值：虚拟来源绝不允许碰磁盘。
  const root = "mote-workspace:does-not-exist";
  const ok = await verifyEvidence(
    root,
    { kind: "doc_section", path: "mote/r/x.md", startLine: 3, endLine: 4, sha256: hash },
    source,
  );
  assert.deepEqual(ok, { ok: true });

  const read = await readEvidence(root, "mote/r/x.md", 3, 4, hash, source);
  assert.equal(read.content, "第一行。\n第二行。");
  assert.equal(read.stale, false);
  assert.equal(read.extractor, "mote-snapshot");

  const stale = await verifyEvidence(
    root,
    { kind: "doc_section", path: "mote/r/x.md", startLine: 1, endLine: 1, sha256: "deadbeef" },
    source,
  );
  assert.deepEqual(stale, { ok: false, reason: "hash_changed" });

  const outOfRange = await verifyEvidence(
    root,
    { kind: "doc_section", path: "mote/r/x.md", startLine: 1, endLine: 99, sha256: hash },
    source,
  );
  assert.deepEqual(outOfRange, { ok: false, reason: "out_of_range" });
});

test("M7 verifyCitations：mote 引用三态 + 资源标题/来源主题标注", async () => {
  const text = "# 快照文章\n\n第一行。\n第二行。";
  const { sha256 } = await import("./ingest/fingerprint.js");
  const hash = sha256(Buffer.from(text, "utf8"));
  const source = { text, extractor: "mote-snapshot", virtual: true as const };
  const root = "mote-workspace:00000000-0000-0000-0000-000000000009";

  const inject = {
    sources: new Map([["mote/r/x.md", source]]),
    files: new Map([["mote/r/x.md", { sha256: hash }]]),
    workspaceName: "机器学习入门",
  };

  const ok = await verifyCitations(
    "offline-project",
    root,
    [{ path: "mote/r/x.md", startLine: 3, endLine: 4 }],
    inject,
  );
  assert.equal(ok.length, 1);
  assert.equal(ok[0]!.valid, true);
  assert.equal(ok[0]!.reason, "ok");
  assert.equal(ok[0]!.resourceTitle, "快照文章");
  assert.equal(ok[0]!.sourceWorkspace, "机器学习入门");

  // 快照内容变化（重新导入后 sha256 不同）→ hash_changed，绝不静默改指新内容。
  const changed = await verifyCitations(
    "offline-project",
    root,
    [{ path: "mote/r/x.md", startLine: 3, endLine: 4 }],
    { ...inject, files: new Map([["mote/r/x.md", { sha256: "different" }]]) },
  );
  assert.equal(changed[0]!.valid, false);
  assert.equal(changed[0]!.reason, "hash_changed");
  assert.equal(changed[0]!.resourceTitle, "快照文章", "校验失败时标题标注保留");

  // 资源被删除（重导入后文件消失）→ missing。
  const missing = await verifyCitations(
    "offline-project",
    root,
    [{ path: "mote/r/gone.md", startLine: 1, endLine: 2 }],
    inject,
  );
  assert.equal(missing[0]!.valid, false);
  assert.equal(missing[0]!.reason, "missing");
  assert.equal(missing[0]!.resourceTitle, undefined);

  // 非 mote 文件不携带资源标注（同样的虚拟来源，只是路径不来自资料库）。
  const plainText = "code line";
  const plainHash = sha256(Buffer.from(plainText, "utf8"));
  const plain = await verifyCitations(
    "offline-project",
    root,
    [{ path: "src/index.ts", startLine: 1, endLine: 1 }],
    {
      sources: new Map([["src/index.ts", { text: plainText, virtual: true as const }]]),
      files: new Map([["src/index.ts", { sha256: plainHash }]]),
      workspaceName: "机器学习入门",
    },
  );
  assert.equal(plain[0]!.valid, true);
  assert.equal(plain[0]!.resourceTitle, undefined);
  assert.equal(plain[0]!.sourceWorkspace, undefined);
});

test("M8 moteResourceTitleOf/workspaceIdOfRoot：标题与身份提取", () => {
  assert.equal(moteResourceTitleOf("# 标题\n\n正文"), "标题");
  assert.equal(moteResourceTitleOf("正文\n第二行"), null, "structured 正文无标题行可声称");
  assert.equal(moteResourceTitleOf(""), null);
  assert.equal(
    workspaceIdOfRoot("mote-workspace:11111111-2222-3333-4444-555555555555"),
    "11111111-2222-3333-4444-555555555555",
  );
  assert.equal(workspaceIdOfRoot("D:/some/dir"), null);
  assert.equal(workspaceIdOfRoot("mote-workspace:not-a-uuid"), null);
});
