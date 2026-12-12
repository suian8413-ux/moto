/**
 * Token normalisation shared by indexing and querying.
 *
 * Latin identifiers split on non-word characters; CJK text has no spaces, so CJK runs
 * additionally emit character bigrams. Both sides use the same function, otherwise a
 * query would never match what was indexed.
 */
const SPLIT = /[^\p{L}\p{N}+#_]+/u;
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

const MAX_TOKENS_PER_CHUNK = 400;
const MAX_TOKEN_LENGTH = 64;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (token: string) => {
    if (!token || token.length > MAX_TOKEN_LENGTH || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  for (const raw of text.toLowerCase().split(SPLIT)) {
    if (!raw) continue;
    add(raw);
    const cjkRuns = raw.match(CJK_RUN);
    if (!cjkRuns) continue;
    for (const run of cjkRuns) {
      if (run.length === 1) {
        add(run);
        continue;
      }
      for (let index = 0; index + 1 < run.length; index += 1) add(run.slice(index, index + 2));
    }
    if (out.length >= MAX_TOKENS_PER_CHUNK) break;
  }
  return out.slice(0, MAX_TOKENS_PER_CHUNK);
}

/** CamelCase and snake_case decomposition, used for symbol-name search. */
export function nameParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}
