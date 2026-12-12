/**
 * GalaGame learning view (/?view=learn). This is a UI access layer over the already
 * running learning API: projects, deterministic outline, verified lessons, follow-up
 * Q&A and evidence. All state that survives a refresh lives in the URL
 * (?view=learn&project=<id>&unit=<id>); everything else is derived from the API.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GalaEvidence,
  GalaLesson,
  GalaMessage,
  GalaOutline,
  GalaProgress,
  GalaProject,
  GalaSearch,
  GalaSearchHit,
  GalaUnit,
} from "@mote/contracts";
import { GalaApiError, galaApi, type GalaFiles, type GalaImportReport, type GalaStatus } from "./gala-api";
import { LearnCenter } from "./center-panel";
import { LearnLeft } from "./left-panel";
import { LearnRight } from "./right-panel";
import type { CitationRef } from "./markdown";

type LearnRoute = { projectId: string; unitId: string };

function readRoute(): LearnRoute {
  const params = new URLSearchParams(location.search);
  return { projectId: params.get("project") ?? "", unitId: params.get("unit") ?? "" };
}

function describeError(error: unknown): string {
  if (error instanceof GalaApiError) {
    return error.detail ? `${error.message}（${error.detail}）` : error.message;
  }
  if (error instanceof Error) return error.message;
  return "请求失败，请稍后重试。";
}

function importSummary(report: GalaImportReport): string {
  const parts = [`已导入 ${report.project.name || report.project.rootPath}`];
  parts.push(`${report.project.stats.files} 个文件`);
  parts.push(`${report.project.stats.units} 个单元`);
  if (typeof report.durationMs === "number") parts.push(`耗时 ${report.durationMs} ms`);
  if (report.ignored) {
    const ignored = Object.values(report.ignored).reduce((total, count) => total + count, 0);
    parts.push(`忽略 ${ignored} 项`);
  }
  if (report.truncated) parts.push("目录过大，已截断");
  return parts.join(" · ");
}

export default function GalaGame() {
  const [route, setRoute] = useState<LearnRoute>(readRoute);

  const [status, setStatus] = useState<GalaStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [statusRetry, setStatusRetry] = useState(0);

  const [projects, setProjects] = useState<GalaProject[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState("");
  const [projectsVersion, setProjectsVersion] = useState(0);

  const [outline, setOutline] = useState<GalaOutline | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState("");
  const [files, setFiles] = useState<GalaFiles | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [lesson, setLesson] = useState<GalaLesson | null>(null);
  const [lessonLoading, setLessonLoading] = useState(false);
  const [lessonError, setLessonError] = useState("");
  const [lessonMissing, setLessonMissing] = useState(false);
  const [generating, setGenerating] = useState(false);
  // Transparency (DESIGN.md §14): show how many memory rows actually joined the
  // prompt, so the learner can see memory working instead of guessing.
  const [lessonMemoryUsed, setLessonMemoryUsed] = useState<number | null>(null);
  const [askMemoryUsed, setAskMemoryUsed] = useState<number | null>(null);
  const [askMemoryItems, setAskMemoryItems] = useState<
    Array<{ layer: string; origin: string; content: string }>
  >([]);

  const [evidence, setEvidence] = useState<GalaEvidence | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const [evidenceError, setEvidenceError] = useState("");
  const evidenceSeq = useRef(0);

  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState<GalaSearch | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");

  const [tab, setTab] = useState<"lesson" | "ask">("lesson");
  const [messages, setMessages] = useState<GalaMessage[]>([]);
  const [conversationId, setConversationId] = useState("");
  const [askDraft, setAskDraft] = useState("");
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState("");

  const [importPath, setImportPath] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const [importNotice, setImportNotice] = useState("");
  const [reindexing, setReindexing] = useState(false);

  // Learning progress (DESIGN.md §14): user-explicit unit marks stored as LEARNING
  // memories; reload after every mark so the outline badges reflect the store.
  const [progress, setProgress] = useState<GalaProgress | null>(null);
  const [markingUnitId, setMarkingUnitId] = useState("");

  const writeRoute = useCallback((next: LearnRoute, mode: "push" | "replace") => {
    const params = new URLSearchParams(location.search);
    params.set("view", "learn");
    if (next.projectId) params.set("project", next.projectId);
    else params.delete("project");
    if (next.unitId) params.set("unit", next.unitId);
    else params.delete("unit");
    const target = `?${params.toString()}`;
    if (mode === "push") history.pushState({}, "", target);
    else history.replaceState({}, "", target);
    setRoute(next);
  }, []);

  const project = projects.find((candidate) => candidate.id === route.projectId) ?? null;
  const unit: GalaUnit | null = outline?.units.find((candidate) => candidate.id === route.unitId) ?? null;
  const llmAvailable = status?.llm.available === true;
  const llmReason = status && status.llm.available === false ? (status.llm.reason ?? "") : "";

  // Browser back/forward is the only other writer of the route.
  useEffect(() => {
    const onPopState = () => setRoute(readRoute());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    document.title = "GalaGame 学习 · Mote";
  }, []);

  // Model availability decides whether lesson generation and Q&A are offered at all.
  useEffect(() => {
    let cancelled = false;
    setStatusError("");
    galaApi
      .status()
      .then((value) => {
        if (!cancelled) setStatus(value);
      })
      .catch((error: unknown) => {
        if (!cancelled) setStatusError(describeError(error));
      });
    return () => {
      cancelled = true;
    };
  }, [statusRetry]);

  useEffect(() => {
    let cancelled = false;
    setProjectsLoading(true);
    galaApi
      .listProjects()
      .then((list) => {
        if (cancelled) return;
        setProjects(list);
        setProjectsError("");
      })
      .catch((error: unknown) => {
        if (!cancelled) setProjectsError(describeError(error));
      })
      .finally(() => {
        if (!cancelled) setProjectsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectsVersion]);

  // The URL is the selection authority; a stale/absent project id falls back to the
  // first indexed project, and the fallback is written back so a refresh keeps it.
  useEffect(() => {
    if (projectsLoading) return;
    if (route.projectId) {
      if (projects.length > 0 && !projects.some((candidate) => candidate.id === route.projectId)) {
        const first = projects[0];
        if (first) writeRoute({ projectId: first.id, unitId: "" }, "replace");
      }
      return;
    }
    const first = projects[0];
    if (first) writeRoute({ projectId: first.id, unitId: "" }, "replace");
  }, [projects, projectsLoading, route.projectId, writeRoute]);

  useEffect(() => {
    if (!route.projectId) {
      setOutline(null);
      setFiles(null);
      setOutlineError("");
      return;
    }
    let cancelled = false;
    const projectId = route.projectId;
    setOutlineLoading(true);
    setOutlineError("");
    galaApi
      .outline(projectId)
      .then((value) => {
        if (cancelled) return;
        setOutline(value);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setOutline(null);
        setOutlineError(describeError(error));
      })
      .finally(() => {
        if (!cancelled) setOutlineLoading(false);
      });
    galaApi
      .files(projectId)
      .then((value) => {
        if (!cancelled) setFiles(value);
      })
      .catch(() => {
        if (!cancelled) setFiles(null);
      });
    galaApi
      .progress(projectId)
      .then((value) => {
        if (!cancelled) setProgress(value);
      })
      .catch(() => {
        if (!cancelled) setProgress(null);
      });
    return () => {
      cancelled = true;
    };
  }, [route.projectId, reloadKey]);

  // Keep the selected unit consistent with the loaded outline.
  useEffect(() => {
    if (!outline || outline.projectId !== route.projectId) return;
    if (outline.units.some((candidate) => candidate.id === route.unitId)) return;
    const first = outline.units[0];
    writeRoute({ projectId: outline.projectId, unitId: first ? first.id : "" }, "replace");
  }, [outline, route.projectId, route.unitId, writeRoute]);

  useEffect(() => {
    if (!route.projectId || !route.unitId) {
      setLesson(null);
      setLessonError("");
      setLessonMissing(false);
      return;
    }
    let cancelled = false;
    const { projectId, unitId } = route;
    setLessonLoading(true);
    setLessonError("");
    setLessonMissing(false);
    galaApi
      .lesson(projectId, unitId)
      .then((value) => {
        if (!cancelled) setLesson(value);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLesson(null);
        if (error instanceof GalaApiError && error.status === 404) setLessonMissing(true);
        else setLessonError(describeError(error));
      })
      .finally(() => {
        if (!cancelled) setLessonLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [route.projectId, route.unitId, reloadKey]);

  // Selection-scoped state must not leak across projects or units.
  useEffect(() => {
    evidenceSeq.current += 1;
    setEvidence(null);
    setEvidenceError("");
    setEvidenceLoading(false);
    setSearch(null);
    setSearchText("");
    setSearchError("");
  }, [route.projectId]);

  useEffect(() => {
    setMessages([]);
    setConversationId("");
    setAskError("");
    setAskDraft("");
    // A stale badge from another conversation would be a lie about this one.
    setAskMemoryUsed(null);
    setAskMemoryItems([]);
  }, [route.projectId, route.unitId]);

  async function openEvidence(ref: CitationRef) {
    const projectId = route.projectId;
    if (!projectId) return;
    evidenceSeq.current += 1;
    const seq = evidenceSeq.current;
    setEvidenceLoading(true);
    setEvidenceError("");
    try {
      const value = await galaApi.evidence(projectId, ref.path, ref.startLine, ref.endLine);
      if (seq === evidenceSeq.current) setEvidence(value);
    } catch (error) {
      if (seq !== evidenceSeq.current) return;
      setEvidence(null);
      setEvidenceError(describeError(error));
    } finally {
      if (seq === evidenceSeq.current) setEvidenceLoading(false);
    }
  }

  function openSearchHit(hit: GalaSearchHit) {
    void openEvidence({ path: hit.path, startLine: hit.startLine, endLine: hit.endLine });
  }

  async function handleSearch() {
    const projectId = route.projectId;
    const query = searchText.trim();
    if (!projectId || !query || searching) return;
    setSearching(true);
    setSearchError("");
    try {
      setSearch(await galaApi.search(projectId, query, 8));
    } catch (error) {
      setSearch(null);
      setSearchError(describeError(error));
    } finally {
      setSearching(false);
    }
  }

  async function handleGenerate(regenerate: boolean) {
    const projectId = route.projectId;
    const unitId = route.unitId;
    if (!projectId || !unitId || generating || !llmAvailable) return;
    setGenerating(true);
    setLessonError("");
    try {
      const result = await galaApi.generateLesson(projectId, unitId, regenerate);
      setLesson(result.lesson);
      setLessonMemoryUsed(result.memoryUsed);
      setLessonMissing(false);
    } catch (error) {
      if (error instanceof GalaApiError && error.code === "llm_unavailable") {
        setLessonError(`当前无法生成讲解：${error.message}${error.detail ? `（${error.detail}）` : ""}`);
      } else {
        setLessonError(describeError(error));
      }
    } finally {
      setGenerating(false);
    }
  }

  async function handleAsk() {
    const projectId = route.projectId;
    const unitId = route.unitId;
    const text = askDraft.trim();
    if (!projectId || !unitId || !text || asking || !llmAvailable) return;
    setAsking(true);
    setAskError("");
    let conversation = conversationId;
    try {
      if (!conversation) {
        const created = await galaApi.createConversation(projectId, unitId);
        conversation = created.id;
        setConversationId(created.id);
        setMessages(created.messages);
      }
      const result = await galaApi.sendMessage(projectId, conversation, text);
      setMessages((current) => [...current, result.userMessage, result.assistantMessage]);
      setAskMemoryUsed(result.memoryUsed);
      setAskMemoryItems(result.memoryItems);
      setAskDraft("");
    } catch (error) {
      setAskError(describeError(error));
      if (conversation) {
        // The server may have stored the user message before the model failed; re-sync.
        try {
          const fresh = await galaApi.conversation(projectId, conversation);
          setMessages(fresh.messages);
        } catch {
          // Keep the error already shown; the conversation is still usable later.
        }
      }
    } finally {
      setAsking(false);
    }
  }

  async function handleImport() {
    const rootPath = importPath.trim();
    if (!rootPath || importing) return;
    setImporting(true);
    setImportError("");
    setImportNotice("");
    try {
      const report = await galaApi.importProject(rootPath);
      setImportNotice(importSummary(report));
      setProjectsVersion((value) => value + 1);
      writeRoute({ projectId: report.project.id, unitId: "" }, "push");
      setImportPath("");
    } catch (error) {
      setImportError(describeError(error));
    } finally {
      setImporting(false);
    }
  }

  async function handleReindex() {
    const projectId = route.projectId;
    if (!projectId || reindexing) return;
    setReindexing(true);
    setImportError("");
    setImportNotice("");
    try {
      const result = await galaApi.reindexProject(projectId);
      setImportNotice(
        `已重建索引：${result.project.stats.files} 个文件 · ${result.project.stats.units} 个单元`,
      );
      setProjectsVersion((value) => value + 1);
      setReloadKey((value) => value + 1);
      evidenceSeq.current += 1;
      setEvidence(null);
      setEvidenceError("");
      writeRoute({ projectId, unitId: "" }, "replace");
    } catch (error) {
      setImportError(describeError(error));
    } finally {
      setReindexing(false);
    }
  }

  async function handleMarkProgress(unitId: string, status: "learning" | "understood" | "confused") {
    const projectId = route.projectId;
    if (!projectId || !unitId || markingUnitId) return;
    setMarkingUnitId(unitId);
    try {
      await galaApi.markProgress(projectId, unitId, status);
      setProgress(await galaApi.progress(projectId));
    } catch (error) {
      setImportError(describeError(error));
    } finally {
      setMarkingUnitId("");
    }
  }

  return (
    <div className="gala-shell">
      <header className="gala-topbar">
        <a className="gala-brand" href="/">
          mote<span>.</span>
        </a>
        <span className="gala-topbar-title">GalaGame 学习</span>
        <span className={`gala-model${llmAvailable ? " is-ok" : " is-off"}`}>
          {status === null && !statusError ? "检查模型…" : null}
          {statusError ? "模型状态未知" : null}
          {status && llmAvailable
            ? `模型可用${status.llm.available && status.llm.model ? `：${status.llm.model.provider}/${status.llm.model.id}` : ""}`
            : null}
          {status && !llmAvailable ? "模型不可用" : null}
        </span>
        <a className="gala-back" href="/?view=memory">
          我的记忆
        </a>
        <a className="gala-back" href="/">
          返回工作台
        </a>
      </header>

      {status && !llmAvailable ? (
        <div className="gala-banner" role="status">
          <strong>当前未配置模型：讲解与追问不可用，大纲/搜索/证据仍可用</strong>
          {llmReason ? <span className="gala-banner-reason">{llmReason}</span> : null}
        </div>
      ) : null}
      {statusError ? (
        <div className="gala-banner is-error" role="status">
          <strong>无法读取模型状态：{statusError}</strong>
          <button type="button" className="gala-link" onClick={() => setStatusRetry((value) => value + 1)}>
            重试
          </button>
        </div>
      ) : null}

      <div className="gala-body">
        <LearnLeft
          projects={projects}
          projectsLoading={projectsLoading}
          projectsError={projectsError}
          activeProjectId={route.projectId}
          onSelectProject={(projectId) => writeRoute({ projectId, unitId: "" }, "push")}
          importPath={importPath}
          onImportPathChange={setImportPath}
          onImport={() => void handleImport()}
          importing={importing}
          importError={importError}
          importNotice={importNotice}
          reindexing={reindexing}
          onReindex={() => void handleReindex()}
          outline={outline}
          outlineLoading={outlineLoading}
          outlineError={outlineError}
          activeUnitId={route.unitId}
          onSelectUnit={(unitId) => writeRoute({ projectId: route.projectId, unitId }, "push")}
          progress={progress}
          markingUnitId={markingUnitId}
          onMarkProgress={(unitId, status) => void handleMarkProgress(unitId, status)}
        />
        <LearnCenter
          project={project}
          unit={unit}
          tab={tab}
          onTabChange={setTab}
          lesson={lesson}
          lessonLoading={lessonLoading}
          lessonError={lessonError}
          lessonMissing={lessonMissing}
          generating={generating}
          lessonMemoryUsed={lessonMemoryUsed}
          askMemoryUsed={askMemoryUsed}
          askMemoryItems={askMemoryItems}
          llmAvailable={llmAvailable}
          onGenerate={(regenerate) => void handleGenerate(regenerate)}
          onOpenEvidence={(ref) => void openEvidence(ref)}
          searchText={searchText}
          onSearchTextChange={setSearchText}
          onSearch={() => void handleSearch()}
          searching={searching}
          searchError={searchError}
          search={search}
          onOpenSearchHit={openSearchHit}
          messages={messages}
          askDraft={askDraft}
          onAskDraftChange={setAskDraft}
          onAsk={() => void handleAsk()}
          asking={asking}
          askError={askError}
        />
        <LearnRight
          project={project}
          evidence={evidence}
          evidenceLoading={evidenceLoading}
          evidenceError={evidenceError}
          files={files}
        />
      </div>
    </div>
  );
}
