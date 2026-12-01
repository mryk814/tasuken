import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconDiamond,
  IconFolder,
  IconGripVertical,
  IconLink,
  IconPlus,
  IconPresentationAnalytics,
  IconRotate2,
  IconSquareCheck,
  IconTrash,
} from "@tabler/icons-react";

import { SEMANTIC_ICONS } from "../../../pages/semanticIcons";
import { workspaceApi } from "../../../services/workspaceApi";
import { todayIso } from "../../../utils/dataFormat.js";
import { usePreference } from "../../../utils/usePreference";
import type { Entity, PageProps, SaveOperation } from "../types";
import { themeColor } from "../lib/domain";
import { addDays, daysBetween, formatDate, localDateIso, uuid } from "../lib/format";
import {
  buildTaskScheduleMap,
  buildWbsTimelineRows,
  collectUnseenAiBatches,
  roadmapDataRange,
  roadmapRowStateInput,
  scaleFromDayWidth,
  timelineItemScheduleKind,
  timelineItemState,
  ZOOM_PRESETS,
  MIN_DAY_WIDTH,
  MAX_DAY_WIDTH,
  type RoadmapTaskRowData,
} from "../lib/timeline";
import { SCHEDULE_KIND_LABELS, TIMELINE_ITEM_STATE_LABELS } from "../domain-model/labels";
import { buildSaveScheduleOperations, buildSaveTaskOperations } from "../domain-model/persistence";
import type { Schedule, Task, TaskDependency, TaskKind } from "../domain-model/types";
import {
  type ConnectingState,
  type DragMode,
  type SelectedDependency,
  DependencyOverlay,
  LightningOverlay,
  TimeAxis,
  WBS_ITEM_ROW_HEIGHT,
  WBS_THEME_ROW_HEIGHT,
  WbsGanttRow,
  ganttGridBackground,
} from "../components/gantt";
import { AiCreationMark } from "../components/AiCreationMark";
import {
  Button,
  EmptyState,
  PageHeader,
  StatusBadge,
  ThemePickerSelect,
  ToolbarOverflow,
} from "../components/common";
import { SlideTimelineDialog } from "../components/SlideTimelineDialog";

interface TimelineUndo {
  label: string;
  run(): Promise<void>;
}

interface TimelinePrefs {
  dayWidth: number;
  themeFilter: string;
  showCompleted: boolean;
  showDependencies: boolean;
  showLightning: boolean;
  rangeBufferMonths: 0 | 3 | 6;
  collapsedThemes?: string[];
  themeCollapseTouched?: boolean;
  scrollLeft: number;
}

/**
 * 常設するのは中長期のscaleだけ（#318）。週間はTodayの実行管理と役割が重なり
 * 利用実績もないため、廃止せずmenuへ畳む。
 */
const LONG_RANGE_ZOOM_PRESETS = ZOOM_PRESETS.filter((preset) => preset.id !== "week");
const SHORT_RANGE_ZOOM_PRESETS = ZOOM_PRESETS.filter((preset) => preset.id === "week");

const RANGE_BUFFER_OPTIONS = [
  { value: 0, label: "年度" },
  { value: 3, label: "前後3か月" },
  { value: 6, label: "前後6か月" },
] as const;

const KIND_LABELS: Record<TaskKind, string> = {
  period: "フェーズ",
  milestone: "マイルストーン",
  task: "タスク",
};

function fiscalYearStart(today: string): number {
  const date = new Date(`${today}T00:00:00`);
  return date.getMonth() + 1 >= 4 ? date.getFullYear() : date.getFullYear() - 1;
}

function fiscalRange(today: string, bufferMonths: number) {
  const year = fiscalYearStart(today);
  const start = new Date(year, 3 - bufferMonths, 1);
  const end = new Date(year, 3 + 12 + bufferMonths, 0);
  return { start: localDateIso(start), end: localDateIso(end) };
}

function themeLabel(theme: { name?: string } | null | undefined, fallback = "個人業務"): string {
  return theme?.name || fallback;
}

function defaultRangeForKind(kind: TaskKind, today: string): { start: string; end: string } {
  if (kind === "milestone") return { start: today, end: today };
  if (kind === "period") return { start: today, end: addDays(today, 29) };
  return { start: today, end: addDays(today, 6) };
}

function buildScheduleEntity(
  existing: Schedule | null,
  taskId: string,
  startDate: string | null,
  endDate: string | null,
  taskKind: TaskKind,
): Schedule {
  const normalizedStart = taskKind === "milestone" ? endDate || startDate : startDate;
  const normalizedEnd = taskKind === "milestone" ? endDate || startDate : endDate;
  const isRange = Boolean(normalizedStart && normalizedEnd && normalizedEnd > normalizedStart);
  return {
    ...(existing || {}),
    id: existing?.id || uuid(),
    owner_type: "task",
    owner_id: taskId,
    start_date: normalizedStart,
    end_date: normalizedEnd,
    date_kind: isRange
      ? "range"
      : normalizedEnd && !normalizedStart
        ? "deadline"
        : normalizedStart || normalizedEnd
          ? "point"
          : "unknown",
    range_semantics: isRange ? (existing?.range_semantics ?? null) : null,
    confidence: existing?.confidence || "tentative",
    granularity: existing?.granularity || "day",
  };
}

function hasDependencyCycle(
  dependencies: TaskDependency[],
  successorId: string,
  predecessorId: string,
): boolean {
  if (successorId === predecessorId) return true;
  const adj = new Map<string, string[]>();
  for (const dep of dependencies) {
    const list = adj.get(dep.task_id) || [];
    list.push(dep.depends_on_task_id);
    adj.set(dep.task_id, list);
  }
  const visited = new Set<string>();
  const stack = [predecessorId];
  while (stack.length) {
    const current = stack.pop()!;
    if (current === successorId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of adj.get(current) || []) stack.push(next);
  }
  return false;
}

function isDescendantOf(tasks: Task[], candidateId: string, ancestorId: string): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visited = new Set<string>();
  let current: string | null | undefined = candidateId;
  while (current && !visited.has(current)) {
    if (current === ancestorId) return true;
    visited.add(current);
    current = byId.get(current)?.parent_task_id;
  }
  return false;
}

export function TimelinePage({
  data,
  domain: v2,
  themes,
  openDrawer,
  saveEntity,
  saveEntities,
  removeEntityQuiet,
  setToast,
}: PageProps) {
  const [prefs, setPrefs, preferenceLoad] = usePreference("timeline.preferences");
  const {
    dayWidth,
    themeFilter,
    showCompleted,
    showDependencies,
    showLightning,
    rangeBufferMonths = 0,
    collapsedThemes = [],
    scrollLeft = 0,
  } = prefs;
  const scale = scaleFromDayWidth(dayWidth);
  const updatePrefs = (patch: Partial<TimelinePrefs>) =>
    setPrefs((current) => ({ ...current, ...patch }));
  const today = todayIso();
  const setCollapsedThemes = (next: string[] | ((current: string[]) => string[])) => {
    setPrefs((current) => ({
      ...current,
      collapsedThemes: typeof next === "function" ? next(current.collapsedThemes || []) : next,
      themeCollapseTouched: true,
    }));
  };

  const [collapsedNodes, setCollapsedNodes] = useState<string[]>([]);
  const [showUnscheduledTasks, setShowUnscheduledTasks] = useState(false);
  const [connecting, setConnecting] = useState<ConnectingState | null>(null);
  const [connectMode, setConnectMode] = useState(false);
  const [selectedDep, setSelectedDep] = useState<SelectedDependency | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState<{ id: string; value: string } | null>(null);
  const [draggingSortId, setDraggingSortId] = useState<string | null>(null);
  const [dropSortTargetId, setDropSortTargetId] = useState<string | null>(null);
  const [slideTimelineOpen, setSlideTimelineOpen] = useState(false);
  const [batchBusyId, setBatchBusyId] = useState<string | null>(null);
  const [optimisticSchedules, setOptimisticSchedules] = useState<Record<string, Schedule>>({});

  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollSaveTimer = useRef<number | null>(null);
  const undoStack = useRef<TimelineUndo[]>([]);

  const tasks = v2.tasks;
  const persistedScheduleMap = useMemo(() => buildTaskScheduleMap(v2.schedules), [v2.schedules]);
  const schedules = useMemo(() => {
    const merged: Schedule[] = [];
    const overridden = new Set<string>();
    for (const schedule of v2.schedules) {
      if (schedule.owner_type === "task" && optimisticSchedules[schedule.owner_id]) {
        merged.push(optimisticSchedules[schedule.owner_id]);
        overridden.add(schedule.owner_id);
      } else {
        merged.push(schedule);
      }
    }
    for (const [taskId, schedule] of Object.entries(optimisticSchedules)) {
      if (!overridden.has(taskId)) merged.push(schedule);
    }
    return merged;
  }, [v2.schedules, optimisticSchedules]);
  const dependencies = v2.task_dependencies;

  useEffect(() => {
    if (!Object.keys(optimisticSchedules).length) return;
    setOptimisticSchedules((current) => {
      let changed = false;
      const next = { ...current };
      for (const [taskId, opt] of Object.entries(current)) {
        const persisted = persistedScheduleMap.get(taskId);
        if (
          persisted &&
          persisted.start_date === opt.start_date &&
          persisted.end_date === opt.end_date
        ) {
          delete next[taskId];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [optimisticSchedules, persistedScheduleMap]);

  const rows = useMemo(
    () =>
      buildWbsTimelineRows({
        tasks,
        schedules,
        dependencies,
        themes,
        themeFilter,
        showCompleted,
        showUnscheduledTasks,
        collapsedThemes,
        collapsedNodes,
      }),
    [
      tasks,
      schedules,
      dependencies,
      themes,
      themeFilter,
      showCompleted,
      showUnscheduledTasks,
      collapsedThemes,
      collapsedNodes,
    ],
  );

  const unseenBatches = useMemo(
    () => collectUnseenAiBatches(tasks, themeFilter),
    [tasks, themeFilter],
  );

  const groupKeys = useMemo(
    () => rows.filter((entry) => entry.rowType === "theme").map((entry) => entry.groupKey),
    [rows],
  );
  const allThemesCollapsed =
    groupKeys.length > 0 && groupKeys.every((key) => collapsedThemes.includes(key));

  const dataExtent = useMemo(() => roadmapDataRange(rows, today, 45), [rows, today]);
  const baseFiscal = useMemo(
    () => fiscalRange(today, rangeBufferMonths),
    [today, rangeBufferMonths],
  );
  const range = useMemo(
    () => ({
      start: dataExtent.start < baseFiscal.start ? dataExtent.start : baseFiscal.start,
      end: dataExtent.end > baseFiscal.end ? dataExtent.end : baseFiscal.end,
    }),
    [dataExtent, baseFiscal],
  );
  const totalDays = Math.max(1, daysBetween(range.start, range.end));
  const canvasWidth = Math.max(900, Math.round(totalDays * dayWidth));
  const todayPercent = Math.max(
    0,
    Math.min(100, (daysBetween(range.start, today) / totalDays) * 100),
  );
  const gridImage = useMemo(
    () => ganttGridBackground(range.start, range.end, dayWidth),
    [range.start, range.end, dayWidth],
  );

  function pushUndo(entry: TimelineUndo) {
    undoStack.current = [...undoStack.current.slice(-19), entry];
  }

  async function undoTimelineOperation() {
    const entry = undoStack.current.pop();
    if (!entry) {
      setToast("元に戻せる工程表操作はありません。");
      return;
    }
    try {
      await entry.run();
      setToast(`${entry.label}を元に戻しました。`);
    } catch {
      setToast("元に戻せませんでした。変更後のデータを確認してください。");
    }
  }

  const initialScrollDoneRef = useRef(false);

  const scrollToToday = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const targetX = (daysBetween(range.start, today) / totalDays) * canvasWidth;
    scroller.scrollLeft = Math.max(0, targetX - scroller.clientWidth * 0.45);
  }, [range.start, today, totalDays, canvasWidth]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !preferenceLoad.isReady || initialScrollDoneRef.current) return;
    initialScrollDoneRef.current = true;
    if (preferenceLoad.hasStoredValue) scroller.scrollLeft = scrollLeft;
    else scrollToToday();
  }, [preferenceLoad.isReady, preferenceLoad.hasStoredValue, scrollLeft, scrollToToday]);

  function applyZoomPreset(nextDayWidth: number) {
    updatePrefs({ dayWidth: nextDayWidth });
    requestAnimationFrame(() => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      const nextCanvasWidth = Math.max(900, Math.round(totalDays * nextDayWidth));
      const targetX = (daysBetween(range.start, today) / totalDays) * nextCanvasWidth;
      scroller.scrollLeft = Math.max(0, targetX - scroller.clientWidth * 0.45);
    });
  }

  function handleScroll() {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (scrollSaveTimer.current) window.clearTimeout(scrollSaveTimer.current);
    scrollSaveTimer.current = window.setTimeout(() => {
      updatePrefs({ scrollLeft: Math.round(scroller.scrollLeft) });
    }, 250);
  }

  async function saveTaskAndSchedule(
    task: Task,
    schedule: Schedule | null,
    message?: string,
  ): Promise<void> {
    const ops: SaveOperation[] = [...buildSaveTaskOperations(task)];
    if (schedule) ops.push(...buildSaveScheduleOperations(schedule));
    await saveEntities(ops, message);
  }

  async function handleCreateItem(
    themeId: string | null,
    kind: TaskKind,
    parentTaskId: string | null = null,
  ) {
    const siblings = tasks.filter(
      (task) =>
        (task.project_id || null) === themeId && (task.parent_task_id || null) === parentTaskId,
    );
    const maxOrder = siblings.reduce(
      (max, entry) =>
        typeof entry.sort_order === "number" ? Math.max(max, entry.sort_order) : max,
      -1,
    );
    const id = uuid();
    const span = defaultRangeForKind(kind, today);
    const title =
      kind === "period"
        ? "新しいフェーズ"
        : kind === "milestone"
          ? "新しいマイルストーン"
          : "新しいタスク";
    const task: Task = {
      id,
      title,
      project_id: themeId,
      parent_task_id: parentTaskId,
      task_kind: kind,
      sort_order: maxOrder + 1,
      state: "todo",
      priority: "normal",
      requester: "self",
      created_at: new Date().toISOString(),
    };
    const schedule = buildScheduleEntity(null, id, span.start, span.end, kind);
    // 親が折りたたまれている場合は自動で展開して新規行を見せる
    if (parentTaskId) {
      setCollapsedNodes((current) => current.filter((nodeId) => nodeId !== parentTaskId));
    }
    if (themeId && collapsedThemes.includes(themeId)) {
      setCollapsedThemes((current) => current.filter((key) => key !== themeId));
    }
    await saveTaskAndSchedule(task, schedule, `${KIND_LABELS[kind]}を追加しました。`);
    setSelectedTaskId(id);
    setEditingTitle({ id, value: title });
  }

  async function commitInlineRename(task: Task, rawValue: string) {
    const trimmed = rawValue.trim();
    setEditingTitle(null);
    if (!trimmed || trimmed === task.title) return;
    const previousTitle = task.title;
    const updated: Task = { ...task, title: trimmed };
    await saveEntities(buildSaveTaskOperations(updated), "名前を変更しました。");
    pushUndo({
      label: "名前変更",
      run: async () => {
        await saveEntities(buildSaveTaskOperations({ ...updated, title: previousTitle }));
      },
    });
  }

  async function handleMoveBar(row: RoadmapTaskRowData, delta: number, mode: DragMode) {
    if (!delta) return;
    const baseStart = row.ownStart || row.displayStart || today;
    const baseEnd = row.ownEnd || row.displayEnd || baseStart;
    let nextStart = baseStart;
    let nextEnd = baseEnd;
    if (row.taskKind === "milestone") {
      nextStart = addDays(baseEnd, delta);
      nextEnd = nextStart;
    } else if (mode === "move") {
      nextStart = addDays(baseStart, delta);
      nextEnd = addDays(baseEnd, delta);
    } else if (mode === "start") {
      nextStart = addDays(baseStart, delta);
      if (nextStart > nextEnd) nextStart = nextEnd;
    } else {
      nextEnd = addDays(baseEnd, delta);
      if (nextEnd < nextStart) nextEnd = nextStart;
    }
    const previousSchedule = row.schedule;
    const nextSchedule = buildScheduleEntity(
      previousSchedule,
      row.task.id,
      nextStart,
      nextEnd,
      row.taskKind,
    );
    setOptimisticSchedules((current) => ({ ...current, [row.task.id]: nextSchedule }));
    try {
      await saveEntities(buildSaveScheduleOperations(nextSchedule), "日程を更新しました。");
      pushUndo({
        label: "日程変更",
        run: async () => {
          if (previousSchedule) {
            await saveEntities(buildSaveScheduleOperations(previousSchedule));
          } else {
            await removeEntityQuiet("schedule", nextSchedule.id);
          }
        },
      });
    } catch {
      setOptimisticSchedules((current) => {
        const next = { ...current };
        delete next[row.task.id];
        return next;
      });
    }
  }

  async function handleCreateRange(row: RoadmapTaskRowData, startDate: string, endDate: string) {
    const nextSchedule = buildScheduleEntity(
      row.schedule,
      row.task.id,
      startDate,
      endDate,
      row.taskKind,
    );
    setOptimisticSchedules((current) => ({ ...current, [row.task.id]: nextSchedule }));
    await saveEntities(buildSaveScheduleOperations(nextSchedule), "日程を設定しました。");
    pushUndo({
      label: "日程設定",
      run: async () => {
        if (row.schedule) await saveEntities(buildSaveScheduleOperations(row.schedule));
        else await removeEntityQuiet("schedule", nextSchedule.id);
      },
    });
  }

  async function handleDeleteTask(task: Task) {
    await removeEntityQuiet("task", task.id);
    if (selectedTaskId === task.id) setSelectedTaskId(null);
    setToast(`「${task.title}」を削除しました。`);
  }

  async function handleConnectStep(row: RoadmapTaskRowData) {
    if (!connecting) {
      setConnecting({ sourceId: row.task.id, sourceTitle: row.task.title });
      return;
    }
    if (connecting.sourceId === row.task.id) {
      setConnecting(null);
      return;
    }
    const predecessorId = connecting.sourceId;
    const successorId = row.task.id;
    const exists = dependencies.some(
      (dep) => dep.task_id === successorId && dep.depends_on_task_id === predecessorId,
    );
    if (exists) {
      setToast("この依存関係は既に登録されています。", "warning");
      setConnecting(null);
      return;
    }
    if (hasDependencyCycle(dependencies, successorId, predecessorId)) {
      setToast("循環する依存関係は作成できません。", "danger");
      setConnecting(null);
      return;
    }
    const dep: Entity = {
      id: uuid(),
      task_id: successorId,
      depends_on_task_id: predecessorId,
      dependency_type: "finish_to_start",
    };
    await saveEntity("task_dependency", dep);
    setToast("依存関係を追加しました。");
    pushUndo({
      label: "依存追加",
      run: async () => {
        await removeEntityQuiet("task_dependency", dep.id);
      },
    });
    setConnecting(null);
    if (!connectMode) setConnectMode(false);
  }

  async function handleDeleteDependency(sel: SelectedDependency) {
    await removeEntityQuiet("task_dependency", sel.dependency.id);
    setSelectedDep(null);
    setToast("依存関係を削除しました。");
    pushUndo({
      label: "依存削除",
      run: async () => {
        await saveEntity("task_dependency", sel.dependency as unknown as Entity);
      },
    });
  }

  async function handleReorderDrop(sourceId: string, targetRow: RoadmapTaskRowData) {
    setDraggingSortId(null);
    setDropSortTargetId(null);
    if (!sourceId || sourceId === targetRow.task.id) return;
    const sourceTask = tasks.find((task) => task.id === sourceId);
    if (!sourceTask) return;
    if (isDescendantOf(tasks, targetRow.task.id, sourceTask.id)) {
      setToast("自分の子孫の下には移動できません。", "warning");
      return;
    }
    const targetParentId =
      targetRow.taskKind === "period" && sourceTask.parent_task_id !== targetRow.task.id
        ? targetRow.task.id
        : (targetRow.task.parent_task_id ?? null);
    const targetThemeId = targetRow.task.project_id ?? null;
    const siblings = tasks
      .filter(
        (task) =>
          task.id !== sourceTask.id &&
          (task.project_id ?? null) === targetThemeId &&
          (task.parent_task_id ?? null) === targetParentId,
      )
      .sort((a, b) => (a.sort_order ?? 9999) - (b.sort_order ?? 9999));

    const insertIndex =
      targetParentId === targetRow.task.id
        ? siblings.length
        : Math.max(
            0,
            siblings.findIndex((entry) => entry.id === targetRow.task.id),
          );
    const reordered = [...siblings];
    reordered.splice(insertIndex, 0, {
      ...sourceTask,
      project_id: targetThemeId,
      parent_task_id: targetParentId,
    });
    const ops: SaveOperation[] = reordered.flatMap((entry, index) =>
      buildSaveTaskOperations({ ...entry, sort_order: index }),
    );
    if (targetParentId) {
      setCollapsedNodes((current) => current.filter((id) => id !== targetParentId));
    }
    await saveEntities(ops, "並び順を更新しました。");
  }

  async function handleMarkBatchSeen(commandId: string) {
    setBatchBusyId(commandId);
    try {
      const result = await workspaceApi.markAiBatchSeen(commandId);
      setToast(`${result.updatedCount}件のAI工程案を確認済みにしました。`, "success");
    } catch {
      setToast("確認状態を保存できませんでした。", "danger");
    } finally {
      setBatchBusyId(null);
    }
  }

  async function handleUndoBatch(commandId: string) {
    setBatchBusyId(commandId);
    try {
      const result = await workspaceApi.undoAiChange(commandId);
      if (result.stopped) {
        setToast(result.stopped.message, "warning");
      } else {
        setToast("AI工程案のバッチを取り消しました。", "success");
      }
    } catch {
      setToast("バッチを取り消せませんでした。", "danger");
    } finally {
      setBatchBusyId(null);
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inInput =
        ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "") ||
        target?.isContentEditable;
      if (target?.closest(".drawer")) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "z" &&
        !event.shiftKey &&
        !inInput
      ) {
        event.preventDefault();
        void undoTimelineOperation();
        return;
      }
      if (event.key === "Escape") {
        setConnecting(null);
        setConnectMode(false);
        setSelectedDep(null);
        setSelectedTaskId(null);
        setEditingTitle(null);
      }
      if ((event.key === "Delete" || event.key === "Backspace") && selectedDep && !inInput) {
        event.preventDefault();
        void handleDeleteDependency(selectedDep);
      }
    };
    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  }, [selectedDep]);

  function rowHint(row: RoadmapTaskRowData): string {
    const start = row.displayStart ? formatDate(row.displayStart) : "未設定";
    const end = row.displayEnd ? formatDate(row.displayEnd) : "未設定";
    const dateText =
      row.taskKind === "milestone"
        ? `日付: ${end}`
        : start === end
          ? `日付: ${start}`
          : `期間: ${start} 〜 ${end}`;
    return `${KIND_LABELS[row.taskKind]} / ${dateText}${row.isSummaryBar ? "（子孫の集約）" : ""}`;
  }

  function toggleThemeCollapse(groupKey: string) {
    setCollapsedThemes((current) =>
      current.includes(groupKey)
        ? current.filter((key) => key !== groupKey)
        : [...current, groupKey],
    );
  }

  function toggleNodeCollapse(taskId: string) {
    setCollapsedNodes((current) =>
      current.includes(taskId) ? current.filter((id) => id !== taskId) : [...current, taskId],
    );
  }

  function openTaskDetail(row: RoadmapTaskRowData) {
    openDrawer({
      mode: "edit",
      type: "task",
      entity: {
        ...(row.task as unknown as Entity),
        _schedule: row.schedule || undefined,
      },
    });
  }

  const totalItemRows = rows.filter((entry) => entry.rowType === "item").length;
  const AiOriginIcon = SEMANTIC_ICONS.aiGenerated;

  return (
    <div className="page-shell timeline-wide wbs-timeline-page">
      <PageHeader title="工程表">
        <Button variant="secondary" onClick={() => setSlideTimelineOpen(true)}>
          <IconPresentationAnalytics size={15} />
          スライド用出力
        </Button>
      </PageHeader>

      <section className="timeline-toolbar toolbar-row panel">
        <ThemePickerSelect
          themes={themes}
          value={themeFilter}
          onChange={(value) => updatePrefs({ themeFilter: value })}
          allowAll
          allowNone
          allLabel="すべてのテーマ"
        />
        <div className="segmented" aria-label="表示倍率">
          {LONG_RANGE_ZOOM_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={scale === preset.id ? "is-active" : ""}
              aria-label={`${preset.label}表示にする`}
              onClick={() => applyZoomPreset(preset.dayWidth)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="segmented" aria-label="表示範囲">
          {RANGE_BUFFER_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={rangeBufferMonths === option.value ? "is-active" : ""}
              onClick={() => updatePrefs({ rangeBufferMonths: option.value })}
            >
              {option.label}
            </button>
          ))}
        </div>
        <Button variant="secondary" onClick={scrollToToday}>
          今日
        </Button>
        <Button
          variant="secondary"
          onClick={() => setCollapsedThemes(allThemesCollapsed ? [] : groupKeys)}
        >
          {allThemesCollapsed ? "すべて展開" : "すべて折りたたむ"}
        </Button>
        <Button
          variant={connectMode || connecting ? "primary" : "secondary"}
          onClick={() => {
            if (connectMode || connecting) {
              setConnectMode(false);
              setConnecting(null);
            } else {
              setConnectMode(true);
            }
          }}
        >
          <IconLink size={15} />
          依存をつなぐ
        </Button>
        <ToolbarOverflow label="表示" ariaLabel="タイムラインの表示切替">
          <div className="toolbar-menu-section">
            {SHORT_RANGE_ZOOM_PRESETS.map(({ id, label, dayWidth: presetWidth }) => (
              <button
                key={id}
                type="button"
                className={`toolbar-menu-item ${scale === id ? "is-active" : ""}`}
                onClick={() => applyZoomPreset(presetWidth)}
              >
                {label}表示にする
              </button>
            ))}
            <label className="toolbar-menu-toggle">
              <input
                type="checkbox"
                checked={showCompleted}
                onChange={(event) => updatePrefs({ showCompleted: event.target.checked })}
              />
              完了タスクを表示
            </label>
            <label className="toolbar-menu-toggle">
              <input
                type="checkbox"
                checked={showUnscheduledTasks}
                onChange={(event) => setShowUnscheduledTasks(event.target.checked)}
              />
              日程なしの通常タスクも表示
            </label>
            <label className="toolbar-menu-toggle">
              <input
                type="checkbox"
                checked={showDependencies}
                onChange={(event) => updatePrefs({ showDependencies: event.target.checked })}
              />
              依存線を表示
            </label>
            <label className="toolbar-menu-toggle">
              <input
                type="checkbox"
                checked={showLightning}
                onChange={(event) => updatePrefs({ showLightning: event.target.checked })}
              />
              イナズマ線を表示
            </label>
            <div className="toolbar-menu-range">
              <span>表示幅</span>
              <div className="toolbar-menu-pills">
                {RANGE_BUFFER_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={rangeBufferMonths === option.value ? "is-active" : ""}
                    onClick={() => updatePrefs({ rangeBufferMonths: option.value })}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="toolbar-menu-range">
              <span>ズーム微調整</span>
              <input
                type="range"
                min={MIN_DAY_WIDTH}
                max={MAX_DAY_WIDTH}
                value={dayWidth}
                onChange={(event) => updatePrefs({ dayWidth: Number(event.target.value) })}
              />
            </div>
          </div>
        </ToolbarOverflow>
      </section>

      {unseenBatches.length > 0 && (
        <div className="roadmap-ai-review-strip" role="region" aria-label="AIが投入した工程案">
          {unseenBatches.map((batch) => {
            const busy = batchBusyId === batch.commandId;
            return (
              <div key={batch.commandId} className="roadmap-ai-batch-card">
                <div className="roadmap-ai-batch-info">
                  <span className="roadmap-ai-batch-badge">
                    <AiOriginIcon size={14} aria-hidden="true" />
                    AI工程案（未確認 {batch.count}件）
                  </span>
                  <span className="roadmap-ai-batch-meta">
                    {batch.caller}
                    {batch.receivedAt ? ` · ${batch.receivedAt.slice(0, 10)}` : ""}
                  </span>
                  {batch.reason && <span className="roadmap-ai-batch-reason">{batch.reason}</span>}
                </div>
                <div className="roadmap-ai-batch-actions">
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void handleMarkBatchSeen(batch.commandId)}
                  >
                    <IconCheck size={14} />
                    まとめて見た
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void handleUndoBatch(batch.commandId)}
                  >
                    <IconRotate2 size={14} />
                    この案を取り消す
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(connectMode || connecting || selectedDep) && (
        <div className="roadmap-mode-banner" role="status">
          {connecting ? (
            <>
              <span>
                依存の接続中: <strong>{connecting.sourceTitle}</strong> →
                後続となる項目をクリックしてください
              </span>
              <Button
                variant="secondary"
                onClick={() => {
                  setConnecting(null);
                  setConnectMode(false);
                }}
              >
                キャンセル
              </Button>
            </>
          ) : connectMode ? (
            <>
              <span>依存の接続モード: 先行となる項目をクリックしてください（Escで終了）</span>
              <Button variant="secondary" onClick={() => setConnectMode(false)}>
                終了
              </Button>
            </>
          ) : selectedDep ? (
            <>
              <span>
                選択中の依存: <strong>{selectedDep.sourceTitle}</strong> →{" "}
                <strong>{selectedDep.targetTitle}</strong>
              </span>
              <Button variant="danger" onClick={() => void handleDeleteDependency(selectedDep)}>
                <IconTrash size={14} />
                依存を削除
              </Button>
              <Button variant="secondary" onClick={() => setSelectedDep(null)}>
                選択解除
              </Button>
            </>
          ) : null}
        </div>
      )}

      {rows.length === 0 ? (
        <EmptyState title="表示できる工程項目がありません" />
      ) : (
        <div
          className="wbs-gantt-split"
          style={{ "--gantt-grid-image": gridImage } as React.CSSProperties}
        >
          <div className="gantt-table wbs-tree-pane">
            <div className="gantt-table-head wbs-table-head">
              <span>WBS 項目（{totalItemRows}）</span>
              <span>状態 / 操作</span>
            </div>
            {rows.map((entry) => {
              if (entry.rowType === "theme") {
                const isCollapsed = collapsedThemes.includes(entry.groupKey);
                const colorKey = entry.theme ? themeColor(entry.theme) : undefined;
                return (
                  <div
                    key={`theme:${entry.groupKey}`}
                    className="gantt-theme-row wbs-theme-row"
                    style={{ height: WBS_THEME_ROW_HEIGHT }}
                  >
                    <button
                      type="button"
                      className="gantt-theme-toggle"
                      onClick={() => toggleThemeCollapse(entry.groupKey)}
                      aria-expanded={!isCollapsed}
                    >
                      <span className="gantt-theme-caret" aria-hidden="true">
                        {isCollapsed ? (
                          <IconChevronRight size={15} />
                        ) : (
                          <IconChevronDown size={15} />
                        )}
                      </span>
                      {colorKey && (
                        <span
                          className="wbs-theme-dot"
                          style={{ background: `var(--color-${colorKey})` }}
                          aria-hidden="true"
                        />
                      )}
                      <strong>{themeLabel(entry.theme)}</strong>
                      <span className="gantt-theme-count">
                        {entry.periodCount + entry.milestoneCount + entry.taskCount}
                      </span>
                      {entry.unseenAiCount > 0 && (
                        <span className="wbs-unseen-pill">AI未確認 {entry.unseenAiCount}</span>
                      )}
                    </button>
                    <div className="wbs-theme-quick-actions">
                      <button
                        type="button"
                        className="gantt-add-milestone-button"
                        title="このテーマにフェーズを追加"
                        onClick={() =>
                          void handleCreateItem(entry.theme?.id || null, "period", null)
                        }
                      >
                        <IconPlus size={13} />
                        フェーズ
                      </button>
                      <button
                        type="button"
                        className="gantt-add-milestone-button"
                        title="このテーマにマイルストーンを追加"
                        onClick={() =>
                          void handleCreateItem(entry.theme?.id || null, "milestone", null)
                        }
                      >
                        <IconDiamond size={12} />
                        MS
                      </button>
                    </div>
                  </div>
                );
              }

              const { row } = entry;
              const { task } = row;
              const timelineState = timelineItemState(roadmapRowStateInput(row), today);
              const scheduleKind = timelineItemScheduleKind(roadmapRowStateInput(row));
              const isSelected = selectedTaskId === task.id;
              const isEditing = editingTitle?.id === task.id;
              const isDragging = draggingSortId === task.id;
              const isDropTarget = dropSortTargetId === task.id && draggingSortId !== task.id;

              return (
                <div
                  key={`item:${task.id}`}
                  className={[
                    "gantt-table-row",
                    "wbs-item-row",
                    `kind-${row.taskKind}`,
                    `depth-${Math.min(row.depth, 4)}`,
                    isSelected ? "is-selected" : "",
                    row.aiUnseen ? "is-ai-unseen" : "",
                    isDragging ? "is-row-dragging" : "",
                    isDropTarget ? "is-row-drop-target" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  style={{ height: WBS_ITEM_ROW_HEIGHT }}
                  draggable={!isEditing}
                  onDragStart={(event) => {
                    setDraggingSortId(task.id);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", task.id);
                  }}
                  onDragOver={(event) => {
                    if (!draggingSortId || draggingSortId === task.id) return;
                    event.preventDefault();
                    setDropSortTargetId(task.id);
                  }}
                  onDragLeave={() => {
                    if (dropSortTargetId === task.id) setDropSortTargetId(null);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const sourceId = draggingSortId || event.dataTransfer.getData("text/plain");
                    void handleReorderDrop(sourceId, row);
                  }}
                  onDragEnd={() => {
                    setDraggingSortId(null);
                    setDropSortTargetId(null);
                  }}
                >
                  <div
                    className="gantt-name wbs-name-cell"
                    style={{ paddingLeft: `${row.depth * 18}px` }}
                  >
                    <span className="wbs-tree-lead">
                      {row.hasChildren ? (
                        <button
                          type="button"
                          className="wbs-expand-button"
                          aria-label={row.isExpanded ? "折りたたむ" : "展開する"}
                          aria-expanded={row.isExpanded}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleNodeCollapse(task.id);
                          }}
                        >
                          {row.isExpanded ? (
                            <IconChevronDown size={14} />
                          ) : (
                            <IconChevronRight size={14} />
                          )}
                        </button>
                      ) : (
                        <span className="wbs-expand-spacer" aria-hidden="true" />
                      )}
                      <span
                        className={`wbs-kind-icon kind-${row.taskKind}`}
                        title={KIND_LABELS[row.taskKind]}
                        aria-hidden="true"
                      >
                        {row.taskKind === "period" ? (
                          <IconFolder size={14} />
                        ) : row.taskKind === "milestone" ? (
                          <IconDiamond size={13} />
                        ) : (
                          <IconSquareCheck size={14} />
                        )}
                      </span>
                    </span>
                    {isEditing ? (
                      <input
                        className="gantt-title-input"
                        autoFocus
                        value={editingTitle.value}
                        onChange={(event) =>
                          setEditingTitle({ id: task.id, value: event.target.value })
                        }
                        onBlur={() => void commitInlineRename(task, editingTitle.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void commitInlineRename(task, editingTitle.value);
                          } else if (event.key === "Escape") {
                            setEditingTitle(null);
                          }
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="gantt-title-button"
                        title={task.title}
                        onClick={() => {
                          setSelectedTaskId(task.id);
                          if (connectMode || connecting) {
                            void handleConnectStep(row);
                            return;
                          }
                          openTaskDetail(row);
                        }}
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          setEditingTitle({ id: task.id, value: task.title });
                        }}
                      >
                        {task.title}
                      </button>
                    )}
                    <AiCreationMark entity={task} detail type="task" />
                  </div>

                  <div className="gantt-row-actions wbs-row-right">
                    <StatusBadge
                      className={`timeline-state-chip is-state-${timelineState}`}
                      label={TIMELINE_ITEM_STATE_LABELS[timelineState]}
                    />
                    {scheduleKind === "execution_window" && (
                      <span
                        className="timeline-range-chip is-range-execution_window"
                        title={SCHEDULE_KIND_LABELS[scheduleKind]}
                      >
                        ◇
                      </span>
                    )}
                    <span className="wbs-hover-actions">
                      {row.taskKind === "period" && (
                        <>
                          <button
                            type="button"
                            className="gantt-row-action"
                            title="配下にタスクを追加"
                            aria-label={`${task.title} にタスクを追加`}
                            onClick={() => void handleCreateItem(row.themeId, "task", task.id)}
                          >
                            <IconPlus size={14} />
                          </button>
                          <button
                            type="button"
                            className="gantt-row-action"
                            title="配下にマイルストーンを追加"
                            aria-label={`${task.title} にマイルストーンを追加`}
                            onClick={() => void handleCreateItem(row.themeId, "milestone", task.id)}
                          >
                            <IconDiamond size={13} />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="gantt-row-action"
                        title="この項目から依存をつなぐ"
                        aria-label={`${task.title} から依存をつなぐ`}
                        onClick={() => {
                          setConnectMode(true);
                          setConnecting({ sourceId: task.id, sourceTitle: task.title });
                        }}
                      >
                        <IconLink size={13} />
                      </button>
                      <button
                        type="button"
                        className="gantt-row-action danger"
                        title="削除"
                        aria-label={`${task.title} を削除`}
                        onClick={() => void handleDeleteTask(task)}
                      >
                        <IconTrash size={13} />
                      </button>
                      <span className="gantt-row-action drag" title="ドラッグして並び替え・親変更">
                        <IconGripVertical size={13} />
                      </span>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="gantt-scroll wbs-gantt-scroll" ref={scrollRef} onScroll={handleScroll}>
            <div className="gantt-canvas" style={{ width: canvasWidth }}>
              <TimeAxis start={range.start} end={range.end} dayWidth={dayWidth} />
              <div className="gantt-today" style={{ left: `${todayPercent}%` }}>
                <span>今日</span>
              </div>

              {rows.map((entry) => {
                if (entry.rowType === "theme") {
                  const colorKey = entry.theme ? themeColor(entry.theme) : undefined;
                  const hasBand = Boolean(entry.summaryStart && entry.summaryEnd);
                  const bandStart = hasBand
                    ? entry.summaryStart! < range.start
                      ? range.start
                      : entry.summaryStart!
                    : "";
                  const bandEnd = hasBand
                    ? entry.summaryEnd! > range.end
                      ? range.end
                      : entry.summaryEnd!
                    : "";
                  const bandVisible =
                    hasBand && entry.summaryEnd! >= range.start && entry.summaryStart! <= range.end;
                  const bandLeft = bandVisible
                    ? Math.max(0, (daysBetween(range.start, bandStart) / totalDays) * 100)
                    : 0;
                  const bandWidth = bandVisible
                    ? Math.max(
                        0.6,
                        Math.min(
                          100 - bandLeft,
                          ((daysBetween(bandStart, bandEnd) + 1) / totalDays) * 100,
                        ),
                      )
                    : 0;
                  return (
                    <div
                      key={`canvas-theme:${entry.groupKey}`}
                      className="gantt-canvas-theme-row wbs-canvas-theme-row"
                      style={{ height: WBS_THEME_ROW_HEIGHT }}
                    >
                      {bandVisible && (
                        <span
                          className="wbs-theme-summary-band"
                          style={
                            {
                              left: `${bandLeft}%`,
                              width: `${bandWidth}%`,
                              "--bar-color": colorKey ? `var(--color-${colorKey})` : undefined,
                            } as React.CSSProperties
                          }
                          title={`${themeLabel(entry.theme)}: ${formatDate(entry.summaryStart!)} 〜 ${formatDate(entry.summaryEnd!)}`}
                        />
                      )}
                    </div>
                  );
                }

                const { row } = entry;
                const theme = themes.find((t) => t.id === row.themeId) || null;
                return (
                  <WbsGanttRow
                    key={`canvas-item:${row.task.id}`}
                    row={row}
                    range={range}
                    hint={rowHint}
                    selectedTaskId={selectedTaskId}
                    onOpen={openTaskDetail}
                    onSelect={(selected) => setSelectedTaskId(selected.task.id)}
                    onMove={(moved, delta, mode) => void handleMoveBar(moved, delta, mode)}
                    connecting={connecting}
                    onConnect={(target) => void handleConnectStep(target)}
                    onCreateRange={(target, startDate, endDate) =>
                      void handleCreateRange(target, startDate, endDate)
                    }
                    themeColorKey={theme ? themeColor(theme) : undefined}
                    onCtrlClick={(target) => {
                      setConnectMode(true);
                      void handleConnectStep(target);
                    }}
                  />
                );
              })}

              {showDependencies && (
                <DependencyOverlay
                  dependencies={dependencies}
                  rows={rows}
                  range={range}
                  selected={selectedDep}
                  onSelect={setSelectedDep}
                />
              )}
              {showLightning && <LightningOverlay rows={rows} range={range} today={today} />}
            </div>
          </div>
        </div>
      )}

      {slideTimelineOpen && (
        <SlideTimelineDialog
          domain={v2}
          statusUpdates={data.status_updates || []}
          themes={themes}
          initialThemeId={themeFilter}
          initialStart={range.start}
          initialEnd={range.end}
          initialShowCompleted={showCompleted}
          onClose={() => setSlideTimelineOpen(false)}
          setToast={setToast}
        />
      )}
    </div>
  );
}
