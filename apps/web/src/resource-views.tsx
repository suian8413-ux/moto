import { useState, type ReactNode } from "react";
import type { z } from "zod";
import type { ResourceCard, resourceDetailSchema, workspaceActivitySchema } from "@mote/contracts";

type Detail = z.infer<typeof resourceDetailSchema>;
type Action = z.infer<typeof workspaceActivitySchema>["runs"][number]["actions"][number];
const coverage = { full: "全文", partial: "部分正文", snippet: "仅摘要", unknown: "覆盖范围未核实" };
const kinds: Record<string, string> = {
  page_text: "网页正文",
  structured: "结构化内容",
  search_result: "搜索摘要",
};
const names: Record<string, string> = {
  "explorer.search": "搜索公开资料",
  "explorer.fetch": "阅读实际材料",
  "explorer.explore": "沿真实链接探索",
  "explorer.plan": "调整探索方向",
  "explorer.assess": "提交资料判断",
  "explorer.finish": "结束本轮探索",
  "explorer.lookup_history": "检索主题历史",
};
// Access states are different facts, not one "failed" bucket.
const access: Record<string, string> = {
  rate_limited: "请求被限流，稍后重试",
  login_required: "该站点需要登录",
  blocked: "该页面无法公开读取",
  unsupported: "该格式暂不支持读取",
  empty: "页面没有可用正文",
  failed: "获取失败，可以重试",
};
const date = (v: string) =>
  new Date(v).toLocaleString("zh-CN", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

type Segment = { kind: "text" | "code"; text: string; info?: string };
// Fenced blocks are split with plain string scanning: no HTML injection, no parser dependency.
export function segments(body: string): Segment[] {
  const parts: Segment[] = [];
  let text: string[] = [];
  let code: string[] | null = null;
  let info = "";
  for (const line of body.split("\n")) {
    const fence = line.match(/^\s*```(\S*)\s*$/);
    if (fence) {
      if (code) {
        parts.push({ kind: "code", text: code.join("\n"), info });
        code = null;
      } else {
        if (text.join("").trim()) parts.push({ kind: "text", text: text.join("\n") });
        text = [];
        code = [];
        info = fence[1] ?? "";
      }
      continue;
    }
    if (code) code.push(line);
    else text.push(line);
  }
  if (code) parts.push({ kind: "code", text: code.join("\n"), info });
  if (text.join("").trim()) parts.push({ kind: "text", text: text.join("\n") });
  return parts;
}

function CodeBlock({ code, info }: { code: string; info?: string }) {
  const [copied, setCopied] = useState("");
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{info || "code"}</span>
        <button
          type="button"
          onClick={() =>
            void navigator.clipboard
              .writeText(code)
              .then(() => setCopied("已复制"))
              .catch(() => setCopied("复制失败"))
          }
        >
          {copied || "复制"}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function MaterialBody({ body }: { body: string }) {
  return (
    <div className="material-body">
      {segments(body).map((segment, index) =>
        segment.kind === "code" ? (
          <CodeBlock key={index} code={segment.text} info={segment.info} />
        ) : (
          <pre key={index} className="material-text">
            {segment.text}
          </pre>
        ),
      )}
    </div>
  );
}

export function MaterialView({
  detail,
  error,
  onRetry,
  buttons,
  onBack,
}: {
  detail: Detail | null;
  error: string;
  onRetry: () => void;
  buttons: (card: ResourceCard) => ReactNode;
  onBack: () => void;
}) {
  return (
    <section className="reading">
      <button
        className="text-button"
        onClick={() => {
          onBack();
        }}
      >
        ← 返回资料流
      </button>
      {detail ? (
        <>
          <div className="resource-meta">
            <span>{coverage[detail.card.material.completeness]}</span>
            <span>获取于 {date(detail.retrievedAt)}</span>
          </div>
          <h1>{detail.card.title}</h1>
          {!detail.card.current && (
            <p className="notice">
              这是历史判断，目前未获确认，不作为当前推荐。
              <button onClick={onRetry}>读取最新判断</button>
            </p>
          )}
          {error && (
            <p role="alert">
              暂时无法核实资料的最新状态，当前保留已打开的材料。
              <button onClick={onRetry}>重新读取</button>
            </p>
          )}
          <a className="original-link" href={detail.card.sourceUrl} target="_blank" rel="noreferrer">
            打开原文 ↗
          </a>
          {buttons(detail.card)}
          <section className="judgment">
            <span className="eyebrow">Mote 的判断</span>
            <p>{detail.card.summary}</p>
            <p>{detail.card.whyUseful}</p>
            {detail.novelty && (
              <p>
                <b>带来的增量：</b>
                {detail.novelty}
              </p>
            )}
            {detail.limitations && (
              <p className="notice">
                <b>边界：</b>
                {detail.limitations}
              </p>
            )}
          </section>
          <h2>实际引用的证据</h2>
          <blockquote>{detail.evidence}</blockquote>
          <h2>已取得的材料</h2>
          <p className="quiet-text">
            保留原始文字以便核实和复制；{kinds[detail.card.material.kind] ?? detail.card.material.kind} ·{" "}
            {coverage[detail.card.material.completeness]}。
          </p>
          <MaterialBody body={detail.body} />
          <small className="quiet-text">
            Snapshot {detail.snapshotId} · 判断修订 {detail.assessmentRevision.intent}/
            {detail.assessmentRevision.decision}
          </small>
        </>
      ) : error ? (
        <div role="alert">
          <p>未能读取这份资料：{error}</p>
          <button onClick={onRetry}>重新读取</button>
        </div>
      ) : (
        <p>正在读取已保存的材料…</p>
      )}
    </section>
  );
}
export function ResourceView({
  card,
  buttons,
  onOpen,
  href,
}: {
  card: ResourceCard;
  buttons: (card: ResourceCard) => ReactNode;
  onOpen: () => void;
  href: string;
}) {
  return (
    <article id={"resource-" + card.resourceId} className="resource">
      <div className="resource-meta">
        <span>{card.kind === "project" ? "项目" : card.kind === "article" ? "文章" : "资料"}</span>
        <span>{card.sourceName || new URL(card.sourceUrl).hostname}</span>
        <span>{coverage[card.material.completeness]}</span>
      </div>
      <h2>
        <a
          href={href}
          onClick={(e) => {
            e.preventDefault();
            onOpen();
          }}
        >
          {card.title}
        </a>
      </h2>
      {!card.current && <p className="notice">历史判断 · 当前未确认</p>}
      <p>{card.summary}</p>
      <div className="why">
        <b>为什么值得你看 · AI 判断</b>
        <p>{card.whyUseful}</p>
      </div>
      <div className="resource-actions">
        <button
          onClick={() => {
            onOpen();
          }}
        >
          阅读材料与证据
        </button>
        <a href={card.sourceUrl} target="_blank" rel="noreferrer">
          原文 ↗
        </a>
      </div>
      {buttons(card)}
      <footer>
        <span>发现于 {date(card.discoveredAt)}</span>
        <span>{card.externalPublishedAt ? "原作 " + date(card.externalPublishedAt) : "原作日期未知"}</span>
      </footer>
    </article>
  );
}
export function WorkEvent({ action }: { action: Action }) {
  const status = access[String(action.resultSummary?.accessStatus ?? "")];
  return (
    <details className={"work-event " + action.status}>
      <summary>
        <span>{names[action.operation] ?? action.operation}</span>
        <small>
          {action.status === "running" ? "进行中" : action.status === "succeeded" ? "已完成" : "未完成"}
        </small>
        <time>{date(action.startedAt)}</time>
      </summary>
      <p>
        {String(
          action.inputSummary?.query ??
            action.inputSummary?.url ??
            action.inputSummary?.reason ??
            action.inputSummary?.whyUseful ??
            "",
        )}
      </p>
      {action.error && <p className="error-copy">{action.error}</p>}
      {status && <p className="quiet-text">{status}</p>}
      {action.resultSummary?.count !== undefined && (
        <p>取得 {String(action.resultSummary.count)} 条候选或关联线索</p>
      )}
      {action.resultSummary?.characters !== undefined && (
        <p>取得 {String(action.resultSummary.characters)} 字符材料，覆盖范围以资料详情为准</p>
      )}
    </details>
  );
}
