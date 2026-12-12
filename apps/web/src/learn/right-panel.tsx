/**
 * Right column: the exact source range behind whatever was clicked, with line numbers,
 * a stale warning when the indexed hash no longer matches the file on disk, and copy
 * affordances. With no selection it shows the project's file-role overview instead of
 * an empty box.
 */
import { useEffect, useRef, useState } from "react";
import type { GalaEvidence, GalaProject } from "@mote/contracts";
import type { GalaFiles } from "./gala-api";

const roleLabel: Record<string, string> = {
  source: "源码",
  doc: "文档",
  config: "配置",
  test: "测试",
  generated: "生成",
  vendor: "第三方",
  asset: "资源",
  unknown: "未分类",
};

export type LearnRightProps = {
  project: GalaProject | null;
  evidence: GalaEvidence | null;
  evidenceLoading: boolean;
  evidenceError: string;
  files: GalaFiles | null;
};

function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("done");
    } catch {
      setState("failed");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 1600);
  }

  return (
    <button type="button" className="gala-button gala-button-ghost" onClick={() => void copy()}>
      {state === "done" ? "已复制" : state === "failed" ? "复制失败" : label}
    </button>
  );
}

export function LearnRight({ project, evidence, evidenceLoading, evidenceError, files }: LearnRightProps) {
  const lines = evidence ? evidence.content.split("\n") : [];

  return (
    <aside className="gala-right">
      <div className="gala-section-head">
        <h2>证据</h2>
        {evidence ? <span className="gala-count">{evidence.fileLines} 行文件</span> : null}
      </div>

      {evidenceLoading ? <p className="gala-hint">正在读取原文…</p> : null}
      {evidenceError ? <p className="gala-error">{evidenceError}</p> : null}

      {evidence ? (
        <div className="gala-evidence">
          <div className="gala-evidence-head">
            {evidence.resourceTitle ? (
              <span className="gala-evidence-title" title={evidence.path}>
                {evidence.resourceTitle}
                {evidence.sourceWorkspace ? (
                  <span className="gala-evidence-workspace">主题「{evidence.sourceWorkspace}」</span>
                ) : null}
              </span>
            ) : null}
            <span className="gala-evidence-path" title={evidence.path}>
              {evidence.path}
            </span>
            <span className="gala-evidence-range">
              L{evidence.startLine}–L{evidence.endLine}
            </span>
          </div>
          <div className="gala-evidence-actions">
            <CopyButton text={evidence.content} label="复制原文" />
            <CopyButton
              text={`[${evidence.path}:${evidence.startLine}-${evidence.endLine}]`}
              label="复制引用"
            />
            <span className="gala-hash" title={`sha256 ${evidence.sha256}`}>
              sha256 {evidence.sha256.slice(0, 12)}…
            </span>
          </div>
          {evidence.stale ? (
            <p className="gala-stale">
              {evidence.resourceTitle
                ? `资料快照在上次索引后已更新：索引哈希为 ${evidence.expected.slice(0, 12)}…，当前为 ${evidence.sha256.slice(0, 12)}…。以下原文来自资料库最新快照，重新导入学习项目可让引用恢复校验。旧引用不会被静默改指新内容。`
                : `文件在上次索引后已修改：索引哈希为 ${evidence.expected.slice(0, 12)}…，当前为 ${evidence.sha256.slice(0, 12)}…。以下原文来自磁盘最新内容，重建索引可让引用恢复校验。`}
            </p>
          ) : null}
          <div className="gala-code">
            {lines.map((line, index) => (
              <div className="gala-code-line" key={index}>
                <span className="gala-line-no">{evidence.startLine + index}</span>
                <span className="gala-line-text">{line === "" ? " " : line}</span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="gala-evidence-empty">
          <p className="gala-hint">点击讲解或回答里的引用角标、或搜索结果，这里会显示带行号的原文。</p>
          {project && files ? (
            <div className="gala-files">
              <div className="gala-files-head">
                已索引文件 <strong>{files.total}</strong>
              </div>
              <div className="gala-file-groups">
                {files.groups.map((group) => (
                  <span key={group.role} className="gala-file-group">
                    {roleLabel[group.role] ?? group.role} {group.count}
                  </span>
                ))}
              </div>
              <p className="gala-hint">项目根目录：{project.rootPath}</p>
            </div>
          ) : null}
        </div>
      )}
    </aside>
  );
}
