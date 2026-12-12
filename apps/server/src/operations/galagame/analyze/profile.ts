/**
 * Technology profile: what this project is made of, derived only from structured
 * facts (paths, package.json, import graph). No model output ever enters this object,
 * which is what lets the teaching outline be reproducible.
 */
import type { GalaEvidenceRef, GalaProfile } from "@mote/contracts";
import type { ScannedFile } from "../ingest/scanner.js";
import type { PackageJsonFacts } from "../parse/package-json.js";
import type { ModuleInfo } from "./modules.js";
import type { Entrypoint } from "./entrypoints.js";
import type { ImportEdge } from "./import-graph.js";
import { makeEvidence } from "../knowledge/evidence.js";

/** Dependency → how the project uses it. Order matters only for stable output. */
const DEPENDENCY_CATEGORIES: Array<[RegExp, string]> = [
  [/^hono$|^express$|^fastify$|^koa$/, "http"],
  [/^drizzle-orm$|^pg$|^prisma$|^typeorm$|^sequelize$|^mongoose$/, "database"],
  [/^pg-boss$|^bullmq$|^bull$|^bee-queue$/, "queue"],
  [/^@earendil-works\//, "agent"],
  [/^zod$|^valibot$|^ajv$/, "validation"],
  [/^cheerio$|^jsdom$|^parse5$/, "parsing"],
  [/^ipaddr\.js$/, "security"],
  [/^react$|^react-dom$|^vue$|^svelte$/, "ui"],
  [/^vite$|^webpack$|^esbuild$|^rollup$/, "bundler"],
  [/^typescript$/, "language"],
  [/^tsx$|^vitest$|^jest$|^playwright-core$/, "test"],
];

const CAPABILITY_RULES: Array<{ id: string; label: string; pattern: RegExp; missingLabel: string }> = [
  { id: "http", label: "HTTP 服务层", pattern: /^hono$|^express$|^fastify$/, missingLabel: "" },
  { id: "database", label: "关系数据库与 ORM", pattern: /^drizzle-orm$|^pg$|^prisma$/, missingLabel: "" },
  { id: "queue", label: "后台任务队列", pattern: /^pg-boss$|^bullmq$/, missingLabel: "" },
  { id: "agent", label: "Agent 循环框架", pattern: /^@earendil-works\/pi-agent-core$/, missingLabel: "" },
  { id: "validation", label: "运行时契约校验", pattern: /^zod$|^valibot$/, missingLabel: "" },
  { id: "html", label: "HTML 正文解析", pattern: /^cheerio$/, missingLabel: "" },
  { id: "ui", label: "前端界面框架", pattern: /^react$|^vue$|^svelte$/, missingLabel: "" },
];

const ABSENT_RULES: Array<{ id: string; label: string; pattern: RegExp }> = [
  {
    id: "no_vector",
    label: "未发现 embedding / 向量库依赖（依据依赖清单，而不是代码审阅）",
    pattern: /vector|embedding|pgvector|faiss|chroma|qdrant|pinecone/i,
  },
  {
    id: "no_code_ast_lib",
    label: "未发现 tree-sitter / babel / acorn 代码 AST 依赖",
    pattern: /tree-sitter|@babel\/parser|ts-morph|acorn/i,
  },
  {
    id: "no_second_db",
    label: "未发现第二个数据库或缓存依赖",
    pattern: /redis|mongodb|elasticsearch|sqlite|better-sqlite3/i,
  },
];

function categorizeDependency(name: string): string {
  for (const [pattern, category] of DEPENDENCY_CATEGORIES) if (pattern.test(name)) return category;
  if (name.startsWith("@types/")) return "types";
  return "other";
}

export function buildProfile(input: {
  files: ScannedFile[];
  modules: ModuleInfo[];
  entrypoints: Entrypoint[];
  edges: ImportEdge[];
  packageFacts: Map<string, PackageJsonFacts>;
}): GalaProfile {
  const fileByPath = new Map(input.files.map((file) => [file.relPath, file]));
  const evidenceFor = (relPath: string): GalaEvidenceRef | null => {
    const file = fileByPath.get(relPath);
    if (!file) return null;
    return makeEvidence(
      { relPath: file.relPath, sha256: file.sha256, lines: file.lines },
      "file",
      1,
      Math.min(file.lines, 80),
    );
  };

  const dependencies: GalaProfile["dependencies"] = [];
  const seen = new Set<string>();
  const scripts: GalaProfile["scripts"] = [];
  const allDependencyNames = new Set<string>();

  for (const [root, facts] of [...input.packageFacts.entries()].sort((left, right) =>
    left[0].localeCompare(right[0]),
  )) {
    for (const name of [...facts.dependencies, ...facts.devDependencies]) {
      allDependencyNames.add(name);
      if (seen.has(name)) continue;
      seen.add(name);
      dependencies.push({
        name,
        category: categorizeDependency(name),
        source: root ? `${root}/package.json` : "package.json",
      });
    }
    const module = input.modules.find((candidate) => candidate.rootRelPath === root);
    for (const script of facts.scripts)
      scripts.push({ name: script.name, command: script.command, module: module?.name ?? root });
  }
  dependencies.sort(
    (left, right) => left.category.localeCompare(right.category) || left.name.localeCompare(right.name),
  );

  const capabilities: GalaProfile["capabilities"] = [];
  for (const rule of CAPABILITY_RULES) {
    const owner = [...input.packageFacts.entries()].find(([, facts]) =>
      [...facts.dependencies, ...facts.devDependencies].some((name) => rule.pattern.test(name)),
    );
    if (!owner) continue;
    const root = owner[0];
    const evidence = evidenceFor(root ? `${root}/package.json` : "package.json");
    capabilities.push({ id: rule.id, label: rule.label, evidence: evidence ? [evidence] : [] });
  }
  const rootEvidence = evidenceFor("package.json");
  for (const rule of ABSENT_RULES) {
    const present = [...allDependencyNames].some((name) => rule.pattern.test(name));
    if (present) continue;
    capabilities.push({ id: rule.id, label: rule.label, evidence: rootEvidence ? [rootEvidence] : [] });
  }

  const resolved = input.edges.filter((edge) => edge.resolved).length;
  const external = input.edges.filter((edge) => edge.external && !edge.resolved).length;
  // Completeness is measured over in-repository imports only: an npm package is not an
  // unresolved edge, and counting it as one would make the metric meaningless.
  const resolvable = input.edges.filter((edge) => !edge.external).length;
  const languages: Record<string, number> = {};
  for (const file of input.files) languages[file.language] = (languages[file.language] ?? 0) + 1;

  return {
    modules: input.modules.map((module) => ({
      name: module.name,
      kind: module.kind,
      rootRelPath: module.rootRelPath,
      layer: module.layer,
      fileCount: module.fileCount,
    })),
    entrypoints: input.entrypoints.map((entrypoint) => ({
      path: entrypoint.path,
      origin: entrypoint.origin,
      detail: entrypoint.detail,
    })),
    dependencies,
    capabilities,
    scripts,
    importGraph: {
      edges: input.edges.length,
      resolved,
      external,
      completeness: resolvable ? Number((resolved / resolvable).toFixed(3)) : 1,
    },
    languages,
  };
}
