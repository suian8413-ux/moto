import { useEffect, useState } from "react";
import {
  inspectorExplorationPageSchema,
  inspectorRunSchema,
  type InspectorExplorationPage,
  type InspectorRun,
} from "@mote/contracts";
import { day, read, runStates, time } from "./observations";
import { RunStream } from "./run-stream";

function TaskView({
  id,
  workspace,
  action,
  following,
  onFollow,
}: {
  id: string;
  workspace: string;
  action: string;
  following: boolean;
  onFollow: () => void;
}) {
  const [run, setRun] = useState<InspectorRun>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let events: EventSource | undefined;
    let retry: number | undefined;
    let reading = false;
    let settled = false;
    const url = `/api/dev/inspector/runs/${encodeURIComponent(id)}`;
    const scope = workspace ? `?workspaceId=${encodeURIComponent(workspace)}` : "";
    function disconnect() {
      events?.close();
      events = undefined;
    }
    function apply(data: InspectorRun) {
      setRun(data);
      setError("");
      settled = data.state !== "open";
      if (settled) disconnect();
    }
    async function connect() {
      if (reading || events || settled || !navigator.onLine) return;
      clearTimeout(retry);
      reading = true;
      try {
        const data = inspectorRunSchema.parse(await read(`${url}${scope}`, controller.signal));
        if (controller.signal.aborted) return;
        apply(data);
        if (settled || !navigator.onLine) return;
        const source = new EventSource(`${url}/events${scope}`);
        events = source;
        source.addEventListener("run.updated", (event: MessageEvent<string>) => {
          if (events !== source) return;
          try {
            apply(inspectorRunSchema.parse(JSON.parse(event.data)));
          } catch {
            setError("收到无法读取的任务更新。");
          }
        });
        source.onerror = () => {
          if (events !== source) return;
          disconnect();
          if (!controller.signal.aborted) {
            setError("实时连接中断，正在恢复…");
            retry = window.setTimeout(connect, 1500);
          }
        };
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof Error && cause.message === "HTTP 404") {
          settled = true;
          setRun(undefined);
          setError("当前范围内找不到这次任务。");
          return;
        }
        setError("任务暂时无法读取，正在重试…");
        retry = window.setTimeout(connect, 1500);
      } finally {
        reading = false;
      }
    }
    function offline() {
      if (settled) return;
      clearTimeout(retry);
      disconnect();
      setError("实时连接中断，正在恢复…");
    }
    window.addEventListener("offline", offline);
    window.addEventListener("online", connect);
    if (navigator.onLine) void connect();
    else offline();
    return () => {
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", connect);
      controller.abort();
      disconnect();
      clearTimeout(retry);
    };
  }, [id, workspace]);
  return (
    <>
      <div className="task-title">
        <p className="eyebrow">
          {following ? "跟随最新" : "固定任务"} ·{" "}
          {error && run
            ? "上次观测"
            : run?.execution === "running"
              ? "实时执行"
              : run?.execution === "queued"
                ? "等待执行"
                : run?.execution === "unconfirmed"
                  ? "未确认"
                  : run
                    ? "历史回看"
                    : "读取中"}
        </p>
        <h2>{run?.workspaceTitle ?? "探索任务"}</h2>
      </div>
      {error && (
        <p className="empty" role="status">
          {error}
          {!run && !following && (
            <button className="clear" onClick={onFollow}>
              跟随最新
            </button>
          )}
        </p>
      )}
      {run && (
        <div className="conversation-column">
          <RunStream run={run} actionId={action} />
        </div>
      )}
    </>
  );
}

export function ExplorerPage({
  workspace,
  task,
  action,
  activeRun,
  onSelect,
  onBack,
}: {
  workspace: string;
  task: string;
  action: string;
  activeRun?: InspectorRun;
  onSelect: (id: string) => void;
  onBack: () => void;
}) {
  const [head, setHead] = useState<InspectorExplorationPage>();
  const [older, setOlder] = useState<InspectorExplorationPage>();
  const [busy, setBusy] = useState(false);
  const [indexError, setIndexError] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const params = new URLSearchParams(workspace ? { workspaceId: workspace } : {});
  const endpoint = `/api/dev/inspector/runs?${params}`;
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const data = inspectorExplorationPageSchema.parse(await read(endpoint, controller.signal));
        if (!controller.signal.aborted) {
          setHead(data);
          setIndexError(false);
        }
      } catch {
        if (!controller.signal.aborted) setIndexError(true);
      } finally {
        pending = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 3500);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [endpoint]);
  const id = task || activeRun?.id || head?.items[0]?.id;
  const options = [
    ...new Map([...(older?.items ?? []), ...(head?.items ?? [])].map((item) => [item.id, item])).values(),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const cursor = older ? older.nextCursor : head?.nextCursor;
  async function more() {
    if (!cursor || busy) return;
    setBusy(true);
    setMoreError(false);
    try {
      const result = inspectorExplorationPageSchema.parse(
        await read(`${endpoint}&cursor=${encodeURIComponent(cursor)}`),
      );
      setOlder((previous) => ({
        ...result,
        items: [...(previous?.items ?? head?.items ?? []), ...result.items],
      }));
    } catch {
      setMoreError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="explorer-workspace" aria-label="Explorer 任务工作区">
      <div className="explorer-heading">
        <button className="back-link" onClick={onBack}>
          ← 系统总览
        </button>
        <div className="task-controls">
          <h2>Explorer</h2>
          <div className="task-tools">
            <label className="task-picker">
              任务
              <select value={task} onChange={(event) => onSelect(event.target.value)}>
                <option value="">跟随最新</option>
                {task && !options.some((item) => item.id === task) && (
                  <option value={task}>当前指定任务</option>
                )}
                {options.map((item) => (
                  <option key={item.id} value={item.id}>
                    {day.format(new Date(item.createdAt))} {time(item.createdAt)} ·{" "}
                    {workspace ? runStates[item.state] : item.workspaceTitle.slice(0, 30)}
                  </option>
                ))}
              </select>
            </label>
            {cursor && (
              <button className="clear" disabled={busy} onClick={() => void more()}>
                {busy ? "读取中…" : "更早任务"}
              </button>
            )}
          </div>
        </div>
      </div>
      {(indexError || moreError) && (
        <p role="status" className="empty">
          {moreError ? "更早任务读取失败，可重试。" : "任务索引暂时无法读取。"}
        </p>
      )}
      {id ? (
        <TaskView
          key={id}
          id={id}
          workspace={workspace}
          action={action}
          following={!task}
          onFollow={() => onSelect("")}
        />
      ) : (
        !indexError && (
          <p role="status" className="empty">
            {head ? "没有 Explorer 任务。" : "正在读取任务…"}
          </p>
        )
      )}
    </section>
  );
}
