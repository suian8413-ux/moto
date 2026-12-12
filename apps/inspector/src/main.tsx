import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  inspectorOverviewSchema,
  workspaceSchema,
  type InspectorOverview,
  type Workspace,
} from "@mote/contracts";
import { ActivityList } from "./activity";
import { ExplorerPage } from "./explorer-page";
import { read, time, type Activity } from "./observations";
import { SystemMap, statusSymbol, statusText } from "./system-map";
import "./style.css";

function currentLocation() {
  const params = new URLSearchParams(location.search);
  const workspace = params.get("workspace") ?? "";
  return {
    workspace: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspace) ? workspace : "",
    explorer: params.get("view") === "explorer",
    task: params.get("task") ?? "",
    action: params.get("action") ?? "",
  };
}

type View = ReturnType<typeof currentLocation>;
const workspaceTitle = (item: Workspace) => item.informationGoalText ?? item.needText ?? "未命名主题";

function useOverview(workspace: string) {
  const [snapshot, setSnapshot] = useState<{ workspace: string; data: InspectorOverview }>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    async function refresh() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const params = new URLSearchParams(workspace ? { workspaceId: workspace } : {});
        const data = inspectorOverviewSchema.parse(
          await read(`/api/dev/inspector/overview?${params}`, controller.signal),
        );
        if (!controller.signal.aborted) {
          setSnapshot({ workspace, data });
          setError(false);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        busy = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 1500);
    const offline = () => setError(true);
    window.addEventListener("offline", offline);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [workspace]);
  return { overview: snapshot?.workspace === workspace ? snapshot.data : undefined, error };
}

function Drawer({
  title,
  side,
  onClose,
  children,
}: {
  title: string;
  side: "left" | "right";
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`drawer ${side}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className="drawer-content">
        <div className="section-head">
          <h2>{title}</h2>
          <button className="clear" onClick={onClose}>
            关闭
          </button>
        </div>
        {children}
      </section>
    </dialog>
  );
}

function App() {
  const [view, setView] = useState(currentLocation);
  const [drawer, setDrawer] = useState<"topics" | string | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [topicsError, setTopicsError] = useState(false);
  const [filter, setFilter] = useState("all");
  const { overview, error } = useOverview(view.workspace);
  const alive = overview && !error;
  useEffect(() => {
    const restore = () => {
      setView(currentLocation());
      setDrawer(null);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  useEffect(() => {
    if (drawer !== "topics" && !view.workspace) return;
    const controller = new AbortController();
    void read("/api/workspaces", controller.signal)
      .then((payload) => {
        if (!Array.isArray(payload)) throw new Error("Invalid topic list");
        if (!controller.signal.aborted) {
          setWorkspaces(payload.map((item) => workspaceSchema.parse(item)));
          setTopicsError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setTopicsError(true);
      });
    return () => controller.abort();
  }, [drawer, view.workspace]);

  function navigate(next: View) {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({
      workspace: next.workspace,
      view: next.explorer ? "explorer" : "",
      task: next.task,
      action: next.action,
    })) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (url.href !== location.href) history.pushState(null, "", url);
    setDrawer(null);
    setView(next);
  }
  const toOverview = () => navigate({ ...view, explorer: false, task: "", action: "" });
  const openExplorer = () => navigate({ ...view, explorer: true, task: "", action: "" });
  const openActivity = ({ run, action }: Activity) =>
    navigate({ ...view, explorer: true, task: run.id, action: action?.id ?? "" });
  const activeRun = overview?.runs
    .filter((run) => run.execution === "running")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
  const topic = workspaces.find(({ id }) => id === view.workspace);
  const component = overview?.components.find(({ id }) => drawer === id);
  const activities = (overview?.runs ?? [])
    .flatMap((run): Activity[] => [
      { run, at: run.completedAt ?? run.createdAt },
      ...run.actions.map((action) => ({ run, action, at: action.endedAt ?? action.startedAt })),
    ])
    .sort((a, b) => b.at.localeCompare(a.at));
  const shown = activities.filter(
    ({ run, action }) =>
      filter === "all" ||
      (filter === "failed"
        ? (action?.status ?? run.state) === "failed"
        : (run.execution === "running" && (!action || action.status === "running")) ||
          (!action && run.execution === "queued")),
  );

  return (
    <main className="shell">
      <header className="topbar">
        <div className="topbar-title">
          <button
            className="drawer-trigger"
            aria-expanded={drawer === "topics"}
            onClick={() => setDrawer("topics")}
          >
            ☰ <span>主题</span>
          </button>
          <h1>
            <button className="brand-button" onClick={toOverview}>
              Mote <span>Inspector</span>
            </button>
          </h1>
          <span className="current-topic" title={topic && workspaceTitle(topic)}>
            {topic ? workspaceTitle(topic) : view.workspace ? "所选主题" : "全部主题"}
          </span>
        </div>
        <div className="connection">
          <span role="status" className={error ? "failure-copy" : ""}>
            {error ? "连接中断" : alive ? "● 已连接" : "连接中"}
          </span>
          <span>本地</span>
          {overview && (
            <time dateTime={overview.observedAt} title="最后观测时间">
              {time(overview.observedAt)}
            </time>
          )}
        </div>
      </header>
      {drawer === "topics" && (
        <Drawer title="主题" side="left" onClose={() => setDrawer(null)}>
          <ul className="topic-list">
            {[
              { id: "", title: "全部主题" },
              ...workspaces.map((item) => ({ id: item.id, title: workspaceTitle(item) })),
            ].map(({ id, title }) => (
              <li key={id || "all"}>
                <button
                  className={view.workspace === id ? "selected" : ""}
                  aria-pressed={view.workspace === id}
                  onClick={() => navigate({ ...view, workspace: id, task: "", action: "" })}
                >
                  <strong>{title}</strong>
                </button>
              </li>
            ))}
          </ul>
          {topicsError && (
            <p className="empty" role="status">
              无法读取主题列表。
            </p>
          )}
        </Drawer>
      )}
      {view.explorer ? (
        <ExplorerPage
          key={view.workspace}
          workspace={view.workspace}
          task={view.task}
          action={view.action}
          activeRun={activeRun}
          onSelect={(task) => navigate({ ...view, task, action: "" })}
          onBack={toOverview}
        />
      ) : !overview ? (
        <p role="status" className="empty">
          {error ? "无法连接 Inspector API。请确认 Mote API 已启动。" : "正在读取系统状态…"}
        </p>
      ) : (
        <>
          <div className="overview">
            <SystemMap
              components={overview.components}
              runs={overview.runs}
              observedAt={overview.observedAt}
              scope={view.workspace}
              selected={component?.id ?? null}
              live={!!alive}
              onSelect={setDrawer}
              onOpenExplorer={openExplorer}
            />
          </div>
          {component && (
            <Drawer title={component.label} side="right" onClose={() => setDrawer(null)}>
              <div className="detail-body">
                <p className={`component-status ${component.status}`}>
                  {statusSymbol[component.status]} {statusText[component.status]}
                  {error && " · 上次观测"}
                </p>
                <p>{component.detail}</p>
                {component.observedAt && (
                  <p className="meta">
                    <time dateTime={component.observedAt}>{time(component.observedAt)}</time>
                  </p>
                )}
                {(component.id === "worker" || component.id.startsWith("explorer.")) && (
                  <>
                    <button className="back-link" onClick={openExplorer}>
                      查看 Explorer 任务 →
                    </button>
                    <ActivityList
                      items={activities
                        .filter(
                          ({ action }) => component.id === "worker" || action?.operation === component.id,
                        )
                        .slice(0, 8)}
                      onSelect={openActivity}
                    />
                  </>
                )}
              </div>
            </Drawer>
          )}
          <details className="activity" open>
            <summary className="section-head">
              <h2>最近活动</h2>
            </summary>
            <div className="activity-content">
              <label className="activity-filter">
                状态{" "}
                <select value={filter} onChange={(event) => setFilter(event.target.value)}>
                  <option value="all">全部</option>
                  <option value="open">进行中或排队</option>
                  <option value="failed">失败</option>
                </select>
              </label>
              <ActivityList items={shown.slice(0, 16)} onSelect={openActivity} />
            </div>
          </details>
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
