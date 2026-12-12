/**
 * Left column: project list, absolute-path import form and the deterministic outline.
 * It owns no data fetching; selecting a project or unit only changes the URL state,
 * which the shell turns into requests. Learning progress marks (DESIGN.md §14) are
 * user-explicit LEARNING memories — the buttons call the memory-backed progress API.
 */
import type { GalaOutline, GalaProgress, GalaProject } from "@mote/contracts";

const kindLabel: Record<string, string> = {
  orientation: "定位",
  run: "运行",
  structure: "结构",
  // Document corpora (books, notes, manuals) get one unit per real heading.
  chapter: "章节",
  data: "数据",
  flow: "流程",
  mechanism: "机制",
  quality: "质量",
  gap: "差距",
};

const statusLabel: Record<string, string> = {
  importing: "索引中",
  ready: "就绪",
  failed: "失败",
};

const progressLabel: Record<string, string> = {
  not_started: "未开始",
  learning: "学习中",
  understood: "已理解",
  confused: "有疑问",
};

// Six-state understanding badges (tutor engine); unexposed shows nothing.
const understandingLabel: Record<string, string> = {
  learning: "学习中",
  partial: "部分理解",
  misconceived: "存在误解",
  mastered: "已理解",
  transferable: "可迁移",
};
const nextStepLabel: Record<string, string> = {
  misconception: "纠正误解",
  clarify: "澄清疑问",
  review: "复习巩固",
  continue: "继续学习",
  start: "开始学习",
};

export function UnitKindBadge({ kind }: { kind: string }) {
  return <span className={`gala-kind gala-kind-${kind}`}>{kindLabel[kind] ?? kind}</span>;
}

export type LearnLeftProps = {
  projects: GalaProject[];
  projectsLoading: boolean;
  projectsError: string;
  activeProjectId: string;
  onSelectProject: (projectId: string) => void;
  importPath: string;
  onImportPathChange: (value: string) => void;
  onImport: () => void;
  importing: boolean;
  importError: string;
  importNotice: string;
  reindexing: boolean;
  onReindex: () => void;
  outline: GalaOutline | null;
  outlineLoading: boolean;
  outlineError: string;
  activeUnitId: string;
  onSelectUnit: (unitId: string) => void;
  progress: GalaProgress | null;
  markingUnitId: string;
  onMarkProgress: (unitId: string, status: "learning" | "understood" | "confused") => void;
};

export function LearnLeft({
  projects,
  projectsLoading,
  projectsError,
  activeProjectId,
  onSelectProject,
  importPath,
  onImportPathChange,
  onImport,
  importing,
  importError,
  importNotice,
  reindexing,
  onReindex,
  outline,
  outlineLoading,
  outlineError,
  activeUnitId,
  onSelectUnit,
  progress,
  markingUnitId,
  onMarkProgress,
}: LearnLeftProps) {
  const activeProject = projects.find((project) => project.id === activeProjectId) ?? null;
  const units = outline?.units ?? [];
  const progressByUnit = new Map((progress?.units ?? []).map((entry) => [entry.unitId, entry]));
  const activeProgress = progressByUnit.get(activeUnitId) ?? null;

  return (
    <aside className="gala-left">
      <section className="gala-section">
        <div className="gala-section-head">
          <h2>学习项目</h2>
          <span className="gala-count">{projects.length}</span>
        </div>
        {projectsError ? <p className="gala-error">{projectsError}</p> : null}
        {projectsLoading && projects.length === 0 ? <p className="gala-hint">正在读取项目…</p> : null}
        {!projectsLoading && !projectsError && projects.length === 0 ? (
          <p className="gala-hint">还没有学习项目，在下面输入项目绝对路径导入一个。</p>
        ) : null}
        <div className="gala-project-list">
          {projects.map((project) => (
            <button
              type="button"
              key={project.id}
              className={`gala-project${project.id === activeProjectId ? " is-active" : ""}`}
              onClick={() => onSelectProject(project.id)}
              title={project.rootPath}
            >
              <span className="gala-project-name">{project.name || project.rootPath}</span>
              <span className="gala-project-meta">
                <span className={`gala-status gala-status-${project.status}`}>
                  {statusLabel[project.status] ?? project.status}
                </span>
                <span>
                  {project.stats.files} 文件 · {project.stats.units} 单元
                </span>
              </span>
            </button>
          ))}
        </div>
        {activeProject ? (
          <div className="gala-project-actions">
            <span className="gala-path" title={activeProject.rootPath}>
              {activeProject.rootPath}
            </span>
            <button type="button" className="gala-link" onClick={onReindex} disabled={reindexing}>
              {reindexing ? "重建中…" : "重建索引"}
            </button>
          </div>
        ) : null}
      </section>

      <section className="gala-section">
        <div className="gala-section-head">
          <h2>导入项目</h2>
        </div>
        <form
          className="gala-import"
          onSubmit={(event) => {
            event.preventDefault();
            onImport();
          }}
        >
          <label className="gala-label" htmlFor="gala-import-path">
            项目绝对路径
          </label>
          <input
            id="gala-import-path"
            className="gala-input"
            value={importPath}
            onChange={(event) => onImportPathChange(event.target.value)}
            placeholder={"例如 D:\\mote"}
            disabled={importing}
            spellCheck={false}
          />
          <button type="submit" className="gala-button" disabled={importing || !importPath.trim()}>
            {importing ? "正在建立索引…" : "导入并索引"}
          </button>
          {importing ? (
            <p className="gala-hint">首次导入需要读取并分析整个目录，通常 1–3 秒，请稍候。</p>
          ) : null}
          {importNotice ? <p className="gala-notice">{importNotice}</p> : null}
          {importError ? <p className="gala-error">{importError}</p> : null}
        </form>
      </section>

      <section className="gala-section gala-section-outline">
        <div className="gala-section-head">
          <h2>大纲</h2>
          <span className="gala-count">{units.length}</span>
        </div>
        {!activeProjectId ? <p className="gala-hint">选择项目后显示教学大纲。</p> : null}
        {outlineLoading && units.length === 0 ? <p className="gala-hint">正在生成大纲…</p> : null}
        {outlineError ? <p className="gala-error">{outlineError}</p> : null}
        {activeProjectId && !outlineLoading && !outlineError && units.length === 0 ? (
          <p className="gala-hint">这个项目还没有可用单元。</p>
        ) : null}
        <ol className="gala-outline">
          {units.map((unit) => {
            const unitProgress = progressByUnit.get(unit.id);
            // Prerequisite chain: the outline already encodes reading order via
            // dependsOn (chapter N depends on chapter N-1); surface it so the learner
            // sees the teaching path instead of an unordered list.
            const prereqId = unit.dependsOn?.find((id) => units.some((candidate) => candidate.id === id));
            const prereq = prereqId ? units.find((candidate) => candidate.id === prereqId) : null;
            return (
              <li key={unit.id}>
                <button
                  type="button"
                  className={`gala-unit${unit.id === activeUnitId ? " is-active" : ""}`}
                  onClick={() => onSelectUnit(unit.id)}
                >
                  <span className="gala-unit-index">{unit.order + 1}</span>
                  <span className="gala-unit-body">
                    <span className="gala-unit-title">{unit.title}</span>
                    <span className="gala-unit-meta">
                      <UnitKindBadge kind={unit.kind} />
                      <span>{unit.evidenceRefs.length} 条证据</span>
                      {prereq ? <span className="gala-prereq">前置：单元 {prereq.order + 1}</span> : null}
                      {unitProgress && unitProgress.understanding !== "unexposed" ? (
                        <span className={`gala-progress gala-progress-${unitProgress.status}`}>
                          {understandingLabel[unitProgress.understanding] ??
                            progressLabel[unitProgress.status]}
                        </span>
                      ) : null}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        {progress?.nextStep && activeProjectId ? (
          <div className="gala-next-step">
            <span className="gala-continue-label">下一步建议</span>
            <span className="gala-continue-target">
              {nextStepLabel[progress.nextStep.reason]} ·{" "}
              {units.find((candidate) => candidate.id === progress.nextStep?.unitId)?.title ?? ""}
            </span>
            <button
              type="button"
              className="gala-link"
              onClick={() => onSelectUnit(progress.nextStep!.unitId)}
            >
              去学习
            </button>
          </div>
        ) : null}
        {activeUnitId && activeProjectId ? (
          <div className="gala-progress-marks">
            <div className="gala-section-head">
              <h3>我的进度</h3>
              {activeProgress && activeProgress.status !== "not_started" ? (
                <span className={`gala-progress gala-progress-${activeProgress.status}`}>
                  {progressLabel[activeProgress.status]}
                </span>
              ) : null}
            </div>
            {progress?.lastActivity ? (
              <div className="gala-continue">
                <span className="gala-continue-label">继续学习</span>
                <span className="gala-continue-target">
                  {progress.lastActivity.unitId
                    ? `单元 ${
                        (outline?.units ?? []).find((u) => u.id === progress.lastActivity?.unitId)?.order !==
                        undefined
                          ? (outline?.units ?? []).find((u) => u.id === progress.lastActivity?.unitId)!
                              .order + 1
                          : ""
                      } · ${
                        progress.lastActivity.reason === "question"
                          ? "上次提问"
                          : progress.lastActivity.reason === "conversation"
                            ? "上次对话"
                            : "上次标记"
                      }`
                    : "上次活动（未关联单元）"}
                </span>
                {progress.lastActivity.unitId ? (
                  <button
                    type="button"
                    className="gala-link"
                    onClick={() => onSelectUnit(progress.lastActivity!.unitId!)}
                  >
                    去继续
                  </button>
                ) : null}
              </div>
            ) : null}
            {progress?.units.filter((entry) => entry.reviewDue).length ? (
              <div className="gala-review">
                <div className="gala-section-head">
                  <h4>建议复习</h4>
                </div>
                <ul>
                  {progress.units
                    .filter((entry) => entry.reviewDue)
                    .slice(0, 4)
                    .map((entry) => {
                      const unit = units.find((candidate) => candidate.id === entry.unitId);
                      return (
                        <li key={entry.unitId}>
                          <button
                            type="button"
                            className="gala-link"
                            onClick={() => onSelectUnit(entry.unitId)}
                          >
                            {unit ? `单元 ${unit.order + 1}：${unit.title}` : "一个已学单元"}
                          </button>
                        </li>
                      );
                    })}
                </ul>
                <p className="gala-hint">学完超过 7 天的单元会出现在这里——间隔复习比一次性记住更牢。</p>
              </div>
            ) : null}
            {progress?.openQuestions?.length ? (
              <div className="gala-open-questions">
                <div className="gala-section-head">
                  <h4>未解决的疑问</h4>
                  <span className="gala-count">{progress.openQuestions.length}</span>
                </div>
                <ul>
                  {progress.openQuestions.slice(0, 5).map((question, index) => (
                    <li key={`${question.askedAt}-${index}`} className="gala-open-question">
                      {question.content.replace(/^MEMTEST[-A-Z0-9]*\s*/, "").slice(0, 80)}
                    </li>
                  ))}
                </ul>
                <p className="gala-hint">提问会自动记录到这里，直到你把它们弄懂。</p>
              </div>
            ) : null}
            <div className="gala-progress-actions">
              {(["learning", "understood", "confused"] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  className="gala-link"
                  disabled={markingUnitId === activeUnitId}
                  onClick={() => onMarkProgress(activeUnitId, status)}
                >
                  {markingUnitId === activeUnitId ? "记录中…" : progressLabel[status]}
                </button>
              ))}
            </div>
            <p className="gala-hint">
              进度保存在统一记忆中：讲解与答疑会参考它调整起点，但它不是可引用证据。
              {activeProgress && activeProgress.questionCount > 0
                ? ` 本单元已记录 ${activeProgress.questionCount} 个疑问。`
                : ""}
            </p>
          </div>
        ) : null}
      </section>
    </aside>
  );
}
