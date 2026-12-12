/**
 * Module detection for monorepos and plain repositories. Everything here is derived
 * from paths and package.json contents; no model is involved in deciding the shape
 * of the project, so the same input always yields the same modules.
 */
import type { ScannedFile } from "../ingest/scanner.js";
import type { ParsedFile } from "../parse/registry.js";
import { moduleRootOf } from "../parse/registry.js";
import type { PackageJsonFacts } from "../parse/package-json.js";

export type ModuleKind = "app" | "package" | "service" | "scripts" | "docs" | "root";
export type ModuleLayer = "api" | "worker" | "ui" | "contracts" | "tooling" | "external" | "unknown";

export type ModuleInfo = {
  name: string;
  kind: ModuleKind;
  rootRelPath: string;
  layer: ModuleLayer;
  fileCount: number;
};

const LAYER_KEYWORDS: Array<[RegExp, ModuleLayer]> = [
  [/contracts?/i, "contracts"],
  [/worker/i, "worker"],
  [/\b(server|api|backend)\b/i, "api"],
  [/\b(web|inspector|ui|frontend|client)\b/i, "ui"],
  [/\b(scripts?|tooling|tools)\b/i, "tooling"],
];

export function inferLayer(rootRelPath: string, name: string | null): ModuleLayer {
  const haystack = `${rootRelPath} ${name ?? ""}`;
  for (const [pattern, layer] of LAYER_KEYWORDS) if (pattern.test(haystack)) return layer;
  if (rootRelPath.startsWith("services/")) return "external";
  return "unknown";
}

export function kindOf(rootRelPath: string): ModuleKind {
  if (!rootRelPath) return "root";
  if (rootRelPath.startsWith("apps/")) return "app";
  if (rootRelPath.startsWith("packages/")) return "package";
  if (rootRelPath.startsWith("services/")) return "service";
  if (rootRelPath === "scripts") return "scripts";
  if (rootRelPath === "docs") return "docs";
  return "app";
}

export function detectModules(
  files: ScannedFile[],
  parsed: Map<string, ParsedFile>,
): { modules: ModuleInfo[]; packageFacts: Map<string, PackageJsonFacts> } {
  const counts = new Map<string, number>();
  for (const file of files) {
    const root = moduleRootOf(file.relPath);
    counts.set(root, (counts.get(root) ?? 0) + 1);
  }
  const packageFacts = new Map<string, PackageJsonFacts>();
  for (const [relPath, file] of parsed) {
    if (!file.packageJson) continue;
    const root = moduleRootOf(relPath);
    // The shallowest package.json for a module wins; nested ones are not taught separately.
    if (!packageFacts.has(root)) packageFacts.set(root, file.packageJson);
  }
  const modules: ModuleInfo[] = [];
  for (const [root, count] of counts) {
    const facts = packageFacts.get(root);
    const fallbackName = root ? (root.split("/").at(-1) ?? root) : "repository root";
    modules.push({
      name: facts?.name ?? fallbackName,
      kind: kindOf(root),
      rootRelPath: root,
      layer: inferLayer(root, facts?.name ?? null),
      fileCount: count,
    });
  }
  modules.sort((left, right) => left.rootRelPath.localeCompare(right.rootRelPath));
  return { modules, packageFacts };
}
