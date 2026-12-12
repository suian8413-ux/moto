/**
 * Retrieval over the PostgreSQL token index (GIN on gala_chunks.tokens).
 *
 * PostgreSQL owns the inverted index; scoring stays here so a hit can explain itself
 * (which tokens matched, which field they came from). No embedding, no second store.
 * Every token is a bound parameter — no query text is ever concatenated into SQL.
 */
import { and, eq, sql } from "drizzle-orm";
import type { GalaSearchHit } from "@mote/contracts";
import { db } from "../../../db/client.js";
import { galaChunks, galaFiles } from "../../../db/schema.js";
import { rawRows } from "../raw.js";
import { tokenize } from "./tokens.js";

const K1 = 1.2;
const B = 0.75;
const FIELD_WEIGHT: Record<string, number> = { symbol: 1.5, doc_section: 1.25, file_head: 1 };
const CANDIDATE_LIMIT = 400;

type ChunkRow = {
  kind: string;
  start_line: number;
  end_line: number;
  text: string;
  tokens: string[];
  rel_path: string;
  sha256: string;
  symbol_name: string | null;
};

export const PHRASE_BOOST = 1.5;

/** Contiguous in-order phrase match => PHRASE_BOOST, otherwise 1. Exported for tests. */
export function phraseBoost(text: string, tokens: string[]): number {
  if (tokens.length < 2) return 1;
  return text.toLowerCase().includes(tokens.join(" ")) ? PHRASE_BOOST : 1;
}

/** Row text lookup for the phrase boost (hits carry only the excerpt). */
function rowTextOf(rows: ChunkRow[], hit: GalaSearchHit): string {
  const row = rows.find(
    (candidate) => candidate.rel_path === hit.path && Number(candidate.start_line) === hit.startLine,
  );
  return row?.text ?? "";
}

function excerptOf(text: string): string {
  return text.length > 700 ? `${text.slice(0, 699)}…` : text;
}

function anyOf(tokens: string[], expression: (token: string) => ReturnType<typeof sql>) {
  return sql.join(
    tokens.map((token) => expression(token)),
    sql` or `,
  );
}

/**
 * Two-phase search: the GIN index narrows to candidates sharing any token, then the
 * document frequency of each query token is read once and BM25 ranks the candidates.
 * `totalCandidates` lets an empty result honestly say "0 hits" instead of "not found".
 */
export async function searchChunks(
  projectId: string,
  query: string,
  limit = 8,
  totalChunks = 0,
): Promise<{ hits: GalaSearchHit[]; totalCandidates: number }> {
  const tokens = tokenize(query).slice(0, 24);
  if (!tokens.length) return { hits: [], totalCandidates: 0 };
  const normalizedQuery = query.trim().toLowerCase();
  const overlapExpression = sql.join(
    tokens.map((token) => sql`(case when ${token} = any(c.tokens) then 1 else 0 end)`),
    sql` + `,
  );

  const rows = await rawRows<ChunkRow>(sql`
    select c.kind, c.start_line, c.end_line, c.text, c.tokens, f.rel_path, f.sha256, s.name as symbol_name
    from gala_chunks c
    join gala_files f on f.id = c.file_id
    left join gala_symbols s on s.id = c.symbol_id
    where c.project_id = ${projectId}
      and (${anyOf(tokens, (token) => sql`${token} = any(c.tokens)`)})
    order by (${overlapExpression}) desc, c.start_line asc
    limit ${CANDIDATE_LIMIT}
  `);
  if (!rows.length) return { hits: [], totalCandidates: 0 };

  const documentFrequency = await rawRows<{ token: string; df: number }>(sql`
    select t as token, count(*)::int as df
    from gala_chunks c, unnest(c.tokens) t
    where c.project_id = ${projectId}
      and (${anyOf(tokens, (token) => sql`t = ${token}`)})
    group by t
  `);
  const dfByToken = new Map(documentFrequency.map((row) => [row.token, Number(row.df)]));
  const total = Math.max(totalChunks, rows.length);
  const averageRow = await db
    .select({ value: sql<number>`coalesce(avg(cardinality(${galaChunks.tokens})), 0)::float8` })
    .from(galaChunks)
    .where(eq(galaChunks.projectId, projectId));
  const averageLength = Number(averageRow[0]?.value ?? 0) || 100;

  const scored = rows.map((row) => {
    const rowTokens = row.tokens ?? [];
    const counts = new Map<string, number>();
    for (const token of rowTokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    let score = 0;
    const matched: string[] = [];
    for (const token of tokens) {
      const tf = counts.get(token) ?? 0;
      if (!tf) continue;
      matched.push(token);
      const df = dfByToken.get(token) ?? 1;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      const lengthNorm = rowTokens.length / averageLength;
      const saturation = (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * lengthNorm));
      score += idf * saturation * (FIELD_WEIGHT[row.kind] ?? 1);
    }
    // A symbol declaration must outrank its callers. Without this, a short function
    // that merely calls `guarded` beats the chunk that defines `guarded`.
    const symbolName = (row.symbol_name ?? "").toLowerCase();
    if (symbolName) {
      const needle = normalizedQuery;
      if (needle && symbolName === needle) score *= 3;
      else if (needle && (symbolName.endsWith(`.${needle}`) || symbolName.includes(needle))) score *= 1.8;
    }
    return {
      kind: row.kind as GalaSearchHit["kind"],
      path: row.rel_path,
      startLine: Number(row.start_line),
      endLine: Number(row.end_line),
      score: Number(score.toFixed(4)),
      matched,
      excerpt: excerptOf(row.text),
      sha256: row.sha256,
    } satisfies GalaSearchHit;
  });

  // Phrase proximity: a multi-token query answered by tokens scattered across the
  // chunk (a table of contents, a bibliography) is usually NOT the passage the
  // learner needs. When the tokens appear in order as a contiguous phrase, boost.
  for (const hit of scored) {
    hit.score = Number((hit.score * phraseBoost(rowTextOf(rows, hit), tokens)).toFixed(4));
  }

  scored.sort(
    (left, right) =>
      right.score - left.score || left.path.localeCompare(right.path) || left.startLine - right.startLine,
  );
  return { hits: scored.slice(0, limit), totalCandidates: rows.length };
}

export type SymbolHit = GalaSearchHit & { symbolName: string; symbolKind: string };

/** Symbol search by literal name fragment; exact matches sort first. */
export async function searchSymbols(projectId: string, name: string, limit = 8): Promise<SymbolHit[]> {
  const needle = name.trim().toLowerCase();
  if (!needle) return [];
  const symbolRows = await rawRows<{
    name: string;
    kind: string;
    start_line: number;
    end_line: number;
    signature: string;
    doc_summary: string | null;
    rel_path: string;
    sha256: string;
    text: string | null;
  }>(sql`
    select s.name, s.kind, s.start_line, s.end_line, s.signature, s.doc_summary,
           f.rel_path, f.sha256,
           (select c.text from gala_chunks c where c.symbol_id = s.id limit 1) as text
    from gala_symbols s
    join gala_files f on f.id = s.file_id
    where s.project_id = ${projectId} and lower(s.name) like ${`%${needle}%`}
    order by (lower(s.name) = ${needle}) desc, length(s.name) asc, s.start_line asc
    limit ${limit}
  `);
  return symbolRows.map((row) => ({
    kind: "symbol" as const,
    path: row.rel_path,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    score: 1,
    matched: [needle],
    excerpt: excerptOf(row.text ?? `${row.signature}\n${row.doc_summary ?? ""}`.trim()),
    sha256: row.sha256,
    symbolName: row.name,
    symbolKind: row.kind,
  }));
}

/** File lookup by path, used by the `get_file_slice` tool. */
export async function findFile(
  projectId: string,
  relPath: string,
): Promise<{ relPath: string; sha256: string; lines: number } | null> {
  const [row] = await db
    .select({ relPath: galaFiles.relPath, sha256: galaFiles.sha256, lines: galaFiles.lines })
    .from(galaFiles)
    .where(and(eq(galaFiles.projectId, projectId), eq(galaFiles.relPath, relPath)))
    .limit(1);
  return row ?? null;
}

export async function chunkCount(projectId: string): Promise<number> {
  const [row] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(galaChunks)
    .where(eq(galaChunks.projectId, projectId));
  return Number(row?.value ?? 0);
}
