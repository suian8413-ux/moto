/**
 * GalaGame 离线单测：容器文档（DOCX/EPUB/PDF）抽取（v2-R2）。
 *
 * 覆盖：只读 ZIP 读取（deflate/stored/损坏输入）、共享抽取工具（实体解码/HTML 行投影/
 * 章节切分/定位标签）、真实 DOCX fixture 的段落-标题-表格抽取、真实 EPUB fixture 的
 * spine 顺序与章节页标签、PDF 的诚实「未实现」标记、抽取文本进入分块与文档型大纲、
 * 证据按「原文件哈希 + 抽取文本行号」双轨校验。只用 fixture 与纯函数，
 * 不连数据库、不联网、不调模型。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { openZip, ZipArchive, ZipError } from "./parse/zip.js";
import {
  decodeXmlEntities,
  htmlBlocksToLines,
  normaliseLines,
  sectionsFromHeadings,
} from "./parse/extract.js";
import { extractDocx } from "./parse/docx.js";
import { extractEpub } from "./parse/epub.js";
import { parseFile } from "./parse/registry.js";
import { languageOf, classifyFile } from "./ingest/classify.js";
import { scanProject, type ScannedFile } from "./ingest/scanner.js";
import { buildChunks } from "./knowledge/chunker.js";
import { buildDocumentOutline, isDocumentCorpus } from "./analyze/doc-outline.js";
import { locatorOf, makeEvidence, readEvidence, verifyEvidence } from "./knowledge/evidence.js";
import { sha256 } from "./ingest/fingerprint.js";

const FIXTURE_DIR = fileURLToPath(new URL("./__fixtures__/mini-containers/", import.meta.url));

function readFixture(name: string): Buffer {
  return readFileSync(FIXTURE_DIR + name);
}

/** Parse first (bytes still attached), then swap in the extracted text — the same order
 *  import.ts uses. A container whose extraction failed keeps text=null and its parseError. */
function filesWithExtractedText(
  scan: ScannedFile[],
  parsed: Map<string, ReturnType<typeof parseFile>>,
): ScannedFile[] {
  return scan.map((file) => {
    const document = parsed.get(file.relPath)?.document;
    if (!document) return file;
    return {
      ...file,
      text: document.text,
      lines: document.lineCount,
      documentBytes: null,
    };
  });
}

const SPECIMEN_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
  "utf8",
);

// ---------------------------------------------------------------------------
// Z — 只读 ZIP 读取
// ---------------------------------------------------------------------------

test("Z1 ZIP 读取器解出 deflate 与 stored 条目，未知名返回 null", () => {
  const archive = openZip(readFixture("sample.epub"));
  assert.equal(archive.readText("mimetype"), "application/epub+zip");
  const container = archive.readText("META-INF/container.xml");
  assert.ok(container?.includes("OEBPS/content.opf"));
  assert.equal(archive.readText("nope/missing.xml"), null);
});

test("Z2 损坏输入被显式拒绝，不产出垃圾文本", () => {
  assert.throws(() => openZip(readFixture("broken.docx")), ZipError);
  const truncated = readFixture("sample.epub").subarray(0, 40);
  assert.throws(() => openZip(truncated), ZipError);
  // Corrupt the central-directory offset recorded in the EOCD: the constructor must
  // refuse instead of decoding garbage.
  const badOffset = Buffer.from(readFixture("sample.epub"));
  let eocd = -1;
  for (let offset = badOffset.length - 22; offset >= 0; offset -= 1) {
    if (badOffset.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.ok(eocd > 0);
  badOffset.writeUInt32LE(badOffset.length + 1, eocd + 16);
  assert.throws(() => openZip(badOffset), ZipError);
});

test("Z3 ZIP64 头显式拒绝", () => {
  const archive = openZip(readFixture("sample.epub"));
  const buffer = readFixture("sample.epub");
  // Locate the EOCD and mark the directory offset as ZIP64; the constructor must refuse.
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.ok(eocd > 0);
  buffer.writeUInt32LE(0xffffffff, eocd + 16);
  assert.throws(() => new ZipArchive(buffer), /ZIP64/);
  void archive;
});

// ---------------------------------------------------------------------------
// E — 共享抽取工具
// ---------------------------------------------------------------------------

test("E1 XML 实体解码：命名、十进制、十六进制、未知原样保留", () => {
  assert.equal(decodeXmlEntities("a &amp; b &lt;c&gt; &quot;q&quot; &apos;s&apos;"), "a & b <c> \"q\" 's'");
  assert.equal(decodeXmlEntities("&#20013;&#x6587;"), "中文");
  assert.equal(decodeXmlEntities("&nbsp;"), " ");
  assert.equal(decodeXmlEntities("&bogus; &amp"), "&bogus; &amp");
});

test("E2 HTML 行投影：title 是元数据不是正文，空块边界行被丢弃", () => {
  const { lines, headings } = htmlBlocksToLines(
    `<html><head><title>元数据标题</title></head><body>
       <h1>第一章</h1><p>正文 &amp; 实体</p><p></p>
       <h2>小节</h2><p>更多正文</p>
     </body></html>`,
  );
  assert.deepEqual(lines, ["第一章", "正文 & 实体", "小节", "更多正文"]);
  assert.deepEqual(headings, [
    { level: 1, title: "第一章", line: 1 },
    { level: 2, title: "小节", line: 3 },
  ]);
});

test("E3 章节切分覆盖全文且行号落在正文内", () => {
  const lines = ["前言一句", "第一章", "甲", "乙", "第二章", "丙"];
  const sections = sectionsFromHeadings(
    [
      { level: 1, title: "第一章", line: 2 },
      { level: 1, title: "第二章", line: 5 },
    ],
    lines,
    "fallback",
  );
  assert.deepEqual(
    sections.map((section) => [section.title, section.startLine, section.endLine]),
    [
      ["fallback", 1, 1],
      ["第一章", 2, 4],
      ["第二章", 5, 6],
    ],
  );
  const noHeadings = sectionsFromHeadings([], ["a", "b"], "whole");
  assert.equal(noHeadings.length, 1);
  assert.deepEqual([noHeadings[0]!.startLine, noHeadings[0]!.endLine], [1, 2]);
});

test("E4 定位标签取自抽取器，绝不编造页码", () => {
  const pages = [
    { startLine: 1, endLine: 10, label: "第一章 起点" },
    { startLine: 11, endLine: 20, label: "第二章 检索" },
    { startLine: 21, endLine: 30, label: "第一章 起点" },
  ];
  assert.equal(locatorOf(pages, 12, 14), "第二章 检索");
  assert.equal(locatorOf(pages, 9, 12), "第一章 起点 / 第二章 检索");
  assert.equal(locatorOf(pages, 9, 21), "第一章 起点 / 第二章 检索");
  assert.equal(locatorOf(pages, 40, 50), undefined);
  assert.equal(locatorOf([], 1, 2), undefined);
});

test("E5 normaliseLines 去掉首尾空行并修剪行尾空白（保留行首缩进）", () => {
  assert.deepEqual(normaliseLines(["", "  a ", "b\t", ""]), ["  a", "b"]);
});

// ---------------------------------------------------------------------------
// D — DOCX 抽取（真实 fixture）
// ---------------------------------------------------------------------------

test("D1 DOCX 段落按文档顺序抽取，实体解码、换行拆行、表格不丢", () => {
  const { document, error } = extractDocx(readFixture("sample.docx"));
  assert.equal(error, null);
  assert.ok(document);
  const lines = document!.text.split("\n");
  assert.equal(lines[0], "GalaGame 学习指南");
  assert.equal(lines[2], "安装与运行");
  assert.equal(
    lines[3],
    "PostgreSQL & Drizzle 提供持久化，pg-boss 独占后台调度。导入器对项目目录完全只读，不写入任何字节。",
  );
  assert.deepEqual([lines[6], lines[7]], ["第一行内容", "第二行内容"]);
  assert.deepEqual(lines.slice(10), ["字段", "类型", "project_id", "uuid"]);
  assert.equal(document!.extractor, "docx-paragraphs");
});

test("D2 DOCX 标题层级来自英文样式、中文样式与大纲级别", () => {
  const { document } = extractDocx(readFixture("sample.docx"));
  const sections = document!.sections;
  assert.deepEqual(
    sections.map((section) => [section.title, section.level]),
    [
      ["GalaGame 学习指南", 1],
      ["安装与运行", 1],
      ["数据模型", 1],
      ["故障排查", 2],
    ],
  );
  assert.equal(sections[2]!.startLine, 5);
  assert.equal(sections[3]!.endLine, 14);
});

test("D3 非 ZIP 的 .docx 产出错误信息而不是抛异常", () => {
  const { document, error } = extractDocx(readFixture("broken.docx"));
  assert.equal(document, null);
  assert.match(error ?? "", /Not a ZIP archive/);
});

// ---------------------------------------------------------------------------
// B — EPUB 抽取（真实 fixture）
// ---------------------------------------------------------------------------

test("B1 EPUB 按 spine 顺序拼接章节，章节边界成为页标签", () => {
  const { document, error } = extractEpub(readFixture("sample.epub"));
  assert.equal(error, null);
  assert.ok(document);
  const lines = document!.text.split("\n");
  assert.equal(lines.length, 11);
  assert.deepEqual(lines.slice(0, 3), ["目录", "第一章 起点", "第二章 检索"]);
  assert.equal(lines[3], "第一章 起点");
  assert.ok(lines[4]?.startsWith("导入器只读遍历"));
  assert.deepEqual(
    document!.pages.map((page) => [page.label, page.startLine, page.endLine]),
    [
      ["目录", 1, 3],
      ["第一章 起点", 4, 6],
      ["第二章 检索", 7, 11],
    ],
  );
  // 无正文的 spine 项被跳过并在抽取器标签里诚实计数。
  assert.equal(document!.extractor, "epub-spine(+1 unreadable)");
});

// ---------------------------------------------------------------------------
// C — 分类、扫描与解析注册（含 PDF 诚实标记）
// ---------------------------------------------------------------------------

test("C1 .docx/.epub/.pdf 归为 doc 语言，扫描器读取字节而不忽略", async () => {
  assert.equal(languageOf("book/sample.docx"), "docx");
  assert.equal(languageOf("book/sample.epub"), "epub");
  assert.equal(languageOf("paper/specimen.pdf"), "pdf");
  const doc = (relPath: string) =>
    classifyFile({ relPath, name: relPath.split("/").pop()!, language: languageOf(relPath) });
  for (const relPath of ["sample.docx", "sample.epub", "specimen.pdf"]) assert.equal(doc(relPath), "doc");

  const scan = await scanProject(FIXTURE_DIR);
  const byName = new Map(scan.files.map((file) => [file.relPath.split("/").pop()!, file]));
  assert.deepEqual([...byName.keys()].sort(), [
    "broken.docx",
    "broken.pdf",
    "sample.docx",
    "sample.epub",
    "sample.pdf",
    "specimen.pdf",
  ]);
  for (const file of byName.values()) {
    assert.ok(file.documentBytes && file.documentBytes.length > 0, `${file.relPath} 应读入字节`);
    assert.equal(file.text, null, `${file.relPath} 原始字节不是文本`);
  }
  assert.equal(byName.get("sample.docx")!.analysisLevel, "extracted");
  assert.equal(byName.get("sample.epub")!.analysisLevel, "extracted");
  // PDF 已有抽取器：analysisLevel 由 import 管线的抽取结果驱动（抽取成功=extracted）。
  assert.equal(byName.get("sample.pdf")!.analysisLevel, "file");
});

test("C2 parseFile 对 DOCX/EPUB 产出章节，对损坏容器与 PDF 产出诚实错误", () => {
  const scan = syntheticScan();
  const parsed = new Map(scan.map((file) => [file.relPath, parseFile(file)]));
  const docx = parsed.get("sample.docx")!;
  assert.ok(docx.document && docx.document.extractor === "docx-paragraphs");
  assert.equal(docx.sections.length, 4);
  assert.equal(docx.symbols.length, 0);

  const epub = parsed.get("sample.epub")!;
  assert.ok(epub.document && epub.document.extractor.startsWith("epub-spine"));
  assert.ok(epub.sections.length >= 4);

  const broken = parsed.get("broken.docx")!;
  assert.equal(broken.document, null);
  assert.match(broken.parseError ?? "", /Not a ZIP archive/);

  const pdf = parsed.get("specimen.pdf")!;
  assert.equal(pdf.document, null);
  // 同步通道不假装可读：PDF 的真抽取在异步 parsePdfFile（import 管线调用）。
  assert.match(pdf.parseError ?? "", /parsePdfFile/);
});

/** Synthetic ScannedFiles for pure-function tests (C2); no database, no network. */
function syntheticScan(): ScannedFile[] {
  const names = ["sample.docx", "sample.epub", "broken.docx", "specimen.pdf"];
  return names.map((name) => {
    const bytes = name === "specimen.pdf" ? SPECIMEN_PDF : readFixture(name);
    return {
      relPath: name,
      role: "doc" as const,
      language: languageOf(name),
      bytes: bytes.length,
      lines: 0,
      sha256: sha256(bytes),
      mtimeMs: 0,
      analysisLevel: name === "specimen.pdf" ? ("file" as const) : ("extracted" as const),
      parseError: null,
      text: null,
      documentBytes: bytes,
    };
  });
}

// ---------------------------------------------------------------------------
// K — 抽取文本进入分块与文档型大纲
// ---------------------------------------------------------------------------

test("K1 抽取文本按章节窗口切片，token 含英文词与 CJK bigram", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const files = filesWithExtractedText(scan.files, parsed);
  const chunks = buildChunks(files, parsed);
  const docxChunks = chunks.filter(
    (chunk) => chunk.relPath === "sample.docx" && chunk.kind === "doc_section",
  );
  assert.ok(docxChunks.length >= 4, `sample.docx 应产出至少 4 个章节分块，实际 ${docxChunks.length}`);
  const first = docxChunks[0]!;
  assert.deepEqual([first.startLine, first.endLine], [1, 2]);
  assert.ok(first.tokens.includes("学习"), `token 应含 CJK bigram 学习：${first.tokens.slice(0, 8)}`);
  // 检索可解释：命中「PostgreSQL」的分块 token 里必须真有 postgres。
  const postgres = docxChunks.find((chunk) => chunk.text.includes("PostgreSQL"));
  assert.ok(postgres, "DOCX 应有含 PostgreSQL 的分块");
  assert.ok(postgres.tokens.includes("postgresql"), `token 应含 postgresql：${postgres.tokens.slice(0, 10)}`);
  const epubChunks = chunks.filter(
    (chunk) => chunk.relPath === "sample.epub" && chunk.kind === "doc_section",
  );
  assert.ok(epubChunks.length >= 3);
  const retrieval = epubChunks.find((chunk) => chunk.text.includes("GIN 索引"));
  assert.ok(retrieval, "EPUB 第二章的检索分块应存在");
});

test("K2 纯容器语料按文档型大纲可教：orientation + structure + 章节", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const files = filesWithExtractedText(scan.files, parsed);
  const input = { projectName: "容器语料", files, parsed, hasPackageFacts: false, entrypointCount: 0 };
  assert.equal(isDocumentCorpus(input), true);
  const units = buildDocumentOutline(input);
  assert.ok(units.length >= 5, `units=${units.length}，容器语料不得 0 单元`);
  assert.equal(units[0]!.kind, "orientation");
  assert.equal(units[1]!.kind, "structure");
  const chapterTitles = units.filter((unit) => unit.kind === "chapter").map((unit) => unit.title);
  assert.ok(chapterTitles.includes("安装与运行"), `章节应含 DOCX 标题：${chapterTitles}`);
  assert.ok(chapterTitles.includes("第二章 检索"), `章节应含 EPUB 标题：${chapterTitles}`);
  // 每条证据都指向真实行范围，行号不超过抽取文本的行数。
  for (const unit of units) {
    for (const ref of unit.evidenceRefs) {
      const file = files.find((candidate) => candidate.relPath === ref.path)!;
      assert.ok(ref.endLine <= file.lines, `${ref.path}:${ref.endLine} 超出 ${file.lines} 行`);
    }
  }
});

// ---------------------------------------------------------------------------
// V — 证据双轨：原文件哈希 + 抽取文本行号
// ---------------------------------------------------------------------------

test("V1 证据按抽取文本切片，哈希覆盖原始字节，locator 来自抽取器", async () => {
  const { document } = extractDocx(readFixture("sample.docx"));
  const bytes = readFixture("sample.docx");
  const source = {
    text: document!.text,
    extractor: document!.extractor,
    pages: document!.pages,
  };
  const read = await readEvidence(FIXTURE_DIR, "sample.docx", 3, 4, sha256(bytes), source);
  assert.equal(
    read.content,
    "安装与运行\nPostgreSQL & Drizzle 提供持久化，pg-boss 独占后台调度。导入器对项目目录完全只读，不写入任何字节。",
  );
  assert.equal(read.fileLines, 14);
  assert.equal(read.stale, false);
  assert.equal(read.extractor, "docx-paragraphs");
  assert.equal(read.locator, "安装与运行");

  // 字节哈希不匹配 → stale，而不是静默返回新内容。
  const stale = await readEvidence(FIXTURE_DIR, "sample.docx", 3, 4, "0".repeat(64), source);
  assert.equal(stale.stale, true);

  const verified = await verifyEvidence(
    FIXTURE_DIR,
    makeEvidence({ relPath: "sample.docx", sha256: sha256(bytes), lines: 14 }, "doc_section", 3, 4),
    source,
  );
  assert.deepEqual(verified, { ok: true });

  const outOfRange = await verifyEvidence(
    FIXTURE_DIR,
    {
      kind: "doc_section",
      path: "sample.docx",
      startLine: 13,
      endLine: 20,
      sha256: sha256(bytes),
    },
    source,
  );
  assert.deepEqual(outOfRange, { ok: false, reason: "out_of_range" });
});

// ── PDF extraction (unpdf): the first-class format for papers, books and courseware ──

test("P1 PDF 多页抽取：每页 locator 真实，字号启发式识别页标题", async () => {
  const { parsePdfFile } = await import("./parse/registry.js");
  const bytes = readFixture("sample.pdf");
  const parsed = await parsePdfFile({
    relPath: "sample.pdf",
    role: "doc" as const,
    language: "pdf",
    bytes: bytes.length,
    lines: 0,
    sha256: sha256(bytes),
    mtimeMs: 0,
    analysisLevel: "file",
    parseError: null,
    documentBytes: bytes,
    text: null,
  });
  assert.equal(parsed.parseError, null);
  assert.ok(parsed.document);
  const doc = parsed.document!;
  assert.equal(doc.extractor, "pdf-text");
  assert.equal(doc.lineCount, 12, "3 pages × (1 title + 3 body lines)");
  assert.deepEqual(
    doc.pages.map((page) => page.label),
    ["第 1 页", "第 2 页", "第 3 页"],
    "每页 locator 来自抽取器，绝不编造",
  );
  assert.deepEqual(doc.pages[0], { startLine: 1, endLine: 4, label: "第 1 页" });
  // Font-size heuristic: the 18pt page titles become headings, the 11pt body does not.
  assert.deepEqual(
    doc.sections.map((section) => section.title),
    ["Introduction to Retrieval", "Chunking Strategies", "Citation Coordinates"],
  );
  for (const section of doc.sections) assert.ok(section.endLine >= section.startLine, "章节区间必须有效");
  // The extracted text is the citation coordinate system.
  assert.match(doc.text.split("\n")[0]!, /^Introduction to Retrieval$/);
});

test("P2 损坏 PDF 诚实报错，不产出垃圾文本", async () => {
  const { readFileSync } = await import("node:fs");
  const { parsePdfFile } = await import("./parse/registry.js");
  const bytes = readFileSync(new URL("./__fixtures__/mini-containers/broken.pdf", import.meta.url));
  const fakeFile = { relPath: "broken.pdf", language: "pdf", documentBytes: bytes } as never;
  const parsed = await parsePdfFile(fakeFile);
  assert.equal(parsed.document, null);
  assert.match(parsed.parseError ?? "", /PDF:/, "错误必须标明来源");
});

test("P3 同步 parseFile 对 PDF 保持诚实跳过标记（防静默假装可读）", async () => {
  const { readFileSync } = await import("node:fs");
  const { parseFile } = await import("./parse/registry.js");
  const bytes = readFileSync(new URL("./__fixtures__/mini-containers/sample.pdf", import.meta.url));
  const fakeFile = { relPath: "sample.pdf", language: "pdf", documentBytes: bytes } as never;
  const parsed = parseFile(fakeFile);
  assert.equal(parsed.document, null);
  assert.match(parsed.parseError ?? "", /parsePdfFile/, "同步通道必须指向异步入口而不是假装可读");
});
