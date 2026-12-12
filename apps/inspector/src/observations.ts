import type { InspectorRun } from "@mote/contracts";

type Action = InspectorRun["actions"][number];
export type Activity = { run: InspectorRun; action?: Action; at: string };
export const names: Record<string, string> = {
  "explorer.search": "搜索资料",
  "explorer.fetch": "读取原文",
  "explorer.assess": "Explorer 评价",
  "explorer.plan": "调整方向",
  "explorer.lookup_history": "检索主题历史",
  "explorer.explore": "沿真实链接探索",
  "explorer.model": "Explorer 模型调用",
  "explorer.finish": "结束探索",
};
export const runStates = {
  open: "未结束",
  paused: "已暂停",
  canceled: "已取消",
  succeeded: "已完成",
  failed: "失败",
};
export const actionStates = {
  running: "进行中",
  succeeded: "完成",
  failed: "失败",
  canceled: "已取消",
  interrupted: "已中断",
};
export const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
export const time = (value: string) => clock.format(new Date(value));
export function failureSummary(error: string) {
  const http = error.match(/HTTP (\d{3})/i);
  if (http) return `服务返回 HTTP ${http[1]}。`;
  if (/schema|JSON|evidence/i.test(error)) return "评价结果未通过校验。";
  return error.length > 100 ? "执行失败，展开技术记录查看原因。" : error;
}

export async function read(path: string, signal?: AbortSignal) {
  const response = await fetch(path, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<unknown>;
}

export const executionText = { queued: "排队中", running: "执行中", unconfirmed: "执行状态未确认" };
export function activityState({ run, action }: Activity) {
  if (!action) return run.execution === "finished" ? runStates[run.state] : executionText[run.execution];
  return action.status === "running" && run.execution !== "running"
    ? "终态未记录"
    : actionStates[action.status];
}
