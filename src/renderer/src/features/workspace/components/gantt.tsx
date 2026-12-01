import { useRef, useState } from "react";

import type { TaskDependency } from "../domain-model/types";
import { DAY, statusProgress } from "../lib/domain";
import { addDays, daysBetween, localDateIso } from "../lib/format";
import {
  roadmapRowStateInput,
  timelineItemScheduleKind,
  timelineItemState,
  type GanttRange,
  type RoadmapTaskRowData,
  type TimelineRow,
} from "../lib/timeline";
import {
  SCHEDULE_KIND_LABELS,
  TIMELINE_ITEM_STATE_LABELS,
  TIMELINE_ITEM_STATE_MARKS,
} from "../domain-model/labels";

export const WBS_THEME_ROW_HEIGHT = 44;
export const WBS_ITEM_ROW_HEIGHT = 40;

export type DragMode = "move" | "start" | "end";

export interface SelectedDependency {
  dependency: TaskDependency;
  sourceTitle: string;
  targetTitle: string;
}

export interface ConnectingState {
  sourceId: string;
  sourceTitle: string;
}

function isInProgressStatus(status?: string): boolean {
  return status === "doing" || status === "進行中";
}

function clippedRange(
  start: string | null,
  end: string | null,
  range: GanttRange,
): { start: string; end: string } | null {
  const s = start || end;
  const e = end || start;
  if (!s || !e) return null;
  if (e < range.start || s > range.end) return null;
  return {
    start: s < range.start ? range.start : s,
    end: e > range.end ? range.end : e,
  };
}

export function wbsRowHeight(row: TimelineRow): number {
  return row.rowType === "theme" ? WBS_THEME_ROW_HEIGHT : WBS_ITEM_ROW_HEIGHT;
}

function rowTopOffsets(rows: TimelineRow[]): number[] {
  const offsets: number[] = [];
  let top = 0;
  for (const row of rows) {
    offsets.push(top);
    top += wbsRowHeight(row);
  }
  return offsets;
}

export function WbsGanttRow({
  row,
  range,
  hint,
  selectedTaskId,
  onOpen,
  onSelect,
  onMove,
  connecting,
  onConnect,
  onCreateRange,
  themeColorKey,
  onCtrlClick,
}: {
  row: RoadmapTaskRowData;
  range: GanttRange;
  hint: (row: RoadmapTaskRowData) => string;
  selectedTaskId?: string | null;
  onOpen: (row: RoadmapTaskRowData) => void;
  onSelect?: (row: RoadmapTaskRowData) => void;
  onMove: (row: RoadmapTaskRowData, delta: number, mode: DragMode) => void;
  connecting?: ConnectingState | null;
  onConnect?: (row: RoadmapTaskRowData) => void;
  onCreateRange?: (row: RoadmapTaskRowData, startDate: string, endDate: string) => void;
  themeColorKey?: string;
  onCtrlClick?: (row: RoadmapTaskRowData) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const today = localDateIso(new Date());
  const [drag, setDrag] = useState<{ mode: DragMode; dxPercent: number } | null>(null);
  const [rangeDraft, setRangeDraft] = useState<{
    startPercent: number;
    widthPercent: number;
  } | null>(null);
  const movedRef = useRef(false);
  const total = Math.max(1, daysBetween(range.start, range.end));
  const isConnecting = Boolean(connecting);
  const isMilestone = row.taskKind === "milestone";
  const canDragBar = !isConnecting && (!row.isSummaryBar || Boolean(row.ownStart || row.ownEnd));

  function beginDrag(event: React.PointerEvent, mode: DragMode) {
    if (!canDragBar) return;
    event.preventDefault();
    event.stopPropagation();
    const initialX = event.clientX;
    const trackWidth = rowRef.current?.clientWidth || 1;
    movedRef.current = false;
    onSelect?.(row);
    const onPointerMove = (moveEvent: PointerEvent) => {
      const dxPercent = ((moveEvent.clientX - initialX) / trackWidth) * 100;
      if (Math.abs(dxPercent) > 0.35) movedRef.current = true;
      setDrag({ mode, dxPercent });
    };
    const cleanup = () => {
      removeEventListener("pointermove", onPointerMove);
      removeEventListener("pointerup", onPointerUp);
      removeEventListener("pointercancel", onPointerCancel);
      setDrag(null);
    };
    const onPointerUp = (upEvent: PointerEvent) => {
      cleanup();
      const delta = Math.round(((upEvent.clientX - initialX) / trackWidth) * total);
      if (!movedRef.current && !delta) return;
      if (delta) onMove(row, delta, mode);
    };
    const onPointerCancel = () => {
      cleanup();
      movedRef.current = false;
    };
    addEventListener("pointermove", onPointerMove);
    addEventListener("pointerup", onPointerUp);
    addEventListener("pointercancel", onPointerCancel);
  }

  function beginRangeCreate(event: React.PointerEvent<HTMLDivElement>) {
    if (!onCreateRange || isConnecting || event.target !== event.currentTarget) return;
    if (row.displayStart || row.displayEnd) return;
    event.preventDefault();
    const initialX = event.clientX;
    const rect = event.currentTarget.getBoundingClientRect();
    const trackWidth = rect.width || 1;
    const startPercent = Math.max(0, Math.min(100, ((initialX - rect.left) / trackWidth) * 100));
    setRangeDraft({ startPercent, widthPercent: Math.max(0.6, 100 / total) });
    const onPointerMove = (moveEvent: PointerEvent) => {
      const dxPercent = ((moveEvent.clientX - initialX) / trackWidth) * 100;
      const nextStart = Math.max(
        0,
        Math.min(100, dxPercent < 0 ? startPercent + dxPercent : startPercent),
      );
      const nextWidth = Math.max(100 / total, Math.min(100 - nextStart, Math.abs(dxPercent)));
      setRangeDraft({ startPercent: nextStart, widthPercent: nextWidth });
    };
    const cleanup = () => {
      removeEventListener("pointermove", onPointerMove);
      removeEventListener("pointerup", onPointerUp);
      removeEventListener("pointercancel", onPointerCancel);
      setRangeDraft(null);
    };
    const onPointerUp = (upEvent: PointerEvent) => {
      const dxPercent = ((upEvent.clientX - initialX) / trackWidth) * 100;
      cleanup();
      const startDays = Math.round(
        (Math.min(startPercent, startPercent + dxPercent) / 100) * total,
      );
      const endDays = Math.round((Math.max(startPercent, startPercent + dxPercent) / 100) * total);
      const startDate = addDays(range.start, startDays);
      const endDate = isMilestone ? startDate : addDays(range.start, Math.max(startDays, endDays));
      onCreateRange(row, startDate, endDate);
    };
    const onPointerCancel = () => cleanup();
    addEventListener("pointermove", onPointerMove);
    addEventListener("pointerup", onPointerUp);
    addEventListener("pointercancel", onPointerCancel);
  }

  function handleClick(event?: React.MouseEvent) {
    if (movedRef.current) {
      movedRef.current = false;
      return;
    }
    if ((event?.ctrlKey || event?.metaKey) && onCtrlClick) {
      onCtrlClick(row);
      return;
    }
    if (isConnecting && onConnect) {
      onSelect?.(row);
      onConnect(row);
      return;
    }
    onSelect?.(row);
    onOpen(row);
  }

  const clipped = clippedRange(row.displayStart, row.displayEnd, range);
  const stateInput = roadmapRowStateInput(row);
  const state = timelineItemState(stateInput, today);
  const stateLabel = TIMELINE_ITEM_STATE_LABELS[state];
  const scheduleKind = timelineItemScheduleKind(stateInput);
  const scheduleLabel =
    scheduleKind === "execution_window" ||
    scheduleKind === "ongoing_period" ||
    scheduleKind === "unspecified_range"
      ? SCHEDULE_KIND_LABELS[scheduleKind]
      : "";
  const stateMark =
    scheduleKind === "execution_window"
      ? "◇"
      : scheduleKind === "ongoing_period"
        ? "→"
        : TIMELINE_ITEM_STATE_MARKS[state];

  const isSource = Boolean(connecting?.sourceId && connecting.sourceId === row.task.id);
  const isSelected = selectedTaskId === row.task.id;

  let displayLeft = 0;
  let displayWidth = 0;
  if (clipped) {
    displayLeft = Math.max(
      0,
      Math.min(100, (daysBetween(range.start, clipped.start) / total) * 100),
    );
    displayWidth = Math.max(
      isMilestone ? 0.6 : 1.2,
      Math.min(100 - displayLeft, ((daysBetween(clipped.start, clipped.end) + 1) / total) * 100),
    );
    if (drag) {
      if (drag.mode === "move") {
        displayLeft = displayLeft + drag.dxPercent;
      } else if (drag.mode === "start") {
        displayLeft = displayLeft + drag.dxPercent;
        displayWidth = Math.max(0.6, displayWidth - drag.dxPercent);
      } else {
        displayWidth = Math.max(0.6, displayWidth + drag.dxPercent);
      }
    }
  }

  const barClass = [
    "gantt-item-bar",
    `kind-${row.taskKind}`,
    row.isSummaryBar ? "is-summary-bar" : "",
    isMilestone ? "milestone" : "",
    `is-state-${state}`,
    scheduleLabel ? `is-range-${scheduleKind}` : "",
    row.aiUnseen ? "is-ai-unseen" : "",
    drag ? "is-dragging" : "",
    isSelected ? "is-selected" : "",
    isSource ? "is-connect-source" : "",
    isConnecting && !isSource ? "is-connect-target" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={`gantt-item-row wbs-gantt-row kind-${row.taskKind} ${isSelected ? "is-selected" : ""} ${row.aiUnseen ? "is-ai-unseen" : ""}`}
      ref={rowRef}
      onPointerDown={beginRangeCreate}
      style={{ height: WBS_ITEM_ROW_HEIGHT }}
      title={!clipped ? "ドラッグして日程を設定" : undefined}
    >
      {rangeDraft && (
        <span
          className="gantt-range-draft"
          style={{ left: `${rangeDraft.startPercent}%`, width: `${rangeDraft.widthPercent}%` }}
        />
      )}
      {clipped && (
        <button
          type="button"
          className={barClass}
          data-state={state}
          data-task-kind={row.taskKind}
          aria-label={`${row.task.title}（${stateLabel}）`}
          style={
            {
              left: `${displayLeft}%`,
              width: isMilestone ? undefined : `${displayWidth}%`,
              "--bar-color": themeColorKey ? `var(--color-${themeColorKey})` : undefined,
            } as React.CSSProperties
          }
          onClick={handleClick}
          onPointerDown={canDragBar ? (event) => beginDrag(event, "move") : undefined}
          title={
            isConnecting
              ? isSource
                ? `${row.task.title}（接続元）`
                : `${row.task.title} を後続にする`
              : `${row.task.title}\n状態: ${stateLabel}${scheduleLabel ? `\n範囲: ${scheduleLabel}` : ""}\n${hint(row)}\nCtrl+クリックで依存を接続`
          }
        >
          {!isMilestone && !row.isSummaryBar && canDragBar && (
            <span
              className="resize-handle start"
              onPointerDown={(event) => beginDrag(event, "start")}
            />
          )}
          {isMilestone ? (
            <span className="gantt-milestone-pin">
              <span className="gantt-milestone-diamond" aria-hidden="true">
                ◆
              </span>
              <span className="gantt-bar-state-mark" aria-hidden="true">
                {stateMark}
              </span>
              <span className="gantt-milestone-label">{row.task.title}</span>
            </span>
          ) : row.isSummaryBar ? (
            <span className="gantt-summary-inner">
              <span className="gantt-summary-bracket start" aria-hidden="true" />
              <span className="gantt-bar-state-mark" aria-hidden="true">
                {stateMark}
              </span>
              <span className="gantt-summary-title">{row.task.title}</span>
              <span className="gantt-summary-bracket end" aria-hidden="true" />
            </span>
          ) : (
            <span className="gantt-bar-label">
              <span className="gantt-bar-state-mark" aria-hidden="true">
                {stateMark}
              </span>
              {row.task.title}
            </span>
          )}
          {!isMilestone && !row.isSummaryBar && canDragBar && (
            <span
              className="resize-handle end"
              onPointerDown={(event) => beginDrag(event, "end")}
            />
          )}
        </button>
      )}
    </div>
  );
}

export function TimeAxis({
  start,
  end,
  dayWidth,
}: {
  start: string;
  end: string;
  dayWidth: number;
}) {
  const marks = ganttTimeMarks(start, end, dayWidth);
  return (
    <div className="gantt-axis">
      {marks.map((mark) => (
        <span
          className={`gantt-axis-mark ${mark.kind}`}
          key={mark.date}
          style={{ left: `${mark.left}%` }}
        >
          {mark.label}
        </span>
      ))}
    </div>
  );
}

interface TimeMark {
  date: string;
  left: number;
  kind: "day" | "month" | "quarter";
  label: string;
}

function pushMark(
  marks: TimeMark[],
  start: string,
  end: string,
  date: string,
  kind: TimeMark["kind"],
  label: string,
) {
  const total = Math.max(1, daysBetween(start, end));
  if (date < start || date > end) return;
  marks.push({ date, left: (daysBetween(start, date) / total) * 100, kind, label });
}

export function ganttTimeMarks(start: string, end: string, dayWidth: number): TimeMark[] {
  const marks: TimeMark[] = [];
  const endDate = new Date(`${end}T00:00:00`);
  if (dayWidth >= 14) {
    const step = dayWidth >= 32 ? 1 : dayWidth >= 20 ? 2 : 7;
    const cursor = new Date(`${start}T00:00:00`);
    while (cursor <= endDate && marks.length < 400) {
      const date = localDateIso(cursor);
      const kind = cursor.getDate() === 1 ? "month" : "day";
      const label =
        cursor.getDate() === 1
          ? `${cursor.getFullYear()}/${cursor.getMonth() + 1}`
          : `${cursor.getMonth() + 1}/${cursor.getDate()}`;
      pushMark(marks, start, end, date, kind, label);
      cursor.setTime(cursor.getTime() + step * DAY);
    }
    return marks;
  }
  const cursor = new Date(`${start}T00:00:00`);
  cursor.setDate(1);
  while (cursor <= endDate && marks.length < 240) {
    const date = localDateIso(cursor);
    const kind = cursor.getMonth() % 3 === 0 ? "quarter" : "month";
    pushMark(marks, start, end, date, kind, date.slice(0, 7));
    cursor.setMonth(cursor.getMonth() + 1);
  }
  return marks;
}

export function ganttGridBackground(start: string, end: string, dayWidth: number): string {
  const marks = ganttTimeMarks(start, end, dayWidth);
  if (!marks.length) return "none";
  return marks
    .map((mark) => {
      const color =
        mark.kind === "quarter"
          ? "var(--color-border-strong)"
          : mark.kind === "month"
            ? "var(--color-border)"
            : "var(--color-border-subtle)";
      const width = mark.kind === "day" ? "0.5px" : "1px";
      return `linear-gradient(to right, transparent calc(${mark.left}% - ${width}), ${color} calc(${mark.left}% - ${width}), ${color} calc(${mark.left}% + ${width}), transparent calc(${mark.left}% + ${width}))`;
    })
    .join(", ");
}

export function DependencyOverlay({
  dependencies,
  rows,
  range,
  selected,
  onSelect,
}: {
  dependencies: TaskDependency[];
  rows: TimelineRow[];
  range: GanttRange;
  selected?: SelectedDependency | null;
  onSelect?: (sel: SelectedDependency | null) => void;
}) {
  const total = Math.max(1, daysBetween(range.start, range.end));
  const rowTops = rowTopOffsets(rows);
  const indexByTaskId = new Map<string, number>();
  rows.forEach((entry, index) => {
    if (entry.rowType === "item") indexByTaskId.set(entry.row.task.id, index);
  });

  const lines = dependencies.flatMap((dependency) => {
    // Finish-to-Start: depends_on_task_id（先行）の終了 → task_id（後続）の開始
    const sourceIndex = indexByTaskId.get(dependency.depends_on_task_id);
    const targetIndex = indexByTaskId.get(dependency.task_id);
    if (sourceIndex === undefined || targetIndex === undefined) return [];
    const sourceEntry = rows[sourceIndex];
    const targetEntry = rows[targetIndex];
    if (sourceEntry.rowType !== "item" || targetEntry.rowType !== "item") return [];

    const source = sourceEntry.row;
    const target = targetEntry.row;
    const sourceDate = source.displayEnd || source.displayStart;
    const targetDate = target.displayStart || target.displayEnd;
    if (!sourceDate || !targetDate) return [];
    if (
      sourceDate < range.start ||
      sourceDate > range.end ||
      targetDate < range.start ||
      targetDate > range.end
    ) {
      return [];
    }
    const sourceX = Math.max(
      0,
      Math.min(100, ((daysBetween(range.start, sourceDate) + 1) / total) * 100),
    );
    const targetX = Math.max(
      0,
      Math.min(100, (daysBetween(range.start, targetDate) / total) * 100),
    );
    const sourceY = rowTops[sourceIndex] + WBS_ITEM_ROW_HEIGHT / 2;
    const targetY = rowTops[targetIndex] + WBS_ITEM_ROW_HEIGHT / 2;
    const dayPercent = 100 / total;
    const laneClearance = Math.min(3.5, Math.max(dayPercent * 1.5, 0.7));
    const hasForwardSpace = targetX - sourceX >= laneClearance * 2;
    const bendX = hasForwardSpace
      ? sourceX + (targetX - sourceX) / 2
      : Math.min(99.4, Math.max(sourceX, targetX) + laneClearance);

    return [
      {
        id: dependency.id,
        sourceX,
        sourceY,
        targetX,
        targetY,
        bendX,
        sourceTitle: source.task.title,
        targetTitle: target.task.title,
        dependency,
      },
    ];
  });

  if (!lines.length) return null;
  const height = rows.reduce((sum, row) => sum + wbsRowHeight(row), 0);

  return (
    <svg
      className="dependency-overlay"
      viewBox={`0 0 100 ${height}`}
      style={{ height }}
      preserveAspectRatio="none"
    >
      <defs>
        <marker
          id="dependency-arrow"
          markerWidth="5"
          markerHeight="5"
          refX="4.4"
          refY="2.5"
          orient="auto"
        >
          <path d="M0,0 L5,2.5 L0,5 Z" />
        </marker>
        <marker
          id="dependency-arrow-selected"
          markerWidth="5"
          markerHeight="5"
          refX="4.4"
          refY="2.5"
          orient="auto"
        >
          <path d="M0,0 L5,2.5 L0,5 Z" className="dep-selected-marker" />
        </marker>
      </defs>
      {lines.map((line) => {
        const isSelected = selected?.dependency.id === line.id;
        const d = `M ${line.sourceX} ${line.sourceY} H ${line.bendX} V ${line.targetY} H ${line.targetX}`;
        return (
          <g key={line.id}>
            <path
              d={d}
              className="dep-hit-area"
              onClick={(event) => {
                event.stopPropagation();
                onSelect?.(
                  isSelected
                    ? null
                    : {
                        dependency: line.dependency,
                        sourceTitle: line.sourceTitle,
                        targetTitle: line.targetTitle,
                      },
                );
              }}
            >
              <title>{`${line.sourceTitle} → ${line.targetTitle}`}</title>
            </path>
            <path
              d={d}
              className={isSelected ? "dep-line dep-line-selected" : "dep-line"}
              markerEnd={isSelected ? "url(#dependency-arrow-selected)" : "url(#dependency-arrow)"}
            />
          </g>
        );
      })}
    </svg>
  );
}

export function LightningOverlay({
  rows,
  range,
  today,
}: {
  rows: TimelineRow[];
  range: GanttRange;
  today: string;
}) {
  const totalDays = Math.max(1, daysBetween(range.start, range.end));
  const todayX = (daysBetween(range.start, today) / totalDays) * 100;
  const rowTops = rowTopOffsets(rows);
  const points = rows.flatMap((entry, index) => {
    if (entry.rowType !== "item") return [];
    const row = entry.row;
    const start = row.displayStart;
    const end = row.displayEnd;
    if (!start || !end) return [];
    if (end < range.start || start > range.end) return [];
    const duration = Math.max(1, daysBetween(start, end) + 1);
    const elapsed = Math.max(0, Math.min(duration, daysBetween(start, today) + 1));
    const plannedProgress = elapsed / duration;
    const isOnSchedule = timelineItemState(roadmapRowStateInput(row), today) === "ongoing";
    const actualProgress =
      isInProgressStatus(row.task.state) || isOnSchedule
        ? plannedProgress
        : statusProgress(row.task.state);
    const varianceDays = (actualProgress - plannedProgress) * duration;
    const x = Math.max(0, Math.min(100, todayX + (varianceDays / totalDays) * 100));
    return [{ x, y: WBS_THEME_ROW_HEIGHT + rowTops[index] + WBS_ITEM_ROW_HEIGHT / 2 }];
  });
  if (!points.length) return null;
  const height = Math.max(
    88,
    rows.reduce((sum, row) => sum + wbsRowHeight(row), WBS_THEME_ROW_HEIGHT),
  );
  const path = points.map((point, index) => `${index ? "L" : "M"} ${point.x} ${point.y}`).join(" ");
  return (
    <svg
      className="lightning-overlay"
      viewBox={`0 0 100 ${height}`}
      style={{ height }}
      preserveAspectRatio="none"
      aria-label="計画進捗と実進捗の差分"
    >
      <path d={path} />
    </svg>
  );
}
