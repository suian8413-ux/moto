import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { InspectorComponent, InspectorRun } from "@mote/contracts";

const groups = [
  { id: "workbench", label: "Mote 工作台", x: 54, y: 184, width: 220, height: 220 },
  { id: "runtime", label: "运行基础", x: 344, y: 104, width: 360, height: 500 },
  { id: "explorer", label: "Explorer", x: 764, y: 184, width: 370, height: 340 },
];
const nodes: Record<string, { x: number; y: number; label: string }> = {
  web: { x: 164, y: 300, label: "工作台前端" },
  api: { x: 454, y: 250, label: "业务 API" },
  queue: { x: 564, y: 388, label: "pg-boss" },
  worker: { x: 454, y: 520, label: "Worker" },
  postgres: { x: 624, y: 250, label: "PostgreSQL" },
  "explorer.search": { x: 862, y: 258, label: "Search" },
  "explorer.fetch": { x: 1030, y: 258, label: "Read" },
  "explorer.plan": { x: 946, y: 339, label: "Plan" },
  "explorer.explore": { x: 862, y: 420, label: "Explore" },
  "explorer.assess": { x: 1030, y: 420, label: "Explorer 评价" },
};
const edges = [
  { id: "web-api", d: "M226 300 C330 300 360 250 392 250" },
  { id: "api-db", d: "M516 250 H562" },
  { id: "api-queue", d: "M454 280 C454 330 520 335 550 358" },
  { id: "queue-worker", d: "M550 418 C520 470 480 478 454 490" },
  { id: "worker-db", d: "M516 520 C590 520 624 430 624 280" },
  { id: "worker-search", d: "M516 520 C640 520 700 258 800 258", operation: "explorer.search" },
  { id: "worker-fetch", d: "M516 520 C720 600 880 300 968 258", operation: "explorer.fetch" },
  { id: "worker-plan", d: "M516 520 C660 500 780 339 884 339", operation: "explorer.plan" },
  { id: "worker-explore", d: "M516 520 C620 560 720 420 800 420", operation: "explorer.explore" },
  { id: "worker-assess", d: "M516 520 C700 560 860 430 968 420", operation: "explorer.assess" },
];

export const statusText: Record<InspectorComponent["status"], string> = {
  healthy: "最近正常",
  active: "进行中",
  degraded: "最近失败",
  unavailable: "不可用",
  stale: "观测过期",
  unknown: "暂无观测",
  not_instrumented: "未接入",
};
export const statusSymbol: Record<InspectorComponent["status"], string> = {
  healthy: "●",
  active: "◉",
  degraded: "!",
  unavailable: "×",
  stale: "◷",
  unknown: "○",
  not_instrumented: "—",
};

export function SystemMap({
  components,
  selected,
  live,
  runs,
  observedAt,
  scope,
  onSelect,
  onOpenExplorer,
}: {
  components: InspectorComponent[];
  selected: string | null;
  live: boolean;
  runs: InspectorRun[];
  observedAt: string;
  scope: string;
  onSelect: (id: string) => void;
  onOpenExplorer: () => void;
}) {
  const [camera, setCamera] = useState({ zoom: 1, x: 0, y: 0 });
  const zoom = camera.zoom;
  const viewport = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const compact = zoom < 0.88;
  const previous = useRef<{ scope: string; keys: Set<string> } | null>(null);
  const [pulse, setPulse] = useState<{ stamp: string; count: number }>();
  useEffect(() => {
    if (!live || document.hidden) {
      previous.current = null;
      setPulse(undefined);
      return;
    }
    const last = previous.current;
    const entries = runs.flatMap(({ id, transfers }) =>
      transfers.map(({ at, ref, kind }) => ({ at, key: `${id}:${kind}:${ref.id}:${ref.snapshotId ?? ""}` })),
    );
    previous.current = { scope, keys: new Set(entries.map(({ key }) => key)) };
    if (last?.scope !== scope) {
      setPulse(undefined);
      return;
    }
    const recent = Date.parse(observedAt) - 10_000;
    const count = entries.filter(({ key, at }) => !last.keys.has(key) && Date.parse(at) >= recent).length;
    if (count) setPulse({ stamp: observedAt, count });
  }, [live, observedAt, runs, scope]);
  useEffect(() => {
    const reset = () => {
      if (document.hidden) {
        previous.current = null;
        setPulse(undefined);
      }
    };
    document.addEventListener("visibilitychange", reset);
    return () => document.removeEventListener("visibilitychange", reset);
  }, []);
  useEffect(() => {
    if (!pulse) return;
    const timeout = setTimeout(() => setPulse(undefined), 2000);
    return () => clearTimeout(timeout);
  }, [pulse]);
  const delivered = live ? (pulse?.count ?? 0) : 0;
  function zoomAt(factor: number, x = 594, y = 345) {
    setCamera((current) => {
      const next = Math.max(0.58, Math.min(2, current.zoom * factor));
      const ratio = next / current.zoom;
      return {
        zoom: next,
        x: (x - 594) * (1 - ratio) + current.x * ratio,
        y: (y - 345) * (1 - ratio) + current.y * ratio,
      };
    });
  }
  useEffect(() => {
    const element = viewport.current!;
    function wheel(event: globalThis.WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return;
      const inverse = svg.current?.getScreenCTM()?.inverse();
      if (!inverse) return;
      event.preventDefault();
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(inverse);
      zoomAt(event.deltaY < 0 ? 1.1 : 1 / 1.1, point.x, point.y);
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);
  const drag = useRef<{ x: number; y: number; startX: number; startY: number; scale: number } | null>(null);
  const componentById = new Map(components.map((item) => [item.id, item]));
  const activeOperations = new Set(
    components.filter((item) => live && item.status === "active").map((item) => item.id),
  );
  // Operations without a canvas node are still real work; naming them beats hiding them.
  const unmapped = components.filter(
    (item) => item.id.startsWith("explorer.") && !Object.hasOwn(nodes, item.id),
  );

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest("[data-map-node]"))
      return;
    const scale = svg.current?.getScreenCTM()?.a;
    if (!scale) return;
    drag.current = { x: event.clientX, y: event.clientY, startX: camera.x, startY: camera.y, scale };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || !event.isPrimary) return;
    setCamera((current) => ({
      ...current,
      x: start.startX + (event.clientX - start.x) / start.scale,
      y: start.startY + (event.clientY - start.y) / start.scale,
    }));
  }
  function pointerUp() {
    drag.current = null;
  }
  function pan(dx: number, dy: number) {
    setCamera((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
  }

  return (
    <section className="map-panel" aria-labelledby="map-title">
      <div className="section-head">
        <div>
          <h2 id="map-title">系统关系</h2>
          <p className="map-hint">拖动画布 · Ctrl / ⌘ + 滚轮缩放</p>
        </div>
        <div className="zoom-controls" aria-label="地图缩放">
          <button onClick={() => zoomAt(1 / 1.22)} aria-label="缩小">
            −
          </button>
          <button
            onClick={() => {
              setCamera({ zoom: 1, x: 0, y: 0 });
            }}
            aria-label="重置画布"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button onClick={() => zoomAt(1.22)} aria-label="放大">
            +
          </button>
        </div>
      </div>
      <div
        className="map-viewport"
        tabIndex={0}
        aria-label="可缩放和平移的系统关系画布"
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
        ref={viewport}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          const direction = {
            ArrowLeft: [45, 0],
            ArrowRight: [-45, 0],
            ArrowUp: [0, 45],
            ArrowDown: [0, -45],
          }[event.key];
          if (direction) {
            event.preventDefault();
            pan(direction[0]!, direction[1]!);
          }
        }}
      >
        <svg
          ref={svg}
          className="system-canvas"
          viewBox="24 80 1140 548"
          role="group"
          aria-label="Mote 系统模块关系图"
        >
          <g
            transform={`translate(${camera.x} ${camera.y}) translate(594 345) scale(${zoom}) translate(-594 -345)`}
          >
            {groups.map((group) => (
              <g key={group.id} className={`module-boundary module-${group.id}`}>
                <rect x={group.x} y={group.y} width={group.width} height={group.height} rx="14" />
                <text className="module-label" x={group.x + 18} y={group.y + 27}>
                  {group.label}
                </text>
                {group.id === "explorer" && (
                  <g
                    data-map-node
                    className="module-link"
                    role="button"
                    tabIndex={0}
                    aria-label="打开 Explorer 任务流"
                    onClick={onOpenExplorer}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onOpenExplorer();
                      }
                    }}
                  >
                    <rect x={group.x + group.width - 120} y={group.y + 7} width="110" height="32" rx="5" />
                    <text
                      className="module-open"
                      x={group.x + group.width - 18}
                      y={group.y + 27}
                      textAnchor="end"
                    >
                      打开任务流 ↗
                    </text>
                  </g>
                )}
              </g>
            ))}
            {edges.map((edge) => {
              const active = edge.operation
                ? activeOperations.has(edge.operation)
                : edge.id === "queue-worker" && live && runs.some(({ execution }) => execution === "running");
              const failed =
                edge.operation && live && componentById.get(edge.operation)?.status === "degraded";
              const transferred = edge.id === "worker-db" && delivered > 0;
              return (
                <g key={edge.id}>
                  <path
                    className={`map-edge${active ? " is-active" : failed ? " is-failed" : transferred ? " is-transfer" : ""}`}
                    d={edge.d}
                  />
                  {(active || transferred) && (
                    <circle
                      key={transferred ? pulse?.stamp : edge.id}
                      className={`flow-pulse${transferred ? " transfer-pulse" : ""}`}
                      r="4"
                    >
                      <animateMotion
                        dur={transferred ? "1.3s" : "1.8s"}
                        repeatCount={transferred ? 1 : "indefinite"}
                        path={edge.d}
                      />
                    </circle>
                  )}
                </g>
              );
            })}
            {Object.entries(nodes).map(([id, node]) => {
              const observed = componentById.get(id);
              const status = live ? (observed?.status ?? "unknown") : "stale";
              return (
                <g
                  key={id}
                  data-map-node
                  className={`map-node status-${status}${selected === id ? " is-selected" : ""}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`${node.label}：${statusText[status]}`}
                  onClick={() => onSelect(id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(id);
                    }
                  }}
                >
                  <rect x={node.x - 62} y={node.y - 30} width="124" height="60" rx="9" />
                  <text className="status-mark" x={node.x - 46} y={node.y + 4} textAnchor="middle">
                    {statusSymbol[status]}
                  </text>
                  <text className="node-title" x={node.x - 34} y={node.y - 2}>
                    {node.label}
                  </text>
                  <text className={`node-state${compact ? " compact" : ""}`} x={node.x - 34} y={node.y + 15}>
                    {statusText[status]}
                  </text>
                  {status === "active" && <title>{observed?.detail ?? "有真实操作正在执行"}</title>}
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <div className="map-legend">
        <span>
          <i className="legend-line" />
          系统关系
        </span>
        <span>
          <i className="legend-pulse" />
          实际执行
        </span>
        <span>
          <i className="legend-transfer" />
          材料或成果已写入{delivered ? ` · ${delivered}` : ""}
        </span>
        {unmapped.length > 0 && (
          <span className="map-unmapped">
            未映射到画布：
            {unmapped.map(({ label, status }) => `${label}（${statusText[status]}）`).join(" · ")}
          </span>
        )}
      </div>
    </section>
  );
}
