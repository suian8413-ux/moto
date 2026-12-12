/**
 * GalaGame 离线单测：文档型知识库（v2-R1）。
 *
 * 覆盖：文本/HTML 分类与章节解析、文档型大纲（纯文档语料不得 0 单元）、长文窗口切片、
 * 错误码契约。只用 fixture + 纯函数，不连数据库、不联网、不调模型。
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { classifyFile, languageOf } from "./ingest/classify.js";
import { scanProject } from "./ingest/scanner.js";
import { buildDocumentOutline, isDocumentCorpus, MAX_DOC_UNITS } from "./analyze/doc-outline.js";
import { buildOutline } from "./analyze/outline.js";
import { buildChunks, sectionWindows, SECTION_WINDOW_LINES } from "./knowledge/chunker.js";
import { htmlToText, parseHtml, extractHtmlDocument } from "./parse/html.js";
import { parsePlainText } from "./parse/text.js";
import { parseFile } from "./parse/registry.js";
import { detectModules } from "./analyze/modules.js";
import { detectEntrypoints } from "./analyze/entrypoints.js";
import { galaErrorCodeSchema, galaLanguageSchema, galaStatusSchema } from "@mote/contracts";

const FIXTURE_DIR = fileURLToPath(new URL("./__fixtures__/mini-docs/", import.meta.url));

async function loadFixture() {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const knownPaths = new Set(scan.files.map((file) => file.relPath));
  const { modules, packageFacts } = detectModules(scan.files, parsed);
  const entrypoints = detectEntrypoints(modules, packageFacts, knownPaths);
  return { scan, parsed, modules, packageFacts, entrypoints };
}

// ---------------------------------------------------------------------------
// W1 — 分类：文本/HTML 是文档，不是 unknown/asset
// ---------------------------------------------------------------------------

test("W1 .txt/.rst/.html 归为 doc 且语言是 text/html，.pdf 仍不作为可教文档", () => {
  assert.equal(languageOf("book/notes.txt"), "text");
  assert.equal(languageOf("book/guide.rst"), "text");
  assert.equal(languageOf("manual.html"), "html");
  assert.equal(languageOf("unknown.bin"), "other");

  const doc = (relPath: string, language = languageOf(relPath)) =>
    classifyFile({ relPath, name: relPath.split("/").pop()!, language });
  assert.equal(doc("book/notes.txt"), "doc");
  assert.equal(doc("book/guide.rst"), "doc");
  assert.equal(doc("manual.html"), "doc");
  // 源码目录里的 HTML 仍是文档，不会伪装成 source 进入导入图分析。
  assert.equal(doc("apps/web/index.html"), "doc");

  // 契约允许新增的语言值，前端与后端共用同一枚举。
  for (const value of ["text", "html"]) assert.ok(galaLanguageSchema.options.includes(value as never));
  // 重建索引中的教学请求有专属错误码，而不是笼统 500。
  assert.ok(galaErrorCodeSchema.options.includes("project_not_ready"));
});

// ---------------------------------------------------------------------------
// W2 — 纯文本章节解析
// ---------------------------------------------------------------------------

test("W2 纯文本识别 RST/Markdown 标题、Chapter 标记与前置内容，行号精确", () => {
  const text = [
    "课程笔记", // 1
    "========", // 2
    "", // 3
    "引言段落。", // 4
    "", // 5
    "Chapter 1 Foundations", // 6
    "=====================", // 7
    "", // 8
    "基础概念。", // 9
    "", // 10
    "# 注释式标题", // 11
    "", // 12
    "结尾。", // 13
  ].join("\n");

  const result = parsePlainText(text, "notes");
  assert.equal(result.flat, false);
  assert.deepEqual(
    result.sections.map((section) => [section.level, section.title, section.startLine, section.endLine]),
    [
      [1, "课程笔记", 1, 5],
      [1, "Chapter 1 Foundations", 6, 10],
      [1, "注释式标题", 11, 13],
    ],
  );
  // bodyChars 来自真实范围，不含标题行本身。
  assert.ok((result.sections[0]?.bodyChars ?? 0) > 0);
});

test("W2 无任何标题的纯文本退化为单节，仍可被引用与检索", () => {
  const text = "第一段没有标题。\n第二段继续。\n";
  const result = parsePlainText(text, "notes");
  assert.equal(result.flat, true);
  assert.deepEqual(
    result.sections.map((section) => [section.level, section.title, section.startLine, section.endLine]),
    [[1, "notes", 1, 2]],
  );
});

test("W2 首个标题之前的内容成为前言节，而不是被静默丢弃", () => {
  const text = "封面文字\n\n# 第一章\n\n正文。\n";
  const result = parsePlainText(text, "book");
  assert.deepEqual(
    result.sections.map((section) => [section.title, section.startLine, section.endLine]),
    [
      ["book", 1, 2],
      ["第一章", 3, 5],
    ],
  );
});

// ---------------------------------------------------------------------------
// W3 — HTML 章节解析
// ---------------------------------------------------------------------------

test("W3 HTML 标题行号指向真实行，跨行标题被拼接，标签与实体在正文投影里去掉", () => {
  const html = [
    "<html>", // 1
    "<head><title>操作手册</title></head>", // 2
    "<body>", // 3
    "<h1>安装</h1>", // 4
    "<p>第一步：准备环境 &amp; 依赖。</p>", // 5
    "<h2 class='x'>跨行", // 6
    "依赖</h2>", // 7
    "<script>var hidden = '<h1>不该出现</h1>';</script>", // 8
    "<h1>使用</h1>", // 9
    "</body>", // 10
    "</html>", // 11
  ].join("\n");

  const result = parseHtml(html, "manual");
  assert.equal(result.title, "操作手册");
  assert.deepEqual(
    result.sections.map((section) => [section.level, section.title, section.startLine, section.endLine]),
    [
      // head 里的 <title> 属于第一个标题之前的真实内容，作为前言节保留而不是丢弃。
      [1, "操作手册", 1, 3],
      [1, "安装", 4, 5],
      [2, "跨行 依赖", 6, 8],
      [1, "使用", 9, 11],
    ],
  );

  const plain = htmlToText("<p>A &amp; B</p><script>x</script><b>C</b>");
  assert.ok(!plain.includes("<"));
  assert.ok(plain.includes("A & B"));
  assert.ok(!plain.includes("x"), "script 内容不进入正文投影");
  assert.equal(htmlToText("a&#65;&#x42;"), "aAB");
});

test("W3 没有标题的 HTML 用 <title> 兜底成单节", () => {
  const result = parseHtml("<html><title>说明</title><body><p>一段话</p></body></html>", "fallback");
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0]?.title, "说明");
  assert.equal(result.sections[0]?.startLine, 1);
});

// ---------------------------------------------------------------------------
// W4 — 文档型大纲：纯文档语料不得 0 单元
// ---------------------------------------------------------------------------

test("W4 纯文档语料产生 orientation/structure/chapter 单元，证据真实、依赖拓扑有序", async () => {
  const { scan, parsed, modules, packageFacts, entrypoints } = await loadFixture();

  // 这正是 R1 修复的缺陷：没有任何 package.json/符号时，旧规则返回 0 单元。
  assert.equal(
    isDocumentCorpus({ files: scan.files, parsed, hasPackageFacts: false, entrypointCount: 0 }),
    true,
  );

  const units = buildOutline({
    projectName: "mini-docs",
    files: scan.files,
    parsed,
    modules,
    entrypoints,
    packageFacts,
  });

  assert.ok(units.length >= 5, `文档语料应产生多个单元，实际 ${units.length}`);
  assert.ok(units.length <= MAX_DOC_UNITS);
  assert.equal(units[0]?.kind, "orientation");
  assert.equal(units[1]?.kind, "structure");

  const keys = units.map((unit) => unit.key);
  assert.equal(new Set(keys).size, keys.length, "单元 key 不得重复");
  const titles = units.map((unit) => unit.title);
  assert.equal(new Set(titles).size, titles.length, "单元标题不得重复");

  const byPath = new Map(scan.files.map((file) => [file.relPath, file]));
  const position = new Map(keys.map((key, index) => [key, index]));
  for (const [index, unit] of units.entries()) {
    assert.ok(unit.evidenceRefs.length >= 1, `${unit.key} 必须有证据`);
    for (const ref of unit.evidenceRefs) {
      const file = byPath.get(ref.path);
      assert.ok(file, `${unit.key} 的证据 ${ref.path} 必须存在`);
      assert.equal(ref.sha256, file.sha256);
      assert.ok(ref.startLine >= 1);
      assert.ok(ref.endLine >= ref.startLine);
      assert.ok(ref.endLine <= file.lines, `${ref.path}:${ref.endLine} 超出 ${file.lines}`);
      assert.equal(ref.kind, "doc_section");
    }
    for (const dependency of unit.dependsOn) {
      assert.ok(position.get(dependency)! < index, `${dependency} 必须先于 ${unit.key}`);
    }
  }

  const chapters = units.filter((unit) => unit.kind === "chapter");
  assert.ok(chapters.length >= 4, `章节单元数 ${chapters.length}`);
  // 章节标题来自真实标题，不是文件名拼接出来的假标题。
  assert.ok(chapters.some((unit) => unit.title.includes("第一章 入门")));
  assert.ok(chapters.some((unit) => unit.title.includes("Chapter 1 Foundations")));
  assert.ok(chapters.some((unit) => unit.title.includes("安装")));
  // 顺序是阅读路径：每个章节依赖前一章。
  assert.deepEqual(chapters[0]?.dependsOn, ["structure"]);
  assert.deepEqual(chapters[1]?.dependsOn, [chapters[0]?.key]);
});

test("W4 buildDocumentOutline 拒绝无证据单元（不产生空大纲条目）", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const units = buildDocumentOutline({ projectName: "mini-docs", files: scan.files, parsed });
  for (const unit of units) assert.ok(unit.evidenceRefs.length > 0);
});

// ---------------------------------------------------------------------------
// W5 — 长文窗口切片
// ---------------------------------------------------------------------------

test("W5 超过窗口大小的章节被切成连续窗口，完整覆盖原范围且不越界", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const byPath = new Map(scan.files.map((file) => [file.relPath, file]));

  const windows = sectionWindows(1, 3 * SECTION_WINDOW_LINES + 7);
  assert.equal(windows[0]?.[0], 1);
  for (let index = 1; index < windows.length; index += 1) {
    assert.equal(windows[index]![0], windows[index - 1]![1] + 1, "窗口之间不得有缺口");
  }
  assert.equal(windows.at(-1)?.[1], 3 * SECTION_WINDOW_LINES + 7);
  for (const [start, end] of windows) assert.ok(end - start + 1 <= SECTION_WINDOW_LINES);

  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  // Mirror the import pipeline: extraction replaces the text coordinate system
  // (HTML/DOCX/EPUB) before chunking, so chunk ranges live on the extracted lines.
  for (const file of scan.files) {
    const document = parsed.get(file.relPath)?.document;
    if (!document) continue;
    file.text = document.text;
    file.lines = document.lineCount;
    file.documentBytes = null;
  }
  const chunks = buildChunks(scan.files, parsed);
  for (const chunk of chunks) {
    const file = byPath.get(chunk.relPath);
    assert.ok(chunk.endLine <= (file?.lines ?? 0), `${chunk.relPath}:${chunk.endLine} 越界`);
  }
  // 小语料的章节不被切碎：一章一窗口（fixture 每节都短于窗口上限）。
  const intro = chunks.filter((chunk) => chunk.relPath === "book/01-intro.md");
  assert.equal(intro.length, parsed.get("book/01-intro.md")?.sections.length);

  // HTML 的 token 来自去标签正文：`<p>` 这类标签不会成为检索词。
  const htmlChunks = chunks.filter((chunk) => chunk.relPath === "manual.html");
  assert.ok(htmlChunks.length >= 2);
  assert.ok(htmlChunks.some((chunk) => chunk.tokens.includes("postgresql")));
  for (const chunk of htmlChunks) {
    assert.ok(!chunk.tokens.includes("p"));
    assert.ok(!chunk.tokens.includes("html"));
  }
});

test("W5 文本文件全文进入检索（不再只有前 40 行）", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const chunks = buildChunks(scan.files, parsed);
  const textChunks = chunks.filter((chunk) => chunk.relPath === "notes.txt");
  assert.ok(textChunks.length >= 1);
  assert.equal(textChunks[0]?.kind, "doc_section");
  const coveredEnd = Math.max(...textChunks.map((chunk) => chunk.endLine));
  assert.equal(coveredEnd, scan.files.find((file) => file.relPath === "notes.txt")?.lines);
});

test("W5b 真实导出 HTML 产出可读 document：证据坐标系=剥离标签文本，标题不泄漏", async () => {
  // ar5iv-style paper export: whole paragraphs wrapped in tags, title in <head>.
  const html = [
    "<!DOCTYPE html><html><head><title>[1706.03762] Attention Is All You Need</title>",
    '<meta charset="utf-8"></head><body><div class="ltx_page_content">',
    '<h2 class="ltx_title">3 Model Architecture</h2>',
    '<div class="ltx_para"><p class="ltx_p">Most neural sequence transduction models',
    " have an encoder-decoder structure.</p></div>",
    '<div class="ltx_para"><p class="ltx_p">The Transformer avoids recurrence and',
    " relies entirely on attention.</p></div>",
    "</div></body></html>",
  ].join("\n");
  const extraction = extractHtmlDocument(html, "fallback");
  const doc = extraction.document;
  assert.ok(doc, "真实导出 HTML 必须产出 document");
  assert.equal(doc.extractor, "html-blocks");
  assert.ok(!doc.text.includes("<p"), "证据文本不得含标签");
  assert.ok(!doc.text.includes("[1706.03762]"), "<title> 是元数据，不得泄漏进正文");
  assert.ok(doc.text.includes("encoder-decoder structure"));
  assert.ok(
    doc.sections.some((section) => section.title === "3 Model Architecture"),
    `章节应来自 <h2>：${JSON.stringify(doc.sections.map((s) => s.title))}`,
  );
  // 行号坐标系与 text 一致（双轨证据的前提）。
  const architectureLine =
    doc.text.split("\n").findIndex((line) => line.includes("3 Model Architecture")) + 1;
  const section = doc.sections.find((s) => s.title === "3 Model Architecture")!;
  assert.equal(section.startLine, architectureLine);
});

// ---------------------------------------------------------------------------
// W6 — 状态契约
// ---------------------------------------------------------------------------

test("W6 /status 响应有契约：可用时带 model，不可用时带真实 reason", () => {
  assert.deepEqual(galaStatusSchema.parse({ llm: { available: true, model: { provider: "p", id: "m" } } }), {
    llm: { available: true, model: { provider: "p", id: "m" } },
  });
  assert.deepEqual(
    galaStatusSchema.parse({ llm: { available: false, reason: "MOTE_LLM_API_KEY is empty." } }),
    { llm: { available: false, reason: "MOTE_LLM_API_KEY is empty." } },
  );
  assert.equal(galaStatusSchema.safeParse({ llm: { available: false } }).success, false);
});
