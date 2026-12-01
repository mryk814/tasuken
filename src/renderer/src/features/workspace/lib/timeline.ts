import type { Theme } from "../types";
import { getScheduleKind, type ScheduleKind } from "../domain-model/scheduleSemantics";
import type {
  Schedule,
  ScheduleRangeSemantics,
  Task,
  TaskDependency,
  TaskKind,
} from "../domain-model/types";
import { addDays, daysBetween, localDateIso } from "./format";

export interface RoadmapTaskRowData {
  task: Task;
  schedule: Schedule | null;
  taskKind: TaskKind;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  isExpanded: boolean;
  /** 自身に設定された日程 */
  ownStart: string | null;
  ownEnd: string | null;
  /** 子孫を含む包絡日程（親フェーズのサマリーバー用） */
  summaryStart: string | null;
  summaryEnd: string | null;
  /** ガント上で実際に描画する範囲（子孫あり period は包絡範囲、それ以外は自身の日程） */
  displayStart: string | null;
  displayEnd: string | null;
  /** 子孫由来のサマリーバーとして描くか */
  isSummaryBar: boolean;
  /** 所属テーマID */
  themeId: string | null;
  /** AIバッチID・未確認状態 */
  aiBatchId: string | null;
  aiUnseen: boolean;
}

export type TimelineRow =
  | {
      rowType: "theme";
      groupKey: string;
      theme: Theme | null;
      periodCount: number;
      milestoneCount: number;
      taskCount: number;
      unseenAiCount: number;
      summaryStart: string | null;
      summaryEnd: string | null;
    }
  | {
      rowType: "item";
      row: RoadmapTaskRowData;
    };

export interface UnseenAiRoadmapBatch {
  commandId: string;
  caller: string;
  receivedAt: string;
  reason: string;
  count: number;
  themeIds: string[];
  taskIds: string[];
}

export interface GanttRange {
  start: string;
  end: string;
}

// 年間は年度（4月〜翌3月）で扱う。今が1〜3月なら前年4月始まりの年度に属する。
export function fiscalYearStart(today: string): number {
  const date = new Date(`${today}T00:00:00`);
  return date.getMonth() + 1 >= 4 ? date.getFullYear() : date.getFullYear() - 1;
}

// 指定の暦年・開始月から months ヶ月ぶんの範囲（月初〜月末）。月の繰り上がりは年をまたぐ。
function monthRange(year: number, startMonth: number, months: number): GanttRange {
  return {
    start: localDateIso(new Date(year, startMonth - 1, 1)),
    end: localDateIso(new Date(year, startMonth - 1 + months, 0)),
  };
}

// 年間・半年・四半期は年度の「期」の区切りに合わせる（半年=4〜9 or 10〜3、四半期=4-6/7-9/10-12/1-3）。
// 現在の月がどの期に属するかで範囲を決める。月間・週間は今日を中心にした相対表示のまま。
export function ganttRange(scale: string, today: string): GanttRange {
  const date = new Date(`${today}T00:00:00`);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  if (scale === "year") return monthRange(fiscalYearStart(today), 4, 12);
  if (scale === "half") {
    if (month >= 4 && month <= 9) return monthRange(year, 4, 6);
    if (month >= 10) return monthRange(year, 10, 6);
    return monthRange(year - 1, 10, 6);
  }
  if (scale === "quarter") return monthRange(year, Math.floor((month - 1) / 3) * 3 + 1, 3);
  const span = scale === "week" ? 14 : 31;
  return {
    start: addDays(today, -Math.round(span * 0.25)),
    end: addDays(today, Math.round(span * 0.75)),
  };
}

export function scaleFromDayWidth(dayWidth: number): string {
  if (dayWidth >= 36) return "week";
  if (dayWidth >= 16) return "month";
  if (dayWidth >= 6) return "quarter";
  if (dayWidth >= 3) return "half";
  return "year";
}

/**
 * Timeline itemの状態（#318）。
 *
 * Theme色は「どの束のものか」を、状態は「いまどうなっているか」を表す。
 * 二つを同じ色体系で混ぜないため、状態はここで一意に決めて
 * class / label / icon へ同じ値を配る。色だけで伝えない。
 */
export type TimelineItemState =
  "completed" | "cancelled" | "overdue" | "ongoing" | "execution_window" | "active" | "planned";

interface TimelineStateInput {
  status?: string;
  planned_start?: string | null;
  planned_end?: string | null;
  /** #309の日付範囲の意味。未設定は「分類していない範囲」。 */
  range_semantics?: string | null;
}

/** Timelineも日付範囲の意味を直接読まず、#309の判定へ接続する。 */
export function timelineItemScheduleKind(item: TimelineStateInput): ScheduleKind {
  const start = item.planned_start || null;
  const end = item.planned_end || null;
  const schedule: Schedule = {
    id: `timeline-schedule:${item.planned_start || "none"}:${item.planned_end || "none"}`,
    owner_type: "task",
    owner_id: "timeline-item",
    start_date: start,
    end_date: end,
    date_kind:
      start && end && end > start ? "range" : end ? "deadline" : start ? "point" : "unknown",
    range_semantics:
      item.range_semantics === "ongoing" || item.range_semantics === "once_within_window"
        ? (item.range_semantics as ScheduleRangeSemantics)
        : null,
    confidence: "fixed",
    granularity: "day",
  };
  return getScheduleKind(schedule);
}

export function timelineItemState(item: TimelineStateInput, today: string): TimelineItemState {
  const status = String(item.status || "");
  if (status === "done") return "completed";
  if (status === "cancelled") return "cancelled";

  const start = String(item.planned_start || "");
  const end = String(item.planned_end || "");
  // 終了日を過ぎた未完了だけを期限超過にする。開始前の項目は含めない。
  if (end && end < today) return "overdue";

  const started = !start || start <= today;
  const inRange = started && (!end || end >= today);
  const scheduleKind = timelineItemScheduleKind(item);
  if (inRange && scheduleKind === "ongoing_period") return "ongoing";
  if (inRange && scheduleKind === "execution_window") return "execution_window";
  if (inRange && (start || end)) return "active";
  return "planned";
}

export function roadmapRowStateInput(row: RoadmapTaskRowData): TimelineStateInput {
  return {
    status: row.task.state,
    planned_start: row.displayStart,
    planned_end: row.displayEnd,
    range_semantics: row.schedule?.range_semantics ?? null,
  };
}

export const ZOOM_PRESETS = [
  { id: "year", label: "年間", dayWidth: 2 },
  { id: "half", label: "半年", dayWidth: 4 },
  { id: "quarter", label: "四半期", dayWidth: 8 },
  { id: "month", label: "月間", dayWidth: 24 },
  { id: "week", label: "週間", dayWidth: 48 },
] as const;

export const MIN_DAY_WIDTH = 1;
export const MAX_DAY_WIDTH = 80;

export function normalizeTaskKind(value: unknown): TaskKind {
  return value === "period" || value === "milestone" ? value : "task";
}

function aiCreationInfo(task: Task): {
  commandId: string;
  caller: string;
  receivedAt: string;
  reason: string;
} | null {
  const origin =
    task.ai_creation && typeof task.ai_creation === "object"
      ? (task.ai_creation as Record<string, unknown>)
      : null;
  if (origin?.schema !== "tasken-ai-creation/v1") return null;
  const commandId = typeof origin.command_id === "string" ? origin.command_id.trim() : "";
  if (!commandId) return null;
  return {
    commandId,
    caller: typeof origin.caller === "string" ? origin.caller : "AI",
    receivedAt: typeof origin.received_at === "string" ? origin.received_at : "",
    reason: typeof origin.reason === "string" ? origin.reason : "",
  };
}

function minDate(values: Array<string | null | undefined>): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (!value) continue;
    if (!result || value < result) result = value;
  }
  return result;
}

function maxDate(values: Array<string | null | undefined>): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (!value) continue;
    if (!result || value > result) result = value;
  }
  return result;
}

function compareTasks(left: Task, right: Task, scheduleMap: Map<string, Schedule>): number {
  const leftOrder = typeof left.sort_order === "number" ? left.sort_order : Number.MAX_SAFE_INTEGER;
  const rightOrder =
    typeof right.sort_order === "number" ? right.sort_order : Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  const leftSchedule = scheduleMap.get(left.id);
  const rightSchedule = scheduleMap.get(right.id);
  const leftDate = leftSchedule?.start_date || leftSchedule?.end_date || "9999-12-31";
  const rightDate = rightSchedule?.start_date || rightSchedule?.end_date || "9999-12-31";
  if (leftDate !== rightDate) return leftDate.localeCompare(rightDate);
  return (
    (left.title || "").localeCompare(right.title || "", "ja") || left.id.localeCompare(right.id)
  );
}

export interface BuildWbsRowsArgs {
  tasks: Task[];
  schedules: Schedule[];
  dependencies: TaskDependency[];
  themes: Theme[];
  themeFilter?: string;
  showCompleted: boolean;
  showUnscheduledTasks?: boolean;
  collapsedThemes: string[];
  collapsedNodes: string[];
}

export function buildTaskScheduleMap(schedules: Schedule[]): Map<string, Schedule> {
  const map = new Map<string, Schedule>();
  for (const schedule of schedules) {
    if (schedule.owner_type !== "task") continue;
    if (!map.has(schedule.owner_id)) map.set(schedule.owner_id, schedule);
  }
  return map;
}

/**
 * 1行＝1項目の WBS ツリー×ガント行を組み立てる（#883）。
 * テーマ ＞ フェーズ（period）＞ 子フェーズ / タスク（task）/ マイルストーン（milestone）
 * の階層を保ち、親フェーズには子孫日程を包むサマリー期間を自動計算する。
 */
export function buildWbsTimelineRows({
  tasks,
  schedules,
  dependencies,
  themes,
  themeFilter = "all",
  showCompleted,
  showUnscheduledTasks = false,
  collapsedThemes,
  collapsedNodes,
}: BuildWbsRowsArgs): TimelineRow[] {
  const scheduleMap = buildTaskScheduleMap(schedules);
  const taskById = new Map<string, Task>();
  for (const task of tasks) taskById.set(task.id, task);

  const depParticipants = new Set<string>();
  for (const dep of dependencies) {
    if (dep.task_id) depParticipants.add(dep.task_id);
    if (dep.depends_on_task_id) depParticipants.add(dep.depends_on_task_id);
  }

  const belongsToRoadmapTree = (taskId: string): boolean => {
    const visited = new Set<string>();
    let current: string | null = taskId;
    while (current && !visited.has(current)) {
      visited.add(current);
      const task = taskById.get(current);
      if (!task) return false;
      const kind = normalizeTaskKind(task.task_kind);
      if (kind === "period" || kind === "milestone") return true;
      current = task.parent_task_id || null;
    }
    return false;
  };

  // 表示対象の Task を抽出
  const eligibleTasks = tasks.filter((task) => {
    if (!showCompleted && (task.state === "done" || task.state === "cancelled")) return false;
    if (themeFilter && themeFilter !== "all") {
      if ((task.project_id || "__none") !== themeFilter) return false;
    }
    const kind = normalizeTaskKind(task.task_kind);
    if (kind === "period" || kind === "milestone") return true;
    const schedule = scheduleMap.get(task.id);
    const hasSchedule = Boolean(schedule && (schedule.start_date || schedule.end_date));
    return (
      showUnscheduledTasks ||
      hasSchedule ||
      depParticipants.has(task.id) ||
      belongsToRoadmapTree(task.id)
    );
  });

  const activeThemes = themes.filter((theme) =>
    themeFilter && themeFilter !== "all" ? theme.id === themeFilter : true,
  );
  const themeIds = new Set(activeThemes.map((theme) => theme.id));
  const byTheme = new Map<string | null, Task[]>();
  for (const task of eligibleTasks) {
    const key = task.project_id && themeIds.has(task.project_id) ? task.project_id : null;
    const bucket = byTheme.get(key);
    if (bucket) bucket.push(task);
    else byTheme.set(key, [task]);
  }

  const collapsedThemeSet = new Set(collapsedThemes);
  const collapsedNodeSet = new Set(collapsedNodes);
  const rows: TimelineRow[] = [];
  const themeOrder: Array<string | null> = [...activeThemes.map((theme) => theme.id), null];

  for (const themeId of themeOrder) {
    const pool = byTheme.get(themeId) || [];
    if (!pool.length && themeId === null) continue;
    if (themeFilter !== "all" && themeId === null && themeFilter !== "__none") continue;

    const groupKey = themeId || "__none";
    const poolIds = new Set(pool.map((task) => task.id));
    const childrenByParent = new Map<string | null, Task[]>();
    for (const task of pool) {
      const parentKey =
        task.parent_task_id && task.parent_task_id !== task.id && poolIds.has(task.parent_task_id)
          ? task.parent_task_id
          : null;
      const list = childrenByParent.get(parentKey);
      if (list) list.push(task);
      else childrenByParent.set(parentKey, [task]);
    }
    for (const list of childrenByParent.values()) {
      list.sort((a, b) => compareTasks(a, b, scheduleMap));
    }

    // テーマ内の全ノードについて子孫を含む包絡期間を事前計算
    const subtreeSpans = new Map<
      string,
      { start: string | null; end: string | null; descendantCount: number }
    >();
    const visiting = new Set<string>();
    const computeSubtree = (
      task: Task,
    ): { start: string | null; end: string | null; descendantCount: number } => {
      const cached = subtreeSpans.get(task.id);
      if (cached) return cached;
      if (visiting.has(task.id)) return { start: null, end: null, descendantCount: 0 };
      visiting.add(task.id);
      const schedule = scheduleMap.get(task.id) || null;
      const ownStart = schedule?.start_date || schedule?.end_date || null;
      const ownEnd = schedule?.end_date || schedule?.start_date || null;
      const children = childrenByParent.get(task.id) || [];
      const childSpans = children.map(computeSubtree);
      const result = {
        start: minDate([ownStart, ...childSpans.map((span) => span.start)]),
        end: maxDate([ownEnd, ...childSpans.map((span) => span.end)]),
        descendantCount:
          children.length + childSpans.reduce((sum, s) => sum + s.descendantCount, 0),
      };
      visiting.delete(task.id);
      subtreeSpans.set(task.id, result);
      return result;
    };

    const roots = childrenByParent.get(null) || [];
    for (const root of roots) computeSubtree(root);

    let periodCount = 0;
    let milestoneCount = 0;
    let taskCount = 0;
    let unseenAiCount = 0;
    for (const task of pool) {
      const kind = normalizeTaskKind(task.task_kind);
      if (kind === "period") periodCount += 1;
      else if (kind === "milestone") milestoneCount += 1;
      else taskCount += 1;
      const ai = aiCreationInfo(task);
      if (ai && !task.ai_seen_at) unseenAiCount += 1;
    }

    const themeSummaryStart = minDate(roots.map((root) => subtreeSpans.get(root.id)?.start));
    const themeSummaryEnd = maxDate(roots.map((root) => subtreeSpans.get(root.id)?.end));

    rows.push({
      rowType: "theme",
      groupKey,
      theme: activeThemes.find((theme) => theme.id === themeId) || null,
      periodCount,
      milestoneCount,
      taskCount,
      unseenAiCount,
      summaryStart: themeSummaryStart,
      summaryEnd: themeSummaryEnd,
    });

    if (collapsedThemeSet.has(groupKey)) continue;

    const emitted = new Set<string>();
    const emitSubtree = (task: Task, depth: number) => {
      if (emitted.has(task.id)) return;
      emitted.add(task.id);
      const schedule = scheduleMap.get(task.id) || null;
      const taskKind = normalizeTaskKind(task.task_kind);
      const children = childrenByParent.get(task.id) || [];
      const hasChildren = children.length > 0;
      const isExpanded = !collapsedNodeSet.has(task.id);
      const ownStart = schedule?.start_date || schedule?.end_date || null;
      const ownEnd = schedule?.end_date || schedule?.start_date || null;
      const span = subtreeSpans.get(task.id) || {
        start: ownStart,
        end: ownEnd,
        descendantCount: 0,
      };
      const isSummaryBar = taskKind === "period" && hasChildren;
      const displayStart = isSummaryBar ? span.start : ownStart;
      const displayEnd = isSummaryBar ? span.end : ownEnd;
      const ai = aiCreationInfo(task);

      rows.push({
        rowType: "item",
        row: {
          task,
          schedule,
          taskKind,
          depth,
          hasChildren,
          childCount: span.descendantCount,
          isExpanded,
          ownStart,
          ownEnd,
          summaryStart: span.start,
          summaryEnd: span.end,
          displayStart,
          displayEnd,
          isSummaryBar,
          themeId,
          aiBatchId: ai?.commandId ?? null,
          aiUnseen: Boolean(ai && !task.ai_seen_at),
        },
      });

      if (hasChildren && isExpanded) {
        for (const child of children) emitSubtree(child, depth + 1);
      }
    };

    for (const root of roots) emitSubtree(root, 0);
  }

  return rows;
}

export function collectUnseenAiBatches(tasks: Task[], themeFilter = "all"): UnseenAiRoadmapBatch[] {
  const byCommand = new Map<string, UnseenAiRoadmapBatch>();
  for (const task of tasks) {
    if (themeFilter && themeFilter !== "all" && (task.project_id || "__none") !== themeFilter) {
      continue;
    }
    const ai = aiCreationInfo(task);
    if (!ai || task.ai_seen_at) continue;
    const existing = byCommand.get(ai.commandId);
    if (existing) {
      existing.count += 1;
      existing.taskIds.push(task.id);
      if (task.project_id && !existing.themeIds.includes(task.project_id)) {
        existing.themeIds.push(task.project_id);
      }
    } else {
      byCommand.set(ai.commandId, {
        commandId: ai.commandId,
        caller: ai.caller,
        receivedAt: ai.receivedAt,
        reason: ai.reason,
        count: 1,
        themeIds: task.project_id ? [task.project_id] : [],
        taskIds: [task.id],
      });
    }
  }
  return [...byCommand.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

export function roadmapDataRange(rows: TimelineRow[], today: string, paddingDays = 60): GanttRange {
  let min = today;
  let max = today;
  for (const entry of rows) {
    const start = entry.rowType === "theme" ? entry.summaryStart : entry.row.displayStart;
    const end = entry.rowType === "theme" ? entry.summaryEnd : entry.row.displayEnd;
    if (start && start < min) min = start;
    if (end && end > max) max = end;
  }
  const span = daysBetween(min, max);
  const extra = Math.max(paddingDays, Math.floor((180 - span) / 2));
  return { start: addDays(min, -extra), end: addDays(max, extra) };
}
