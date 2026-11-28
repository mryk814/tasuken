import type { Schedule, Task, TaskChecklistItem, TaskRepeatRule } from "./types";

export interface DuplicatedTaskBundle {
  task: Task;
  schedule?: Schedule;
}

/**
 * 複製・繰り返しの次の回は、AIへの委任を引き継がない（#755 束10a）。委任の欄は書かない（#755 束10b）
 * ので、写しには欄そのものを持たせない（undefined は保存で落ちる。無い欄は自分の担当と同じに読む）。
 * 元のTaskの委任の値は書き換えない。
 */
export const UNDELEGATED_COPY = {
  intended_executor: undefined,
  executor_identity: undefined,
  work_state: undefined,
  work_attempt_id: undefined,
  work_started_at: undefined,
  work_reported_at: undefined,
  work_review_note: undefined,
  handoff_expected_result: undefined,
  handoff_instruction: undefined,
  handoff_context_ref: undefined,
  handoff_requested_at: undefined,
} as const satisfies Partial<Task>;

function cloneRepeatRule(rule?: TaskRepeatRule | null): TaskRepeatRule | null {
  if (!rule) return null;
  return {
    ...rule,
    weekdays: rule.weekdays ? [...rule.weekdays] : undefined,
  };
}

function duplicateChecklist(items?: TaskChecklistItem[]): TaskChecklistItem[] | undefined {
  if (!items?.length) return undefined;
  return items.map((item, index) => ({
    id: crypto.randomUUID(),
    title: item.title,
    done: false,
    sort_order: Number.isFinite(Number(item.sort_order)) ? Number(item.sort_order) : index,
    completed_at: null,
  }));
}

function duplicateSchedule(schedule: Schedule | undefined, taskId: string): Schedule | undefined {
  if (!schedule) return undefined;
  return {
    ...schedule,
    id: crypto.randomUUID(),
    owner_type: "task",
    owner_id: taskId,
    legacy_item_id: null,
  };
}

export function duplicateTask(
  task: Task,
  schedule?: Schedule,
  now = new Date().toISOString(),
): DuplicatedTaskBundle {
  const taskId = crypto.randomUUID();
  return {
    task: {
      ...task,
      id: taskId,
      state: "todo",
      board_order: undefined,
      completed_at: null,
      // 完了時のひとことは元のTaskの記録なので複製へは引き継がない（#308）。
      completion_note: null,
      created_at: now,
      updated_at: undefined,
      repeat_rule: cloneRepeatRule(task.repeat_rule),
      repeat_series_id: null,
      repeat_parent_task_id: null,
      ...UNDELEGATED_COPY,
      checklist_items: duplicateChecklist(task.checklist_items),
      legacy_item_id: null,
    },
    schedule: duplicateSchedule(schedule, taskId),
  };
}
