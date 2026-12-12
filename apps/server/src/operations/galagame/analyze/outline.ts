/**
 * Deterministic study outline.
 *
 * Rules, not a model: every unit is generated from structured facts (README, scripts,
 * modules, entrypoints, schemas, symbols, tests, documented gaps) and every unit must
 * carry at least one evidence reference that exists. The model's job starts later, in
 * teaching — it never decides what the structure of the project is.
 */
import type { GalaEvidenceRef, GalaUnitKind } from "@mote/contracts";
import type { ScannedFile } from "../ingest/scanner.js";
import type { ParsedFile } from "../parse/registry.js";
import type { PackageJsonFacts } from "../parse/package-json.js";
import type { ModuleInfo } from "./modules.js";
import type { Entrypoint } from "./entrypoints.js";
import { makeEvidence } from "../knowledge/evidence.js";
import { nameParts } from "../knowledge/tokens.js";
import { buildDocumentOutline, isDocumentCorpus } from "./doc-outline.js";

export type OutlineUnitDraft = {
  key: string;
  kind: GalaUnitKind;
  title: string;
  summary: string;
  learningGoals: string[];
  evidenceRefs: GalaEvidenceRef[];
  /** Keys of other drafts in this same batch; resolved to real ids after insert. */
  dependsOn: string[];
};

export const MAX_UNITS = 25;

type OutlineInput = {
  projectName: string;
  files: ScannedFile[];
  parsed: Map<string, ParsedFile>;
  modules: ModuleInfo[];
  entrypoints: Entrypoint[];
  packageFacts: Map<string, PackageJsonFacts>;
};

// Mechanisms are matched on whole name parts, not substrings: "CodeBlock" and
// "blockNode" contain "lock" but are not locking mechanisms.
const MECHANISM_PARTS = new Set([
  "guard",
  "budget",
  "fence",
  "claim",
  "reserve",
  "settle",
  "retry",
  "transact",
  "transaction",
  "verify",
  "validate",
  "lock",
  "idempotent",
  "idempotency",
  "throttle",
]);
const GAP_MARKER = /未实现|未交付|延期|未通过|尚未|计划中|not implemented|TODO\(|design only/i;
const ROUTE_PATTERN = /\b(app|router)\.(get|post|put|patch|delete)\s*\(\s*["'`]/;
// The learning module never teaches itself: its own files would otherwise dominate the
// mechanism units simply because they are newest.
const SELF_PREFIX = "apps/server/src/operations/galagame/";
const DOC_GAP_PRIORITY = [/HANDOFF/i, /DEVELOPMENT/i, /DESIGN/i, /PRODUCT/i, /README/i];
const SCHEMA_PRIORITY: RegExp[] = [
  /(^|\/)db\/schema\.ts$/,
  /(^|\/)drizzle\/\d+[^/]*\.sql$/,
  /(^|\/)prisma\/schema\.prisma$/,
  /(^|\/)migrations?\/[^/]+\.sql$/,
  /(^|\/)schema\.ts$/,
  /\.schema\.ts$/,
  /(^|\/)types\.ts$/,
];
const SCHEMA_PATTERNS: RegExp[] = [
  /(^|\/)drizzle\/\d+[^/]*\.sql$/,
  /(^|\/)prisma\/schema\.prisma$/,
  /(^|\/)migrations?\/[^/]+\.sql$/,
  /(^|\/)schema\.ts$/,
  /(^|\/)db\/schema\.ts$/,
  /\.schema\.ts$/,
  /(^|\/)types\.ts$/,
];

function firstLineOf(text: string | null, fallback: string): string {
  if (!text) return fallback;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^#+\s*/, "");
    if (trimmed.length > 0) return trimmed.slice(0, 160);
  }
  return fallback;
}

function lineNumbersOf(text: string, pattern: RegExp, limit: number): number[] {
  const out: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index] ?? "")) {
      out.push(index + 1);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function buildOutline(input: OutlineInput): OutlineUnitDraft[] {
  const byPath = new Map(input.files.map((file) => [file.relPath, file]));
  const drafts: OutlineUnitDraft[] = [];

  // A document corpus (book, notes, exported manual) has none of the code-shaped facts
  // below, so the code rules yield nothing. Detect that shape first and derive chapters
  // from real headings instead of returning an empty, unteachable outline.
  if (
    isDocumentCorpus({
      files: input.files,
      parsed: input.parsed,
      hasPackageFacts: input.packageFacts.size > 0,
      entrypointCount: input.entrypoints.length,
    })
  ) {
    return buildDocumentOutline({
      projectName: input.projectName,
      files: input.files,
      parsed: input.parsed,
    });
  }

  const source = (relPath: string) => {
    const file = byPath.get(relPath);
    if (!file) return null;
    return { relPath: file.relPath, sha256: file.sha256, lines: file.lines };
  };
  const evidenceFor = (
    relPath: string,
    start: number,
    end: number,
    kind: "file" | "symbol" | "doc_section" = "file",
  ): GalaEvidenceRef | null => {
    const entry = source(relPath);
    if (!entry) return null;
    const file = byPath.get(relPath)!;
    const text =
      file.text
        ?.split(/\r?\n/)
        .slice(start - 1, end)
        .join("\n")
        .slice(0, 220) ?? undefined;
    return makeEvidence(entry, kind, start, end, text);
  };
  const push = (draft: Omit<OutlineUnitDraft, "key"> & { key: string }) => {
    if (!draft.evidenceRefs.length) return; // a unit without provable evidence is not taught
    drafts.push(draft);
  };

  const rootPackage = input.packageFacts.get("");
  const readmePath = ["README.md", "readme.md", "Readme.md"].find((candidate) => byPath.has(candidate));
  const docsReadme = "docs/README.md";
  const composePath = ["compose.yaml", "docker-compose.yml", "compose.yml"].find((candidate) =>
    byPath.has(candidate),
  );
  const envExample = ".env.example";

  // 1. Orientation — the only unit that always exists.
  {
    const evidenceRefs: GalaEvidenceRef[] = [];
    const readmeEvidence = readmePath
      ? evidenceFor(readmePath, 1, Math.min(byPath.get(readmePath)!.lines, 40), "doc_section")
      : null;
    if (readmeEvidence) evidenceRefs.push(readmeEvidence);
    const packageEvidence = evidenceFor(
      "package.json",
      1,
      Math.min(byPath.get("package.json")?.lines ?? 1, 40),
    );
    if (packageEvidence) evidenceRefs.push(packageEvidence);
    const docsEvidence = evidenceFor(
      docsReadme,
      1,
      Math.min(byPath.get(docsReadme)?.lines ?? 1, 30),
      "doc_section",
    );
    if (docsEvidence) evidenceRefs.push(docsEvidence);
    const summary =
      rootPackage?.description?.trim() ||
      (readmePath ? firstLineOf(byPath.get(readmePath)?.text ?? null, input.projectName) : input.projectName);
    push({
      key: "orientation",
      kind: "orientation",
      title: `${input.projectName} 是什么`,
      summary: summary.slice(0, 400),
      learningGoals: ["说清这个项目为谁解决什么问题", "分清已实现的事实与设计中的目标"],
      evidenceRefs,
      dependsOn: [],
    });
  }

  // 2. How to run it — only when the repository actually documents commands.
  {
    const scripts = rootPackage?.scripts ?? [];
    const evidenceRefs: GalaEvidenceRef[] = [];
    const packageEvidence = evidenceFor(
      "package.json",
      1,
      Math.min(byPath.get("package.json")?.lines ?? 1, 140),
    );
    if (packageEvidence) evidenceRefs.push(packageEvidence);
    if (composePath) {
      const evidence = evidenceFor(composePath, 1, Math.min(byPath.get(composePath)!.lines, 60));
      if (evidence) evidenceRefs.push(evidence);
    }
    if (envExample && byPath.has(envExample)) {
      const evidence = evidenceFor(envExample, 1, Math.min(byPath.get(envExample)!.lines, 60));
      if (evidence) evidenceRefs.push(evidence);
    }
    if (scripts.length || composePath) {
      const names = scripts
        .slice(0, 6)
        .map((script) => script.name)
        .join(" / ");
      push({
        key: "run",
        kind: "run",
        title: "怎么把它跑起来",
        summary: scripts.length
          ? `package.json 声明了 ${scripts.length} 个脚本${names ? `（${names}）` : ""}${composePath ? "，另有 compose 文件描述数据库依赖" : ""}。`
          : "仓库用 compose 文件描述运行依赖。",
        learningGoals: ["知道启动需要几个进程、各自端口", "知道哪些命令会写入数据库或外部服务"],
        evidenceRefs,
        dependsOn: ["orientation"],
      });
    }
  }

  // 3. Structure overview + one unit per module (the layers a reader must hold in mind).
  if (input.modules.length >= 2) {
    const evidenceRefs: GalaEvidenceRef[] = [];
    for (const module of input.modules.slice(0, 5)) {
      const packagePath = module.rootRelPath ? `${module.rootRelPath}/package.json` : "package.json";
      const evidence = evidenceFor(packagePath, 1, Math.min(byPath.get(packagePath)?.lines ?? 1, 60));
      if (evidence) evidenceRefs.push(evidence);
    }
    push({
      key: "structure",
      kind: "structure",
      title: "目录结构与模块边界",
      summary: `识别出 ${input.modules.length} 个模块：${input.modules
        .slice(0, 6)
        .map((module) => `${module.name}(${module.rootRelPath || "."})`)
        .join("、")}。`,
      learningGoals: ["能说出每个模块的职责与边界", "知道哪些目录是工程脚手架而不是业务实现"],
      evidenceRefs,
      dependsOn: ["orientation"],
    });

    const moduleUnits = input.modules.slice(0, 6);
    for (const module of moduleUnits) {
      const packagePath = module.rootRelPath ? `${module.rootRelPath}/package.json` : "package.json";
      const candidates = [
        packagePath,
        ...(module.rootRelPath
          ? input.files
              .filter(
                (file) =>
                  file.relPath.startsWith(`${module.rootRelPath}/`) &&
                  file.role === "source" &&
                  file.language.startsWith("ts"),
              )
              .slice(0, 1)
              .map((file) => file.relPath)
          : []),
      ];
      const evidenceRefs = candidates
        .map((candidate) => evidenceFor(candidate, 1, Math.min(byPath.get(candidate)?.lines ?? 1, 60)))
        .filter((ref): ref is GalaEvidenceRef => ref !== null);
      push({
        key: `module:${module.rootRelPath || "root"}`,
        kind: "structure",
        title: `模块：${module.name}`,
        summary: `${module.rootRelPath || "(仓库根)"} 下有 ${module.fileCount} 个文件，推断职责层为 ${module.layer}。`,
        learningGoals: [`知道 ${module.name} 负责什么`, "能在源码里找到这个模块的入口"],
        evidenceRefs,
        dependsOn: ["structure"],
      });
    }
  }

  // 4. Main path: entrypoints plus the first file that registers routes.
  if (input.entrypoints.length) {
    const evidenceRefs: GalaEvidenceRef[] = [];
    for (const entrypoint of input.entrypoints.slice(0, 2)) {
      const evidence = evidenceFor(entrypoint.path, 1, Math.min(byPath.get(entrypoint.path)?.lines ?? 1, 70));
      if (evidence) evidenceRefs.push(evidence);
    }
    const routeFile = input.files.find(
      (file) =>
        file.text &&
        file.language.startsWith("ts") &&
        file.role === "source" &&
        ROUTE_PATTERN.test(file.text),
    );
    if (routeFile?.text) {
      const line = lineNumbersOf(routeFile.text, ROUTE_PATTERN, 1)[0];
      if (line) {
        const evidence = evidenceFor(
          routeFile.relPath,
          Math.max(1, line - 2),
          Math.min(routeFile.lines, line + 12),
        );
        if (evidence) evidenceRefs.push(evidence);
      }
    }
    push({
      key: "flow",
      kind: "flow",
      title: "一条请求是怎么走完的",
      summary: `入口 ${input.entrypoints.length} 个（${input.entrypoints
        .slice(0, 3)
        .map((entrypoint) => entrypoint.path)
        .join("、")}）。`,
      learningGoals: ["能按「入口 → 处理 → 存储」复述一条主链路", "知道每一步的源码位置"],
      evidenceRefs,
      dependsOn: input.modules.length >= 2 ? ["structure"] : ["orientation"],
    });
  }

  // 5. Data model: ORM schema, SQL migrations, or shared types.
  {
    const schemaFiles = input.files
      .filter(
        (file) =>
          (file.role === "source" || file.role === "config") &&
          SCHEMA_PATTERNS.some((pattern) => pattern.test(file.relPath)),
      )
      .sort((left, right) => {
        const rank = (path: string) => {
          const index = SCHEMA_PRIORITY.findIndex((pattern) => pattern.test(path));
          return index < 0 ? SCHEMA_PRIORITY.length : index;
        };
        return rank(left.relPath) - rank(right.relPath) || left.relPath.localeCompare(right.relPath);
      });
    if (schemaFiles.length) {
      const evidenceRefs = schemaFiles
        .slice(0, 3)
        .map((file) => evidenceFor(file.relPath, 1, Math.min(file.lines, 120), "symbol"))
        .filter((ref): ref is GalaEvidenceRef => ref !== null);
      push({
        key: "data",
        kind: "data",
        title: "数据模型：对象与身份",
        summary: `找到 ${schemaFiles.length} 个 schema/迁移相关文件：${schemaFiles
          .slice(0, 3)
          .map((file) => file.relPath)
          .join("、")}。`,
        learningGoals: ["能说出核心对象与它们的关系", "知道哪些数据是不可变证据、哪些是可重建派生"],
        evidenceRefs,
        dependsOn: ["structure"],
      });
    }
  }

  // 6. Mechanisms: guarded/settled/budgeted code is what learners actually misunderstand.
  // One unit per file keeps a single well-named helper from filling the outline.
  {
    const mechanisms: Array<{
      name: string;
      relPath: string;
      startLine: number;
      endLine: number;
      rank: number;
    }> = [];
    const usedFiles = new Set<string>();
    for (const [, file] of [...input.parsed.entries()].sort((left, right) =>
      left[0].localeCompare(right[0]),
    )) {
      if (file.relPath.startsWith(SELF_PREFIX)) continue;
      if (usedFiles.has(file.relPath)) continue;
      for (const symbol of file.symbols) {
        if (symbol.kind === "const" || symbol.kind === "interface" || symbol.kind === "type") continue;
        if (!nameParts(symbol.name).some((part) => MECHANISM_PARTS.has(part))) continue;
        // Functions and classes are the mechanisms; error/result types named after one
        // are consequences, so they rank later.
        const rank = /Error$|Result$|Options$|Context$/.test(symbol.name) ? 2 : 1;
        mechanisms.push({
          name: symbol.name,
          relPath: file.relPath,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
          rank,
        });
        usedFiles.add(file.relPath);
        break;
      }
    }
    mechanisms.sort((left, right) => left.rank - right.rank || left.relPath.localeCompare(right.relPath));
    const chosen = mechanisms.slice(0, 4);
    for (const mechanism of chosen) {
      const evidence = evidenceFor(mechanism.relPath, mechanism.startLine, mechanism.endLine, "symbol");
      if (!evidence) continue;
      push({
        key: `mechanism:${mechanism.name}`,
        kind: "mechanism",
        title: `关键机制：${mechanism.name}`,
        summary: `${mechanism.relPath}:${mechanism.startLine}-${mechanism.endLine} 定义了这个机制。`,
        learningGoals: ["说清它防住了什么故障", "能指出它依赖的约束或事务边界"],
        evidenceRefs: [evidence],
        dependsOn: input.entrypoints.length ? ["flow"] : ["structure"],
      });
    }
  }

  // 7. Quality: how the project proves itself.
  {
    const tests = input.files.filter((file) => file.role === "test");
    if (tests.length) {
      const evidenceRefs = tests
        .slice(0, 2)
        .map((file) => evidenceFor(file.relPath, 1, Math.min(file.lines, 60)))
        .filter((ref): ref is GalaEvidenceRef => ref !== null);
      push({
        key: "quality",
        kind: "quality",
        title: "它怎么证明自己是工作的",
        summary: `找到 ${tests.length} 个测试或验证文件；脚本：${
          (rootPackage?.scripts ?? [])
            .filter((script) => /test|verify|check/i.test(script.name))
            .map((script) => script.name)
            .join(" / ") || "未声明"
        }。`,
        learningGoals: ["区分单元测试、集成测试与真实验收", "知道哪些结论来自真实验证、哪些只是文档声称"],
        evidenceRefs,
        dependsOn: ["orientation"],
      });
    }
  }

  // 8. Documented gaps: design text that says something is unfinished.
  {
    const candidates = input.files
      .filter(
        (file) =>
          file.role === "doc" &&
          file.text !== null &&
          file.bytes <= 120_000 &&
          !/transcript|chatgpt-share/i.test(file.relPath),
      )
      .sort((left, right) => {
        const rank = (path: string) => {
          const index = DOC_GAP_PRIORITY.findIndex((pattern) => pattern.test(path));
          return index < 0 ? DOC_GAP_PRIORITY.length : index;
        };
        return rank(left.relPath) - rank(right.relPath) || left.relPath.localeCompare(right.relPath);
      });
    const gapUnits: Array<{ relPath: string; line: number }> = [];
    for (const file of candidates) {
      const line = lineNumbersOf(file.text ?? "", GAP_MARKER, 1)[0];
      if (line) gapUnits.push({ relPath: file.relPath, line });
      if (gapUnits.length >= 2) break;
    }
    for (const gap of gapUnits) {
      const file = byPath.get(gap.relPath)!;
      const evidence = evidenceFor(
        gap.relPath,
        Math.max(1, gap.line - 2),
        Math.min(file.lines, gap.line + 4),
        "doc_section",
      );
      if (!evidence) continue;
      push({
        key: `gap:${gap.relPath}`,
        kind: "gap",
        title: `设计 vs 现状：${gap.relPath}`,
        summary: `文档在 ${gap.relPath}:${gap.line} 附近标注了未完成或延期的内容。`,
        learningGoals: ["分清目标设计与已实现事实", "知道如何用代码核实文档说法"],
        evidenceRefs: [evidence],
        dependsOn: ["orientation"],
      });
    }
  }

  const limited = drafts.slice(0, MAX_UNITS);
  // Ordering is dependency-aware: a unit never precedes something it depends on.
  const order: string[] = [];
  const visiting = new Set<string>();
  const byKey = new Map(limited.map((draft) => [draft.key, draft]));
  const visit = (key: string) => {
    if (order.includes(key) || visiting.has(key)) return;
    visiting.add(key);
    const draft = byKey.get(key);
    if (draft) for (const dependency of draft.dependsOn) visit(dependency);
    visiting.delete(key);
    order.push(key);
  };
  for (const draft of limited) visit(draft.key);
  const sorted = order.map((key) => byKey.get(key)!).filter(Boolean);
  // A unit whose dependency was truncated away keeps a truthful empty dependency list.
  return sorted.map((draft) => ({ ...draft, dependsOn: draft.dependsOn.filter((key) => byKey.has(key)) }));
}
