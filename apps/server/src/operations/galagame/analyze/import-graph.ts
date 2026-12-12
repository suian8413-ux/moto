/**
 * Import graph. Relative specifiers are resolved against the real file set (with the
 * usual extension/index candidates); workspace packages resolve to their module; the
 * rest are recorded as external. `resolved` is never guessed: an edge that cannot be
 * proven stays unresolved and lowers the reported completeness.
 */
import path from "node:path";
import type { ParsedFile } from "../parse/registry.js";
import type { ModuleInfo } from "./modules.js";

export type ImportEdge = {
  fromRelPath: string;
  specifier: string;
  toRelPath: string | null;
  external: string | null;
  resolved: boolean;
  confidence: "static_import" | "dynamic_import" | "require";
};

const EXTENSION_CANDIDATES = [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".jsx", ".json", ".py"];
const INDEX_CANDIDATES = ["index.ts", "index.tsx", "index.js", "index.mjs", "__init__.py"];

function normalizeRelative(fromRelPath: string, specifier: string): string {
  const fromDirectory = path.posix.dirname(fromRelPath);
  return path.posix.normalize(path.posix.join(fromDirectory, specifier));
}

/** ESM TypeScript imports name `./x.js` while the file on disk is `./x.ts`. */
function typescriptSourceAliases(candidate: string): string[] {
  const match = /\.(m|c)?js$/.exec(candidate);
  if (!match) return [];
  const base = candidate.slice(0, -match[0].length);
  return [`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`];
}

function resolveFile(candidate: string, known: Set<string>): string | null {
  if (known.has(candidate)) return candidate;
  for (const alias of typescriptSourceAliases(candidate)) if (known.has(alias)) return alias;
  for (const extension of EXTENSION_CANDIDATES)
    if (known.has(`${candidate}${extension}`)) return `${candidate}${extension}`;
  for (const indexName of INDEX_CANDIDATES)
    if (known.has(`${candidate}/${indexName}`)) return `${candidate}/${indexName}`;
  return null;
}

function externalNameOf(specifier: string): string {
  if (specifier.startsWith("@")) return specifier.split("/").slice(0, 2).join("/");
  return specifier.split("/")[0] ?? specifier;
}

export function buildImportGraph(
  parsed: Iterable<ParsedFile>,
  knownPaths: Set<string>,
  modules: ModuleInfo[],
  maxEdges = 20_000,
): ImportEdge[] {
  const moduleByName = new Map<string, ModuleInfo>();
  for (const module of modules) moduleByName.set(module.name, module);
  const edges: ImportEdge[] = [];
  for (const file of parsed) {
    for (const reference of file.imports) {
      if (edges.length >= maxEdges) return edges;
      const specifier = reference.specifier;
      if (specifier.startsWith(".")) {
        const target = resolveFile(normalizeRelative(file.relPath, specifier), knownPaths);
        edges.push({
          fromRelPath: file.relPath,
          specifier,
          toRelPath: target,
          external: null,
          resolved: target !== null,
          confidence: reference.confidence,
        });
        continue;
      }
      if (moduleByName.has(specifier)) {
        const target =
          resolveFile(`${moduleByName.get(specifier)!.rootRelPath}/src/index`, knownPaths) ??
          resolveFile(`${moduleByName.get(specifier)!.rootRelPath}/index`, knownPaths);
        edges.push({
          fromRelPath: file.relPath,
          specifier,
          toRelPath: target,
          external: target ? null : specifier,
          resolved: target !== null,
          confidence: reference.confidence,
        });
        continue;
      }
      edges.push({
        fromRelPath: file.relPath,
        specifier,
        toRelPath: null,
        external: externalNameOf(specifier),
        resolved: false,
        confidence: reference.confidence,
      });
    }
  }
  return edges;
}
