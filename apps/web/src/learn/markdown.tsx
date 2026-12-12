/**
 * A deliberately small Markdown renderer for lesson bodies and answers.
 *
 * Lesson text comes from a model, so it is never injected as HTML: headings,
 * paragraphs, lists, fenced code, blockquotes and the module's citation marker
 * `[relative/path.ts:12-30]` are parsed into React elements. A citation marker
 * becomes a real button that opens the exact source range in the evidence panel.
 */
import { createElement, useMemo, type ReactNode } from "react";

export type CitationRef = { path: string; startLine: number; endLine: number };

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "quote"; lines: string[] }
  | { kind: "code"; language: string; lines: string[] }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "rule" };

const HEADING = /^(#{1,6})\s+(.*)$/;
const FENCE = /^```\s*([\w+#.-]*)\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const LIST_ITEM = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;

/** Marker syntax shared by lessons and answers: [path/to/file.ts:12-30]. */
const INLINE_TOKEN = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^[\]\n]+):(\d+)-(\d+)\]/g;

export function parseMarkdown(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index] ?? "")) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1; // closing fence
      blocks.push({ kind: "code", language: fence[1] ?? "", lines: body });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: (heading[1] ?? "#").length, text: (heading[2] ?? "").trim() });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length) {
        const quote = QUOTE.exec(lines[index] ?? "");
        if (!quote) break;
        quoted.push(quote[1] ?? "");
        index += 1;
      }
      blocks.push({ kind: "quote", lines: quoted });
      continue;
    }

    const item = LIST_ITEM.exec(line);
    if (item) {
      const ordered = item[2] !== undefined;
      const items: string[] = [];
      while (index < lines.length) {
        const next = LIST_ITEM.exec(lines[index] ?? "");
        if (!next) break;
        if ((next[2] !== undefined) !== ordered) break;
        items.push(next[3] ?? "");
        index += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (!current.trim()) break;
      if (
        FENCE.test(current) ||
        HEADING.test(current) ||
        RULE.test(current) ||
        QUOTE.test(current) ||
        LIST_ITEM.test(current)
      ) {
        break;
      }
      paragraph.push(current.trim());
      index += 1;
    }
    if (paragraph.length === 0) {
      index += 1; // never stall on an unexpected line
      continue;
    }
    blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
  }
  return blocks;
}

function inlineNodes(
  text: string,
  onCitation: (ref: CitationRef) => void,
  keyPrefix: string,
  citationLabels?: Record<string, string>,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let tokenIndex = 0;
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const at = match.index ?? 0;
    if (at > cursor) nodes.push(text.slice(cursor, at));
    const [, code, bold, path, start, end] = match;
    if (code !== undefined) {
      nodes.push(<code key={`${keyPrefix}-code-${tokenIndex}`}>{code}</code>);
    } else if (bold !== undefined) {
      nodes.push(<strong key={`${keyPrefix}-bold-${tokenIndex}`}>{bold}</strong>);
    } else if (path !== undefined && start !== undefined && end !== undefined) {
      const ref: CitationRef = { path, startLine: Number(start), endLine: Number(end) };
      const label = citationLabels?.[`${ref.path}:${start}-${end}`];
      const tooltip = label
        ? `查看原文：${label}（${ref.path}:${start}-${end}）`
        : `查看原文：${ref.path}:${start}-${end}`;
      nodes.push(
        <button
          type="button"
          key={`${keyPrefix}-cite-${tokenIndex}`}
          className="gala-citation"
          title={tooltip}
          onClick={() => onCitation(ref)}
        >
          {`${path}:${start}-${end}`}
        </button>,
      );
    }
    cursor = at + match[0].length;
    tokenIndex += 1;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

function blockNode(
  block: Block,
  key: string,
  onCitation: (ref: CitationRef) => void,
  citationLabels?: Record<string, string>,
): ReactNode {
  switch (block.kind) {
    case "heading": {
      const tag = `h${Math.min(6, Math.max(1, block.level))}`;
      return createElement(
        tag,
        { key, className: "gala-md-heading" },
        inlineNodes(block.text, onCitation, key, citationLabels),
      );
    }
    case "paragraph":
      return <p key={key}>{inlineNodes(block.text, onCitation, key, citationLabels)}</p>;
    case "quote":
      return (
        <blockquote key={key} className="gala-md-quote">
          {block.lines.map((line, lineIndex) => (
            <p key={`${key}-p${lineIndex}`}>
              {inlineNodes(line, onCitation, `${key}-p${lineIndex}`, citationLabels)}
            </p>
          ))}
        </blockquote>
      );
    case "code":
      return (
        <pre key={key} className="gala-md-code" data-language={block.language || undefined}>
          <code>{block.lines.join("\n")}</code>
        </pre>
      );
    case "list":
      return block.ordered ? (
        <ol key={key} className="gala-md-list">
          {block.items.map((item, itemIndex) => (
            <li key={`${key}-i${itemIndex}`}>
              {inlineNodes(item, onCitation, `${key}-i${itemIndex}`, citationLabels)}
            </li>
          ))}
        </ol>
      ) : (
        <ul key={key} className="gala-md-list">
          {block.items.map((item, itemIndex) => (
            <li key={`${key}-i${itemIndex}`}>
              {inlineNodes(item, onCitation, `${key}-i${itemIndex}`, citationLabels)}
            </li>
          ))}
        </ul>
      );
    case "rule":
      return <hr key={key} className="gala-md-rule" />;
  }
}

export function Markdown({
  text,
  onCitation,
  citationLabels,
}: {
  text: string;
  onCitation: (ref: CitationRef) => void;
  /**
   * Optional human labels keyed by `path:start-end` (e.g. a mote resource title).
   * Used for the hover tooltip; the button text stays the precise citation.
   */
  citationLabels?: Record<string, string>;
}) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className="gala-markdown">
      {blocks.map((block, index) => blockNode(block, `b${index}`, onCitation, citationLabels))}
    </div>
  );
}
