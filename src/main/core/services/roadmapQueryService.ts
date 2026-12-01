import {
  aiCreationOriginSchema,
  getRoadmapRequestSchema,
  getRoadmapResponseSchema,
  type GetRoadmapRequest,
  type GetRoadmapResponse,
  type RoadmapDependency,
  type RoadmapItem,
  type RoadmapTreeNode,
} from "../../../shared/contracts/task/public.ts";
import type { RoadmapReadPort, RoadmapRecord } from "../ports/roadmapReadPort.ts";
import { CorePublicError } from "./corePublicError.ts";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeTaskKind(value: unknown): "task" | "period" | "milestone" {
  return value === "period" || value === "milestone" ? value : "task";
}

function normalizeState(
  value: unknown,
): "todo" | "doing" | "waiting" | "review" | "done" | "cancelled" {
  return value === "doing" ||
    value === "waiting" ||
    value === "review" ||
    value === "done" ||
    value === "cancelled"
    ? value
    : "todo";
}

function normalizePriority(value: unknown): "normal" | "high" {
  return value === "high" ? "high" : "normal";
}

function normalizeAiCreation(value: unknown): RoadmapItem["ai_creation"] {
  const parsed = aiCreationOriginSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function compareItems(a: RoadmapItem, b: RoadmapItem): number {
  const aOrder = a.sort_order ?? Number.MAX_SAFE_INTEGER;
  const bOrder = b.sort_order ?? Number.MAX_SAFE_INTEGER;
  if (aOrder !== bOrder) return aOrder - bOrder;
  const aDate = a.schedule?.start_date || a.schedule?.end_date || "9999-12-31";
  const bDate = b.schedule?.start_date || b.schedule?.end_date || "9999-12-31";
  if (aDate !== bDate) return aDate.localeCompare(bDate);
  return a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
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

export class RoadmapQueryService {
  constructor(private readonly port: RoadmapReadPort) {}

  execute(input: GetRoadmapRequest = {}): GetRoadmapResponse {
    const request = getRoadmapRequestSchema.parse(input ?? {});
    const snapshot = this.port.getSnapshot();

    const activeThemes = snapshot.themes.filter((theme) => !theme.deleted_at);
    if (request.theme_id) {
      const exists = activeThemes.some((theme) => text(theme.id) === request.theme_id);
      if (!exists) {
        throw new CorePublicError("NOT_FOUND", "指定したThemeが見つかりません。", 404, {
          field: "theme_id",
        });
      }
    }

    const targetThemes = request.theme_id
      ? activeThemes.filter((theme) => text(theme.id) === request.theme_id)
      : activeThemes.filter((theme) => text(theme.status) !== "archived");

    const targetThemeIds = new Set(targetThemes.map((theme) => text(theme.id)));

    const scheduleByTaskId = new Map<string, RoadmapRecord>();
    for (const schedule of snapshot.schedules) {
      if (schedule.deleted_at || text(schedule.owner_type) !== "task") continue;
      const ownerId = text(schedule.owner_id);
      if (!ownerId) continue;
      if (!scheduleByTaskId.has(ownerId)) scheduleByTaskId.set(ownerId, schedule);
    }

    const activeTasks = snapshot.tasks.filter((task) => !task.deleted_at);
    const taskById = new Map<string, RoadmapRecord>();
    for (const task of activeTasks) {
      const id = text(task.id);
      if (id) taskById.set(id, task);
    }

    const dependencyParticipantIds = new Set<string>();
    const activeDependencies = snapshot.dependencies.filter((dep) => !dep.deleted_at);
    for (const dep of activeDependencies) {
      const from = text(dep.task_id);
      const to = text(dep.depends_on_task_id);
      if (from) dependencyParticipantIds.add(from);
      if (to) dependencyParticipantIds.add(to);
    }

    // 親を辿って period / milestone 配下に属するか判定する。
    const belongsToRoadmapTree = (taskId: string): boolean => {
      const seen = new Set<string>();
      let currentId: string | null = taskId;
      while (currentId && !seen.has(currentId)) {
        seen.add(currentId);
        const task = taskById.get(currentId);
        if (!task) return false;
        const kind = normalizeTaskKind(task.task_kind);
        if (kind === "period" || kind === "milestone") return true;
        currentId = text(task.parent_task_id) || null;
      }
      return false;
    };

    const items: RoadmapItem[] = [];
    for (const task of activeTasks) {
      const id = text(task.id);
      if (!id) continue;
      const projectId = text(task.project_id) || null;
      if (request.theme_id) {
        if (projectId !== request.theme_id) continue;
      } else if (projectId && !targetThemeIds.has(projectId)) {
        continue;
      }

      const state = normalizeState(task.state);
      if (!request.include_completed && (state === "done" || state === "cancelled")) continue;

      const kind = normalizeTaskKind(task.task_kind);
      const rawSchedule = scheduleByTaskId.get(id) || null;
      const hasSchedule = Boolean(
        rawSchedule && (text(rawSchedule.start_date) || text(rawSchedule.end_date)),
      );
      if (
        kind === "task" &&
        !request.include_unscheduled_tasks &&
        !hasSchedule &&
        !dependencyParticipantIds.has(id) &&
        !belongsToRoadmapTree(id)
      ) {
        continue;
      }

      const parentId = text(task.parent_task_id) || null;
      const sortOrder =
        typeof task.sort_order === "number" && Number.isSafeInteger(task.sort_order)
          ? task.sort_order
          : null;

      items.push({
        id,
        title: text(task.title) || "無題",
        description: typeof task.description === "string" ? task.description : "",
        project_id: projectId,
        task_kind: kind,
        parent_task_id: parentId,
        sort_order: sortOrder,
        state,
        priority: normalizePriority(task.priority),
        schedule: rawSchedule
          ? {
              id: text(rawSchedule.id),
              start_date: text(rawSchedule.start_date) || null,
              end_date: text(rawSchedule.end_date) || null,
              date_kind: text(rawSchedule.date_kind) || "unknown",
              range_semantics: text(rawSchedule.range_semantics) || null,
              confidence: text(rawSchedule.confidence) || "tentative",
              granularity: text(rawSchedule.granularity) || "day",
            }
          : null,
        ai_creation: normalizeAiCreation(task.ai_creation),
        ai_seen_at: text(task.ai_seen_at) || null,
      });
    }

    items.sort(compareItems);
    const includedIds = new Set(items.map((item) => item.id));

    const dependencies: RoadmapDependency[] = activeDependencies
      .map((dep) => ({
        id: text(dep.id),
        task_id: text(dep.task_id),
        depends_on_task_id: text(dep.depends_on_task_id),
        dependency_type: "finish_to_start" as const,
      }))
      .filter(
        (dep) =>
          Boolean(dep.id) &&
          includedIds.has(dep.task_id) &&
          includedIds.has(dep.depends_on_task_id),
      )
      .sort((a, b) => a.id.localeCompare(b.id));

    const itemsByTheme = new Map<string | null, RoadmapItem[]>();
    for (const item of items) {
      const key = item.project_id && targetThemeIds.has(item.project_id) ? item.project_id : null;
      const bucket = itemsByTheme.get(key);
      if (bucket) bucket.push(item);
      else itemsByTheme.set(key, [item]);
    }

    const buildTreeNodes = (pool: RoadmapItem[]): RoadmapTreeNode[] => {
      const poolIds = new Set(pool.map((item) => item.id));
      const childrenByParent = new Map<string | null, RoadmapItem[]>();
      for (const item of pool) {
        const parentKey =
          item.parent_task_id && item.parent_task_id !== item.id && poolIds.has(item.parent_task_id)
            ? item.parent_task_id
            : null;
        const list = childrenByParent.get(parentKey);
        if (list) list.push(item);
        else childrenByParent.set(parentKey, [item]);
      }
      for (const list of childrenByParent.values()) list.sort(compareItems);

      const visiting = new Set<string>();
      const buildNode = (item: RoadmapItem): RoadmapTreeNode => {
        visiting.add(item.id);
        const rawChildren = childrenByParent.get(item.id) || [];
        const children: RoadmapTreeNode[] = [];
        for (const child of rawChildren) {
          if (visiting.has(child.id)) continue;
          children.push(buildNode(child));
        }
        visiting.delete(item.id);

        const ownStart = item.schedule?.start_date || item.schedule?.end_date || null;
        const ownEnd = item.schedule?.end_date || item.schedule?.start_date || null;
        const effectiveStart = minDate([
          ownStart,
          ...children.map((child) => child.effective_start_date),
        ]);
        const effectiveEnd = maxDate([
          ownEnd,
          ...children.map((child) => child.effective_end_date),
        ]);
        return {
          id: item.id,
          title: item.title,
          task_kind: item.task_kind,
          state: item.state,
          start_date: ownStart,
          end_date: ownEnd,
          effective_start_date: effectiveStart,
          effective_end_date: effectiveEnd,
          ai_batch_id: item.ai_creation?.command_id ?? null,
          ai_unseen: Boolean(item.ai_creation && !item.ai_seen_at),
          children,
        };
      };

      return (childrenByParent.get(null) || []).map(buildNode);
    };

    const tree: GetRoadmapResponse["tree"] = [];
    for (const theme of targetThemes) {
      const themeId = text(theme.id);
      const pool = itemsByTheme.get(themeId) || [];
      if (!request.theme_id && pool.length === 0) continue;
      tree.push({
        theme_id: themeId,
        theme_name: text(theme.name) || "無題テーマ",
        nodes: buildTreeNodes(pool),
      });
    }
    const ungrouped = itemsByTheme.get(null) || [];
    if (!request.theme_id && ungrouped.length > 0) {
      tree.push({
        theme_id: null,
        theme_name: "テーマ未設定",
        nodes: buildTreeNodes(ungrouped),
      });
    }

    const response: GetRoadmapResponse = {
      schema: "tasken-roadmap/v1",
      workspace_id: snapshot.workspaceId,
      themes: targetThemes.map((theme) => ({
        id: text(theme.id),
        name: text(theme.name) || "無題テーマ",
        color: text(theme.color) || null,
        status: text(theme.status) || "active",
      })),
      items,
      dependencies,
      tree,
      summary: {
        theme_count: tree.length,
        period_count: items.filter((item) => item.task_kind === "period").length,
        milestone_count: items.filter((item) => item.task_kind === "milestone").length,
        task_count: items.filter((item) => item.task_kind === "task").length,
        dependency_count: dependencies.length,
        unseen_ai_count: items.filter((item) => Boolean(item.ai_creation && !item.ai_seen_at))
          .length,
      },
    };
    return getRoadmapResponseSchema.parse(response);
  }
}
