/**
 * GalaGame 离线单测：导入、分类、Markdown、TypeScript 解析（验收 U1–U4）与无模型错误契约（U9）。
 *
 * 全部断言都是纯函数或只读 fixture 目录（`__fixtures__/mini-ts`），不连数据库、不联网、不调模型。
 * 被测模块 `store.ts` / `knowledge/search.ts` / `llm.ts` / `api.ts` 不在本文件导入。
 */
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { galaErrorSchema } from "@mote/contracts";
import { MAX_FILE_BYTES, MAX_PARSE_BYTES, ignoreDecision } from "./ingest/ignore.js";
import { classifyFile, isTeachRole, languageOf } from "./ingest/classify.js";
import { parseMarkdown } from "./parse/markdown.js";
import { parseTypeScript } from "./parse/typescript.js";
import { resolveProjectRoot, scanProject } from "./ingest/scanner.js";
import { GalaError, llmUnavailable } from "./errors.js";

const FIXTURE_DIR = fileURLToPath(new URL("./__fixtures__/mini-ts/", import.meta.url));

function fixtureText(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/mini-ts/${relPath}`, import.meta.url)), "utf8");
}

// ---------------------------------------------------------------------------
// U1 — 忽略规则
// ---------------------------------------------------------------------------

test("U1 忽略规则挡住 node_modules/.git/.local/services/voice-inference/models 并给出 reason", () => {
  for (const name of ["node_modules", ".git", ".hg", ".local", "__pycache__", "venv", "third_party"]) {
    assert.deepEqual(
      ignoreDecision(name, name, true),
      { ignored: true, reason: "ignored_directory" },
      `${name} 目录必须被忽略`,
    );
  }
  // 目录名才是判定依据：`models` 无论挂在哪个父目录下都挡住模型权重。
  assert.deepEqual(ignoreDecision("services/voice-inference/models", "models", true), {
    ignored: true,
    reason: "ignored_directory",
  });
  assert.deepEqual(ignoreDecision("models", "models", true), { ignored: true, reason: "ignored_directory" });

  // 文件后缀：模型权重、字节码、构建信息。
  assert.deepEqual(ignoreDecision("weights/ggml-model.gguf", "ggml-model.gguf", false), {
    ignored: true,
    reason: "binary.gguf",
  });
  assert.deepEqual(ignoreDecision("weights/MODEL.GGUF", "MODEL.GGUF", false), {
    ignored: true,
    reason: "binary.gguf",
  });
  assert.deepEqual(ignoreDecision("src/legacy.pyc", "legacy.pyc", false), {
    ignored: true,
    reason: "binary.pyc",
  });
  assert.deepEqual(ignoreDecision("tsconfig.tsbuildinfo", "tsconfig.tsbuildinfo", false), {
    ignored: true,
    reason: "build_info",
  });

  // 能教的文件一律放过；路径兜底只针对 node_modules 片段。
  assert.deepEqual(ignoreDecision("src/index.ts", "index.ts", false), { ignored: false });
  assert.deepEqual(ignoreDecision("docs/README.md", "README.md", false), { ignored: false });
  assert.deepEqual(ignoreDecision("node_modules/pg/index.js", "index.js", false), {
    ignored: true,
    reason: "ignored_directory",
  });

  // 阈值是契约的一部分：解析上限必须小于文件上限。
  assert.equal(MAX_PARSE_BYTES, 512 * 1024);
  assert.equal(MAX_FILE_BYTES, 2 * 1024 * 1024);
  assert.ok(MAX_PARSE_BYTES < MAX_FILE_BYTES);
});

test("U1 真实扫描只索引可教文件，被忽略项按 reason 计数", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gala-ignore-"));
  try {
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "index.ts"), "export const ok = true;\n");
    await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(root, "node_modules", "pkg", "index.js"), "export const vendored = 1;\n");
    await fs.mkdir(path.join(root, "__pycache__"), { recursive: true });
    await fs.writeFile(path.join(root, "__pycache__", "mod.cpython-311.pyc"), "bytecode");
    await fs.mkdir(path.join(root, ".local", "cache"), { recursive: true });
    await fs.writeFile(path.join(root, ".local", "cache", "x.ts"), "export const cached = 1;\n");
    await fs.mkdir(path.join(root, "services", "voice-inference", "models"), { recursive: true });
    await fs.writeFile(path.join(root, "services", "voice-inference", "models", "weights.gguf"), "gguf");
    await fs.writeFile(path.join(root, "ggml-model.gguf"), "gguf");
    await fs.writeFile(path.join(root, "legacy.pyc"), "bytecode");
    await fs.writeFile(path.join(root, "tsconfig.tsbuildinfo"), "{}");

    const scan = await scanProject(root);

    assert.deepEqual(
      scan.files.map((file) => file.relPath),
      ["src/index.ts"],
      "只有 src/index.ts 可索引",
    );
    assert.equal(scan.ignored["ignored_directory"], 4, "node_modules/.local/__pycache__/models 四个目录");
    assert.equal(scan.ignored["binary.gguf"], 1, "仅根目录权重被单独计数（models 目录整体忽略）");
    assert.equal(scan.ignored["binary.pyc"], 1);
    assert.equal(scan.ignored["build_info"], 1);
    assert.equal(scan.truncated, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("U1 导入根路径只接受存在的绝对目录且拒绝 .. 段", async () => {
  await assert.rejects(resolveProjectRoot(""), { name: "GalaError", code: "invalid_input" });
  await assert.rejects(resolveProjectRoot("relative/project"), { name: "GalaError", code: "invalid_input" });
  await assert.rejects(resolveProjectRoot(`${FIXTURE_DIR}..${path.sep}escape`), {
    name: "GalaError",
    code: "invalid_input",
  });
  await assert.rejects(resolveProjectRoot(path.join(os.tmpdir(), "gala-does-not-exist-4f9a")), {
    name: "GalaError",
    code: "invalid_input",
  });
  await assert.rejects(resolveProjectRoot(path.join(FIXTURE_DIR, "package.json")), {
    name: "GalaError",
    code: "invalid_input",
  });
  assert.equal(await resolveProjectRoot(FIXTURE_DIR), await fs.realpath(FIXTURE_DIR));
});

// ---------------------------------------------------------------------------
// U2 — 分类优先级
// ---------------------------------------------------------------------------

test("U2 分类优先级 vendor > generated > test > doc > config > source", () => {
  // 每一层都单独可判，并且被更高层覆盖。
  assert.equal(classifyFile({ relPath: "vendor/lib/thing.ts", name: "thing.ts", language: "ts" }), "vendor");
  assert.equal(classifyFile({ relPath: "third_party/x.ts", name: "x.ts", language: "ts" }), "vendor");
  assert.equal(classifyFile({ relPath: "src/app.min.js", name: "app.min.js", language: "js" }), "vendor");
  // vendor 优先于 generated/test：即使同一路径也带 out/ 与 .test 标记。
  assert.equal(
    classifyFile({ relPath: "vendor/out/app.test.ts", name: "app.test.ts", language: "ts" }),
    "vendor",
  );

  assert.equal(
    classifyFile({ relPath: "src/dist/bundle.ts", name: "bundle.ts", language: "ts" }),
    "generated",
  );
  assert.equal(
    classifyFile({ relPath: "src/schema.d.ts", name: "schema.d.ts", language: "ts" }),
    "generated",
  );
  // generated 优先于 test：生成目录里的测试文件仍是生成物。
  assert.equal(
    classifyFile({ relPath: "src/out/app.test.ts", name: "app.test.ts", language: "ts" }),
    "generated",
  );
  assert.equal(
    classifyFile({
      relPath: "src/app.ts",
      name: "app.ts",
      language: "ts",
      head: "/* @generated by codegen */",
    }),
    "generated",
  );
  assert.equal(
    classifyFile({
      relPath: "src/app.ts",
      name: "app.ts",
      language: "ts",
      head: "// auto-generated file, do not edit",
    }),
    "generated",
  );

  // test 优先于 doc/config：tests 目录里的 md 是测试资产而非文档。
  assert.equal(classifyFile({ relPath: "src/app.test.ts", name: "app.test.ts", language: "ts" }), "test");
  assert.equal(classifyFile({ relPath: "src/app.spec.tsx", name: "app.spec.tsx", language: "tsx" }), "test");
  assert.equal(classifyFile({ relPath: "src/__tests__/x.ts", name: "x.ts", language: "ts" }), "test");
  assert.equal(classifyFile({ relPath: "tests/x.ts", name: "x.ts", language: "ts" }), "test");
  assert.equal(classifyFile({ relPath: "verify-run.mjs", name: "verify-run.mjs", language: "js" }), "test");
  assert.equal(classifyFile({ relPath: "docs/app.test.ts", name: "app.test.ts", language: "ts" }), "test");

  // doc 优先于 config：docs 下的 package.json 是文档材料。
  assert.equal(classifyFile({ relPath: "docs/x.md", name: "x.md", language: "md" }), "doc");
  assert.equal(classifyFile({ relPath: "README.md", name: "README.md", language: "md" }), "doc");
  assert.equal(classifyFile({ relPath: "docs/package.json", name: "package.json", language: "json" }), "doc");

  // config 优先于 source。
  assert.equal(classifyFile({ relPath: "package.json", name: "package.json", language: "json" }), "config");
  assert.equal(classifyFile({ relPath: "tsconfig.json", name: "tsconfig.json", language: "json" }), "config");
  assert.equal(classifyFile({ relPath: ".env.example", name: ".env.example", language: "other" }), "config");
  assert.equal(classifyFile({ relPath: "vite.config.ts", name: "vite.config.ts", language: "ts" }), "config");
  assert.equal(
    classifyFile({ relPath: "pnpm-workspace.yaml", name: "pnpm-workspace.yaml", language: "yaml" }),
    "config",
  );

  // 其他未分类文件（例如未知扩展）不冒充源码。
  assert.equal(classifyFile({ relPath: "src/x.weird", name: "x.weird", language: "other" }), "unknown");
});

test("U2 src/x.ts→source、.md→doc、package.json→config 等按扩展名与角色分别成立", () => {
  assert.equal(classifyFile({ relPath: "src/x.ts", name: "x.ts", language: "ts" }), "source");
  assert.equal(classifyFile({ relPath: "src/x.py", name: "x.py", language: "python" }), "source");
  assert.equal(classifyFile({ relPath: "src/x.css", name: "x.css", language: "css" }), "source");

  assert.equal(languageOf("src/App.TS"), "ts", "扩展名大小写归一");
  assert.equal(languageOf("src/App.tsx"), "tsx");
  assert.equal(languageOf("src/run.mjs"), "js");
  assert.equal(languageOf("docs/README.mdx"), "md");
  assert.equal(languageOf("src/theme.scss"), "css");
  assert.equal(languageOf("compose.yml"), "yaml");
  assert.equal(languageOf("module.noextension"), "other");

  assert.equal(isTeachRole("source"), true);
  assert.equal(isTeachRole("doc"), true);
  assert.equal(isTeachRole("config"), true);
  assert.equal(isTeachRole("test"), true);
  assert.equal(isTeachRole("vendor"), false);
  assert.equal(isTeachRole("generated"), false);
  assert.equal(isTeachRole("asset"), false);
  assert.equal(isTeachRole("unknown"), false);
});

test("U2 扫描 fixture 后每个文件的 role 与分析层级符合预期", async () => {
  const scan = await scanProject(FIXTURE_DIR);
  const byPath = new Map(scan.files.map((file) => [file.relPath, file]));

  assert.equal(byPath.get("docs/README.md")?.role, "doc");
  assert.equal(byPath.get("package.json")?.role, "config");
  assert.equal(byPath.get("src/app.test.ts")?.role, "test");
  for (const relPath of ["src/app.ts", "src/index.ts", "src/types.ts", "src/util.ts"]) {
    assert.equal(byPath.get(relPath)?.role, "source", `${relPath} 必须是 source`);
  }

  assert.equal(byPath.get("src/app.ts")?.analysisLevel, "ast");
  assert.equal(byPath.get("docs/README.md")?.analysisLevel, "structure");
  assert.equal(byPath.get("package.json")?.analysisLevel, "structure");
  for (const file of scan.files) {
    assert.equal(file.sha256.length, 64);
    assert.ok(file.lines > 0);
    assert.equal(typeof file.text, "string");
  }
});

// ---------------------------------------------------------------------------
// U3 — Markdown 结构
// ---------------------------------------------------------------------------

test("U3 Markdown 标题层级/行号精确，围栏内的 # 不算标题，codeBlocks 计数正确", () => {
  const text = fixtureText("docs/README.md");
  const rawLines = text.split(/\r?\n/);
  // 前置条件：这两行确实以 # 开头，证明下面"不是标题"是围栏的功劳。
  assert.equal(rawLines[9], "# this hash is a shell comment, not a heading");
  assert.equal(rawLines[21], "# neither is this one");

  const parsed = parseMarkdown(text);
  assert.equal(parsed.codeBlocks, 2, "两个围栏代码块");
  assert.equal(parsed.charCount, text.length);
  assert.deepEqual(
    parsed.sections.map((section) => [section.level, section.title, section.startLine]),
    [
      [1, "Mini TS fixture", 1],
      [2, "Getting started", 5],
      [3, "Configuration", 15],
      [2, "Architecture", 19],
      [2, "Maintenance", 26],
    ],
  );

  // endLine 到下一个同级或更高级标题前一行：
  // ### Configuration 之后是更高一级的 ## Architecture（19 行）→ 18。
  assert.equal(parsed.sections[2]?.endLine, 18);
  // ## Architecture 之后是同级的 ## Maintenance（26 行）→ 25。
  assert.equal(parsed.sections[3]?.endLine, 25);
  // 最后一个 section 开到文末；行数以 countLines 为准（结尾换行不额外算一行）。
  const rawLinesWithoutTrailingEmpty = rawLines.at(-1) === "" ? rawLines.length - 1 : rawLines.length;
  assert.equal(parsed.sections.at(-1)?.endLine, rawLinesWithoutTrailingEmpty);
});

test("U3 围栏与标题边界：无空格井号/缩进代码块不算标题，收尾井号被去掉", () => {
  const text = [
    "#nope",
    "    # four spaces indented",
    "## Title ##",
    "~~~python",
    "# inside tilde fence",
    "~~~",
    "### Last",
  ].join("\n");
  const parsed = parseMarkdown(text);
  assert.deepEqual(
    parsed.sections.map((section) => [section.level, section.title, section.startLine]),
    [
      [2, "Title", 3],
      [3, "Last", 7],
    ],
  );
  assert.equal(parsed.codeBlocks, 1);
});

// ---------------------------------------------------------------------------
// U4 — TypeScript AST
// ---------------------------------------------------------------------------

test("U4 TS 行号 1-based、类方法为 Class.method、JSDoc 首段进 docSummary、const 成为符号", () => {
  const text = fixtureText("src/app.ts");
  const lines = text.split(/\r?\n/);
  const { symbols, imports } = parseTypeScript("src/app.ts", text);

  assert.deepEqual(
    symbols.map((symbol) => [symbol.kind, symbol.name, symbol.startLine]),
    [
      ["const", "APP_TITLE", 5],
      ["class", "GreetingService", 8],
      ["const", "GreetingService.seen", 9],
      ["method", "GreetingService.greet", 14],
      ["method", "GreetingService.remaining", 20],
      ["function", "validateBudget", 25],
    ],
  );
  assert.deepEqual(
    imports.map((item) => item.specifier),
    ["./util.js", "./types.js"],
  );

  // 行号是 1-based：startLine 指向的行必须真的包含该名字。
  for (const symbol of symbols) {
    const leaf = symbol.name.split(".").at(-1) ?? symbol.name;
    assert.ok(
      lines[symbol.startLine - 1]?.includes(leaf),
      `${symbol.name} 的 startLine=${symbol.startLine} 应指向声明行`,
    );
    assert.ok(symbol.endLine >= symbol.startLine, `${symbol.name} 的 endLine 不得早于 startLine`);
  }

  const byName = new Map(symbols.map((symbol) => [symbol.name, symbol]));
  assert.equal(byName.get("GreetingService")?.endLine, 23, "类结束于右花括号所在行");
  assert.equal(
    byName.get("GreetingService")?.docSummary,
    "Holds the greeting budget and hands out one greeting per validated name.",
  );
  assert.equal(byName.get("GreetingService.greet")?.docSummary, "Validate one name and return its greeting.");
  assert.equal(byName.get("GreetingService.greet")?.endLine, 18);
  assert.equal(byName.get("GreetingService.greet")?.parent, "GreetingService");
  assert.equal(byName.get("GreetingService.seen")?.parent, "GreetingService");
  assert.equal(byName.get("APP_TITLE")?.parent, null);
  assert.equal(byName.get("APP_TITLE")?.exported, true);
  assert.equal(byName.get("validateBudget")?.kind, "function");
});

test('U4 export * from "./x" 记录为 import，符号行号稳定排序', () => {
  const indexText = fixtureText("src/index.ts");
  const indexParsed = parseTypeScript("src/index.ts", indexText);
  assert.deepEqual(indexParsed.imports, [
    { specifier: "./app.js", confidence: "static_import" },
    { specifier: "./types.js", confidence: "static_import" },
    { specifier: "./util.js", confidence: "static_import" },
  ]);
  assert.deepEqual(indexParsed.symbols, []);

  // 行号优先；同一行再按 kind、name 稳定排序；同一输入两次解析必须完全一致。
  const orderText = [
    "export type B = string; export type A = number;",
    "export function zeta(): void {}",
    "export function alpha(): void {}",
  ].join("\n");
  const first = parseTypeScript("src/order.ts", orderText);
  assert.deepEqual(
    first.symbols.map((symbol) => [symbol.kind, symbol.name, symbol.startLine]),
    [
      ["type", "A", 1],
      ["type", "B", 1],
      ["function", "zeta", 2],
      ["function", "alpha", 3],
    ],
  );
  assert.deepEqual(parseTypeScript("src/order.ts", orderText), first, "解析结果必须确定");
});

test("U4 动态 import 与 require 以各自 confidence 记录", () => {
  const text = [
    "export function load(): Promise<unknown> {",
    '  return import("./lazy.js");',
    "}",
    'export const legacy = require("./old.cjs");',
  ].join("\n");
  const { imports } = parseTypeScript("src/loader.ts", text);
  assert.deepEqual(
    imports.map((item) => [item.specifier, item.confidence]),
    [
      ["./lazy.js", "dynamic_import"],
      ["./old.cjs", "require"],
    ],
  );
});

// ---------------------------------------------------------------------------
// U9 — 无模型时的错误契约（不导入 llm.ts，避免网络/模块加载）
// ---------------------------------------------------------------------------

test("无模型时错误体符合契约（U9）", () => {
  const body = {
    error: { code: "llm_unavailable", message: "尚未配置模型网关：讲解与追问需要模型，大纲与证据仍可用。" },
  };
  const parsed = galaErrorSchema.parse(body);
  assert.equal(parsed.error.code, "llm_unavailable");
  assert.equal(parsed.error.message, body.error.message);

  // 服务端错误构造器产出的 code 必须落在契约枚举内，503 是无模型降级的固定状态码。
  const error = llmUnavailable("尚未配置模型网关。");
  assert.ok(error instanceof GalaError);
  assert.equal(error.code, "llm_unavailable");
  assert.equal(error.status, 503);
  assert.equal(
    galaErrorSchema.safeParse({ error: { code: error.code, message: error.message } }).success,
    true,
  );

  for (const code of [
    "invalid_input",
    "not_found",
    "evidence_stale",
    "import_failed",
    "llm_unavailable",
    "internal",
  ]) {
    assert.equal(
      galaErrorSchema.safeParse({ error: { code, message: "m" } }).success,
      true,
      `${code} 必须在枚举内`,
    );
  }
  assert.equal(galaErrorSchema.safeParse({ error: { code: "model_broken", message: "m" } }).success, false);
  assert.equal(galaErrorSchema.safeParse({ error: { code: "llm_unavailable" } }).success, false);
});

// ── Phrase proximity boost (R9): scattered tokens must not beat real passages ──
test("短语邻近：连续短语命中获得 PHRASE_BOOST，分散 token 不加分", async () => {
  const { phraseBoost, PHRASE_BOOST } = await import("./knowledge/search.js");
  assert.equal(
    phraseBoost("chunk boundaries should follow the document structure", ["document", "structure"]),
    PHRASE_BOOST,
  );
  assert.equal(phraseBoost("the document index and its structure differ", ["document", "structure"]), 1);
  assert.equal(phraseBoost("anything", ["single"]), 1, "单 token 查询不做短语加成");
  assert.equal(phraseBoost("", ["a", "b"]), 1);
});
