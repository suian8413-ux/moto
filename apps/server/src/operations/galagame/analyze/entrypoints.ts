/**
 * Entrypoint detection: package.json bin/main, script commands that name a file, and
 * a small set of conventions. Each result keeps the reason it was chosen so the
 * teaching outline can cite a fact instead of asserting one.
 */
import type { PackageJsonFacts } from "../parse/package-json.js";
import type { ModuleInfo } from "./modules.js";

export type EntrypointOrigin = "bin" | "main" | "script" | "convention";
export type Entrypoint = { path: string; origin: EntrypointOrigin; detail: string };

const CONVENTION_CANDIDATES = [
  "src/index.ts",
  "src/index.tsx",
  "src/main.tsx",
  "src/main.ts",
  "src/worker/index.ts",
  "src/server/index.ts",
  "index.ts",
  "index.js",
  "main.py",
  "src/main.py",
];

const SCRIPT_FILE = /(?:^|\s)([\w./-]+\.(?:ts|tsx|mts|js|mjs|cjs))(?:$|\s)/;

function joinModule(root: string, relative: string): string {
  const cleaned = relative.replace(/^\.\//, "");
  return root ? `${root}/${cleaned}` : cleaned;
}

export function detectEntrypoints(
  modules: ModuleInfo[],
  packageFacts: Map<string, PackageJsonFacts>,
  knownPaths: Set<string>,
): Entrypoint[] {
  const found = new Map<string, Entrypoint>();
  const add = (candidate: string, origin: EntrypointOrigin, detail: string) => {
    const normalized = candidate.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!knownPaths.has(normalized)) return;
    const existing = found.get(normalized);
    // bin/main/script outrank a convention guess for the same file.
    if (existing && existing.origin === "convention")
      found.set(normalized, { path: normalized, origin, detail });
    else if (!existing) found.set(normalized, { path: normalized, origin, detail });
  };

  for (const module of modules) {
    const facts = packageFacts.get(module.rootRelPath);
    if (facts) {
      for (const bin of facts.bin) add(joinModule(module.rootRelPath, bin), "bin", module.name);
      if (facts.main) add(joinModule(module.rootRelPath, facts.main), "main", module.name);
      for (const script of facts.scripts) {
        const match = SCRIPT_FILE.exec(script.command);
        if (match?.[1]) add(joinModule(module.rootRelPath, match[1]), "script", `script:${script.name}`);
      }
    }
    for (const candidate of CONVENTION_CANDIDATES)
      add(joinModule(module.rootRelPath, candidate), "convention", module.name);
  }

  return [...found.values()].sort((left, right) => left.path.localeCompare(right.path));
}
