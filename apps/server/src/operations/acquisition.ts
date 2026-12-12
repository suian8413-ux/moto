import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import type { LookupFunction, TcpSocketConnectOpts } from "node:net";
import { request, type RequestOptions } from "node:https";
import { createHash } from "node:crypto";
import ipaddr from "ipaddr.js";
import { load } from "cheerio";
import type { AccessStatus, Completeness, MaterialKind } from "@mote/contracts";

const GITHUB_API = "api.github.com";
// A page that only links elsewhere is not article text. Real prose stays well under
// this share even when it cites many sources; navigation shells and link farms do not.
const MAX_LINK_TEXT_SHARE = 0.55;

export function publicUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443"))
    throw new Error("Only public HTTPS URLs without credentials are supported.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    (!ipaddr.isValid(host) && !host.includes(".")) ||
    /(?:^|\.)(localhost|local|internal|test|invalid)$/.test(host)
  )
    throw new Error("Private hostname rejected.");
  if (ipaddr.isValid(host) && ipaddr.process(host).range() !== "unicast")
    throw new Error("Private address rejected.");
  for (const key of [...url.searchParams.keys()])
    if (/^(utm_.+|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  // Search providers append chunk markers (#1, #2) and pages carry same-page anchors;
  // neither is a different document. Only an explicit hash route (#!…) is meaningful.
  if (!url.hash.startsWith("#!")) url.hash = "";
  // github.com/<owner>/<repo>/ and github.com/<owner>/<repo> are the same repository.
  if (url.hostname === "github.com" && /^\/[^/]+\/[^/]+\/$/.test(url.pathname))
    url.pathname = url.pathname.slice(0, -1);
  return url.toString();
}

export class AccessError extends Error {
  constructor(
    public status: Exclude<AccessStatus, "ok">,
    message: string,
  ) {
    super(message);
  }
}

// Give Node only this vetted DNS answer, not a hostname it can resolve again.
// Reject a mixed answer too; never fail over to a private/reserved address.
export function pinPublicLookup(addresses: LookupAddress[]): LookupFunction {
  if (!addresses.length || addresses.some((a) => ipaddr.process(a.address).range() !== "unicast"))
    throw new AccessError("blocked", "The hostname resolves to a private or reserved address.");
  return (_hostname, options, done) => {
    if (options.all) done(null, addresses);
    else done(null, addresses[0]!.address, addresses[0]!.family);
  };
}

// GitHub answers an exhausted unauthenticated quota with 403, not 429. Treat the
// distinct rate-limit signal as a retryable access state instead of a blocked page.
export function isRateLimited(status: number, remaining: string | undefined) {
  return status === 403 && remaining === "0";
}

export function githubApiHeaders(url: string) {
  if (new URL(url).hostname !== GITHUB_API) return {};
  const token = process.env.GITHUB_TOKEN;
  return {
    accept: "application/vnd.github+json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

// Resolve and pin public addresses independently for each redirect hop.
export async function publicGet(
  value: string,
  signal: AbortSignal,
  redirects = 0,
): Promise<{ body: string; url: string; type: string }> {
  if (redirects > 4) throw new AccessError("blocked", "Too many redirects.");
  const url = new URL(publicUrl(value));
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true });
  const pinned = pinPublicLookup(addresses);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
  const response = await new Promise<{
    status: number;
    location: string | undefined;
    type: string;
    remaining: string | undefined;
    body: string;
  }>((resolve, reject) => {
    // HTTPS forwards these transport options to the Node socket.
    const options: RequestOptions &
      Pick<TcpSocketConnectOpts, "autoSelectFamily" | "autoSelectFamilyAttemptTimeout"> = {
      signal: timeout,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 300,
      headers: {
        "user-agent": "Mote/0.1 (public research reader)",
        accept: "text/html,text/plain,application/json;q=0.9",
        ...githubApiHeaders(url.toString()),
      },
      lookup: pinned,
    };
    const req = request(url, options, (res) => {
      // Math-heavy papers routinely exceed 2 MB of HTML; binary or JSON payloads stay tighter.
      const limit = /html|xml/.test(String(res.headers["content-type"] ?? "")) ? 6_000_000 : 2_000_000;
      const chunks: Buffer[] = [];
      let length = 0;
      res.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > limit) {
          res.destroy(
            new AccessError("unsupported", `Material exceeds the ${limit / 1_000_000} MB acquisition limit.`),
          );
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          location: res.headers.location,
          type: String(res.headers["content-type"] ?? ""),
          remaining: res.headers["x-ratelimit-remaining"] as string | undefined,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
  if (response.status >= 300 && response.status < 400 && response.location)
    return publicGet(new URL(response.location, url).toString(), signal, redirects + 1);
  if (response.status === 429)
    throw new AccessError("rate_limited", "Origin returned HTTP 429; retry in a later Run.");
  if (isRateLimited(response.status, response.remaining))
    throw new AccessError("rate_limited", "The public API quota is exhausted; retry in a later Run.");
  if (response.status === 401) throw new AccessError("login_required", "Origin requires authentication.");
  if (response.status === 403) throw new AccessError("blocked", "Origin returned HTTP 403.");
  if (response.status < 200 || response.status >= 300)
    throw new AccessError("failed", `Origin returned HTTP ${response.status}.`);
  if (!response.body.trim()) throw new AccessError("empty", "Origin returned an empty body.");
  return { body: response.body, url: url.toString(), type: response.type };
}

export type Material = {
  body: string;
  title?: string;
  materialKind: Extract<MaterialKind, "page_text" | "structured">;
  completeness: Extract<Completeness, "partial" | "unknown">;
  metadata: Record<string, unknown>;
};

// Feed claims must come from a declared feed type. GitHub repository navigation and
// same-page anchors are real links but not evidence of a source or of new material.
const feedTypes = /rss|atom|feed\+json|application\/json|application\/xml|text\/xml/i;
const githubNavigation =
  /(?:^|\/)(?:issues|pulls|actions|security|pulse|projects|discussions|network|graphs|contributors|stargazers|watchers|forks)(?:\/|$)/;

export function extractHtml(html: string, url: string): Material {
  const $ = load(html);
  const page = publicUrl(url);
  const title = $("title").first().text().trim();
  const relations: Array<{ url: string; label: string; relation: string }> = [];
  const main = $("article,main,[role=main]").first();
  (main.length
    ? main.find("a[href]").add($("link[rel=alternate][href]"))
    : $("a[href],link[rel=alternate][href]")
  ).each((_i, el) => {
    const href = $(el).attr("href");
    if (!href || relations.length >= 150) return;
    try {
      const target = publicUrl(new URL(href, url).toString());
      const parsed = new URL(target);
      if (target === page) return;
      if (parsed.hostname === "github.com" && page.startsWith("https://github.com/")) {
        const rest = parsed.pathname.replace(/^\/[^/]+\/[^/]+/, "");
        if (githubNavigation.test(rest)) return;
      }
      const isFeed = el.tagName === "link" && feedTypes.test(String($(el).attr("type") ?? ""));
      if (!relations.some((r) => r.url === target))
        relations.push({
          url: target,
          label: $(el).text().trim().slice(0, 200) || $(el).attr("title") || "",
          relation: isFeed ? "declared_feed_unverified" : "links_to",
        });
    } catch {
      /* not a public link */
    }
  });
  const root = main.length ? main : $("body");
  $("script,style,nav,footer,header,noscript,svg,form").remove();
  const linkText = root
    .find("a[href]")
    .toArray()
    .reduce((total, el) => total + $(el).text().trim().length, 0);
  // Preserve copyable code verbatim while normalizing surrounding HTML layout.
  const codeBlocks: string[] = [];
  const marker = createHash("sha256").update(html).digest("hex");
  $("pre").each((_i, el) => {
    const index = codeBlocks.push($(el).text()) - 1;
    $(el).replaceWith(`\nMOTE_CODE_${marker}_${index}\n`);
  });
  $("td,th").append(" ");
  $("p,div,section,li,h1,h2,h3,h4,tr,blockquote,br").each((_i, el) => {
    $(el).append("\n");
  });
  const body = (main.length ? main : $("body"))
    .text()
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim()
    .replace(
      new RegExp(`MOTE_CODE_${marker}_(\\d+)`, "g"),
      (_match, index: string) => codeBlocks[Number(index)]!,
    );
  const sentences = (body.match(/[。．.!?！？]/g) ?? []).length;
  const shell =
    // Navigation chrome, directory listings and copyright-only tails are not articles.
    (body.length < 400 && sentences < 2) ||
    (body.length < 900 &&
      /FilesExpand|Directory actions|版权声明|版权归|Sign in to continue|enable JavaScript/i.test(body)) ||
    (body.length < 3000 && linkText / Math.max(body.length, 1) > MAX_LINK_TEXT_SHARE);
  if (
    body.length < 120 ||
    /^(just a moment|access denied|enable javascript)/i.test(title) ||
    (body.length < 1500 &&
      /A required part of this site couldn.t load[\s\S]{0,180}browser|verify (?:that )?you are human|enable javascript and cookies to continue/i.test(
        body,
      )) ||
    shell
  )
    throw new AccessError("blocked", "No usable public article text was obtained.");
  return {
    title,
    body: body.slice(0, 28000),
    materialKind: "page_text",
    completeness: body.length > 28000 ? "partial" : "unknown",
    metadata: { finalUrl: url, relations, extraction: "cheerio main/article text; full coverage unverified" },
  };
}

type GithubTarget =
  | { kind: "root"; owner: string; repo: string }
  | { kind: "blob" | "tree"; owner: string; repo: string; rest: string[] };

export function githubTarget(value: string): GithubTarget | null {
  const url = new URL(value);
  if (url.hostname !== "github.com") return null;
  const segments = url.pathname.split("/").filter(Boolean);
  const [owner, repo, kind, ...rest] = segments;
  if (!owner || !repo) return null;
  if (!kind) return { kind: "root", owner, repo };
  if ((kind === "blob" || kind === "tree") && rest.length >= 2) return { kind, owner, repo, rest };
  return null;
}

// Branch names may contain slashes, so try the shortest ref first and then one
// longer split before reporting a genuine miss.
async function githubContents(owner: string, repo: string, rest: string[], signal: AbortSignal) {
  const attempts = Math.min(rest.length - 1, 2);
  for (let split = 1; split <= attempts; split++) {
    const ref = rest.slice(0, split).join("/");
    const path = rest.slice(split).map(encodeURIComponent).join("/");
    try {
      return await publicGet(
        `https://${GITHUB_API}/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
        signal,
      );
    } catch (error) {
      if (!(error instanceof AccessError) || error.status !== "failed" || split === attempts) throw error;
    }
  }
  throw new AccessError("failed", "GitHub has no such public file.");
}

async function githubMaterial(target: GithubTarget, url: string, signal: AbortSignal): Promise<Material> {
  if (target.kind === "root") {
    const result = await publicGet(
      `https://${GITHUB_API}/repos/${target.owner}/${target.repo}/readme`,
      signal,
    );
    const decoded: unknown = JSON.parse(result.body);
    if (
      !decoded ||
      typeof decoded !== "object" ||
      !("content" in decoded) ||
      typeof decoded.content !== "string"
    )
      throw new AccessError("unsupported", "GitHub returned no public README.");
    const body = Buffer.from(decoded.content, "base64").toString("utf8");
    return {
      body: body.slice(0, 28000),
      title: `${target.owner}/${target.repo}`,
      materialKind: "structured",
      completeness: body.length > 28000 ? "partial" : "unknown",
      metadata: {
        finalUrl: url,
        acquiredFrom: result.url,
        scope: "public README only; source code not inspected",
        relations: markdownRelations(
          body,
          "html_url" in decoded && typeof decoded.html_url === "string"
            ? publicUrl(decoded.html_url)
            : `https://github.com/${target.owner}/${target.repo}/blob/HEAD/README.md`,
        ),
      },
    };
  }
  const result = await githubContents(target.owner, target.repo, target.rest, signal);
  const decoded: unknown = JSON.parse(result.body);
  const scope = `${target.owner}/${target.repo}/${target.rest.join("/")}`;
  if (Array.isArray(decoded)) {
    // A directory listing is real structured material, not the files' contents.
    const entries = decoded
      .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
      .slice(0, 200);
    if (!entries.length) throw new AccessError("empty", "The public directory is empty or unreadable.");
    const body = entries
      .map(
        (entry) =>
          `${String(entry.type ?? "file")}\t${String(entry.name ?? "")}\t${String(entry.size ?? "")}`,
      )
      .join("\n");
    return {
      body,
      title: scope.replace(/^[^/]+\/[^/]+\//, ""),
      materialKind: "structured",
      completeness: "partial",
      metadata: {
        finalUrl: url,
        acquiredFrom: result.url,
        scope: "public directory listing; file contents not read",
        relations: entries.flatMap((entry) => {
          if (typeof entry.html_url !== "string") return [];
          try {
            return [
              {
                url: publicUrl(entry.html_url),
                label: String(entry.name ?? ""),
                relation: "links_to",
              },
            ];
          } catch {
            return [];
          }
        }),
      },
    };
  }
  if (
    !decoded ||
    typeof decoded !== "object" ||
    !("content" in decoded) ||
    typeof decoded.content !== "string"
  )
    throw new AccessError("unsupported", "GitHub returned no public file content.");
  if (!decoded.content.trim())
    throw new AccessError("unsupported", "The public file is too large for the GitHub contents API.");
  const body = Buffer.from(decoded.content, "base64").toString("utf8");
  const isMarkdown = /\.(?:md|markdown)$/i.test(target.rest.at(-1) ?? "");
  return {
    body: body.slice(0, 28000),
    title: scope,
    materialKind: "structured",
    completeness: body.length > 28000 ? "partial" : "unknown",
    metadata: {
      finalUrl: url,
      acquiredFrom: result.url,
      scope: "public file content; surrounding repository not inspected",
      relations: isMarkdown ? markdownRelations(body, publicUrl(url)) : [],
    },
  };
}

// Optional last resort for pages that block scriptless readers. The URL is validated
// and resolved exactly like a direct read before it is handed to the provider.
export async function deepSeekFetch(url: string, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const endpoint = process.env.DEEPSEEK_FETCH_API_URL;
  const key = process.env.DEEPSEEK_SEARCH_API_KEY;
  if (!endpoint || !key) throw new AccessError("unsupported", "No fetch fallback is configured.");
  const target = new URL(publicUrl(url));
  pinPublicLookup(await lookup(target.hostname.replace(/^\[|\]$/g, ""), { all: true }));
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ url: target.toString() }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
  });
  if (!response.ok) throw new AccessError("failed", `Fetch fallback returned HTTP ${response.status}.`);
  const parsed: unknown = await response.json().catch(() => null);
  const content =
    parsed && typeof parsed === "object" && typeof (parsed as { content?: unknown }).content === "string"
      ? (parsed as { content: string }).content.trim()
      : "";
  if (!content) throw new AccessError("empty", "The fetch fallback returned no content.");
  const title =
    parsed && typeof parsed === "object" && typeof (parsed as { title?: unknown }).title === "string"
      ? (parsed as { title: string }).title.trim()
      : undefined;
  return {
    body: content.slice(0, 28000),
    ...(title ? { title } : {}),
    materialKind: "page_text" as const,
    completeness: content.length > 28000 ? ("partial" as const) : ("unknown" as const),
    metadata: {
      finalUrl: target.toString(),
      acquiredFrom: "deepseek-fetch",
      relations: markdownRelations(content, target.toString()),
      extraction: "provider markdown; full coverage unverified",
    },
  } satisfies Material;
}

export async function readPublicMaterial(url: string, signal: AbortSignal): Promise<Material> {
  const target = new URL(publicUrl(url));
  const github = githubTarget(target.toString());
  if (github) return githubMaterial(github, target.toString(), signal);
  let direct: Material;
  try {
    direct = await readDirect(url, signal);
  } catch (error) {
    // Only a genuinely unusable page justifies a provider round trip; a 404 or an
    // exhausted quota must stay visible as a failure instead of being papered over.
    if (!(error instanceof AccessError) || !["blocked", "unsupported"].includes(error.status)) throw error;
    if (!process.env.DEEPSEEK_FETCH_API_URL || !process.env.DEEPSEEK_SEARCH_API_KEY) throw error;
    try {
      return await deepSeekFetch(url, signal);
    } catch {
      throw error;
    }
  }
  return direct;
}

async function readDirect(url: string, signal: AbortSignal): Promise<Material> {
  const result = await publicGet(url, signal);
  if (result.type.includes("html")) return extractHtml(result.body, result.url);
  if (/text\/plain|markdown|json/.test(result.type))
    return {
      body: result.body.slice(0, 28000),
      materialKind: result.type.includes("json") ? "structured" : "page_text",
      completeness: result.body.length > 28000 ? "partial" : "unknown",
      metadata: { finalUrl: result.url, relations: markdownRelations(result.body, result.url) },
    };
  throw new AccessError(
    "unsupported",
    "Only public HTML, text, Markdown and JSON are readable in this slice.",
  );
}

export function markdownRelations(body: string, base: string) {
  const found: Array<{ url: string; label: string; relation: string }> = [];
  for (const match of body.matchAll(/(?<!!)\[([^\]]{0,180})\]\(([^\s)]+)\)|https:\/\/[^\s<>\])]+/g)) {
    try {
      const url = publicUrl(new URL(match[2] ?? match[0], base).toString());
      if (!found.some((r) => r.url === url)) found.push({ url, label: match[1] ?? "", relation: "links_to" });
    } catch {
      /* ignore private/invalid URLs */
    }
    if (found.length >= 150) break;
  }
  return found;
}
export const fingerprint = (body: string, kind: string, completeness: string) =>
  createHash("sha256")
    .update(JSON.stringify([body, kind, completeness]))
    .digest("hex");
