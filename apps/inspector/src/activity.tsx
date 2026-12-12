import { activityState, day, names, time, type Activity } from "./observations";

export function ActivityList({ items, onSelect }: { items: Activity[]; onSelect: (item: Activity) => void }) {
  return items.length ? (
    <ul className="activity-list">
      {items.map((item) => {
        const { run, action, at } = item;
        const state = action?.status ?? run.state;
        const interrupted = state === "running" && run.execution !== "running";
        return (
          <li key={action?.id ?? run.id}>
            <button className={interrupted ? "" : state} onClick={() => onSelect(item)}>
              <time dateTime={at}>
                {day.format(new Date(at))} {time(at)}
              </time>
              <strong>{action ? (names[action.operation] ?? action.operation) : "探索任务"}</strong>
              <span className="activity-topic">{run.workspaceTitle}</span>
              <span className="activity-status">{activityState(item)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  ) : (
    <p className="meta">暂无活动记录</p>
  );
}
