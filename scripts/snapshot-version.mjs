#!/usr/bin/env node
/**
 * Recoverable version snapshots for the Mote working tree.
 *
 * Mote has no .git in this checkout, so every substantive change needs its own
 * recoverable point. A snapshot is a plain directory copy plus a sha256 manifest,
 * stored under .local/galagame-versions/<label>/ (gitignored, never shipped).
 *
 * Usage:
 *   node scripts/snapshot-version.mjs --label v0-baseline --note "before GalaGame"
 *   node scripts/snapshot-version.mjs --list
 *   node scripts/snapshot-version.mjs --verify v0-baseline
 *   node scripts/snapshot-version.mjs --restore v0-baseline --dry-run
 *   node scripts/snapshot-version.mjs --restore v0-baseline --confirm
 *
 * Restore never deletes files that the snapshot does not contain; it only rewrites
 * the files recorded in the manifest and reports anything else that differs.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STORE = path.join(ROOT, ".local", "galagame-versions");

// Only the product tree is versioned. node_modules, runtime state, generated
// analysis output and voice model weights are large and reproducible.
const INCLUDE_ROOTS = ["apps", "packages", "scripts", "docs"];
const INCLUDE_ROOT_FILES = [
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
  "eslint.config.js",
  ".prettierrc.json",
  ".gitignore",
  ".env.example",
  "compose.yaml",
  "README.md",
  "AGENTS.md",
];
const EXCLUDE_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
  "__pycache__",
  ".vite",
  "verification",
]);
const EXCLUDE_SUFFIX = [".tsbuildinfo", ".log", ".pyc"];

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function collect(relative) {
  const absolute = path.join(ROOT, relative);
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch {
    return [];
  }
  if (stat.isFile()) {
    const segments = relative.split(path.sep);
    if (segments.some((segment) => EXCLUDE_SEGMENTS.has(segment))) return [];
    if (EXCLUDE_SUFFIX.some((suffix) => relative.endsWith(suffix))) return [];
    return [relative];
  }
  if (!stat.isDirectory()) return [];
  const out = [];
  const entries = await fs.readdir(absolute, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (EXCLUDE_SEGMENTS.has(entry.name)) continue;
    out.push(...(await collect(path.join(relative, entry.name))));
  }
  return out;
}

async function buildManifest(label, note) {
  const files = [];
  for (const relative of INCLUDE_ROOT_FILES) files.push(...(await collect(relative)));
  for (const relative of INCLUDE_ROOTS) files.push(...(await collect(relative)));
  const unique = [...new Set(files)].sort();
  const entries = [];
  for (const relative of unique) {
    const buffer = await fs.readFile(path.join(ROOT, relative));
    entries.push({ path: relative.split(path.sep).join("/"), sha256: sha256(buffer), bytes: buffer.length });
  }
  const treeHash = sha256(entries.map((entry) => `${entry.path}:${entry.sha256}`).join("\n"));
  return {
    label,
    note: note ?? "",
    createdAt: new Date().toISOString(),
    fileCount: entries.length,
    totalBytes: entries.reduce((total, entry) => total + entry.bytes, 0),
    treeHash,
    files: entries,
  };
}

async function copyTree(manifest, targetDir) {
  for (const entry of manifest.files) {
    const destination = path.join(targetDir, "tree", entry.path);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join(ROOT, entry.path), destination);
  }
}

async function snapshot(label, note) {
  if (!label || !/^[A-Za-z0-9._-]+$/.test(label)) throw new Error("Label must match [A-Za-z0-9._-]+.");
  const manifest = await buildManifest(label, note);
  const targetDir = path.join(STORE, label);
  await fs.rm(targetDir, { recursive: true, force: true });
  await fs.mkdir(targetDir, { recursive: true });
  await copyTree(manifest, targetDir);
  await fs.writeFile(path.join(targetDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(
    `snapshot ${label}: ${manifest.fileCount} files, ${manifest.totalBytes} bytes, tree ${manifest.treeHash.slice(0, 16)}`,
  );
  console.log(`stored at ${targetDir}`);
}

async function loadManifest(label) {
  const file = path.join(STORE, label, "manifest.json");
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function verify(label) {
  const manifest = await loadManifest(label);
  let changed = 0;
  let missing = 0;
  for (const entry of manifest.files) {
    let buffer;
    try {
      buffer = await fs.readFile(path.join(ROOT, entry.path));
    } catch {
      missing += 1;
      console.log(`missing  ${entry.path}`);
      continue;
    }
    if (sha256(buffer) !== entry.sha256) {
      changed += 1;
      console.log(`changed  ${entry.path}`);
    }
  }
  const current = await buildManifest(label, manifest.note);
  const added = current.files.filter((file) => !manifest.files.some((entry) => entry.path === file.path));
  console.log(`${label}: ${changed} changed, ${missing} missing, ${added.length} added since snapshot`);
  for (const file of added) console.log(`added    ${file.path}`);
  return { changed, missing, added };
}

async function restore(label, confirm) {
  const manifest = await loadManifest(label);
  const snapshotDir = path.join(STORE, label, "tree");
  const planned = [];
  for (const entry of manifest.files) {
    const source = path.join(snapshotDir, entry.path);
    const target = path.join(ROOT, entry.path);
    let currentHash = null;
    try {
      currentHash = sha256(await fs.readFile(target));
    } catch {
      currentHash = null;
    }
    if (currentHash !== entry.sha256)
      planned.push({ path: entry.path, action: currentHash ? "overwrite" : "create" });
  }
  for (const item of planned) console.log(`${item.action}  ${item.path}`);
  if (!planned.length) {
    console.log(`${label}: working tree already matches the snapshot.`);
    return;
  }
  if (!confirm) {
    console.log(`dry run: ${planned.length} files would change. Re-run with --confirm to restore.`);
    return;
  }
  for (const item of planned) {
    await fs.mkdir(path.dirname(path.join(ROOT, item.path)), { recursive: true });
    await fs.copyFile(path.join(snapshotDir, item.path), path.join(ROOT, item.path));
  }
  console.log(`restored ${planned.length} files from ${label}.`);
}

async function list() {
  let entries;
  try {
    entries = await fs.readdir(STORE, { withFileTypes: true });
  } catch {
    console.log("no snapshots yet.");
    return;
  }
  for (const entry of entries
    .filter((item) => item.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const manifest = await loadManifest(entry.name);
      console.log(
        `${manifest.label.padEnd(28)} ${manifest.createdAt}  ${String(manifest.fileCount).padStart(4)} files  ${manifest.treeHash.slice(0, 16)}  ${manifest.note}`,
      );
    } catch {
      console.log(`${entry.name.padEnd(28)} (no manifest)`);
    }
  }
}

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? (argv[index + 1] ?? "") : undefined;
};
const has = (name) => argv.includes(name);

try {
  if (has("--list")) await list();
  else if (has("--verify")) await verify(flag("--verify"));
  else if (has("--restore")) await restore(flag("--restore"), has("--confirm"));
  else {
    const label = flag("--label");
    if (!label) throw new Error("Provide --label <name>, or --list / --verify <name> / --restore <name>.");
    await snapshot(label, flag("--note"));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
