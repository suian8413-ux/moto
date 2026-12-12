import { useEffect, useRef, useState } from "react";
import type { InspectorRun } from "@mote/contracts";
import { actionStates, day, executionText, failureSummary, names, runStates, time } from "./observations";

type Action = InspectorRun["actions"][number];
const decisions: Record<string, string> = { accept: "推荐", reject: "拒绝", uncertain: "待确认" };
const coverage: Record<string, string> = {
  full: "全文",
  partial: "部分正文",
  snippet: "仅摘要",
  unknown: "覆盖范围未知",
  truncated: "正文已截断",
};
const reasons: Record<string, string> = {
  goal_satisfied: "目标已满足",
  diminishing_returns: "边际收益下降",
  budget_limit: "预算耗尽",
  blocked: "受阻结束",
};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const records = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
const listed = (value: unknown) => (Array.isArray(value) ? value.length : 0);

function EvidenceLink({ url, label }: { url: string; label?: string }) {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
    return <>{label || url}</>;
  return (
    <a href={url} target="_blank" rel="noreferrer">
      {label || parsed.hostname} ↗
    </a>
  );
}

// Every operation gets a one-line subtitle from its own recorded input, so a Run can be
// read without expanding cards. Unknown operations still show their raw name.
function subtitle(action: Action, input: Record<string, unknown>, result: Record<string, unknown>) {
  switch (action.operation) {
    case "explorer.search":
      return text(input.query);
    case "explorer.fetch":
      return text(input.url);
    case "explorer.assess":
      return `单项材料判断 · ${decisions[text(input.verdict)] ?? text(input.verdict)}`;
    case "explorer.plan":
      return `${text(input.kind) || "方向"} · ${text(input.target) || text(result.status)}`;
    case "explorer.explore":
      return `${text(input.snapshotId).slice(0, 8)} · ${records(result.relations).length} 条真实链接`;
    case "explorer.lookup_history":
      return `${text(input.kind)} · ${text(input.query) || text(input.id).slice(0, 8)}`;
    case "explorer.model": {
      const usage = records(result.usage);
      const old = usage.map(({ operation, count }) => `${operation}:${count}`).join(" ");
      return old ? `已累计 ${old}` : "模型决策";
    }
    case "explorer.finish":
      return `${reasons[text(input.reason)] ?? text(input.reason)} · 待查线索 ${listed(
        result.unfinishedLeadIds,
      )}`;
    default:
      return "";
  }
}

function ActionCard({
  action,
  focused,
  interrupted,
}: {
  action: Action;
  focused: boolean;
  interrupted: boolean;
}) {
  const input = action.inputSummary ?? {};
  const result = action.resultSummary ?? {};
  const search = action.operation === "explorer.search";
  const fetch = action.operation === "explorer.fetch";
  const assess = action.operation === "explorer.assess";
  const hits = records(result.candidates ?? result.results);
  const material =
    result.material && typeof result.material === "object"
      ? (result.material as Record<string, unknown>)
      : result;
  const refs = records(result.objectRefs);
  const focusRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (focused && focusRef.current) {
      focusRef.current.open = true;
      focusRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [focused]);
  const duration = action.endedAt
    ? Math.max(0, (Date.parse(action.endedAt) - Date.parse(action.startedAt)) / 1000)
    : null;
  return (
    <details ref={focusRef} className={`action-card ${interrupted ? "unconfirmed" : action.status}`}>
      <summary>
        <span className="timeline-dot" aria-hidden="true" />
        <span>
          <strong>{names[action.operation] ?? action.operation}</strong>
          <small>{subtitle(action, input, result)}</small>
        </span>
        <span className="action-meta">
          <span className="action-status">{interrupted ? "终态未记录" : actionStates[action.status]}</span>
        </span>
      </summary>
      <div className="action-detail">
        <p className="meta">
          <time dateTime={action.startedAt}>{time(action.startedAt)}</time>
          {duration !== null && ` · ${duration.toFixed(1)} 秒`}
        </p>
        {action.error && <p className="failure-copy">{failureSummary(action.error)}</p>}
        {search && action.status === "succeeded" && <p>{hits.length} 个候选</p>}
        {hits.map((item, index) => (
          <div className="evidence-item" key={index}>
            <strong>
              <EvidenceLink url={text(item.url)} label={text(item.title)} />
            </strong>
            <small>{text(item.sourceName)}</small>
            <p>{text(item.snippet) || text(item.summary)}</p>
          </div>
        ))}
        {fetch && (
          <p>
            <EvidenceLink url={text(result.url) || text(input.url)} />
            {material.completeness
              ? ` · ${coverage[text(material.completeness)] ?? "覆盖范围未知"} · ${result.characters} 字符`
              : ""}
          </p>
        )}
        {assess && (
          <div className="evidence-item">
            <small>{decisions[text(input.verdict)] ?? text(input.verdict)}</small>
            <strong>{text(input.title)}</strong>
            <p>{text(input.summary)}</p>
            <p>{text(input.whyUseful)}</p>
            {input.evidence ? <blockquote>{text(input.evidence)}</blockquote> : null}
            <p className="meta">
              {refs.map((ref) => `${text(ref.kind)} ${text(ref.id)}`).join(" · ") || "未关联对象"}
              {result.firstPublished === true ? " · 本次首次发布" : ""}
            </p>
          </div>
        )}
        {action.operation === "explorer.plan" && (
          <p>
            {text(input.reason)}
            {result.merged === true ? " · 已合并到现有方向" : ""}
          </p>
        )}
        {action.operation === "explorer.explore" &&
          records(result.relations)
            .slice(0, 20)
            .map((relation, index) => (
              <div className="evidence-item" key={index}>
                <strong>
                  <EvidenceLink url={text(relation.url)} label={text(relation.label)} />
                </strong>
                <small>{text(relation.verified) || "链接存在，未经读取"}</small>
              </div>
            ))}
        {action.operation === "explorer.finish" && (
          <>
            <p>{text(input.explanation)}</p>
            <p className="meta">
              未完成线索 {listed(result.unfinishedLeadIds)} 条 · 动作统计{" "}
              {records(result.usage)
                .map(({ operation, count }) => `${operation} ${count}`)
                .join(" / ") || "未记录"}
            </p>
          </>
        )}
        <details className="technical">
          <summary>技术记录</summary>
          <pre>{JSON.stringify(action, null, 2)}</pre>
        </details>
      </div>
    </details>
  );
}

export function RunStream({ run, actionId }: { run: InspectorRun; actionId?: string }) {
  const summary = run.summary ?? {};
  const [copyStatus, setCopyStatus] = useState("");
  const transfers = run.transfers;
  const usage = (summary.usage ?? []).filter(({ count }) => count > 0);
  return (
    <>
      <p className="meta">
        <time dateTime={run.createdAt}>
          {day.format(new Date(run.createdAt))} {time(run.createdAt)}
        </time>
        {run.intentRevision !== null && ` · 目标修订 ${run.intentRevision}`}
      </p>
      <p className={`run-state ${run.state}`}>
        {run.execution === "finished" ? runStates[run.state] : executionText[run.execution]}
        {summary.reason && ` · ${reasons[summary.reason] ?? summary.reason}`}
        {!!usage.length && ` · ${usage.map(({ operation, count }) => `${operation} ${count}`).join(" / ")}`}
        {!!summary.unfinishedLeadIds?.length && ` · 待查线索 ${summary.unfinishedLeadIds.length}`}
      </p>
      {summary.explanation && <p className="meta">{summary.explanation}</p>}
      {summary.error && <p className="failure-copy">{failureSummary(summary.error)}</p>}
      {summary.error && !run.actions.some((action) => action.error === summary.error) && (
        <details className="technical">
          <summary>错误记录</summary>
          <pre>{summary.error}</pre>
        </details>
      )}
      <div className="action-stream">
        {run.actions.map((action) => (
          <ActionCard
            key={action.id}
            action={action}
            focused={action.id === actionId}
            interrupted={run.execution !== "running" && action.status === "running"}
          />
        ))}
        {!run.actions.length && <p className="meta">尚无执行记录</p>}
      </div>
      {!!transfers.length && (
        <details className="technical">
          <summary>已写入的材料与成果 · {transfers.length}</summary>
          <ul>
            {transfers.map((transfer) => {
              const { kind, ref, at } = transfer;
              return (
                <li key={`${kind}:${ref.id}:${ref.snapshotId}:${at}`}>
                  <time dateTime={at}>{time(at)}</time> ·{" "}
                  {transfer.kind === "snapshot"
                    ? transfer.evidence === "read"
                      ? `已读取材料（${transfer.completeness}）`
                      : "历史候选记录（未读）"
                    : transfer.kind === "assessment"
                      ? "评价已存"
                      : "已发布"}{" "}
                  <code className="object-id">{kind === "snapshot" ? ref.snapshotId : ref.id}</code>
                </li>
              );
            })}
          </ul>
        </details>
      )}
      <details className="technical">
        <summary>任务证据</summary>
        <button
          className="clear"
          onClick={() =>
            void navigator.clipboard
              .writeText(
                JSON.stringify(
                  {
                    runId: run.id,
                    workspaceId: run.workspaceId,
                    intentRevision: run.intentRevision,
                    state: run.state,
                    execution: run.execution,
                    resultSummary: run.resultSummary,
                    summary: run.summary,
                    actions: actionId ? run.actions.filter(({ id }) => id === actionId) : run.actions,
                    transfers: run.transfers,
                  },
                  null,
                  2,
                ),
              )
              .then(() => setCopyStatus("已复制"))
              .catch(() => setCopyStatus("复制失败"))
          }
        >
          复制证据
        </button>
        <span role="status">{copyStatus}</span>
        <p className="meta">{run.id}</p>
      </details>
    </>
  );
}
