/**
 * Left column: project list, absolute-path import form and the deterministic outline.
 * It owns no data fetching; selecting a project or unit only changes the URL state,
 * which the shell turns into requests.
 */
import type { GalaOutline, GalaProject } from "@mote/contracts";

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
}: LearnLeftProps) {
  const activeProject = projects.find((project) => project.id === activeProjectId) ?? null;
  const units = outline?.units ?? [];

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
          {units.map((unit) => (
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
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ol>
      </section>
    </aside>
  );
}
