import { createHash } from "node:crypto";

/**
 * 文字列の並びから決まる UUID（v5 の形）。
 * 値を変えると写した Task / Schedule / TaskDependency と別の ID になり、
 * 次の起動で重複作成してしまうため、形も入力も変えない（#883）。
 */
function derivedUuid(parts) {
  const hash = createHash("sha256").update(parts.join("\0")).digest("hex");
  const value = `${hash.slice(0, 12)}5${hash.slice(13, 16)}8${hash.slice(17, 32)}`;
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

/** 工程表の plan_node を写した Task の ID。どの端末でも同じ plan_node からは同じ値になる。 */
export function planNodeTaskId(planNodeId) {
  return derivedUuid(["tasken-retired-plan-node-task", planNodeId]);
}

/** plan_node の日程を写した Task 日程の ID。 */
export function planNodeScheduleId(scheduleId) {
  return derivedUuid(["tasken-retired-plan-node-schedule", scheduleId]);
}

/** plan_dependency を写した task_dependency の ID。 */
export function planDependencyTaskDependencyId(planDependencyId) {
  return derivedUuid(["tasken-retired-plan-dependency", planDependencyId]);
}

/** plan_node_id を持つ既存 Task を parent_task_id へ付け替える際の固定 revision ID。 */
export function planNodeTaskReparentRevisionId(taskId, headBefore, parentTaskId) {
  return derivedUuid(["tasken-retired-plan-node-reparent", taskId, headBefore, parentTaskId]);
}
