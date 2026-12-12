import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  workspaceSchema,
  discoveryPageSchema,
  resourceDetailSchema,
  resourceCardSchema,
  workspaceActivitySchema,
  type Workspace,
  type ResourceCard,
} from "@mote/contracts";
import { MaterialView, ResourceView, WorkEvent } from "./resource-views";

type Activity = z.infer<typeof workspaceActivitySchema>;
type Detail = z.infer<typeof resourceDetailSchema>;
type Page = z.infer<typeof discoveryPageSchema>;
type Route = { workspace: string | null; resource: string | null; mode: string; query?: string };
const route = (): Route => {
  const p = new URLSearchParams(location.search);
  return {
    workspace: p.get("workspace"),
    resource: p.get("resource"),
    mode: p.get("mode") ?? "discovery",
    query: p.get("q") ?? "",
  };
};
const states = {
  open: "正在探索",
  paused: "已暂停",
  succeeded: "本轮已结束",
  failed: "本轮未完成",
  canceled: "已取消",
};
async function api(path: string, options?: RequestInit): Promise<unknown> {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...options?.headers },
    cache: "no-store",
  });
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error("暂时无法读取服务响应，请稍后重试 (" + response.status + ")");
  }
  if (!response.ok)
    throw new Error(
      value && typeof value === "object" && "error" in value
        ? String(value.error)
        : "请求失败 (" + response.status + ")",
    );
  return value;
}
const post = (path: string, body: unknown = {}) => api(path, { method: "POST", body: JSON.stringify(body) });
const pageKey = (workspace: string | null, mode: string, query: string) =>
  "mote:page:" + workspace + ":" + mode + ":" + query;
function stored<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(sessionStorage.getItem(key) ?? "null") as T) ?? fallback;
  } catch {
    return fallback;
  }
}

export default function App() {
  const [nav, setNav] = useState(route);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [need, setNeed] = useState(() => stored("mote:createDraft", ""));
  const [needContext, setNeedContext] = useState("");
  const [showContext, setShowContext] = useState(false);
  const [requirement, setRequirement] = useState("");
  const [editing, setEditing] = useState(false);
  const [goalDraft, setGoalDraft] = useState("");
  const [editingGoal, setEditingGoal] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const [activity, setActivity] = useState<Activity>({ runs: [], leads: [], requirements: [] });
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailError, setDetailError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(true);
  const query = nav.query ?? "";
  const [draftQuery, setDraftQuery] = useState(query);
  const composing = useRef(false);
  const queryTimer = useRef<number | undefined>(undefined);
  useEffect(() => setDraftQuery(query), [nav.workspace, nav.mode, query]);
  function setQuery(text: string) {
    const params = new URLSearchParams(location.search);
    if (text) params.set("q", text);
    else params.delete("q");
    history.replaceState({}, "", "?" + params);
    // The anchor of this view is now filed under the new URL, not the one it replaced.
    viewPosition.current = { search: location.search, y: window.scrollY };
    setNav((current) => ({ ...current, query: text }));
  }
  function scheduleQuery(text: string) {
    window.clearTimeout(queryTimer.current);
    queryTimer.current = window.setTimeout(() => setQuery(text), 250);
  }
  const [reload, setReload] = useState(0);
  const pageRef = useRef<Page | null>(null);
  const routeRef = useRef(nav);
  routeRef.current = nav;
  // Reading anchors are owned here: the live position is tracked in memory and written
  // under the URL being left, so a briefly shrinking document cannot overwrite it.
  const viewPosition = useRef({ search: location.search, y: window.scrollY });
  const savedPosition = (search: string) => {
    const saved = sessionStorage.getItem("mote:scroll:" + search);
    return saved === null ? null : Number(saved);
  };
  const restoreTarget = useRef<number | null>(savedPosition(location.search));
  const rememberView = () =>
    sessionStorage.setItem("mote:scroll:" + viewPosition.current.search, String(viewPosition.current.y));
  const frozenActions = useRef<Set<string> | null>(null);
  const [pending, setPending] = useState(false);
  const requestKey = useRef<{ payload: string; key: string } | null>(null);
  const mutationVersion = useRef(0);
  const mutationPending = useRef(false);
  const pollNeeded = useRef(true);
  const previousScope = useRef<string | null>(null);
  const previousWorkspace = useRef<string | null>(null);
  const selected = workspaces.find((w) => w.id === nav.workspace);
  const base = "/api/workspaces/" + nav.workspace;
  function navigate(next: Route) {
    rememberView();
    const p = new URLSearchParams();
    if (next.workspace) p.set("workspace", next.workspace);
    if (next.resource) p.set("resource", next.resource);
    if (next.mode !== "discovery") p.set("mode", next.mode);
    if (next.query) p.set("q", next.query);
    history.pushState({}, "", p.size ? "?" + p : "/");
    restoreTarget.current = savedPosition(location.search);
    setNav(next);
  }
  useEffect(() => {
    history.scrollRestoration = "manual";
    const onPop = () => {
      const target = savedPosition(location.search);
      restoreTarget.current = target;
      viewPosition.current = { search: location.search, y: target ?? 0 };
      setNav(route());
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    sessionStorage.setItem("mote:createDraft", JSON.stringify(need));
  }, [need]);
  async function refreshWorkspaces() {
    const list = z.array(workspaceSchema).parse(await api("/api/workspaces"));
    setWorkspaces(list);
  }
  useEffect(() => {
    void refreshWorkspaces().catch((e) => setError(String(e)));
  }, []);
  // A failed first load must recover on reconnect instead of staying empty until reload.
  useEffect(() => {
    if (workspaces.length) return;
    const retry = () =>
      void refreshWorkspaces()
        .then(() => setError(""))
        .catch(() => undefined);
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
    };
  }, [workspaces.length]);
  useEffect(() => {
    setRequirement(stored("mote:requirement:" + nav.workspace, ""));
    setEditing(false);
    setEditingGoal(false);
    setGoalDraft("");
  }, [nav.workspace]);
  function editRequirement(text: string) {
    setRequirement(text);
    sessionStorage.setItem("mote:requirement:" + nav.workspace, JSON.stringify(text));
  }
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    const scope = nav.workspace + "|" + nav.mode;
    const scopeChanged = previousScope.current !== scope;
    const workspaceChanged = previousWorkspace.current !== nav.workspace;
    previousScope.current = scope;
    previousWorkspace.current = nav.workspace;
    if (scopeChanged) {
      // A new list starts from its own cache; a changed search term keeps the
      // current cards until the filtered page arrives, so typing never blanks the page.
      const cached = discoveryPageSchema.safeParse(
        stored<unknown>(pageKey(nav.workspace, nav.mode, query), null),
      );
      pageRef.current = cached.success ? cached.data : null;
      setPage(pageRef.current);
    }
    if (workspaceChanged) {
      frozenActions.current = null;
      setPending(false);
      setActivity({ runs: [], leads: [], requirements: [] });
    }
    if (!nav.workspace) return;
    async function refresh() {
      if (inFlight) return;
      inFlight = true;
      const version = mutationVersion.current;
      try {
        const params = new URLSearchParams({ mode: nav.mode, q: query });
        if (pageRef.current && nav.mode === "discovery")
          params.set("upper", String(pageRef.current.upperSeq));
        const [rawPage, rawActivity, rawWorkspace] = await Promise.all([
          api(base + "/resources?" + params, { signal: controller.signal }),
          api(base + "/activity", { signal: controller.signal }),
          api(base, { signal: controller.signal }),
        ]);
        if (controller.signal.aborted) return;
        let next = discoveryPageSchema.parse(rawPage);
        const prior = pageRef.current;
        const sameRevision =
          prior?.intentRevision === next.intentRevision && prior?.decisionRevision === next.decisionRevision;
        // Re-read the loaded window so removals, rejections and changed flags cannot resurrect cached cards.
        while (
          prior &&
          sameRevision &&
          next.items.length < prior.items.length &&
          (next.nextBefore !== null || next.nextOffset !== null)
        ) {
          const continuation = new URLSearchParams({
            mode: nav.mode,
            q: query,
            upper: String(next.upperSeq),
          });
          if (nav.mode === "discovery") continuation.set("before", String(next.nextBefore));
          else continuation.set("offset", String(next.nextOffset));
          const tail = discoveryPageSchema.parse(
            await api(base + "/resources?" + continuation, { signal: controller.signal }),
          );
          if (controller.signal.aborted) return;
          if (
            tail.intentRevision !== next.intentRevision ||
            tail.decisionRevision !== next.decisionRevision
          ) {
            // Requirements changed between pages; the next refresh starts a coherent window.
            pageRef.current = null;
            return;
          }
          next = { ...tail, items: [...next.items, ...tail.items] };
        }
        const acts = workspaceActivitySchema.parse(rawActivity);
        const workspace = workspaceSchema.parse(rawWorkspace);
        if (mutationPending.current || version !== mutationVersion.current) return;
        if (!frozenActions.current) {
          frozenActions.current = new Set(acts.runs.flatMap((r) => r.actions.map((a) => a.id)));
        }
        const extra = acts.runs
          .flatMap((r) => r.actions)
          .some((a) => a.operation !== "explorer.model" && !frozenActions.current?.has(a.id));
        const fresh = extra || next.latestSeq > next.upperSeq;
        setPending(fresh);
        // Idle pages stop polling entirely: no open Run and nothing new to fetch.
        pollNeeded.current = fresh || acts.runs.some((r) => r.state === "open");
        pageRef.current = next;
        setPage(next);
        sessionStorage.setItem(pageKey(nav.workspace, nav.mode, query), JSON.stringify(next));
        setActivity(acts);
        setWorkspaces((current) => current.map((w) => (w.id === workspace.id ? workspace : w)));
        setDetail((current) =>
          current?.card.workspaceId === workspace.id
            ? {
                ...current,
                card: {
                  ...current.card,
                  current:
                    current.card.current &&
                    current.assessmentRevision.intent === workspace.intentRevision &&
                    current.assessmentRevision.decision === workspace.decisionRevision,
                },
              }
            : current,
        );
        setConnected(true);
      } catch (e) {
        if (!controller.signal.aborted) {
          setConnected(false);
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        inFlight = false;
      }
    }
    void refresh();
    const timer = window.setInterval(() => {
      if (document.hidden || !pollNeeded.current) return;
      void refresh();
    }, 2500);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [nav.workspace, nav.mode, query, reload]);
  // Restored once the destination content exists; typing a search never scrolls.
  useLayoutEffect(() => {
    const target = restoreTarget.current;
    if (target === null) return;
    if (nav.resource ? !detail : !page) return;
    restoreTarget.current = null;
    // Force layout so the saved position is valid against the rendered content.
    void document.body.scrollHeight;
    window.scrollTo(0, target);
    viewPosition.current = { search: location.search, y: target };
  });
  useEffect(() => {
    // Memory-only tracking of the live position plus a write when the page unloads.
    const track = () => {
      viewPosition.current = { search: location.search, y: window.scrollY };
    };
    const leave = () => rememberView();
    window.addEventListener("scroll", track, { passive: true });
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("scroll", track);
      window.removeEventListener("pagehide", leave);
    };
  }, []);
  useEffect(() => {
    setDetail(null);
    setDetailError("");
    if (!nav.workspace || !nav.resource) return;
    const controller = new AbortController();
    let inFlight = false;
    const refresh = () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      const version = mutationVersion.current;
      void api(base + "/resources/" + nav.resource, { signal: controller.signal })
        .then((value) => {
          if (controller.signal.aborted) return;
          const fresh = resourceDetailSchema.parse(value);
          if (mutationPending.current || version !== mutationVersion.current) return;
          setDetailError("");
          // Refresh validity and user flags without replacing the material being read.
          setDetail((current) =>
            current
              ? {
                  ...current,
                  card: {
                    ...current.card,
                    flags: fresh.card.flags,
                    current:
                      current.card.current &&
                      fresh.card.current &&
                      current.assessmentId === fresh.assessmentId &&
                      current.assessmentRevision.intent === fresh.assessmentRevision.intent &&
                      current.assessmentRevision.decision === fresh.assessmentRevision.decision,
                  },
                }
              : fresh,
          );
        })
        .catch((e) => {
          if (!controller.signal.aborted) setDetailError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          inFlight = false;
        });
    };
    refresh();
    const timer = window.setInterval(refresh, 2500);
    const onVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [nav.workspace, nav.resource, reload]);
  async function act(fn: () => Promise<void>) {
    if (mutationPending.current) return;
    mutationPending.current = true;
    setBusy(true);
    mutationVersion.current++;
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      mutationVersion.current++;
      mutationPending.current = false;
      setBusy(false);
    }
  }
  function keyFor(payload: string) {
    if (requestKey.current?.payload !== payload) requestKey.current = { payload, key: crypto.randomUUID() };
    return requestKey.current.key;
  }
  async function create() {
    await act(async () => {
      const goal = need.trim() ? need : needContext;
      const result = z.object({ workspace: workspaceSchema, taskId: z.string() }).parse(
        await post("/api/workspaces", {
          informationGoalText: goal,
          ...(need.trim() && needContext.trim() ? { needText: needContext } : {}),
          idempotencyKey: keyFor("create:" + goal + needContext),
        }),
      );
      requestKey.current = null;
      setNeed("");
      setNeedContext("");
      setShowContext(false);
      await refreshWorkspaces();
      navigate({ workspace: result.workspace.id, resource: null, mode: "discovery" });
    });
  }
  async function saveGoal() {
    if (!selected || !goalDraft.trim()) return;
    await act(async () => {
      workspaceSchema.parse(
        await api(base, {
          method: "PATCH",
          body: JSON.stringify({
            informationGoalText: goalDraft,
            expectedIntentRevision: selected.intentRevision,
          }),
        }),
      );
      await refreshWorkspaces();
      sessionStorage.removeItem(pageKey(nav.workspace, nav.mode, query));
      if (routeRef.current.workspace !== selected.id) return;
      setEditingGoal(false);
      setGoalDraft("");
      setNotice("目标已更新，现有发现按新目标重新判断。");
      setReload((n) => n + 1);
    });
  }
  async function flags(
    card: ResourceCard,
    patch: { bookmarked?: boolean; hidden?: boolean; read?: boolean },
  ) {
    await act(async () => {
      const saved = resourceCardSchema.shape.flags.parse(
        await api("/api/workspaces/" + card.workspaceId + "/resources/" + card.resourceId, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      );
      if (routeRef.current.workspace !== card.workspaceId) return;
      const updated = {
        flags: {
          bookmarked: saved.bookmarked,
          hidden: saved.hidden,
          readAt: saved.readAt,
        },
      };
      setDetail((d) =>
        d?.card.resourceId === card.resourceId ? { ...d, card: { ...d.card, flags: updated.flags } } : d,
      );
      const next = pageRef.current && {
        ...pageRef.current,
        items: pageRef.current.items
          .map((c) => (c.resourceId === card.resourceId ? { ...c, flags: updated.flags } : c))
          .filter((c) =>
            routeRef.current.mode === "hidden"
              ? c.flags.hidden
              : !c.flags.hidden && (routeRef.current.mode !== "bookmarks" || c.flags.bookmarked),
          ),
      };
      pageRef.current = next;
      setPage(next);
    });
  }
  async function control(id: string, action: string) {
    await act(async () => {
      await post("/api/runs/" + id + "/" + action);
      const next = workspaceActivitySchema.parse(await api(base + "/activity"));
      if (routeRef.current.workspace === nav.workspace) setActivity(next);
      pollNeeded.current = true;
    });
  }
  async function continueRun() {
    await act(async () => {
      await post(base + "/runs", { idempotencyKey: keyFor("continue:" + nav.workspace) });
      // The enqueue is committed; the same key must never be replayed for a later Run.
      requestKey.current = null;
      const next = workspaceActivitySchema.parse(await api(base + "/activity"));
      if (routeRef.current.workspace !== nav.workspace) return;
      setActivity(next);
      setPending(false);
      pollNeeded.current = true;
    });
  }
  async function saveRequirement() {
    if (!selected || !requirement.trim()) return;
    await act(async () => {
      await post(base + "/feedback", {
        userActionId: keyFor("requirement:" + selected.id + ":" + requirement),
        kind: "requirement",
        text: requirement,
        expectedDecisionRevision: selected.decisionRevision,
      });
      requestKey.current = null;
      sessionStorage.removeItem("mote:requirement:" + selected.id);
      await refreshWorkspaces();
      sessionStorage.removeItem(pageKey(nav.workspace, nav.mode, query));
      if (routeRef.current.workspace !== selected.id) return;
      setRequirement("");
      setEditing(false);
      setReload((n) => n + 1);
    });
  }
  async function showNew() {
    await act(async () => {
      const result = discoveryPageSchema.parse(
        await api(base + "/resources?mode=" + nav.mode + "&q=" + encodeURIComponent(query)),
      );
      if (
        routeRef.current.workspace !== nav.workspace ||
        routeRef.current.mode !== nav.mode ||
        routeRef.current.query !== nav.query
      )
        return;
      pageRef.current = result;
      setPage(result);
      frozenActions.current = new Set(activity.runs.flatMap((r) => r.actions.map((a) => a.id)));
      setPending(false);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }
  async function more() {
    if (!page || (!page.nextBefore && page.nextOffset === null)) return;
    await act(async () => {
      const next = discoveryPageSchema.parse(
        await api(
          base +
            "/resources?mode=" +
            nav.mode +
            "&q=" +
            encodeURIComponent(query) +
            "&upper=" +
            page.upperSeq +
            (nav.mode === "discovery" ? "&before=" + page.nextBefore : "&offset=" + page.nextOffset),
        ),
      );
      if (
        routeRef.current.workspace !== nav.workspace ||
        routeRef.current.mode !== nav.mode ||
        routeRef.current.query !== nav.query
      )
        return;
      if (next.intentRevision !== page.intentRevision || next.decisionRevision !== page.decisionRevision) {
        sessionStorage.removeItem(pageKey(nav.workspace, nav.mode, query));
        setReload((n) => n + 1);
        return;
      }
      const merged = {
        ...next,
        items: [
          ...page.items,
          ...next.items.filter((c) => !page.items.some((p) => p.resourceId === c.resourceId)),
        ],
      };
      pageRef.current = merged;
      setPage(merged);
      sessionStorage.setItem(pageKey(nav.workspace, nav.mode, query), JSON.stringify(merged));
    });
  }
  function buttons(card: ResourceCard) {
    return (
      <div className="resource-actions">
        <button disabled={busy} onClick={() => void flags(card, { bookmarked: !card.flags.bookmarked })}>
          {card.flags.bookmarked ? "已收藏" : "收藏"}
        </button>
        <button disabled={busy} onClick={() => void flags(card, { hidden: !card.flags.hidden })}>
          {card.flags.hidden ? "恢复显示" : "隐藏"}
        </button>
        <button disabled={busy} onClick={() => void flags(card, { read: !card.flags.readAt })}>
          {card.flags.readAt ? "已读 ✓" : "标为已读"}
        </button>
        {(["positive", "negative"] as const).map((kind) => (
          <button
            key={kind}
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await post("/api/workspaces/" + card.workspaceId + "/feedback", {
                  userActionId: crypto.randomUUID(),
                  resourceId: card.resourceId,
                  kind,
                  text: kind === "positive" ? "这份资料有帮助" : "这份资料帮助不大",
                });
                setNotice(kind === "positive" ? "已记下这次肯定。" : "已记下这次反馈，只作为样本。");
              })
            }
          >
            {kind === "positive" ? "有帮助" : "帮助不大"}
          </button>
        ))}
      </div>
    );
  }
  // The stream shows recent work, not the full audit trail: only the latest Run's
  // non-model actions, newest 12. Older execution stays in Inspector, so a topic that
  // accumulates Runs cannot grow this list without bound.
  const recentActions = (activity.runs[0]?.actions ?? [])
    .filter((action) => action.operation !== "explorer.model" && frozenActions.current?.has(action.id))
    .slice(-12);
  const stream = [
    ...(page?.items ?? []).map((card) => ({
      at: card.feed?.firstPublishedAt ?? card.discoveredAt,
      id: card.resourceId,
      card,
    })),
    ...recentActions.map((action) => ({ at: action.startedAt, id: action.id, action })),
  ].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          className="wordmark"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate({ workspace: null, resource: null, mode: "discovery" });
          }}
        >
          mote<span>.</span>
        </a>
        <span className="service-state">
          {connected ? "你的信息工作台" : "连接中断，正在恢复"}
          <a className="learn-entry" href="?view=learn">
            学习
          </a>
        </span>
      </header>
      <div className="workspace-layout">
        <aside className="sidebar">
          <div className="sidebar-heading">主题</div>
          <div className="workspace-list">
            {workspaces.map((w) => (
              <button
                className={"workspace " + (nav.workspace === w.id ? "selected" : "")}
                key={w.id}
                onClick={() => navigate({ workspace: w.id, resource: null, mode: "discovery" })}
              >
                <span className="workspace-title">{w.informationGoalText || w.needText}</span>
                <span className="workspace-subtitle">
                  需求 {w.intentRevision} · 要求 {w.decisionRevision}
                </span>
              </button>
            ))}
          </div>
          <button
            className="new-topic-link"
            onClick={() => navigate({ workspace: null, resource: null, mode: "discovery" })}
          >
            ＋ 新建主题
          </button>
        </aside>
        <main className="main-content">
          {!selected ? (
            <section className="welcome">
              <p className="eyebrow">从一个具体问题开始</p>
              <h1>你想找到什么？</h1>
              <p className="intro">Mote 自主寻找、阅读和核实资料，逐条留下值得你看的发现。</p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void create();
                }}
              >
                <textarea
                  aria-label="信息需求"
                  rows={4}
                  value={need}
                  onChange={(e) => setNeed(e.target.value)}
                  placeholder="我想找到有源码和真实工程经验的 Coding Agent 实践，少一些泛泛的清单…"
                />
                {showContext && (
                  <textarea
                    className="context-input"
                    aria-label="补充背景"
                    rows={2}
                    value={needContext}
                    onChange={(e) => setNeedContext(e.target.value)}
                    placeholder="为什么需要它、什么样的内容算有用（可选）"
                  />
                )}
                <div className="form-footer">
                  <small>
                    有界探索；每轮最多 6 次搜索、12 次阅读。
                    <br />
                    原文覆盖和失败会如实标明。
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setShowContext(!showContext)}
                    >
                      {showContext ? "收起补充背景" : "补充背景（可选）"}
                    </button>
                  </small>
                  <button disabled={busy || (!need.trim() && !needContext.trim())}>
                    {busy ? "正在开始…" : "开始探索 ↗"}
                  </button>
                </div>
              </form>
            </section>
          ) : nav.resource ? (
            <MaterialView
              detail={detail}
              error={detailError}
              onRetry={() => setReload((n) => n + 1)}
              buttons={buttons}
              onBack={() => navigate({ ...nav, resource: null })}
            />
          ) : (
            <>
              <section className="topic-heading">
                <p className="eyebrow">
                  主题 · {selected.intentRevision}/{selected.decisionRevision}
                </p>
                <h1>{selected.informationGoalText || selected.needText}</h1>
                {editingGoal ? (
                  <form
                    className="requirement-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveGoal();
                    }}
                  >
                    <label htmlFor="goal-edit">这个主题现在要找什么？</label>
                    <textarea
                      id="goal-edit"
                      rows={3}
                      value={goalDraft}
                      onChange={(e) => setGoalDraft(e.target.value)}
                    />
                    <p className="quiet-text">保存后目标修订加一，旧判断保留为历史，不作为当前推荐。</p>
                    <div className="form-footer">
                      <button type="button" className="text-button" onClick={() => setEditingGoal(false)}>
                        取消
                      </button>
                      <button disabled={busy || !goalDraft.trim()}>保存目标</button>
                    </div>
                  </form>
                ) : (
                  <div className="topic-controls">
                    <button
                      disabled={busy || activity.runs.some((r) => r.state === "open")}
                      onClick={() => void continueRun()}
                    >
                      {activity.runs.some((r) => r.state === "open") ? "正在探索…" : "继续探索"}
                    </button>
                    <button onClick={() => setEditing(!editing)}>补充要求</button>
                    <button
                      onClick={() => {
                        setGoalDraft(selected.informationGoalText ?? selected.needText ?? "");
                        setEditingGoal(true);
                      }}
                    >
                      编辑目标
                    </button>
                  </div>
                )}
                {editing && (
                  <form
                    className="requirement-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveRequirement();
                    }}
                  >
                    <label htmlFor="requirement">今后的资料需要满足什么？</label>
                    <textarea
                      id="requirement"
                      rows={3}
                      value={requirement}
                      onChange={(e) => editRequirement(e.target.value)}
                      placeholder="例如：优先源码和实测，只有观点没有实现的资料先不推荐。"
                    />
                    <p className="quiet-text">
                      原话保留为本主题明确要求；旧判断保留在全部资料，下一轮重新确认。
                    </p>
                    <button disabled={busy || !requirement.trim()}>保存要求</button>
                  </form>
                )}
                {activity.requirements.length > 0 && (
                  <details className="requirements">
                    <summary>已保存 {activity.requirements.length} 条要求</summary>
                    {activity.requirements.map((r) => (
                      <p key={r.id}>{r.text}</p>
                    ))}
                  </details>
                )}
              </section>
              <nav className="view-tabs" aria-label="资料筛选">
                {[
                  ["discovery", "发现"],
                  ["all", "全部资料"],
                  ["bookmarks", "收藏"],
                  ["hidden", "已隐藏"],
                ].map(([mode, label]) => (
                  <button
                    key={mode}
                    aria-pressed={nav.mode === mode}
                    onClick={() => navigate({ ...nav, mode: mode!, resource: null })}
                  >
                    {label}
                  </button>
                ))}
              </nav>
              {nav.mode !== "discovery" && (
                <input
                  className="library-search"
                  aria-label="搜索资料"
                  value={draftQuery}
                  onChange={(e) => {
                    const text = e.target.value;
                    setDraftQuery(text);
                    // A composing IME must not search on every intermediate keystroke.
                    if (!composing.current) scheduleQuery(text);
                  }}
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    composing.current = false;
                    scheduleQuery(e.currentTarget.value);
                  }}
                  placeholder="搜索标题、摘要或已存材料"
                />
              )}
              <section className="discovery-stream" aria-label="探索活动与发现">
                {pending && (
                  <button className="new-discoveries" disabled={busy} onClick={() => void showNew()}>
                    有新的发现或工作记录 · 点此查看 ↑
                  </button>
                )}
                {activity.runs.slice(0, 1).map((r) => (
                  <div className={"run-status " + r.state} key={r.id}>
                    <span>{states[r.state]}</span>
                    {r.state === "open" && (
                      <>
                        <button disabled={busy} onClick={() => void control(r.id, "pause")}>
                          暂停
                        </button>
                        <button disabled={busy} onClick={() => void control(r.id, "cancel")}>
                          停止
                        </button>
                      </>
                    )}
                    {r.state === "paused" && (
                      <>
                        <button disabled={busy} onClick={() => void control(r.id, "resume")}>
                          恢复本轮
                        </button>
                        <button disabled={busy} onClick={() => void control(r.id, "cancel")}>
                          结束本轮
                        </button>
                      </>
                    )}
                    {r.resultSummary && (r.resultSummary.explanation || r.resultSummary.error) && (
                      <details>
                        <summary>查看结束原因</summary>
                        <p>{String(r.resultSummary.explanation ?? r.resultSummary.error)}</p>
                      </details>
                    )}
                  </div>
                ))}
                {stream.map((item) =>
                  "card" in item ? (
                    <ResourceView
                      key={item.id}
                      card={item.card}
                      href={
                        "?" +
                        new URLSearchParams({
                          workspace: item.card.workspaceId,
                          resource: item.card.resourceId,
                          mode: nav.mode,
                          q: query,
                        })
                      }
                      buttons={buttons}
                      onOpen={() => navigate({ ...nav, resource: item.card.resourceId })}
                    />
                  ) : nav.mode === "discovery" ? (
                    <WorkEvent key={item.id} action={item.action} />
                  ) : null,
                )}
                {!page?.items.length && (
                  <p className="quiet-empty">
                    {activity.runs.some((r) => r.state === "open")
                      ? "正在寻找可核实的资料。已确认的单项成果会及时保存；点更新提示即可查看。"
                      : nav.mode === "discovery"
                        ? "还没有按当前要求确认的发现。可以继续探索，或到全部资料查看历史。"
                        : "这里还没有资料。"}
                  </p>
                )}
                {page && (page.nextBefore !== null || page.nextOffset !== null) && (
                  <button className="load-more" disabled={busy} onClick={() => void more()}>
                    更早的发现
                  </button>
                )}
                {activity.leads.length > 0 && (
                  <details className="frontier">
                    <summary>探索方向与待查线索 · {activity.leads.length}</summary>
                    {activity.leads.map((l) => (
                      <div key={l.id}>
                        <b>{l.target}</b>
                        <small>
                          {l.status} · 实际发现 {l.yield}
                        </small>
                        <p>{l.reason}</p>
                      </div>
                    ))}
                  </details>
                )}
              </section>
            </>
          )}
        </main>
      </div>
      {notice && (
        <div role="status" className="notice-toast">
          <span>{notice}</span>
          <button onClick={() => setNotice("")} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="error-toast">
          <span>{error}</span>
          <button onClick={() => setError("")} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}
    </div>
  );
}
