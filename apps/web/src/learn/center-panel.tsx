/**
 * Middle column: search over the indexed project, the lesson (tabs 讲解 / 追问) and
 * the follow-up conversation. Lesson text is rendered with the local Markdown subset;
 * citation markers become buttons that hand the exact range to the shell.
 */
import { useRef } from "react";
import type {
  GalaCitation,
  GalaLesson,
  GalaMessage,
  GalaProject,
  GalaSearch,
  GalaSearchHit,
  GalaUnit,
} from "@mote/contracts";
import { Markdown, type CitationRef } from "./markdown";
import { UnitKindBadge } from "./left-panel";

const degradedLabel: Record<string, string> = {
  llm_failed: "模型调用失败",
  citation_invalid: "引用校验未通过",
  no_api_key: "未配置模型密钥",
};

/**
 * Human hover labels for citation markers: a mote citation shows its library
 * resource title (+ source workspace) instead of the synthetic path alone.
 */
function citationLabelsOf(citations: GalaCitation[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const citation of citations) {
    if (!citation.resourceTitle) continue;
    const where = citation.sourceWorkspace ? `，来自主题「${citation.sourceWorkspace}」` : "";
    labels[`${citation.path}:${citation.startLine}-${citation.endLine}`] =
      `${citation.resourceTitle}${where}`;
  }
  return labels;
}

export type LearnCenterProps = {
  project: GalaProject | null;
  unit: GalaUnit | null;
  tab: "lesson" | "ask";
  onTabChange: (tab: "lesson" | "ask") => void;
  lesson: GalaLesson | null;
  lessonLoading: boolean;
  lessonError: string;
  lessonMissing: boolean;
  generating: boolean;
  lessonMemoryUsed: number | null;
  askMemoryUsed: number | null;
  askMemoryItems: Array<{ layer: string; origin: string; content: string }>;
  llmAvailable: boolean;
  onGenerate: (regenerate: boolean) => void;
  onOpenEvidence: (ref: CitationRef) => void;
  searchText: string;
  onSearchTextChange: (value: string) => void;
  onSearch: () => void;
  searching: boolean;
  searchError: string;
  search: GalaSearch | null;
  onOpenSearchHit: (hit: GalaSearchHit) => void;
  messages: GalaMessage[];
  askDraft: string;
  onAskDraftChange: (value: string) => void;
  onAsk: () => void;
  asking: boolean;
  askError: string;
};

function ToolCalls({ message }: { message: GalaMessage }) {
  if (message.toolCalls.length === 0) return null;
  return (
    <div className="gala-tools">
      <div className="gala-tools-head">工具调用 {message.toolCalls.length} 次</div>
      {message.toolCalls.map((tool, index) => (
        <details key={`${message.id}-tool-${index}`} className="gala-tool">
          <summary>
            <span className="gala-tool-name">{tool.name}</span>
            <span className="gala-tool-summary">{tool.resultSummary || tool.input.slice(0, 90)}</span>
          </summary>
          <dl className="gala-tool-detail">
            <dt>输入</dt>
            <dd>
              <code>{tool.input}</code>
            </dd>
            <dt>结果</dt>
            <dd>{tool.resultSummary || "（无摘要）"}</dd>
          </dl>
        </details>
      ))}
    </div>
  );
}

export function LearnCenter({
  project,
  unit,
  tab,
  onTabChange,
  lesson,
  lessonLoading,
  lessonError,
  lessonMissing,
  generating,
  llmAvailable,
  onGenerate,
  onOpenEvidence,
  searchText,
  onSearchTextChange,
  onSearch,
  searching,
  searchError,
  search,
  onOpenSearchHit,
  messages,
  askDraft,
  onAskDraftChange,
  onAsk,
  asking,
  askError,
  lessonMemoryUsed,
  askMemoryUsed,
  askMemoryItems,
}: LearnCenterProps) {
  const composing = useRef(false);
  const canGenerate = llmAvailable && !generating && Boolean(project && unit);
  const canAsk = llmAvailable && !asking && askDraft.trim().length > 0;

  return (
    <main className="gala-center">
      <section className="gala-search" role="search">
        <div className="gala-search-form">
          <input
            className="gala-input"
            value={searchText}
            onChange={(event) => onSearchTextChange(event.target.value)}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              // An IME commit is not a search trigger.
              if (composing.current || event.nativeEvent.isComposing) return;
              event.preventDefault();
              onSearch();
            }}
            placeholder="搜索这个项目：符号、代码片段、文档标题…"
            spellCheck={false}
            aria-label="搜索项目内容"
          />
          <button
            type="button"
            className="gala-button"
            onClick={onSearch}
            disabled={searching || !project || !searchText.trim()}
          >
            {searching ? "搜索中…" : "搜索"}
          </button>
        </div>
        {searchError ? <p className="gala-error">{searchError}</p> : null}
        {search ? (
          <div className="gala-search-result">
            <div className="gala-search-meta">
              {search.hits.length === 0
                ? `没有命中（候选 ${search.totalCandidates} 段）`
                : `命中 ${search.hits.length} 条 / 候选 ${search.totalCandidates} 段`}
            </div>
            <ul className="gala-hits">
              {search.hits.map((hit, index) => (
                <li key={`${hit.path}:${hit.startLine}-${hit.endLine}-${index}`}>
                  <button type="button" className="gala-hit" onClick={() => onOpenSearchHit(hit)}>
                    <span className="gala-hit-head">
                      <span className="gala-hit-path">
                        {hit.path}:{hit.startLine}-{hit.endLine}
                      </span>
                      <span className="gala-hit-score">{hit.score.toFixed(2)}</span>
                    </span>
                    <span className="gala-hit-excerpt">{hit.excerpt.replace(/\s+/g, " ").slice(0, 180)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <div className="gala-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "lesson"}
          className={`gala-tab${tab === "lesson" ? " is-active" : ""}`}
          onClick={() => onTabChange("lesson")}
        >
          讲解
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "ask"}
          className={`gala-tab${tab === "ask" ? " is-active" : ""}`}
          onClick={() => onTabChange("ask")}
        >
          追问
        </button>
      </div>

      {tab === "lesson" ? (
        <section className="gala-lesson" role="tabpanel">
          {!project ? <p className="gala-empty">选择左侧项目开始学习。</p> : null}
          {project && !unit ? <p className="gala-empty">从左侧大纲选择一个单元，即可查看讲解。</p> : null}
          {unit ? (
            <header className="gala-lesson-head">
              <div className="gala-lesson-title-row">
                <h2>{unit.title}</h2>
                <UnitKindBadge kind={unit.kind} />
              </div>
              {lessonMemoryUsed !== null ? (
                <p className="gala-memory-note">
                  已参考记忆 {lessonMemoryUsed} 条（背景参考，不是可引用证据）
                </p>
              ) : null}
              {unit.summary ? <p className="gala-lesson-summary">{unit.summary}</p> : null}
              {unit.learningGoals.length ? (
                <ul className="gala-goals">
                  {unit.learningGoals.map((goal) => (
                    <li key={goal}>{goal}</li>
                  ))}
                </ul>
              ) : null}
              <div className="gala-lesson-actions">
                <button
                  type="button"
                  className="gala-button"
                  onClick={() => onGenerate(false)}
                  disabled={!canGenerate}
                  title={llmAvailable ? undefined : "未配置模型，无法生成讲解"}
                >
                  {generating ? "生成中…" : lesson ? "刷新讲解" : "生成讲解"}
                </button>
                {lesson ? (
                  <button
                    type="button"
                    className="gala-button gala-button-ghost"
                    onClick={() => onGenerate(true)}
                    disabled={!canGenerate}
                    title={llmAvailable ? undefined : "未配置模型，无法重新生成"}
                  >
                    重新生成
                  </button>
                ) : null}
                {!llmAvailable ? <span className="gala-hint">当前未配置模型，暂时不能生成讲解。</span> : null}
              </div>
              {lessonError ? <p className="gala-error">{lessonError}</p> : null}
              {lessonLoading ? <p className="gala-hint">正在读取讲解…</p> : null}
            </header>
          ) : null}

          {unit && !lessonLoading && !lesson && !lessonError && lessonMissing ? (
            <div className="gala-placeholder">
              <p>这个单元还没有讲解。</p>
              <p className="gala-hint">
                {llmAvailable
                  ? "点击「生成讲解」让模型基于已校验证据写一节。"
                  : "配置模型后即可生成；大纲、搜索与原文证据现在仍可用。"}
              </p>
            </div>
          ) : null}

          {lesson ? (
            <article className="gala-lesson-body">
              {lesson.degradedFrom ? (
                <div className="gala-degraded">
                  <strong>降级讲解：{degradedLabel[lesson.degradedFrom] ?? lesson.degradedFrom}</strong>
                  <p>本节的模型引用未能通过原文校验，因此正文只保留可核验的证据清单，不作为教学结论。</p>
                </div>
              ) : null}
              <Markdown
                text={lesson.body}
                onCitation={onOpenEvidence}
                citationLabels={citationLabelsOf(lesson.citations)}
              />
              <footer className="gala-lesson-foot">
                <span>
                  引用 {lesson.citations.filter((citation) => citation.valid).length}/
                  {lesson.citations.length} 通过校验
                </span>
                <span>
                  {lesson.model ? `模型 ${lesson.model.provider}/${lesson.model.id}` : "无模型信息"}
                </span>
                <span>{new Date(lesson.createdAt).toLocaleString("zh-CN")}</span>
              </footer>
            </article>
          ) : null}
        </section>
      ) : (
        <section className="gala-ask" role="tabpanel">
          {!unit ? <p className="gala-empty">先在左侧选择一个单元，再针对它追问。</p> : null}
          {unit ? (
            <div className="gala-ask-head">
              关于「{unit.title}」的追问
              <span className="gala-hint">回答会引用可核验的原文区间，点击角标查看证据。</span>
              {askMemoryUsed !== null ? (
                <details className="gala-memory-note">
                  <summary>上一轮已参考记忆 {askMemoryUsed} 条（背景参考，不是可引用证据）</summary>
                  {askMemoryItems.length ? (
                    <ul>
                      {askMemoryItems.map((item, index) => (
                        <li key={`${index}-${item.layer}`}>
                          [{item.layer === "global" ? "全局" : item.layer === "session" ? "会话" : "学习"}·
                          {item.origin === "ai" ? "AI记录" : item.origin === "shared" ? "共享" : "用户"}]{" "}
                          {item.content}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </details>
              ) : null}
            </div>
          ) : null}
          <div className="gala-messages">
            {messages.length === 0 ? (
              <p className="gala-hint">
                {llmAvailable
                  ? "还没有消息。问一个具体问题，例如「这个模块的边界是怎么划分的？」，老师会先检索再回答。"
                  : "当前未配置模型，追问不可用；大纲、搜索与原文证据仍可用。"}
              </p>
            ) : null}
            {messages.map((message) => (
              <div key={message.id} className={`gala-message gala-message-${message.role}`}>
                <div className="gala-message-role">{message.role === "user" ? "你" : "老师"}</div>
                <div className="gala-message-body">
                  {message.role === "assistant" ? (
                    <Markdown
                      text={message.text}
                      onCitation={onOpenEvidence}
                      citationLabels={citationLabelsOf(message.citations)}
                    />
                  ) : (
                    <p className="gala-user-text">{message.text}</p>
                  )}
                  <ToolCalls message={message} />
                </div>
              </div>
            ))}
            {asking ? <p className="gala-hint">老师正在检索并作答…</p> : null}
          </div>
          {askError ? <p className="gala-error">{askError}</p> : null}
          <form
            className="gala-composer"
            onSubmit={(event) => {
              event.preventDefault();
              onAsk();
            }}
          >
            <textarea
              className="gala-textarea"
              value={askDraft}
              onChange={(event) => onAskDraftChange(event.target.value)}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey) return;
                if (composing.current || event.nativeEvent.isComposing) return;
                event.preventDefault();
                onAsk();
              }}
              rows={3}
              placeholder={
                llmAvailable
                  ? "追问这个单元里的细节…（Enter 发送，Shift+Enter 换行）"
                  : "未配置模型，暂时不能追问"
              }
              disabled={!llmAvailable}
              aria-label="追问输入框"
            />
            <div className="gala-composer-foot">
              <span className="gala-hint">回答只基于已索引的项目原文。</span>
              <button
                type="submit"
                className="gala-button"
                disabled={!canAsk}
                title={llmAvailable ? undefined : "未配置模型，无法发送"}
              >
                {asking ? "发送中…" : "发送"}
              </button>
            </div>
          </form>
        </section>
      )}
    </main>
  );
}
