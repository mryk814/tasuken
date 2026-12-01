export function planNodeTaskId(planNodeId: string): string;
export function planNodeScheduleId(scheduleId: string): string;
export function planDependencyTaskDependencyId(planDependencyId: string): string;
export function planNodeTaskReparentRevisionId(
  taskId: string,
  headBefore: string,
  parentTaskId: string,
): string;
