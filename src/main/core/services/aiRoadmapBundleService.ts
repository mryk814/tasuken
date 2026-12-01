import { createHash } from "node:crypto";

import {
  applyRoadmapBundleRequestSchema,
  applyRoadmapBundleResponseSchema,
  type ApplyRoadmapBundleRequest,
  type ApplyRoadmapBundleResponse,
  type RoadmapDependency,
  type RoadmapItem,
} from "../../../shared/contracts/task/public.ts";
import { PERSONAL_DEFAULT_THEME_ID } from "../../../shared/themeRef.mjs";
import type { Entity } from "../../../shared/types/workspace.ts";
import { CorePublicError, directWriteDisabled } from "./corePublicError.ts";

export interface RoadmapBundlePersistence {
  readonly workspaceId: string;
  get(type: string, id: string, includeDeleted?: boolean): Entity | null;
  list(type: string, includeDeleted?: boolean): Entity[];
  runTransaction<T>(
    callback: (tx: {
      get(type: string, id: string, includeDeleted?: boolean): Entity | null;
      save(type: string, entity: Entity, options?: Record<string, unknown>): Entity;
    }) => T,
  ): T;
}

export interface AiRoadmapBundleOptions {
  /** Desktopだけが渡す。本人が設定で直接の書き込みを許しているかを、要求のたびに読む。 */
  isEnabled?: () => boolean;
  onCommitted?: () => void;
  now?: () => string;
}

function stableId(value: string): string {
  const h = createHash("sha256").update(value).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * バッチ取消時の変更検知用ハッシュ。`ai_seen_at`（「見た」確認）は含めないため、
 * 本人が「見た」を押した後でも内容が手直しされていなければ安全にバッチ取消できる。
 */
export function roadmapBundleTaskContentHash(task: Record<string, unknown>): string {
  return sha256(
    JSON.stringify({
      title: task.title ?? "",
      description: task.description ?? "",
      project_id: task.project_id ?? null,
      task_kind: task.task_kind ?? "task",
      parent_task_id: task.parent_task_id ?? null,
      sort_order: task.sort_order ?? null,
      state: task.state ?? "todo",
      priority: task.priority ?? "normal",
    }),
  );
}

export function roadmapBundleScheduleContentHash(schedule: Record<string, unknown>): string {
  return sha256(
    JSON.stringify({
      start_date: schedule.start_date ?? null,
      end_date: schedule.end_date ?? null,
      date_kind: schedule.date_kind ?? "unknown",
      range_semantics: schedule.range_semantics ?? null,
      confidence: schedule.confidence ?? "tentative",
      granularity: schedule.granularity ?? "day",
    }),
  );
}

function isValidCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function deriveScheduleFields(item: {
  task_kind: "task" | "period" | "milestone";
  start_date?: string | null;
  end_date?: string | null;
  range_semantics?: "ongoing" | "once_within_window" | null;
  confidence: "fixed" | "tentative" | "rough";
}) {
  const start = item.start_date || null;
  const end = item.end_date || null;
  if (!start && !end) return null;
  if (item.task_kind === "milestone") {
    const pointDate = end || start;
    return {
      start_date: pointDate,
      end_date: pointDate,
      date_kind: "point" as const,
      range_semantics: null,
      confidence: item.confidence,
      granularity: "day" as const,
    };
  }
  if (start && end && end > start) {
    return {
      start_date: start,
      end_date: end,
      date_kind: "range" as const,
      range_semantics: item.range_semantics ?? null,
      confidence: item.confidence,
      granularity: "day" as const,
    };
  }
  if (start && end && end === start) {
    return {
      start_date: start,
      end_date: end,
      date_kind: "point" as const,
      range_semantics: null,
      confidence: item.confidence,
      granularity: "day" as const,
    };
  }
  if (end) {
    return {
      start_date: null,
      end_date: end,
      date_kind: "deadline" as const,
      range_semantics: null,
      confidence: item.confidence,
      granularity: "day" as const,
    };
  }
  return {
    start_date: start,
    end_date: null,
    date_kind: "point" as const,
    range_semantics: null,
    confidence: item.confidence,
    granularity: "day" as const,
  };
}

function toRoadmapItem(task: Entity, schedule: Entity | null): RoadmapItem {
  const aiCreation =
    task.ai_creation && typeof task.ai_creation === "object"
      ? (task.ai_creation as RoadmapItem["ai_creation"])
      : null;
  return {
    id: String(task.id),
    title: String(task.title || ""),
    description: typeof task.description === "string" ? task.description : "",
    project_id: typeof task.project_id === "string" ? task.project_id : null,
    task_kind:
      task.task_kind === "period" || task.task_kind === "milestone" ? task.task_kind : "task",
    parent_task_id: typeof task.parent_task_id === "string" ? task.parent_task_id : null,
    sort_order: typeof task.sort_order === "number" ? task.sort_order : null,
    state:
      task.state === "doing" ||
      task.state === "waiting" ||
      task.state === "review" ||
      task.state === "done" ||
      task.state === "cancelled"
        ? task.state
        : "todo",
    priority: task.priority === "high" ? "high" : "normal",
    schedule: schedule
      ? {
          id: String(schedule.id),
          start_date: typeof schedule.start_date === "string" ? schedule.start_date : null,
          end_date: typeof schedule.end_date === "string" ? schedule.end_date : null,
          date_kind: String(schedule.date_kind || "unknown"),
          range_semantics:
            typeof schedule.range_semantics === "string" ? schedule.range_semantics : null,
          confidence: String(schedule.confidence || "tentative"),
          granularity: String(schedule.granularity || "day"),
        }
      : null,
    ai_creation: aiCreation,
    ai_seen_at: typeof task.ai_seen_at === "string" ? task.ai_seen_at : null,
  };
}

/**
 * 工程表（period / milestone / task + schedule + task_dependency）を1トランザクションで一括投入する（#883）。
 * temp_id を idempotency_key + temp_id の決定論的 UUID へ解決し、全件検証（Theme・日付・親子・依存の非循環）
 * を通してから保存する。同一バッチの command_id が ai_creation に付き、undo_change で一括取消できる。
 */
export class AiRoadmapBundleService {
  private readonly now: () => string;

  constructor(
    private readonly persistence: RoadmapBundlePersistence,
    private readonly options: AiRoadmapBundleOptions = {},
  ) {
    this.now = options.now || (() => new Date().toISOString());
  }

  execute(input: ApplyRoadmapBundleRequest): ApplyRoadmapBundleResponse {
    if (this.options.isEnabled && !this.options.isEnabled()) throw directWriteDisabled();
    const request = applyRoadmapBundleRequestSchema.parse(input);

    const commandId = stableId(
      JSON.stringify([
        this.persistence.workspaceId,
        "roadmap_bundle",
        request.source_app,
        request.idempotency_key,
      ]),
    );
    const eventId = `ai-roadmap-bundle-${commandId}`;
    const fingerprint = sha256(JSON.stringify({ ...request, dry_run: false }));

    const previous = this.persistence.get("change_event", eventId, true);
    if (previous) {
      if (previous.command_fingerprint !== fingerprint) {
        throw new CorePublicError(
          "IDEMPOTENCY_CONFLICT",
          "同じidempotency_keyの内容が異なります。",
          409,
          { field: "idempotency_key" },
        );
      }
      return this.readbackDuplicate(commandId, request, previous);
    }

    // 1. temp_id の一意性と決定論的 UUID 解決
    const resolvedIds: Record<string, string> = {};
    const itemByTempId = new Map<string, (typeof request.items)[number] & { index: number }>();
    for (let index = 0; index < request.items.length; index += 1) {
      const item = request.items[index];
      if (itemByTempId.has(item.temp_id)) {
        throw new CorePublicError(
          "VALIDATION_ERROR",
          `temp_id "${item.temp_id}" が重複しています。`,
          400,
          { field: `items[${index}].temp_id` },
        );
      }
      const entityId = stableId(`${commandId}:item:${item.temp_id}`);
      if (this.persistence.get("task", entityId, true)) {
        throw new CorePublicError(
          "IDEMPOTENCY_CONFLICT",
          `生成ID (${item.temp_id}) が既に存在します。`,
          409,
        );
      }
      resolvedIds[item.temp_id] = entityId;
      itemByTempId.set(item.temp_id, { ...item, index });
    }

    // 2. 日付の実在検証
    for (let index = 0; index < request.items.length; index += 1) {
      const item = request.items[index];
      if (item.start_date && !isValidCalendarDate(item.start_date)) {
        throw new CorePublicError(
          "VALIDATION_ERROR",
          `start_date "${item.start_date}" は実在する日付ではありません。`,
          400,
          { field: `items[${index}].start_date` },
        );
      }
      if (item.end_date && !isValidCalendarDate(item.end_date)) {
        throw new CorePublicError(
          "VALIDATION_ERROR",
          `end_date "${item.end_date}" は実在する日付ではありません。`,
          400,
          { field: `items[${index}].end_date` },
        );
      }
    }

    // 3. バンドル既定 Theme の存在検証
    if (request.theme_id) {
      const theme = this.persistence.get("theme", request.theme_id);
      if (!theme || theme.deleted_at) {
        throw new CorePublicError("INVALID_REFERENCE", "指定したThemeがありません。", 400, {
          field: "theme_id",
        });
      }
    }

    // 4. 親子参照の存在検証・非循環検証・親→子トポロジカルソート
    const existingParentCache = new Map<string, Entity>();
    for (let index = 0; index < request.items.length; index += 1) {
      const item = request.items[index];
      if (item.parent_temp_id) {
        if (item.parent_temp_id === item.temp_id) {
          throw new CorePublicError(
            "CYCLE_DETECTED",
            `項目 "${item.temp_id}" が自分自身を親にしています。`,
            400,
            { field: `items[${index}].parent_temp_id` },
          );
        }
        if (!itemByTempId.has(item.parent_temp_id)) {
          throw new CorePublicError(
            "INVALID_REFERENCE",
            `親temp_id "${item.parent_temp_id}" がバンドル内に存在しません。`,
            400,
            { field: `items[${index}].parent_temp_id` },
          );
        }
      }
      if (item.parent_task_id) {
        const parentTask = this.persistence.get("task", item.parent_task_id, true);
        if (!parentTask || parentTask.deleted_at) {
          throw new CorePublicError("INVALID_REFERENCE", "指定した親Taskがありません。", 400, {
            field: `items[${index}].parent_task_id`,
          });
        }
        existingParentCache.set(item.parent_task_id, parentTask);
      }
    }

    const orderedTempIds: string[] = [];
    const visitState = new Map<string, "visiting" | "visited">();
    const visitParent = (tempId: string) => {
      const state = visitState.get(tempId);
      if (state === "visited") return;
      if (state === "visiting") {
        throw new CorePublicError("CYCLE_DETECTED", `親子関係が循環しています (${tempId})。`, 400, {
          field: "items",
        });
      }
      visitState.set(tempId, "visiting");
      const entry = itemByTempId.get(tempId)!;
      if (entry.parent_temp_id) visitParent(entry.parent_temp_id);
      visitState.set(tempId, "visited");
      orderedTempIds.push(tempId);
    };
    for (const item of request.items) visitParent(item.temp_id);

    // 5. 各項目の Theme 解決と存在検証（親→子順なので親の解決済み Theme を引き継げる）
    const resolvedThemeByTempId = new Map<string, string>();
    for (const tempId of orderedTempIds) {
      const item = itemByTempId.get(tempId)!;
      const inheritedFromParent = item.parent_temp_id
        ? resolvedThemeByTempId.get(item.parent_temp_id)
        : item.parent_task_id
          ? (existingParentCache.get(item.parent_task_id)?.project_id as string | undefined)
          : undefined;
      const themeId =
        item.theme_id || request.theme_id || inheritedFromParent || PERSONAL_DEFAULT_THEME_ID;
      const theme = this.persistence.get("theme", themeId);
      if (!theme || theme.deleted_at) {
        throw new CorePublicError("INVALID_REFERENCE", "指定したThemeがありません。", 400, {
          field: `items[${item.index}].theme_id`,
        });
      }
      resolvedThemeByTempId.set(tempId, themeId);
    }

    // 6. 依存の解決・存在検証・重複排除・既存依存との合成グラフ非循環検証
    const existingDependencies = this.persistence
      .list("task_dependency", false)
      .filter((dep) => !dep.deleted_at);
    const existingEdgeKeys = new Set(
      existingDependencies.map(
        (dep) => `${String(dep.task_id)}->${String(dep.depends_on_task_id)}`,
      ),
    );

    const resolveDepTarget = (
      tempId: string | undefined,
      taskId: string | undefined,
      fieldPath: string,
    ): string => {
      if (tempId) {
        const resolved = resolvedIds[tempId];
        if (!resolved) {
          throw new CorePublicError(
            "INVALID_REFERENCE",
            `依存先のtemp_id "${tempId}" がバンドル内に存在しません。`,
            400,
            { field: fieldPath },
          );
        }
        return resolved;
      }
      const existing = taskId ? this.persistence.get("task", taskId, true) : null;
      if (!existing || existing.deleted_at) {
        throw new CorePublicError("INVALID_REFERENCE", "依存先のTaskが存在しません。", 400, {
          field: fieldPath,
        });
      }
      return String(existing.id);
    };

    const newDependencies: Array<{
      id: string;
      task_id: string;
      depends_on_task_id: string;
      dependency_type: "finish_to_start";
    }> = [];
    const seenNewEdgeKeys = new Set<string>();
    for (let index = 0; index < request.dependencies.length; index += 1) {
      const dep = request.dependencies[index];
      const taskId = resolveDepTarget(
        dep.task_temp_id,
        dep.task_id,
        `dependencies[${index}].${dep.task_temp_id ? "task_temp_id" : "task_id"}`,
      );
      const dependsOnId = resolveDepTarget(
        dep.depends_on_temp_id,
        dep.depends_on_task_id,
        `dependencies[${index}].${dep.depends_on_temp_id ? "depends_on_temp_id" : "depends_on_task_id"}`,
      );
      if (taskId === dependsOnId) {
        throw new CorePublicError("CYCLE_DETECTED", "自分自身への依存は設定できません。", 400, {
          field: `dependencies[${index}]`,
        });
      }
      const key = `${taskId}->${dependsOnId}`;
      if (existingEdgeKeys.has(key) || seenNewEdgeKeys.has(key)) continue;
      seenNewEdgeKeys.add(key);
      newDependencies.push({
        id: stableId(`${commandId}:dep:${taskId}:${dependsOnId}`),
        task_id: taskId,
        depends_on_task_id: dependsOnId,
        dependency_type: "finish_to_start",
      });
    }

    // 合成グラフの循環検証（task_id -> depends_on_task_id）
    const adj = new Map<string, string[]>();
    const addEdge = (from: string, to: string) => {
      const list = adj.get(from);
      if (list) list.push(to);
      else adj.set(from, [to]);
    };
    for (const dep of existingDependencies) {
      addEdge(String(dep.task_id), String(dep.depends_on_task_id));
    }
    for (const dep of newDependencies) {
      addEdge(dep.task_id, dep.depends_on_task_id);
    }
    const depVisit = new Map<string, "visiting" | "visited">();
    const checkDepCycle = (nodeId: string) => {
      const state = depVisit.get(nodeId);
      if (state === "visited") return;
      if (state === "visiting") {
        throw new CorePublicError("CYCLE_DETECTED", "依存関係が循環しています。", 400, {
          field: "dependencies",
        });
      }
      depVisit.set(nodeId, "visiting");
      for (const next of adj.get(nodeId) || []) checkDepCycle(next);
      depVisit.set(nodeId, "visited");
    };
    for (const dep of newDependencies) checkDepCycle(dep.task_id);

    // 7. 保存エンティティの組み立て（親→子順）
    const receivedAt = this.now();
    const origin = {
      schema: "tasken-ai-creation/v1" as const,
      command_id: commandId,
      caller: request.caller,
      source_app: request.source_app,
      source_session: request.source_session || null,
      received_at: receivedAt,
      reason: request.reason,
    };

    const preparedTasks: Entity[] = [];
    const preparedSchedules: Entity[] = [];
    const scheduleByTaskId = new Map<string, Entity>();
    const taskHashes: Record<string, string> = {};
    const scheduleHashes: Record<string, string> = {};

    for (const tempId of orderedTempIds) {
      const item = itemByTempId.get(tempId)!;
      const taskId = resolvedIds[tempId];
      const parentTaskId = item.parent_temp_id
        ? resolvedIds[item.parent_temp_id]
        : item.parent_task_id || null;
      const themeId = resolvedThemeByTempId.get(tempId)!;
      const sortOrder = item.sort_order ?? item.index;
      const taskEntity: Entity = {
        id: taskId,
        title: item.title,
        description: item.description,
        project_id: themeId,
        task_kind: item.task_kind,
        ...(parentTaskId ? { parent_task_id: parentTaskId } : {}),
        sort_order: sortOrder,
        state: "todo",
        priority: item.priority,
        requester: "self",
        ai_authority: "ai_generated",
        ai_creation: origin,
        ai_seen_at: null,
      };
      preparedTasks.push(taskEntity);
      taskHashes[taskId] = roadmapBundleTaskContentHash(taskEntity);

      const scheduleFields = deriveScheduleFields(item);
      if (scheduleFields) {
        const scheduleId = stableId(`${commandId}:schedule:${tempId}`);
        const scheduleEntity: Entity = {
          id: scheduleId,
          owner_type: "task",
          owner_id: taskId,
          ...scheduleFields,
        };
        preparedSchedules.push(scheduleEntity);
        scheduleByTaskId.set(taskId, scheduleEntity);
        scheduleHashes[scheduleId] = roadmapBundleScheduleContentHash(scheduleEntity);
      }
    }

    if (request.dry_run) {
      const previewItems = preparedTasks.map((task) =>
        toRoadmapItem(task, scheduleByTaskId.get(String(task.id)) || null),
      );
      return applyRoadmapBundleResponseSchema.parse({
        schema: "tasken-roadmap-bundle/v1",
        status: "dry_run",
        change_id: commandId,
        batch_command_id: commandId,
        workspace_id: this.persistence.workspaceId,
        canonical_node: "this_node",
        resolved_ids: resolvedIds,
        created_items: previewItems,
        created_dependencies: newDependencies,
        summary: {
          item_count: previewItems.length,
          schedule_count: preparedSchedules.length,
          dependency_count: newDependencies.length,
        },
      });
    }

    const themeIds = [
      ...new Set(preparedTasks.map((task) => String(task.project_id || ""))),
    ].filter(Boolean);
    const event: Entity = {
      id: eventId,
      entity_type: "task",
      record_type: "task",
      entity_id: String(preparedTasks[0].id),
      change_type: "created",
      changed_at: receivedAt,
      event_kind: "task_created",
      occurred_at: receivedAt,
      entity_ref: { type: "task", id: String(preparedTasks[0].id) },
      actor_kind: "ai_agent",
      actor_id: request.caller,
      source: "ai",
      command_source: "mcp",
      command_id: commandId,
      command_name: "ApplyRoadmapBundle",
      command_fingerprint: fingerprint,
      reason: request.reason,
      metadata: {
        include_in_activity: true,
        command_id: commandId,
        command_name: "ApplyRoadmapBundle",
        command_source: "mcp",
        session_id: request.source_session || commandId,
        dedupe_key: `roadmap-bundle:${commandId}`,
        ai_direct: {
          action: "roadmap_bundle",
          caller: request.caller,
          source_app: request.source_app,
          source_session: request.source_session || null,
          reason: request.reason,
        },
        roadmap_bundle: {
          task_ids: preparedTasks.map((task) => String(task.id)),
          schedule_ids: preparedSchedules.map((schedule) => String(schedule.id)),
          dependency_ids: newDependencies.map((dep) => dep.id),
          task_hashes: taskHashes,
          schedule_hashes: scheduleHashes,
          item_count: preparedTasks.length,
          theme_ids: themeIds,
          resolved_ids: resolvedIds,
        },
      },
    };

    const saved = this.persistence.runTransaction((tx) => {
      const savedTasks: Entity[] = [];
      const savedSchedules = new Map<string, Entity>();
      const savedDeps: RoadmapDependency[] = [];
      for (const task of preparedTasks) {
        savedTasks.push(tx.save("task", task, { source: "ai" }));
      }
      for (const schedule of preparedSchedules) {
        const persisted = tx.save("schedule", schedule, { source: "ai" });
        savedSchedules.set(String(schedule.owner_id), persisted);
      }
      for (const dep of newDependencies) {
        const persisted = tx.save("task_dependency", dep, { source: "ai" });
        savedDeps.push({
          id: String(persisted.id),
          task_id: String(persisted.task_id),
          depends_on_task_id: String(persisted.depends_on_task_id),
          dependency_type: "finish_to_start",
        });
      }
      tx.save("change_event", event, { source: "ai" });
      return { savedTasks, savedSchedules, savedDeps };
    });

    this.options.onCommitted?.();

    const createdItems = saved.savedTasks.map((task) =>
      toRoadmapItem(task, saved.savedSchedules.get(String(task.id)) || null),
    );
    return applyRoadmapBundleResponseSchema.parse({
      schema: "tasken-roadmap-bundle/v1",
      status: "created",
      change_id: commandId,
      batch_command_id: commandId,
      workspace_id: this.persistence.workspaceId,
      canonical_node: "this_node",
      resolved_ids: resolvedIds,
      created_items: createdItems,
      created_dependencies: saved.savedDeps,
      summary: {
        item_count: createdItems.length,
        schedule_count: saved.savedSchedules.size,
        dependency_count: saved.savedDeps.length,
      },
    });
  }

  private readbackDuplicate(
    commandId: string,
    request: ReturnType<typeof applyRoadmapBundleRequestSchema.parse>,
    previous: Entity,
  ): ApplyRoadmapBundleResponse {
    const metadata =
      previous.metadata && typeof previous.metadata === "object"
        ? (previous.metadata as Record<string, unknown>)
        : {};
    const bundle =
      metadata.roadmap_bundle && typeof metadata.roadmap_bundle === "object"
        ? (metadata.roadmap_bundle as Record<string, unknown>)
        : {};
    const taskIds = Array.isArray(bundle.task_ids) ? bundle.task_ids.map(String) : [];
    const scheduleIds = Array.isArray(bundle.schedule_ids) ? bundle.schedule_ids.map(String) : [];
    const dependencyIds = Array.isArray(bundle.dependency_ids)
      ? bundle.dependency_ids.map(String)
      : [];
    const resolvedIds =
      bundle.resolved_ids && typeof bundle.resolved_ids === "object"
        ? (bundle.resolved_ids as Record<string, string>)
        : Object.fromEntries(
            request.items.map((item) => [
              item.temp_id,
              stableId(`${commandId}:item:${item.temp_id}`),
            ]),
          );

    const scheduleByTask = new Map<string, Entity>();
    for (const scheduleId of scheduleIds) {
      const schedule = this.persistence.get("schedule", scheduleId, true);
      if (schedule) scheduleByTask.set(String(schedule.owner_id), schedule);
    }
    const createdItems: RoadmapItem[] = [];
    for (const taskId of taskIds) {
      const task = this.persistence.get("task", taskId, true);
      if (task) createdItems.push(toRoadmapItem(task, scheduleByTask.get(taskId) || null));
    }
    const createdDependencies: RoadmapDependency[] = [];
    for (const depId of dependencyIds) {
      const dep = this.persistence.get("task_dependency", depId, true);
      if (dep) {
        createdDependencies.push({
          id: String(dep.id),
          task_id: String(dep.task_id),
          depends_on_task_id: String(dep.depends_on_task_id),
          dependency_type: "finish_to_start",
        });
      }
    }

    return applyRoadmapBundleResponseSchema.parse({
      schema: "tasken-roadmap-bundle/v1",
      status: "duplicate",
      change_id: commandId,
      batch_command_id: commandId,
      workspace_id: this.persistence.workspaceId,
      canonical_node: "this_node",
      resolved_ids: resolvedIds,
      created_items: createdItems,
      created_dependencies: createdDependencies,
      summary: {
        item_count: createdItems.length,
        schedule_count: scheduleByTask.size,
        dependency_count: createdDependencies.length,
      },
    });
  }
}
