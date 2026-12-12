import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  feedbackInputSchema,
  submitAssessmentSchema,
  readToolSchema,
  planInputSchema,
} from "@mote/contracts";
import {
  deepSeekFetch,
  extractHtml,
  fingerprint,
  githubApiHeaders,
  githubTarget,
  isRateLimited,
  markdownRelations,
  pinPublicLookup,
  publicUrl,
} from "./acquisition.js";

test("public material identity drops chunk markers and repo slash but keeps hash routes", () => {
  assert.equal(
    publicUrl("https://example.org/a?utm_source=x&lang=zh#method"),
    "https://example.org/a?lang=zh",
  );
  // DeepSeek Search appends chunk markers; those are not different documents.
  assert.equal(publicUrl("https://example.org/paper.pdf#6#9#6"), "https://example.org/paper.pdf");
  // An explicit hash route stays meaningful.
  assert.equal(publicUrl("https://example.org/app#!/route?x=1#y"), "https://example.org/app#!/route?x=1#y");
  // github.com/<owner>/<repo>/ and github.com/<owner>/<repo> are one repository.
  assert.equal(publicUrl("https://github.com/a/b/"), "https://github.com/a/b");
  assert.equal(publicUrl("https://github.com/a/b/tree/main/"), "https://github.com/a/b/tree/main/");
  assert.equal(publicUrl("https://[2606:4700:4700::1111]/a"), "https://[2606:4700:4700::1111]/a");
  for (const url of [
    "http://example.org",
    "https://u:p@example.org",
    "https://example.org:8080",
    "https://localhost",
    "https://127.0.0.1",
    "https://2130706433",
    "https://10.0.0.1",
    "https://169.254.169.254",
    "https://[::1]",
    "https://[::ffff:127.0.0.1]",
    "https://service.internal",
  ])
    assert.throws(() => publicUrl(url), url);
});
test("HTML acquisition keeps real paragraphs and article links without promoting coverage", () => {
  const p = "The project documents a reproducible workflow, fixed inputs and concrete failure cases.";
  const m = extractHtml(
    `<html><title>Actual article</title><nav><a href='/noise'>Menu</a></nav><main><p>${p}</p><p>${p}</p><a href='/source'>Source code</a><script>bad</script></main></html>`,
    "https://example.org/a",
  );
  assert.match(m.body, /cases\.\nThe project/);
  assert.ok(!m.body.includes("bad"));
  assert.equal(m.completeness, "unknown");
  assert.deepEqual(m.metadata.relations, [
    { url: "https://example.org/source", label: "Source code", relation: "links_to" },
  ]);
  assert.equal(extractHtml(`<main>${p.repeat(500)}</main>`, "https://example.org").completeness, "partial");
  assert.throws(() => extractHtml("<title>Just a moment</title>challenge", "https://example.org"));
  assert.throws(
    () =>
      extractHtml(
        "<main>A required part of this site couldn’t load. This may be due to a browser extension, network issues, or browser settings. Please check your connection, disable any ad blockers, or try using a different browser.</main>",
        "https://pypi.org/project/example/",
      ),
    /No usable public article/,
  );
});
test("Markdown relationships are actual links including relative paths and exclude private links", () => {
  const relations = markdownRelations(
    "[workflow](./workflows/example.json) [private](https://127.0.0.1) https://example.org/notes",
    "https://github.com/a/b/blob/HEAD/README.md",
  );
  assert.equal(relations.length, 2);
  assert.equal(relations[0]?.url, "https://github.com/a/b/blob/HEAD/workflows/example.json");
});
test("HTML evidence keeps copyable code indentation and separates table cells", () => {
  const code = "def example():\n    if True:\n        return 42\n\nprint(example())";
  const material = extractHtml(
    `<main><p>${"Real acquisition evidence and documented limitations. ".repeat(3)}</p><pre><code>${code}</code></pre><table><tr><th>passed</th><th>total</th></tr><tr><td>426</td><td>500</td></tr></table></main>`,
    "https://example.org/evidence",
  );
  assert.ok(material.body.includes(code), "code must remain directly copyable");
  assert.match(material.body, /passed total/);
  assert.match(material.body, /426 500/);
});
test("material fingerprints distinguish evidence versions and coverage", () => {
  assert.equal(fingerprint("a", "page_text", "unknown"), fingerprint("a", "page_text", "unknown"));
  assert.notEqual(fingerprint("a", "page_text", "unknown"), fingerprint("a", "page_text", "full"));
});
test("shared decision contract separates retention, publication and rejected material", () => {
  const input = {
    logicalKey: "decision-1",
    snapshotId: randomUUID(),
    verdict: "accept",
    retain: true,
    publish: false,
    kind: "article",
    title: "A",
    summary: "Concrete steps",
    whyUseful: "Relevant",
    evidence: "Actual quote",
    novelty: "New steps",
    limitations: "Not executed",
  };
  assert.ok(submitAssessmentSchema.safeParse(input).success);
  assert.ok(!submitAssessmentSchema.safeParse({ ...input, retain: false, publish: true }).success);
  assert.ok(!submitAssessmentSchema.safeParse({ ...input, verdict: "uncertain" }).success);
  assert.ok(!submitAssessmentSchema.safeParse({ ...input, evidence: "  " }).success);
  // "Accept but don't keep it" would create a judgement with no resource behind it.
  assert.ok(!submitAssessmentSchema.safeParse({ ...input, retain: false, publish: false }).success);
  assert.ok(
    submitAssessmentSchema.safeParse({ ...input, verdict: "uncertain", retain: false, publish: false })
      .success,
  );
  assert.ok(!readToolSchema.safeParse({ contentId: "invented" }).success);
  assert.ok(
    !planInputSchema.safeParse({ kind: "query", target: "search", reason: "why", evidenceRefs: [] }).success,
  );
});
test("explicit feedback preserves exact user text and requires its revision", () => {
  const input = {
    userActionId: randomUUID(),
    kind: "requirement",
    text: "  用户原话\n保留换行  ",
    expectedDecisionRevision: 1,
  };
  assert.equal(feedbackInputSchema.parse(input).text, input.text);
  assert.ok(!feedbackInputSchema.safeParse({ ...input, expectedDecisionRevision: undefined }).success);
  assert.ok(!feedbackInputSchema.safeParse({ ...input, text: "  " }).success);
});

test("public reads hand Node the vetted dual-stack DNS set and reject mixed private answers", () => {
  const addresses = [
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "1.1.1.1", family: 4 },
  ];
  pinPublicLookup(addresses)("example.org", { all: true }, (error, returned) => {
    assert.ifError(error);
    assert.deepEqual(returned, addresses);
  });
  for (const address of ["127.0.0.1", "::ffff:127.0.0.1", "fc00::1"])
    assert.throws(() => pinPublicLookup([...addresses, { address, family: 6 }]), /private or reserved/);
  assert.throws(() => pinPublicLookup([]), /private or reserved/);
});

test("declared feeds need a feed type; same-page anchors and repository navigation are not sources", () => {
  const body = "A documented workflow with fixed inputs, real failures and reproducible commands. ".repeat(3);
  const page = extractHtml(
    `<html><title>Issue</title><main><p>${body}</p>
      <a href="#details">Jump</a>
      <a href="/a/b/issues">Issues</a>
      <a href="/a/b/pulls">Pulls</a>
      <a href="/a/b/blob/main/notes.md">Source notes</a>
      <link rel="alternate" type="text/markdown" href="/a/b/raw/main/notes.md">
      <link rel="alternate" type="application/rss+xml" href="https://a.example/feed.xml">
      <link rel="alternate" type="application/atom+xml" href="https://a.example/atom.xml">
    </main></html>`,
    "https://github.com/a/b/issues/1",
  );
  const relations = page.metadata.relations as Array<{ url: string; relation: string }>;
  assert.ok(!relations.some((r) => r.url === "https://github.com/a/b/issues/1"), "same page dropped");
  assert.ok(!relations.some((r) => r.url === "https://github.com/a/b/issues"), "nav link dropped");
  assert.ok(!relations.some((r) => r.url === "https://github.com/a/b/pulls"), "nav link dropped");
  assert.ok(
    relations.some((r) => r.url === "https://github.com/a/b/blob/main/notes.md" && r.relation === "links_to"),
  );
  assert.equal(
    relations.find((r) => r.url === "https://github.com/a/b/raw/main/notes.md")?.relation,
    "links_to",
  );
  for (const feed of ["https://a.example/feed.xml", "https://a.example/atom.xml"])
    assert.equal(relations.find((r) => r.url === feed)?.relation, "declared_feed_unverified");
});

test("navigation shells, directory chrome and link farms are blocked instead of saved as text", () => {
  const real =
    "The project documents a reproducible workflow with fixed inputs, recorded failures and copyable commands. ".repeat(
      3,
    );
  assert.ok(extractHtml(`<main><p>${real}</p></main>`, "https://example.org/a").body.length > 300);
  // 143-character nav shell observed on bytez.com in the local database.
  assert.throws(
    () =>
      extractHtml(
        "<main>Search Feed Models Agent Devs Plan docs SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering | Read Paper on Bytez</main>",
        "https://bytez.com/paper",
      ),
    /No usable public article/,
  );
  // GitHub directory UI shell observed on a /tree/ page.
  assert.throws(
    () =>
      extractHtml(
        "<main>FilesExpand file treemain/skills/Copy pathDirectory actionsMore optionsMore optionsDirectory actionsMore optionsMore optionsLatest commit HistoryHistoryHistorymain/skills/Copy pathTopFolders and filesNameNameLast commit</main>",
        "https://github.com/a/b/tree/main/skills",
      ),
    /No usable public article/,
  );
  // Title plus copyright footer without article body.
  assert.throws(
    () =>
      extractHtml(
        "<main>开发者社区 文章 正文 ComfyUI 角色漂移方案 2026-11-27 版权 版权声明：本文内容由阿里云实名注册用户自发贡献，版权归原作者所有。</main>",
        "https://developer.aliyun.com/article/1790482",
      ),
    /No usable public article/,
  );
  // A README whose text is almost entirely links.
  const farm = Array.from(
    { length: 12 },
    (_, i) => `<a href="https://x.example/${i}">follow me ${i}</a>`,
  ).join(" ");
  assert.throws(
    () => extractHtml(`<main>${farm}</main>`, "https://github.com/a/b"),
    /No usable public article/,
  );
});

test("GitHub paths map to the contents API, and rate limiting is a distinct state", () => {
  assert.deepEqual(githubTarget("https://github.com/a/b"), { kind: "root", owner: "a", repo: "b" });
  assert.deepEqual(githubTarget("https://github.com/a/b/blob/main/docs/x.md"), {
    kind: "blob",
    owner: "a",
    repo: "b",
    rest: ["main", "docs", "x.md"],
  });
  assert.deepEqual(githubTarget("https://github.com/a/b/tree/main/skills"), {
    kind: "tree",
    owner: "a",
    repo: "b",
    rest: ["main", "skills"],
  });
  // Issues and other repository pages keep the ordinary HTML path.
  assert.equal(githubTarget("https://github.com/a/b/issues/1"), null);
  assert.equal(githubTarget("https://example.org/a/b"), null);
  assert.equal(isRateLimited(403, "0"), true);
  assert.equal(isRateLimited(403, "12"), false);
  assert.equal(isRateLimited(429, undefined), false);
  const previous = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  assert.deepEqual(githubApiHeaders("https://api.github.com/repos/a/b"), {
    accept: "application/vnd.github+json",
  });
  process.env.GITHUB_TOKEN = "token-value";
  assert.equal(
    (githubApiHeaders("https://api.github.com/repos/a/b") as { authorization?: string }).authorization,
    "Bearer token-value",
  );
  assert.deepEqual(githubApiHeaders("https://example.org/a"), {});
  if (previous === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = previous;
});

test("the fetch fallback stays off unless configured and never accepts a private URL", async () => {
  const signal = new AbortController().signal;
  const saved = { url: process.env.DEEPSEEK_FETCH_API_URL, key: process.env.DEEPSEEK_SEARCH_API_KEY };
  delete process.env.DEEPSEEK_FETCH_API_URL;
  await assert.rejects(() => deepSeekFetch("https://example.org/a", signal), /No fetch fallback/);
  process.env.DEEPSEEK_FETCH_API_URL = "https://fetch.example/v1/tools/fetch";
  process.env.DEEPSEEK_SEARCH_API_KEY = "key";
  // Rejected by URL validation before any DNS lookup or provider call.
  await assert.rejects(() => deepSeekFetch("https://127.0.0.1/a", signal), /Private/);
  await assert.rejects(() => deepSeekFetch("http://example.org/a", signal), /Only public HTTPS/);
  if (saved.url === undefined) delete process.env.DEEPSEEK_FETCH_API_URL;
  else process.env.DEEPSEEK_FETCH_API_URL = saved.url;
  if (saved.key === undefined) delete process.env.DEEPSEEK_SEARCH_API_KEY;
  else process.env.DEEPSEEK_SEARCH_API_KEY = saved.key;
});
