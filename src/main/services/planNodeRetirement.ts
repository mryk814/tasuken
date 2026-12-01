import { createHash } from "node:crypto";
import fs from "node:fs";

/**
 * 文字列の並びから決まる UUID（v5 の形）。
 * 値を変えると写した Task / Schedule / TaskDependency と別の ID になり、
 * 次の起動で重複作成してしまうため、形も入力も変えない（#883）。
 */
function derivedUuid(parts: string[]): string {
  const hash = createHash("sha256").update(parts.join("\0")).digest("hex");
  const value = `${hash.slice(0, 12)}5${hash.slice(13, 16)}8${hash.slice(17, 32)}`;
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

/** 工程表の plan_node を写した Task の ID。どの端末でも同じ plan_node からは同じ値になる。 */
export function planNodeTaskId(planNodeId: string): string {
  return derivedUuid(["tasken-retired-plan-node-task", planNodeId]);
}

/** plan_node の日程を写した Task 日程の ID。 */
export function planNodeScheduleId(scheduleId: string): string {
  return derivedUuid(["tasken-retired-plan-node-schedule", scheduleId]);
}

/** plan_dependency を写した task_dependency の ID。 */
export function planDependencyTaskDependencyId(planDependencyId: string): string {
  return derivedUuid(["tasken-retired-plan-dependency", planDependencyId]);
}

/** plan_node_id を持つ既存 Task を parent_task_id へ付け替える際の固定 revision ID。 */
export function planNodeTaskReparentRevisionId(
  taskId: string,
  headBefore: string,
  parentTaskId: string,
): string {
  return derivedUuid(["tasken-retired-plan-node-reparent", taskId, headBefore, parentTaskId]);
}

/**
 * 工程表の plan_node / plan_dependency / schedule(plan_node) を
 * Task (task_kind: "period" | "milestone") / task_dependency / schedule(task) へ写す（#883）。
 *
 * - 起動のたびに確かめ、まだ写していない物だけを写す。元の plan_node / plan_dependency は
 *   消さず書き換えもしない（記録を失わない）。
 * - 写した記録の ID は元の ID から決まる（planNodeMigration.mjs）。墓標を含め既にあれば写さない。
 *   だから二度目は写らず、本人が写した Task を消せば消したまま残る。
 * - 同期を使っている端末は、ほかの端末の変更を取り込み終えている時だけ写す。
 * - 写す物がある時だけ、写す前に DB の控えを取る。控えが取れなければ写さず次の起動でやり直す。
 * - 画面の無い NAS の replica では呼ばない（Desktop の起動だけ）。
 */

type RecordLike = Record<string, unknown>;

export interface PlanNodeConversionSource {
  list(type: string, includeDeleted?: boolean): RecordLike[];
  get(type: string, id: string, includeDeleted?: boolean): RecordLike | null;
  syncHead?(type: string, id: string): string | null;
}

export interface PlanNodeDerivedRecordWrite {
  type: "task" | "schedule" | "task_dependency";
  entity: RecordLike;
  operationAt: string;
}

export interface PlanNodeTaskReparentWrite {
  taskId: string;
  entity: RecordLike;
  fixedRevisionId: string;
}

const BACKUP_MARK = "plan_node_conversion_backup";

export interface PlanNodeConversionRepository extends PlanNodeConversionSource {
  writeDerivedRecords(records: PlanNodeDerivedRecordWrite[]): number;
  applyPathRelativization?(type: string, entity: RecordLike, fixedRevisionId: string): unknown;
  readRetiredExportMark(name: typeof BACKUP_MARK): string | null;
  markRetiredExportDone(name: typeof BACKUP_MARK, value: string): void;
}

export interface PlanNodeConversionPlan {
  derived: PlanNodeDerivedRecordWrite[];
  reparents: PlanNodeTaskReparentWrite[];
  nodeCount: number;
  dependencyCount: number;
}

export type PlanNodeConversionResult =
  | { state: "nothing" | "error" }
  | { state: "not_caught_up" | "backup_failed"; pending: number }
  | {
      state: "done";
      nodes: number;
      tasks: number;
      schedules: number;
      dependencies: number;
      reparented: number;
      failed: number;
    };

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value));
}

const PLAN_NODE_TASK_STATES: Record<string, string> = {
  planned: "todo",
  active: "doing",
  done: "done",
  cancelled: "cancelled",
};

const SCHEDULE_FIELDS = [
  "start_date",
  "end_date",
  "date_kind",
  "range_semantics",
  "confidence",
  "granularity",
  "end_time",
  "notify_before_minutes",
  "baseline_start",
  "baseline_end",
  "actual_start",
  "actual_end",
] as const;

function liveId(source: PlanNodeConversionSource, types: string[], id: unknown): string {
  const value = text(id);
  return value && types.some((type) => Boolean(source.get(type, value))) ? value : "";
}

/** 親→子の順に並べる。循環や存在しない親は、親参照を外して壊れないようにする。 */
function sortParentsFirst(nodes: RecordLike[]): {
  ordered: RecordLike[];
  validParents: Map<string, string | null>;
} {
  const byId = new Map<string, RecordLike>();
  const sorted = [...nodes].sort(
    (a, b) =>
      Number(a.sort_order ?? Number.MAX_SAFE_INTEGER) -
        Number(b.sort_order ?? Number.MAX_SAFE_INTEGER) ||
      text(a.created_at).localeCompare(text(b.created_at)) ||
      text(a.id).localeCompare(text(b.id)),
  );
  for (const node of sorted) {
    const id = text(node.id);
    if (id) byId.set(id, node);
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: RecordLike[] = [];
  const validParents = new Map<string, string | null>();

  function visit(node: RecordLike) {
    const id = text(node.id);
    if (!id || visited.has(id)) return;
    visiting.add(id);
    const parentId = text(node.parent_plan_node_id);
    if (parentId && parentId !== id && byId.has(parentId) && !visiting.has(parentId)) {
      visit(byId.get(parentId)!);
      validParents.set(id, parentId);
    } else {
      validParents.set(id, null);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(node);
  }

  for (const node of sorted) visit(node);
  return { ordered, validParents };
}

export function planNodeTaskEntity(
  node: RecordLike,
  parentPlanNodeId: string | null,
  source: PlanNodeConversionSource,
): PlanNodeDerivedRecordWrite {
  const nodeId = text(node.id);
  const createdAt = isTimestamp(node.created_at) ? node.created_at : undefined;
  const updatedAt = isTimestamp(node.updated_at) ? node.updated_at : (createdAt ?? "");
  const state = PLAN_NODE_TASK_STATES[text(node.state)] || "todo";
  const nodeKind = text(node.type) || text(node.node_type);
  const taskKind = nodeKind === "milestone" ? "milestone" : "period";
  const aiFields = Object.fromEntries(
    Object.entries(node).filter(([key]) => key.startsWith("ai_")),
  );
  const sortOrder =
    typeof node.sort_order === "number" &&
    Number.isSafeInteger(node.sort_order) &&
    node.sort_order >= 0
      ? node.sort_order
      : undefined;
  const entity: RecordLike = {
    ...aiFields,
    id: planNodeTaskId(nodeId),
    title: text(node.title) || "無題の工程",
    description: typeof node.description === "string" ? node.description : "",
    state,
    priority: "normal",
    task_kind: taskKind,
    ...(sortOrder !== undefined ? { sort_order: sortOrder } : {}),
    // 消した Theme は指さない（保存の検査が断る）。元の plan_node には値が残る。
    project_id: liveId(source, ["project", "theme"], node.project_id) || null,
    parent_task_id: parentPlanNodeId ? planNodeTaskId(parentPlanNodeId) : null,
    completed_at: state === "done" ? updatedAt || null : null,
    source: "plan_node",
    ...(createdAt ? { created_at: createdAt } : {}),
  };
  return { type: "task", entity, operationAt: updatedAt };
}

export function planPlanNodeConversion(source: PlanNodeConversionSource): PlanNodeConversionPlan {
  const schedulesByNode = new Map<string, RecordLike[]>();
  for (const schedule of source.list("schedule")) {
    if (text(schedule.owner_type) !== "plan_node") continue;
    const owner = text(schedule.owner_id);
    if (!owner) continue;
    const list = schedulesByNode.get(owner);
    if (list) list.push(schedule);
    else schedulesByNode.set(owner, [schedule]);
  }

  const { ordered, validParents } = sortParentsFirst(source.list("plan_node"));
  const derived: PlanNodeDerivedRecordWrite[] = [];
  const liveMigratedTaskIds = new Set<string>();
  let nodeCount = 0;

  for (const node of ordered) {
    const nodeId = text(node.id);
    if (!nodeId) continue;
    const taskId = planNodeTaskId(nodeId);
    const existingTask = source.get("task", taskId, true);
    if (existingTask?.deleted_at) continue;
    liveMigratedTaskIds.add(taskId);

    const rawParent = validParents.get(nodeId) ?? null;
    const parent =
      rawParent && liveMigratedTaskIds.has(planNodeTaskId(rawParent)) ? rawParent : null;
    const taskWrite = planNodeTaskEntity(node, parent, source);
    let touched = false;
    if (!existingTask) {
      derived.push(taskWrite);
      touched = true;
    }

    for (const schedule of schedulesByNode.get(nodeId) || []) {
      const scheduleId = planNodeScheduleId(text(schedule.id));
      if (source.get("schedule", scheduleId, true)) continue;
      const entity: RecordLike = { id: scheduleId, owner_type: "task", owner_id: taskId };
      for (const field of SCHEDULE_FIELDS) if (field in schedule) entity[field] = schedule[field];
      if (isTimestamp(schedule.created_at)) entity.created_at = schedule.created_at;
      entity.source = "plan_node";
      const operationAt = isTimestamp(schedule.updated_at)
        ? schedule.updated_at
        : text(entity.created_at) || taskWrite.operationAt;
      derived.push({ type: "schedule", entity, operationAt });
      touched = true;
    }
    if (touched) nodeCount += 1;
  }

  let dependencyCount = 0;
  const planDependencies = [...source.list("plan_dependency")].sort((a, b) =>
    text(a.id).localeCompare(text(b.id)),
  );
  for (const dep of planDependencies) {
    const depId = text(dep.id);
    const fromNodeId = text(dep.plan_node_id);
    const dependsOnNodeId = text(dep.depends_on_plan_node_id);
    if (!depId || !fromNodeId || !dependsOnNodeId || fromNodeId === dependsOnNodeId) continue;
    const taskId = planNodeTaskId(fromNodeId);
    const dependsOnTaskId = planNodeTaskId(dependsOnNodeId);
    if (!liveMigratedTaskIds.has(taskId) || !liveMigratedTaskIds.has(dependsOnTaskId)) continue;
    const targetId = planDependencyTaskDependencyId(depId);
    if (source.get("task_dependency", targetId, true)) continue;
    const createdAt = isTimestamp(dep.created_at) ? dep.created_at : undefined;
    const updatedAt = isTimestamp(dep.updated_at) ? dep.updated_at : (createdAt ?? "");
    derived.push({
      type: "task_dependency",
      entity: {
        id: targetId,
        task_id: taskId,
        depends_on_task_id: dependsOnTaskId,
        dependency_type: "fs",
        source: "plan_node",
        ...(createdAt ? { created_at: createdAt } : {}),
      },
      operationAt: updatedAt,
    });
    dependencyCount += 1;
  }

  // 工程表に紐づく既存の通常 Task（plan_node_id）は、写した親 Task の子にする。
  const reparents: PlanNodeTaskReparentWrite[] = [];
  for (const task of source.list("task")) {
    const taskId = text(task.id);
    const planNodeId = text(task.plan_node_id);
    if (!taskId || !planNodeId || text(task.parent_task_id)) continue;
    const parentTaskId = planNodeTaskId(planNodeId);
    if (parentTaskId === taskId || !liveMigratedTaskIds.has(parentTaskId)) continue;
    const headBefore = source.syncHead?.("task", taskId) || "";
    const fixedRevisionId = planNodeTaskReparentRevisionId(taskId, headBefore, parentTaskId);
    if (headBefore === fixedRevisionId) continue;
    reparents.push({
      taskId,
      entity: { ...task, parent_task_id: parentTaskId },
      fixedRevisionId,
    });
  }

  return { derived, reparents, nodeCount, dependencyCount };
}

function planSignature(plan: PlanNodeConversionPlan): string {
  const ids = [
    ...plan.derived.map((record) => `${record.type}:${String(record.entity.id)}`),
    ...plan.reparents.map((entry) => `reparent:${entry.taskId}:${entry.fixedRevisionId}`),
  ].sort();
  return createHash("sha256").update(ids.join("\0")).digest("hex");
}

function readBackupMark(raw: string | null): { signature: string; path: string } | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { signature?: unknown; path?: unknown };
    return typeof value.signature === "string" && typeof value.path === "string"
      ? { signature: value.signature, path: value.path }
      : null;
  } catch {
    return null;
  }
}

function pendingOf(plan: PlanNodeConversionPlan): number {
  return plan.derived.length + plan.reparents.length;
}

/**
 * 起動の後に呼ぶ。写す物があれば、同期が追いついているかを確かめ、控えを取り、写す。
 * 失敗は起動を止めない。ログには数と code だけを出し、題名や本文は出さない。
 */
export async function runPlanNodeConversionOnce(input: {
  repository: PlanNodeConversionRepository;
  /** 写す前の DB の控え。作れたらファイルの場所、作れなければ null。 */
  backup: () => Promise<string | null>;
  /** 同期がほかの端末に追いついているか。省くと追いついているとみなす（同期の無い試験）。 */
  isCaughtUp?: () => Promise<boolean>;
  backupExists?: (filePath: string) => boolean;
  log?: (level: "info" | "warn", message: string) => void;
}): Promise<PlanNodeConversionResult> {
  const { repository, log = () => {}, backupExists = (p) => fs.existsSync(p) } = input;
  try {
    let plan = planPlanNodeConversion(repository);
    if (pendingOf(plan) === 0) return { state: "nothing" };
    if (input.isCaughtUp) {
      let caughtUp = false;
      try {
        caughtUp = await input.isCaughtUp();
      } catch {
        caughtUp = false;
      }
      if (!caughtUp) {
        log("info", `同期が追いつくまで工程表を Task に写さない: pending=${pendingOf(plan)}`);
        return { state: "not_caught_up", pending: pendingOf(plan) };
      }
      // 追いつく間に、ほかの端末の写しが届いていれば、それはもう写さない。
      plan = planPlanNodeConversion(repository);
      if (pendingOf(plan) === 0) return { state: "nothing" };
    }

    const signature = planSignature(plan);
    const mark = readBackupMark(repository.readRetiredExportMark(BACKUP_MARK));
    if (!(mark && mark.signature === signature && backupExists(mark.path))) {
      let backupPath: string | null = null;
      try {
        backupPath = await input.backup();
      } catch {
        backupPath = null;
      }
      if (!backupPath) {
        log(
          "warn",
          `工程表を Task に写す前の控えが取れなかったので写さない: pending=${pendingOf(plan)}`,
        );
        return { state: "backup_failed", pending: pendingOf(plan) };
      }
      repository.markRetiredExportDone(
        BACKUP_MARK,
        JSON.stringify({ signature, path: backupPath }),
      );
    }

    // 控えを取っている間に同期で届いた写しを数え直す（既にあれば書かない）。
    const fresh = planPlanNodeConversion(repository);
    let tasks = 0;
    let schedules = 0;
    let dependencies = 0;
    let reparented = 0;
    let failed = 0;
    const count = (record: PlanNodeDerivedRecordWrite) => {
      if (record.type === "task") tasks += 1;
      else if (record.type === "schedule") schedules += 1;
      else dependencies += 1;
    };

    if (fresh.derived.length > 0) {
      try {
        // 親子・依存先の整合を保つため、まず 1 transaction で全部書く。
        if (repository.writeDerivedRecords(fresh.derived) > 0) fresh.derived.forEach(count);
      } catch {
        // どれかが書けなければ何も書かれていない。1 件ずつ書き直し、書けない物だけ次の起動へ回す。
        for (const record of fresh.derived) {
          try {
            if (repository.writeDerivedRecords([record]) > 0) count(record);
          } catch (error) {
            failed += 1;
            const code = (error as { code?: unknown } | null)?.code;
            log("warn", `工程表の 1 件を Task に写せなかった${code ? `: ${String(code)}` : ""}`);
          }
        }
      }
    }

    if (repository.applyPathRelativization) {
      for (const reparent of fresh.reparents) {
        try {
          if (repository.applyPathRelativization("task", reparent.entity, reparent.fixedRevisionId))
            reparented += 1;
        } catch (error) {
          failed += 1;
          const code = (error as { code?: unknown } | null)?.code;
          log(
            "warn",
            `工程表に紐づく Task の親を付け替えられなかった${code ? `: ${String(code)}` : ""}`,
          );
        }
      }
    }

    log(
      "info",
      `工程表を Task に写した: nodes=${fresh.nodeCount} tasks=${tasks} schedules=${schedules} dependencies=${dependencies} reparented=${reparented} failed=${failed}`,
    );
    return {
      state: "done",
      nodes: fresh.nodeCount,
      tasks,
      schedules,
      dependencies,
      reparented,
      failed,
    };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    log("warn", `工程表を Task に写せなかった${code ? `: ${String(code)}` : ""}`);
    return { state: "error" };
  }
}
