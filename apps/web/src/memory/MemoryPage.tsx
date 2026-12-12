/**
 * Unified memory management (/?view=memory, DESIGN.md §14).
 *
 * One page over /api/memory: browse by layer/status/query, create manual memories,
 * edit, archive/restore, delete, share across topics (explicit only) and promote
 * session memories into durable layers. Every conflict response is shown verbatim —
 * the server never silently overwrites, and the UI must not hide that either.
 */
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import {
  memoryKindSchema,
  memoryLayerSchema,
  memoryListSchema,
  memorySchema,
  memoryStatsSchema,
  memoryStatusSchema,
  workspaceSchema,
  type Memory,
  type MemoryStats,
  type Workspace,
} from "@mote/contracts";

const layerTabs: Array<{ value: z.infer<typeof memoryLayerSchema> | "all"; label: string }> = [
  { value: "all", label: "全部" },
  { value: "global", label: "全局" },
  { value: "workspace", label: "主题" },
  { value: "learning", label: "学习" },
  { value: "session", label: "会话" },
];

const kindLabels: Record<string, string> = {
  fact: "事实",
  preference: "偏好",
  goal: "目标",
  progress: "进度",
  understanding: "理解",
  question: "疑问",
  note: "备注",
};

const originLabels: Record<string, string> = {
  user: "用户",
  ai: "AI记录",
  derived: "提升",
  shared: "共享",
};

const statusLabels: Record<string, string> = {
  active: "生效",
  superseded: "已取代",
  expired: "已过期",
  archived: "已归档",
};

const layerLabels: Record<string, string> = {
  global: "全局",
  workspace: "主题",
  learning: "学习",
  session: "会话",
};

async function api<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers as Record<string, string>) },
    cache: "no-store",
  });
  const raw = await response.text();
  let body: unknown = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body
        ? String((body as { error: { message?: unknown } }).error?.message ?? `请求失败 (${response.status})`)
        : `请求失败 (${response.status})`;
    const detail =
      body && typeof body === "object" && "error" in body
        ? ((body as { error: { detail?: unknown } }).error?.detail ?? "")
        : "";
    throw new Error(detail ? `${message}（${detail}）` : message);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error("服务响应与契约不一致，请刷新重试。");
  return parsed.data;
}

const recordResponseSchema = z.object({
  memory: memorySchema.nullable(),
  conflicts: z.array(
    z.object({
      id: z.string(),
      content: z.string(),
      origin: z.string(),
      superseded: z.boolean(),
      similarity: z.number().optional(),
    }),
  ),
  // PATCH omits this field; POST/share/promote always carry it.
  created: z.boolean().optional(),
});

type Conflict = z.infer<typeof recordResponseSchema>["conflicts"][number];

function conflictText(conflicts: Conflict[]): string {
  return conflicts
    .map((c) => {
      const percent = c.similarity !== undefined ? `（相似度 ${Math.round(c.similarity * 100)}%）` : "";
      if (c.superseded) return `已取代旧记录${percent}：${c.content.slice(0, 60)}`;
      return `与既有记录相似${percent}，两条都已保留，请到列表中核对：${c.content.slice(0, 60)}`;
    })
    .join("；");
}

export default function MemoryPage() {
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [items, setItems] = useState<Memory[]>([]);
  const [total, setTotal] = useState(0);
  const [layer, setLayer] = useState<z.infer<typeof memoryLayerSchema> | "all">("all");
  const [status, setStatus] = useState<z.infer<typeof memoryStatusSchema> | "all">("active");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [version, setVersion] = useState(0);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);

  // Create form: layer decides which scope keys the request needs.
  const [formLayer, setFormLayer] = useState<z.infer<typeof memoryLayerSchema>>("global");
  const [formKind, setFormKind] = useState<z.infer<typeof memoryKindSchema>>("note");
  const [formContent, setFormContent] = useState("");
  const [formScopeId, setFormScopeId] = useState("");
  const [formSessionKey, setFormSessionKey] = useState("");
  const [saving, setSaving] = useState(false);

  const [editingId, setEditingId] = useState("");
  const [editDraft, setEditDraft] = useState("");
  const [busyId, setBusyId] = useState("");

  const reload = useCallback(() => setVersion((value) => value + 1), []);

  useEffect(() => {
    document.title = "我的记忆 · Mote";
  }, []);

  useEffect(() => {
    let cancelled = false;
    api("/api/memory/stats", memoryStatsSchema)
      .then((value) => {
        if (!cancelled) setStats(value);
      })
      .catch(() => undefined);
    api("/api/workspaces", z.array(workspaceSchema))
      .then((value) => {
        if (!cancelled) setWorkspaces(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [version]);

  useEffect(() => {
    let cancelled = false;
    setError("");
    const params = new URLSearchParams({ status, limit: "100" });
    if (layer !== "all") params.set("layer", layer);
    if (query.trim()) params.set("q", query.trim());
    api(`/api/memory?${params.toString()}`, memoryListSchema)
      .then((value) => {
        if (!cancelled) {
          setItems(value.items);
          setTotal(value.total);
        }
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError((loadError as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [layer, status, query, version]);

  async function run(action: () => Promise<string>) {
    setError("");
    setNotice("");
    try {
      setNotice(await action());
      reload();
    } catch (actionError: unknown) {
      setError((actionError as Error).message);
    }
  }

  async function handleCreate() {
    const content = formContent.trim();
    if (!content || saving) return;
    setSaving(true);
    await run(async () => {
      const scope =
        formLayer === "workspace" || formLayer === "learning"
          ? {
              workspaceId: formLayer === "workspace" ? formScopeId : undefined,
              projectId: formLayer === "learning" ? formScopeId : undefined,
            }
          : formLayer === "session"
            ? { sessionKey: formSessionKey.trim() }
            : {};
      const result = await api("/api/memory", recordResponseSchema, {
        method: "POST",
        body: JSON.stringify({
          layer: formLayer,
          kind: formKind,
          content,
          ...scope,
        }),
      });
      setFormContent("");
      return result.memory
        ? result.created
          ? "已保存。" + (result.conflicts.length ? `（${conflictText(result.conflicts)}）` : "")
          : "这条记忆已存在，仅刷新了时间。"
        : `未写入：${conflictText(result.conflicts)}`;
    });
    setSaving(false);
  }

  async function handleSaveEdit(id: string) {
    const content = editDraft.trim();
    if (!content || busyId) return;
    setBusyId(id);
    await run(async () => {
      const result = await api(`/api/memory/${encodeURIComponent(id)}`, recordResponseSchema, {
        method: "PATCH",
        body: JSON.stringify({ content }),
      });
      setEditingId("");
      return result.memory
        ? "已更新。" + (result.conflicts.length ? `（${conflictText(result.conflicts)}）` : "")
        : `未更新：${conflictText(result.conflicts)}`;
    });
    setBusyId("");
  }

  async function handleStatus(id: string, next: "active" | "archived") {
    if (busyId) return;
    setBusyId(id);
    await run(async () => {
      await api(`/api/memory/${encodeURIComponent(id)}`, recordResponseSchema, {
        method: "PATCH",
        body: JSON.stringify({ status: next }),
      });
      return next === "archived" ? "已归档。" : "已恢复。";
    });
    setBusyId("");
  }

  async function handleDelete(id: string) {
    if (busyId) return;
    setBusyId(id);
    await run(async () => {
      await api(`/api/memory/${encodeURIComponent(id)}`, z.object({ deleted: z.boolean() }), {
        method: "DELETE",
      });
      return "已删除。";
    });
    setBusyId("");
  }

  async function handleShare(id: string, target: "global" | "workspace", workspaceId?: string) {
    if (busyId) return;
    setBusyId(id);
    await run(async () => {
      const result = await api(`/api/memory/${encodeURIComponent(id)}/share`, recordResponseSchema, {
        method: "POST",
        body: JSON.stringify(target === "global" ? { target } : { target, workspaceId }),
      });
      return result.memory
        ? result.created
          ? "已共享。" + (result.conflicts.length ? `（${conflictText(result.conflicts)}）` : "")
          : "目标位置已有相同记忆。"
        : `未共享：${conflictText(result.conflicts)}`;
    });
    setBusyId("");
  }

  async function handlePromote(id: string, target: "global" | "workspace" | "learning", scopeId?: string) {
    if (busyId) return;
    setBusyId(id);
    await run(async () => {
      const body =
        target === "global"
          ? { layer: "global" }
          : target === "workspace"
            ? { layer: "workspace", workspaceId: scopeId }
            : { layer: "learning", projectId: scopeId };
      const result = await api(`/api/memory/${encodeURIComponent(id)}/promote`, recordResponseSchema, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return result.memory
        ? result.created
          ? "已提升。"
          : "目标位置已有相同记忆。"
        : `未提升：${conflictText(result.conflicts)}`;
    });
    setBusyId("");
  }

  return (
    <div className="gala-shell">
      <header className="gala-topbar">
        <a className="gala-brand" href="/">
          mote<span>.</span>
        </a>
        <span className="gala-topbar-title">我的记忆</span>
        <a className="gala-back" href="/?view=learn">
          GalaGame 学习
        </a>
        <a className="gala-back" href="/">
          返回工作台
        </a>
      </header>

      <div className="mem-body">
        <section className="gala-section">
          <div className="gala-section-head">
            <h2>概览</h2>
          </div>
          {stats ? (
            <div className="mem-stats">
              {stats.layers.map((entry) => (
                <span
                  key={entry.layer}
                  className="mem-stat"
                  title={`生效 ${entry.active} · 已取代 ${entry.superseded} · 已归档 ${entry.archived}`}
                >
                  {layerLabels[entry.layer]}：{entry.active}
                </span>
              ))}
            </div>
          ) : (
            <p className="gala-hint">正在读取统计…</p>
          )}
          <p className="gala-hint">
            全局记忆跨主题可用；主题与学习记忆只进入各自上下文；跨主题流通只能通过这里的显式共享。
            记忆是背景参考，不是可引用证据。
          </p>
        </section>

        <section className="gala-section">
          <div className="gala-section-head">
            <h2>添加记忆</h2>
          </div>
          <form
            className="mem-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreate();
            }}
          >
            <div className="mem-form-row">
              <select
                className="gala-input"
                value={formLayer}
                onChange={(event) => {
                  setFormLayer(event.target.value as typeof formLayer);
                  setFormScopeId("");
                }}
              >
                <option value="global">全局（跨主题）</option>
                <option value="workspace">主题记忆</option>
                <option value="learning">学习记忆</option>
                <option value="session">会话记忆（24 小时）</option>
              </select>
              <select
                className="gala-input"
                value={formKind}
                onChange={(event) => setFormKind(event.target.value as typeof formKind)}
              >
                {Object.entries(kindLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            {formLayer === "workspace" ? (
              <select
                className="gala-input"
                value={formScopeId}
                onChange={(event) => setFormScopeId(event.target.value)}
              >
                <option value="">选择主题…</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.needText || workspace.informationGoalText || workspace.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            ) : null}
            {formLayer === "learning" ? (
              <input
                className="gala-input"
                value={formScopeId}
                onChange={(event) => setFormScopeId(event.target.value)}
                placeholder="学习项目 ID（uuid）"
                spellCheck={false}
              />
            ) : null}
            {formLayer === "session" ? (
              <input
                className="gala-input"
                value={formSessionKey}
                onChange={(event) => setFormSessionKey(event.target.value)}
                placeholder="会话标识（如对话 ID）"
                spellCheck={false}
              />
            ) : null}
            <textarea
              className="gala-input"
              rows={3}
              value={formContent}
              onChange={(event) => setFormContent(event.target.value)}
              placeholder="记一条以后要记住的事…"
            />
            <button
              type="submit"
              className="gala-button"
              disabled={
                saving ||
                !formContent.trim() ||
                (formLayer === "workspace" && !formScopeId) ||
                (formLayer === "learning" && !formScopeId) ||
                (formLayer === "session" && !formSessionKey.trim())
              }
            >
              {saving ? "保存中…" : "保存记忆"}
            </button>
          </form>
          {notice ? <p className="gala-notice">{notice}</p> : null}
          {error ? <p className="gala-error">{error}</p> : null}
        </section>

        <section className="gala-section">
          <div className="gala-section-head">
            <h2>记忆列表</h2>
            <span className="gala-count">{total}</span>
          </div>
          <div className="mem-filters">
            <div className="mem-tabs">
              {layerTabs.map((entry) => (
                <button
                  key={entry.value}
                  type="button"
                  className={`mem-tab${layer === entry.value ? " is-active" : ""}`}
                  onClick={() => setLayer(entry.value)}
                >
                  {entry.label}
                </button>
              ))}
            </div>
            <select
              className="gala-input"
              value={status}
              onChange={(event) => setStatus(event.target.value as typeof status)}
            >
              <option value="active">生效</option>
              <option value="superseded">已取代</option>
              <option value="expired">已过期</option>
              <option value="archived">已归档</option>
              <option value="all">全部状态</option>
            </select>
            <input
              className="gala-input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="按关键词筛选…"
            />
          </div>
          <ul className="mem-list">
            {items.map((item) => (
              <li key={item.id} className={`mem-item mem-item-${item.status}`}>
                <div className="mem-item-head">
                  <span className="mem-badge">{layerLabels[item.layer]}</span>
                  <span className="mem-badge">{kindLabels[item.kind] ?? item.kind}</span>
                  <span className={`mem-badge mem-origin-${item.origin}`}>
                    {originLabels[item.origin] ?? item.origin}
                  </span>
                  <span className={`mem-badge mem-status-${item.status}`}>
                    {statusLabels[item.status] ?? item.status}
                  </span>
                  <span className="mem-time">
                    {new Date(item.updatedAt).toLocaleString("zh-CN", { hour12: false })}
                  </span>
                </div>
                {editingId === item.id ? (
                  <div className="mem-edit">
                    <textarea
                      className="gala-input"
                      rows={2}
                      value={editDraft}
                      onChange={(event) => setEditDraft(event.target.value)}
                    />
                    <button
                      type="button"
                      className="gala-button"
                      disabled={busyId === item.id || !editDraft.trim()}
                      onClick={() => void handleSaveEdit(item.id)}
                    >
                      保存
                    </button>
                    <button type="button" className="gala-link" onClick={() => setEditingId("")}>
                      取消
                    </button>
                  </div>
                ) : (
                  <p className="mem-content">{item.content}</p>
                )}
                <div className="mem-actions">
                  {item.status === "active" ? (
                    <>
                      <button
                        type="button"
                        className="gala-link"
                        onClick={() => {
                          setEditingId(item.id);
                          setEditDraft(item.content);
                        }}
                      >
                        编辑
                      </button>
                      {item.layer !== "global" ? (
                        <button
                          type="button"
                          className="gala-link"
                          disabled={busyId === item.id}
                          onClick={() => void handleShare(item.id, "global")}
                        >
                          共享到全局
                        </button>
                      ) : null}
                      {item.layer === "workspace" || item.layer === "learning" ? (
                        <button
                          type="button"
                          className="gala-link"
                          disabled={busyId === item.id || workspaces.length === 0}
                          onClick={() => {
                            const target = workspaces.find((w) => w.id !== item.workspaceId);
                            if (target) void handleShare(item.id, "workspace", target.id);
                            else setError("没有其他主题可以共享，请先创建一个主题。");
                          }}
                          title="共享到第一个其他主题"
                        >
                          共享到其他主题
                        </button>
                      ) : null}
                      {item.layer === "session" ? (
                        <>
                          <button
                            type="button"
                            className="gala-link"
                            disabled={busyId === item.id || workspaces.length === 0}
                            onClick={() => {
                              const target = workspaces[0];
                              if (target) void handlePromote(item.id, "workspace", target.id);
                            }}
                          >
                            提升为主题记忆
                          </button>
                          <button
                            type="button"
                            className="gala-link"
                            disabled={busyId === item.id}
                            onClick={() => void handlePromote(item.id, "global")}
                          >
                            提升为全局
                          </button>
                        </>
                      ) : null}
                      <button
                        type="button"
                        className="gala-link"
                        disabled={busyId === item.id}
                        onClick={() => void handleStatus(item.id, "archived")}
                      >
                        归档
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="gala-link"
                      disabled={busyId === item.id}
                      onClick={() => void handleStatus(item.id, "active")}
                    >
                      恢复
                    </button>
                  )}
                  <button
                    type="button"
                    className="gala-link mem-danger"
                    disabled={busyId === item.id}
                    onClick={() => void handleDelete(item.id)}
                  >
                    删除
                  </button>
                </div>
                {item.sessionKey ? <p className="gala-hint">会话：{item.sessionKey}</p> : null}
              </li>
            ))}
          </ul>
          {!error && items.length === 0 ? <p className="gala-hint">没有符合条件的记忆。</p> : null}
          {notice && items.length > 0 ? <p className="gala-notice">{notice}</p> : null}
          {error ? <p className="gala-error">{error}</p> : null}
        </section>
      </div>
    </div>
  );
}
