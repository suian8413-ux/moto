/**
 * Import pipeline: read-only scan → parse → analyse → index → outline → persist.
 *
 * Two corpus sources share one pipeline:
 * - `directory`: a local folder scanned from disk (independent import path).
 * - `mote_workspace`: a read-only projection of one Mote workspace's library
 *   snapshots, synthesized into a virtual document corpus (mote-source.ts).
 *
 * The imported material is only ever read. Everything derived is written to the
 * gala_* tables in Mote's own database, keyed by the canonical root identity, so
 * re-importing the same source is an idempotent rebuild rather than a duplicate.
 */
import path from "node:path";
import type { GalaEvidenceRef, GalaProject, GalaProjectStats, GalaUnitKind } from "@mote/contracts";
import { db } from "../../db/client.js";
import {
  galaChunks,
  galaDocs,
  galaFiles,
  galaImports,
  galaProjects,
  galaSymbols,
  galaTexts,
  galaUnits,
} from "../../db/schema.js";
import { eq, sql } from "drizzle-orm";
import { scanProject, type ScanResult, type ScannedFile } from "./ingest/scanner.js";
import { parseFile, parsePdfFile, type ParsedFile } from "./parse/registry.js";
import { detectModules } from "./analyze/modules.js";
import { detectEntrypoints } from "./analyze/entrypoints.js";
import { buildImportGraph } from "./analyze/import-graph.js";
import { buildProfile } from "./analyze/profile.js";
import { buildOutline, type OutlineUnitDraft } from "./analyze/outline.js";
import { buildChunks, type ChunkDraft } from "./knowledge/chunker.js";
import { GALA_SCHEMA_VERSION, logAction, toProject } from "./store.js";
import { importFailed } from "./errors.js";
import { moteMaterialsToFiles, moteWorkspaceRoot } from "./mote-source.js";
import { readWorkspaceMaterials, WorkspaceHasNoMaterialsError } from "../library.js";

const INSERT_BATCH = 400;

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

export type ImportReport = {
  project: GalaProject;
  durationMs: number;
  ignored: Record<string, number>;
  truncated: boolean;
};

/** One import invocation's material, whatever physical form it takes. */
type FileSetInput = {
  rootPath: string;
  name?: string;
  files: ScannedFile[];
  ignored: Record<string, number>;
  truncated: boolean;
  sourceKind: GalaProject["sourceKind"];
  /** Honest accounting for mote_workspace corpora; absent for directory imports. */
  mote?: { resources: number; indexed: number; skipped: number; workspaceId: string };
};

/** Independent import: scan a real directory from disk and index it. */
export async function importProject(input: { rootPath: string; name?: string }): Promise<ImportReport> {
  const scan: ScanResult = await scanProject(input.rootPath);
  return importFileSet({
    rootPath: scan.rootPath,
    ...(input.name === undefined ? {} : { name: input.name }),
    files: scan.files,
    ignored: scan.ignored,
    truncated: scan.truncated,
    sourceKind: "directory",
  });
}

/**
 * Learning corpus from one Mote workspace's library (read-only). One learning
 * project per workspace; re-importing is an idempotent rebuild. The workspace's
 * own assessment/bookmark state stays a Mote concern and is never consumed here.
 */
export async function importMoteWorkspace(input: {
  workspaceId: string;
  name?: string;
}): Promise<ImportReport> {
  const materials = await readWorkspaceMaterials(input.workspaceId);
  const { files, skipped } = moteMaterialsToFiles(materials);
  if (files.length === 0) {
    throw new WorkspaceHasNoMaterialsError(
      `Workspace ${input.workspaceId} has no readable library material to teach from yet.`,
    );
  }
  return importFileSet({
    rootPath: moteWorkspaceRoot(input.workspaceId),
    ...(input.name === undefined ? {} : { name: input.name }),
    files,
    ignored: {},
    truncated: false,
    sourceKind: "mote_workspace",
    mote: {
      resources: materials.length,
      indexed: files.length,
      skipped: skipped.length,
      workspaceId: input.workspaceId,
    },
  });
}

async function importFileSet(input: FileSetInput): Promise<ImportReport> {
  const startedAt = Date.now();
  const actionId = await logAction({
    projectId: null,
    operation: "galagame.import",
    status: "running",
    inputSummary: { rootPath: input.rootPath, sourceKind: input.sourceKind },
  });
  let projectId: string | null = null;
  try {
    const files = input.files;
    const projectName =
      input.name?.trim() ||
      (input.sourceKind === "mote_workspace"
        ? "Mote 学习语料"
        : path.basename(input.rootPath) || "learning project");

    const parsed = new Map<string, ParsedFile>();
    for (const file of files) parsed.set(file.relPath, parseFile(file));
    // PDFs are container documents too, but their extraction is async (pdfjs); the
    // sync pass above leaves them with an honest "skipped" marker which this pass
    // replaces with the real extraction — including the analysis level and error the
    // scanner had to guess before an extractor could run.
    for (const file of files) {
      if (file.documentBytes && file.language === "pdf") {
        const pdfParsed = await parsePdfFile(file);
        parsed.set(file.relPath, pdfParsed);
        file.analysisLevel = pdfParsed.document ? "extracted" : "file";
        file.parseError = pdfParsed.parseError;
      }
    }

    // Container documents (DOCX/EPUB/PDF) only become readable after extraction. From
    // here on the extracted text is the file's content: outline, chunker and evidence all
    // use its line numbers, while the stored sha256 still covers the original bytes.
    for (const file of files) {
      const fileParsed = parsed.get(file.relPath);
      const document = fileParsed?.document;
      if (!document) continue;
      file.text = document.text;
      file.lines = document.lineCount;
      file.documentBytes = null;
    }

    const knownPaths = new Set(files.map((file) => file.relPath));
    const { modules, packageFacts } = detectModules(files, parsed);
    const entrypoints = detectEntrypoints(modules, packageFacts, knownPaths);
    const edges = buildImportGraph(parsed.values(), knownPaths, modules);
    const profile = buildProfile({ files, modules, entrypoints, edges, packageFacts });
    const drafts = buildOutline({
      projectName,
      files,
      parsed,
      modules,
      entrypoints,
      packageFacts,
    });
    const chunks = buildChunks(files, parsed);

    const byRole: Record<string, number> = {};
    const byLanguage: Record<string, number> = {};
    let symbolCount = 0;
    let docSectionCount = 0;
    for (const file of files) {
      byRole[file.role] = (byRole[file.role] ?? 0) + 1;
      byLanguage[file.language] = (byLanguage[file.language] ?? 0) + 1;
      const fileParsed = parsed.get(file.relPath);
      if (fileParsed) {
        symbolCount += fileParsed.symbols.length;
        docSectionCount += fileParsed.sections.length;
      }
    }
    const ignoredTotal = Object.values(input.ignored).reduce((total, count) => total + count, 0);

    projectId = await db.transaction(async (tx) => {
      // Serialise rebuilds of the same source. Two concurrent imports used to race on
      // the (project_id, rel_path) and (project_id, order) unique indexes; the second
      // transaction now waits for the first instead of failing halfway through.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.rootPath}))`);
      // Upsert on the canonical root: one learning project per source identity.
      const [project] = await tx
        .insert(galaProjects)
        .values({
          name: projectName,
          rootPath: input.rootPath,
          sourceKind: input.sourceKind,
          status: "importing",
          schemaVersion: GALA_SCHEMA_VERSION,
          stats: {},
          profile: null,
          error: null,
        })
        .onConflictDoUpdate({
          target: galaProjects.rootPath,
          set: {
            name: projectName,
            sourceKind: input.sourceKind,
            status: "importing",
            schemaVersion: GALA_SCHEMA_VERSION,
            error: null,
            updatedAt: new Date(),
          },
        })
        .returning({ id: galaProjects.id });
      if (!project) throw importFailed("Could not create the learning project row.");
      const id = project.id;

      // Rebuild semantics: every derived artifact for this project is replaced atomically.
      // Conversations are user data, not derived data — they are kept. `unit_id` is
      // ON DELETE SET NULL, so an old conversation survives a rebuild with its history
      // intact instead of being silently deleted.
      await tx.delete(galaFiles).where(eq(galaFiles.projectId, id));
      await tx.delete(galaUnits).where(eq(galaUnits.projectId, id));

      const fileIdByPath = new Map<string, string>();
      for (const batch of chunkArray(files, INSERT_BATCH)) {
        const rows = await tx
          .insert(galaFiles)
          .values(
            batch.map((file) => ({
              projectId: id,
              relPath: file.relPath,
              role: file.role,
              language: file.language,
              bytes: file.bytes,
              lines: file.lines,
              sha256: file.sha256,
              mtimeMs: file.mtimeMs,
              analysisLevel: file.analysisLevel,
              parseError: parsed.get(file.relPath)?.parseError ?? null,
            })),
          )
          .returning({ id: galaFiles.id, relPath: galaFiles.relPath });
        for (const row of rows) fileIdByPath.set(row.relPath, row.id);
      }

      const symbolIdByKey = new Map<string, string>();
      const symbolRows = [...parsed.values()].flatMap((file) =>
        file.symbols.map((symbol) => ({ file, symbol })),
      );
      for (const batch of chunkArray(symbolRows, INSERT_BATCH)) {
        const rows = await tx
          .insert(galaSymbols)
          .values(
            batch.map(({ file, symbol }) => ({
              projectId: id,
              fileId: fileIdByPath.get(file.relPath)!,
              kind: symbol.kind,
              name: symbol.name,
              exported: symbol.exported,
              startLine: symbol.startLine,
              endLine: symbol.endLine,
              signature: symbol.signature,
              docSummary: symbol.docSummary,
              parent: symbol.parent,
            })),
          )
          .returning({
            id: galaSymbols.id,
            name: galaSymbols.name,
            startLine: galaSymbols.startLine,
            fileId: galaSymbols.fileId,
          });
        const pathById = new Map([...fileIdByPath].map(([relPath, fileId]) => [fileId, relPath]));
        for (const row of rows)
          symbolIdByKey.set(`${pathById.get(row.fileId) ?? ""}|${row.name}|${row.startLine}`, row.id);
      }

      const docRows = [...parsed.values()].flatMap((file) =>
        file.sections.map((section) => ({ file, section })),
      );
      for (const batch of chunkArray(docRows, INSERT_BATCH)) {
        await tx.insert(galaDocs).values(
          batch.map(({ file, section }) => ({
            projectId: id,
            fileId: fileIdByPath.get(file.relPath)!,
            level: section.level,
            title: section.title,
            startLine: section.startLine,
            endLine: section.endLine,
          })),
        );
      }

      // Extracted text is stored once per container document. It is the coordinate system
      // every citation for that file points at; the raw bytes are still on disk and their
      // hash is checked on every evidence read.
      const textRows = [...parsed.values()].filter((file) => file.document !== null);
      for (const batch of chunkArray(textRows, 40)) {
        await tx.insert(galaTexts).values(
          batch.map((file) => ({
            fileId: fileIdByPath.get(file.relPath)!,
            projectId: id,
            extractor: file.document!.extractor,
            text: file.document!.text,
            lineCount: file.document!.lineCount,
            pages: file.document!.pages,
          })),
        );
      }

      // A virtual corpus (Mote workspace) has no disk root: every indexed text file
      // needs its gala_texts row or citations would have nothing honest to verify
      // against. The synthesized text IS the coordinate system for these files.
      if (input.sourceKind === "mote_workspace") {
        const virtualRows = files.filter((file) => file.text !== null);
        for (const batch of chunkArray(virtualRows, 40)) {
          await tx.insert(galaTexts).values(
            batch.map((file) => ({
              fileId: fileIdByPath.get(file.relPath)!,
              projectId: id,
              extractor: "mote-snapshot",
              text: file.text!,
              lineCount: file.lines,
              pages: [],
            })),
          );
        }
      }

      for (const batch of chunkArray(edges, INSERT_BATCH)) {
        await tx.insert(galaImports).values(
          batch.map((edge) => ({
            projectId: id,
            fromFileId: fileIdByPath.get(edge.fromRelPath)!,
            specifier: edge.specifier,
            toFileId: edge.toRelPath ? (fileIdByPath.get(edge.toRelPath) ?? null) : null,
            external: edge.external,
            resolved: edge.resolved,
            confidence: edge.confidence,
          })),
        );
      }

      for (const batch of chunkArray(chunks, INSERT_BATCH)) {
        await tx.insert(galaChunks).values(
          batch.map((chunk: ChunkDraft) => ({
            projectId: id,
            kind: chunk.kind,
            fileId: fileIdByPath.get(chunk.relPath)!,
            symbolId:
              chunk.kind === "symbol" && chunk.symbolName
                ? (symbolIdByKey.get(`${chunk.relPath}|${chunk.symbolName}|${chunk.startLine}`) ?? null)
                : null,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            text: chunk.text,
            tokens: chunk.tokens,
          })),
        );
      }

      const unitIds = new Map<string, string>();
      const ordered = drafts.map((draft, index) => ({ draft, order: index }));
      for (const { draft, order } of ordered) {
        const [row] = await tx
          .insert(galaUnits)
          .values({
            projectId: id,
            order,
            kind: draft.kind,
            title: draft.title,
            summary: draft.summary,
            learningGoals: draft.learningGoals,
            evidenceRefs: draft.evidenceRefs as unknown[],
            dependsOn: [],
            source: "deterministic",
          })
          .returning({ id: galaUnits.id });
        if (row) unitIds.set(draft.key, row.id);
      }
      // Second pass: dependency temp keys become real unit ids.
      for (const { draft } of ordered) {
        const unitId = unitIds.get(draft.key);
        if (!unitId) continue;
        const dependsOn = draft.dependsOn
          .map((key) => unitIds.get(key))
          .filter((value): value is string => !!value);
        await tx.update(galaUnits).set({ dependsOn }).where(eq(galaUnits.id, unitId));
      }

      const stats: GalaProjectStats = {
        files: files.length,
        ignored: ignoredTotal,
        byRole,
        byLanguage,
        symbols: symbolCount,
        docSections: docSectionCount,
        imports: edges.length,
        chunks: chunks.length,
        units: drafts.length,
        indexDurationMs: Date.now() - startedAt,
        ...(input.mote ? { mote: input.mote } : {}),
      };
      await tx
        .update(galaProjects)
        .set({
          status: "ready",
          stats: stats as unknown as Record<string, unknown>,
          profile: profile as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(eq(galaProjects.id, id));
      return id;
    });

    const [row] = await db.select().from(galaProjects).where(eq(galaProjects.id, projectId)).limit(1);
    if (!row) throw importFailed("The learning project vanished after the import transaction.");
    const durationMs = Date.now() - startedAt;
    await logAction({
      projectId,
      operation: "galagame.import",
      status: "succeeded",
      actionId,
      resultSummary: { durationMs, stats: row.stats, sourceKind: input.sourceKind },
    });
    return {
      project: toProject(row),
      durationMs,
      ignored: input.ignored,
      truncated: input.truncated,
    };
  } catch (error) {
    const message = (error as Error).message;
    if (projectId) await importFailedProject(projectId, message);
    await logAction({
      projectId,
      operation: "galagame.import",
      status: "failed",
      actionId,
      error: message,
    }).catch(() => undefined);
    throw error;
  }
}

async function importFailedProject(projectId: string, message: string): Promise<void> {
  await db
    .update(galaProjects)
    .set({ status: "failed", error: message, updatedAt: new Date() })
    .where(eq(galaProjects.id, projectId))
    .catch(() => undefined);
}

/** Evidence refs of a draft, exported for tests that assert outline provenance. */
export type { OutlineUnitDraft };
export type { GalaUnitKind, GalaEvidenceRef };
