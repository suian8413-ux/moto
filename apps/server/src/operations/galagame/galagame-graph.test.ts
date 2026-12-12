/**
 * GalaGame 离线单测：说明符解析/模块/入口（验收 U5）与确定性大纲（U8）。
 *
 * 只用 `__fixtures__/mini-ts` 的真实扫描结果 + 纯函数，不连数据库、不联网、不调模型。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { buildImportGraph } from "./analyze/import-graph.js";
import { detectEntrypoints } from "./analyze/entrypoints.js";
import { detectModules, inferLayer, kindOf } from "./analyze/modules.js";
import { MAX_UNITS, buildOutline } from "./analyze/outline.js";
import { parsePackageJson } from "./parse/package-json.js";
import { moduleRootOf, parseFile, type ParsedFile } from "./parse/registry.js";
import type { TsImportRef } from "./parse/typescript.js";
import { scanProject } from "./ingest/scanner.js";
import type { ModuleInfo } from "./analyze/modules.js";

const FIXTURE_DIR = fileURLToPath(new URL("./__fixtures__/mini-ts/", import.meta.url));

async function loadFixture() {
  const scan = await scanProject(FIXTURE_DIR);
  const parsed = new Map(scan.files.map((file) => [file.relPath, parseFile(file)]));
  const knownPaths = new Set(scan.files.map((file) => file.relPath));
  const { modules, packageFacts } = detectModules(scan.files, parsed);
  const entrypoints = detectEntrypoints(modules, packageFacts, knownPaths);
  return { scan, parsed, knownPaths, modules, packageFacts, entrypoints };
}

function parsedFile(relPath: string, imports: TsImportRef[]): ParsedFile {
  return {
    relPath,
    symbols: [],
    sections: [],
    imports,
    packageJson: null,
    codeBlocks: 0,
    parseError: null,
    document: null,
  };
}

// ---------------------------------------------------------------------------
// U5 — 说明符解析
// ---------------------------------------------------------------------------

test("U5 相对 ./util.js 解析到 src/util.ts，循环导入两侧都连上，外部包归 external", async () => {
  const { parsed, knownPaths, modules } = await loadFixture();
  const edges = buildImportGraph(parsed.values(), knownPaths, modules);
  const findEdge = (fromRelPath: string, specifier: string) =>
    edges.find((edge) => edge.fromRelPath === fromRelPath && edge.specifier === specifier);

  // ESM 写法：磁盘上是 .ts，源码里写 ./util.js。
  const appToUtil = findEdge("src/app.ts", "./util.js");
  assert.ok(appToUtil);
  assert.equal(appToUtil.toRelPath, "src/util.ts");
  assert.equal(appToUtil.resolved, true);
  assert.equal(appToUtil.external, null);
  assert.equal(appToUtil.confidence, "static_import");

  assert.equal(findEdge("src/app.ts", "./types.js")?.toRelPath, "src/types.ts");
  // export * from "./app.js" 同样是导入边。
  assert.equal(findEdge("src/index.ts", "./app.js")?.toRelPath, "src/app.ts");
  assert.equal(findEdge("src/index.ts", "./util.js")?.toRelPath, "src/util.ts");

  // 循环导入：app.ts → util.ts 与 util.ts → app.ts 都必须解析成功。
  const utilToApp = findEdge("src/util.ts", "./app.js");
  assert.ok(utilToApp);
  assert.equal(utilToApp.toRelPath, "src/app.ts");
  assert.equal(utilToApp.resolved, true);

  // fixture 内所有相对说明符都应解析成功（resolved 不允许靠猜）。
  for (const edge of edges.filter((item) => item.specifier.startsWith("."))) {
    assert.equal(edge.resolved, true, `${edge.fromRelPath} 的 ${edge.specifier} 应解析`);
    assert.equal(edge.external, null);
  }

  // 外部包进入 external，而不是伪装成已解析的内部文件。
  const nodeTest = findEdge("src/app.test.ts", "node:test");
  assert.ok(nodeTest);
  assert.equal(nodeTest.external, "node:test");
  assert.equal(nodeTest.toRelPath, null);
  assert.equal(nodeTest.resolved, false);
  assert.equal(findEdge("src/app.test.ts", "node:assert/strict")?.external, "node:assert");
});

test("U5 ./missing 保持 resolved=false、@scope/pkg 归入 external、workspace 包名解析到模块入口", () => {
  const knownPaths = new Set([
    "src/app.ts",
    "src/lib/util.ts",
    "src/lib/index.ts",
    "packages/core/src/index.ts",
  ]);
  const modules: ModuleInfo[] = [
    { name: "@mini/core", kind: "package", rootRelPath: "packages/core", layer: "contracts", fileCount: 1 },
  ];
  const parsed = [
    parsedFile("src/app.ts", [
      { specifier: "./missing", confidence: "static_import" },
      { specifier: "./lib/util", confidence: "static_import" },
      { specifier: "./lib", confidence: "static_import" },
      { specifier: "@scope/pkg/sub", confidence: "static_import" },
      { specifier: "@mini/core", confidence: "static_import" },
    ]),
  ];
  const edges = buildImportGraph(parsed, knownPaths, modules);
  const bySpecifier = new Map(edges.map((edge) => [edge.specifier, edge]));

  const missing = bySpecifier.get("./missing");
  assert.ok(missing);
  assert.equal(missing.resolved, false);
  assert.equal(missing.toRelPath, null);
  assert.equal(missing.external, null);

  // 无扩展名的相对说明符按扩展名候选补全；目录按 index 候选补全。
  assert.equal(bySpecifier.get("./lib/util")?.toRelPath, "src/lib/util.ts");
  assert.equal(bySpecifier.get("./lib/util")?.resolved, true);
  assert.equal(bySpecifier.get("./lib")?.toRelPath, "src/lib/index.ts");
  assert.equal(bySpecifier.get("./lib")?.resolved, true);

  const scoped = bySpecifier.get("@scope/pkg/sub");
  assert.ok(scoped);
  assert.equal(scoped.external, "@scope/pkg");
  assert.equal(scoped.toRelPath, null);
  assert.equal(scoped.resolved, false);

  // workspace 包名解析到该模块的 src/index.ts 入口。
  const workspace = bySpecifier.get("@mini/core");
  assert.ok(workspace);
  assert.equal(workspace.toRelPath, "packages/core/src/index.ts");
  assert.equal(workspace.resolved, true);
  assert.equal(workspace.external, null);

  // 边数上限是显式截断，不是静默丢边。
  assert.equal(buildImportGraph(parsed, knownPaths, modules, 2).length, 2);
});

test("U5 模块/入口/层从路径与 package.json 推导，package.json 事实解析完整", async () => {
  const { modules, packageFacts, entrypoints } = await loadFixture();

  assert.deepEqual(
    modules.map((module) => [module.name, module.kind, module.rootRelPath]),
    [
      ["mini-ts", "root", ""],
      ["docs", "docs", "docs"],
    ],
  );
  assert.deepEqual(
    packageFacts.get("")?.scripts.map((script) => script.name),
    ["build", "test", "start"],
  );
  assert.equal(packageFacts.get("")?.main, "src/index.ts");
  // main 与 script 命中的入口优先于 convention 猜测。
  assert.deepEqual(entrypoints, [
    { path: "src/app.ts", origin: "script", detail: "script:start" },
    { path: "src/index.ts", origin: "main", detail: "mini-ts" },
  ]);

  assert.equal(inferLayer("apps/server", "@mote/server"), "api");
  assert.equal(inferLayer("apps/web", "@mote/web"), "ui");
  assert.equal(inferLayer("apps/inspector", "@mote/inspector"), "ui");
  assert.equal(inferLayer("apps/worker", null), "worker");
  assert.equal(inferLayer("packages/contracts", "@mote/contracts"), "contracts");
  assert.equal(inferLayer("scripts", null), "tooling");
  assert.equal(inferLayer("services/voice-inference", null), "external");
  assert.equal(inferLayer("src", null), "unknown");

  assert.equal(kindOf(""), "root");
  assert.equal(kindOf("apps/server"), "app");
  assert.equal(kindOf("packages/contracts"), "package");
  assert.equal(kindOf("services/voice-inference"), "service");
  assert.equal(kindOf("scripts"), "scripts");
  assert.equal(kindOf("docs"), "docs");

  assert.equal(moduleRootOf("package.json"), "");
  assert.equal(moduleRootOf("apps/server/src/index.ts"), "apps/server");
  assert.equal(moduleRootOf("packages/contracts/src/index.ts"), "packages/contracts");
  assert.equal(moduleRootOf("services/voice-inference/api.py"), "services/voice-inference");
  assert.equal(moduleRootOf("scripts/e2e.mjs"), "scripts");
  assert.equal(moduleRootOf("docs/README.md"), "docs");
  assert.equal(moduleRootOf("tests/x.ts"), "tests");
  assert.equal(moduleRootOf("src/app.ts"), "");

  const fixturePackage = parsePackageJson(readFileSync(`${FIXTURE_DIR}/package.json`, "utf8"));
  assert.equal(fixturePackage.error, null);
  assert.equal(fixturePackage.facts.name, "mini-ts");
  assert.equal(fixturePackage.facts.version, "1.0.0");
  assert.equal(fixturePackage.facts.main, "src/index.ts");

  // bin 与 workspaces 都支持字符串/数组/对象两种写法。
  const objectForms = parsePackageJson(
    JSON.stringify({
      name: "shaped",
      bin: { shaped: "./bin/shaped.mjs" },
      workspaces: { packages: ["apps/*"] },
      dependencies: { zod: "4.6.7" },
      devDependencies: { typescript: "5.9.3" },
    }),
  );
  assert.deepEqual(objectForms.facts.bin, ["./bin/shaped.mjs"]);
  assert.deepEqual(objectForms.facts.workspaces, ["apps/*"]);
  assert.deepEqual(objectForms.facts.dependencies, ["zod"]);
  assert.deepEqual(objectForms.facts.devDependencies, ["typescript"]);

  assert.match(parsePackageJson("{not json").error ?? "", /not valid JSON/);
  assert.equal(parsePackageJson("[]").facts.name, null);
  assert.equal(parsePackageJson("[]").error, "package.json is not a JSON object.");
});

// ---------------------------------------------------------------------------
// U8 — 确定性大纲
// ---------------------------------------------------------------------------

test("U8 大纲每单元至少 1 条证据、依赖拓扑有序、无重复标题、单元数 ≤ MAX_UNITS", async () => {
  const { scan, parsed, modules, packageFacts, entrypoints } = await loadFixture();
  const units = buildOutline({
    projectName: "mini-ts",
    files: scan.files,
    parsed,
    modules,
    entrypoints,
    packageFacts,
  });

  assert.ok(units.length > 0, "fixture 至少产出一个单元");
  assert.ok(units.length <= MAX_UNITS, `单元数 ${units.length} 不得超过上限 ${MAX_UNITS}`);
  assert.equal(units[0]?.kind, "orientation", "orientation 是唯一恒存单元且排在最前");

  // key 与标题都不重复。
  const keys = units.map((unit) => unit.key);
  assert.equal(new Set(keys).size, keys.length, "单元 key 不得重复");
  const titles = units.map((unit) => unit.title);
  assert.equal(new Set(titles).size, titles.length, "单元标题不得重复");

  const byPath = new Map(scan.files.map((file) => [file.relPath, file]));
  const position = new Map(keys.map((key, index) => [key, index]));

  for (const [index, unit] of units.entries()) {
    assert.ok(unit.evidenceRefs.length >= 1, `${unit.key} 必须至少带 1 条证据`);
    for (const ref of unit.evidenceRefs) {
      const file = byPath.get(ref.path);
      assert.ok(file, `${unit.key} 的证据文件 ${ref.path} 必须存在`);
      assert.equal(ref.sha256, file.sha256);
      assert.equal(ref.sha256.length, 64);
      assert.ok(ref.startLine >= 1, `${ref.path}:${ref.startLine} 行号必须 1-based`);
      assert.ok(ref.endLine >= ref.startLine, `${ref.path}:${ref.startLine}-${ref.endLine} 范围非法`);
      assert.ok(ref.endLine <= file.lines, `${ref.path}:${ref.endLine} 超出文件行数 ${file.lines}`);
      assert.ok(["file", "symbol", "doc_section"].includes(ref.kind));
      if (ref.excerpt !== undefined) assert.ok(ref.excerpt.length <= 400);
    }
    for (const dependency of unit.dependsOn) {
      const dependencyIndex = position.get(dependency);
      assert.ok(dependencyIndex !== undefined, `${unit.key} 依赖了不存在的单元 ${dependency}`);
      assert.ok(dependencyIndex < index, `${dependency} 必须先于 ${unit.key}`);
    }
  }

  // 依赖关系真实存在（不是全空）：run 依赖 orientation，关键机制依赖主链路。
  assert.deepEqual(units.find((unit) => unit.kind === "run")?.dependsOn, ["orientation"]);
  assert.deepEqual(units.find((unit) => unit.kind === "mechanism")?.dependsOn, ["flow"]);
  assert.ok(position.get("flow")! < position.get("mechanism:validateBudget")!);

  // fixture 覆盖了每条确定性规则，任何一条失效都会让本断言失败。
  const kinds = new Set(units.map((unit) => unit.kind));
  const requiredKinds = [
    "orientation",
    "run",
    "structure",
    "flow",
    "data",
    "mechanism",
    "quality",
    "gap",
  ] as const;
  for (const kind of requiredKinds) {
    assert.ok(kinds.has(kind), `fixture 应产生 ${kind} 单元`);
  }
  // 数据模型单元指向 fixture 的 types.ts。
  const dataUnit = units.find((unit) => unit.kind === "data");
  assert.ok(dataUnit?.evidenceRefs.some((ref) => ref.path === "src/types.ts"));
  // 质量单元指向真实的测试文件。
  const qualityUnit = units.find((unit) => unit.kind === "quality");
  assert.ok(qualityUnit?.evidenceRefs.some((ref) => ref.path === "src/app.test.ts"));
});
