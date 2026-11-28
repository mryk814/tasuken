import { entityDefinition } from "../../../../shared/entityRegistry.mjs";
import { taskCreationProvenanceSchema } from "../../../../shared/contracts/task/public.ts";
import type { Entity, EntityType, SaveOperation } from "../../../../shared/types/workspace.ts";
import {
  ApplicationCommandError,
  type ApplicationCommandName,
  type CommandEnvelope,
  type CommandReceipt,
} from "../../../../shared/applicationCommand.ts";
import type { TaskRepository } from "../ports/taskRepository.ts";
import {
  assertHumanAcceptBeforeTaskCompletion,
  isHumanTaskOperation,
  settleTaskCompletion,
  assertTaskThemeExists,
  currentTaskWorkState,
  normalizeTaskForSave,
  taskChangeType,
  taskFromPayload,
  taskIdFromPayload,
  taskReferenceOperations,
  validateTaskScheduleWrite,
} from "./taskPolicy.ts";

const taskDefinition = entityDefinition("task");

function attachCreationProvenance(
  command: CommandEnvelope,
  event: Entity,
  isCreate: boolean,
): Entity {
  const raw = (command.payload as { provenance?: unknown }).provenance;
  if (raw === undefined) return event;
  if (!isCreate)
    throw new ApplicationCommandError(
      "INVALID_PAYLOAD",
      "provenanceはCreateTaskだけに指定できます。",
    );
  const parsed = taskCreationProvenanceSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApplicationCommandError("INVALID_PAYLOAD", "Task作成元のprovenanceが不正です。", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  const metadata =
    event.metadata && typeof event.metadata === "object" && !Array.isArray(event.metadata)
      ? (event.metadata as Record<string, unknown>)
      : {};
  return { ...event, metadata: { ...metadata, provenance: parsed.data } };
}

export const taskApplicationCommandNames = [
  "CreateTask",
  "UpdateTask",
  "DeleteTask",
  "CompleteTask",
  "ReopenTask",
  // AIの直接変更の取り消しで、削除したTaskを連鎖した子ごと戻す（#703）。
  "RestoreTask",
] as const;
const taskCommandNames = new Set<ApplicationCommandName>(taskApplicationCommandNames);

export interface TaskCommandRuntime {
  validateImageManifest(ownerId: string, images: unknown): unknown[];
  hasExpectedVersion(command: CommandEnvelope, type: EntityType, id: string): boolean;
  assertExpectedVersion(
    command: CommandEnvelope,
    type: EntityType,
    id: string,
    current: Entity | null,
  ): void;
  createEvent(
    command: CommandEnvelope,
    entityType: EntityType,
    entityId: string,
    kind: "created" | "updated" | "completed" | "rescheduled" | "deleted",
    before: Entity | null,
    after: Entity,
  ): Entity;
  annotateEvent(command: CommandEnvelope, event: Entity): Entity;
  persist(
    command: CommandEnvelope,
    operations: SaveOperation[],
    eventIds: string[],
    changeTypes: EntityType[],
  ): CommandReceipt;
  persistDelete(
    command: CommandEnvelope,
    type: EntityType,
    deleted: Entity,
    event: Entity,
  ): CommandReceipt;
  persistNoChange(command: CommandEnvelope, taskId: string, current: Entity): CommandReceipt;
  persistRestore(
    command: CommandEnvelope,
    type: EntityType,
    restored: Entity,
    event: Entity,
  ): CommandReceipt;
  now(): string;
}

export class TaskCommandHandler {
  private readonly repository: TaskRepository;
  private readonly runtime: TaskCommandRuntime;

  constructor(repository: TaskRepository, runtime: TaskCommandRuntime) {
    this.repository = repository;
    this.runtime = runtime;
  }

  handles(name: ApplicationCommandName): boolean {
    return taskCommandNames.has(name);
  }

  execute(command: CommandEnvelope): CommandReceipt {
    if (!this.handles(command.name))
      throw new ApplicationCommandError(
        "INVALID_ENVELOPE",
        `Task moduleが所有しないCommandです: ${command.name}`,
      );
    if (command.name === "DeleteTask") return this.deleteTask(command);
    if (command.name === "RestoreTask") return this.restoreTask(command);
    if (command.name === "CreateTask" || command.name === "UpdateTask")
      return this.saveTask(command, command.name === "CreateTask");
    return this.transitionTask(command, command.name === "CompleteTask");
  }

  private saveTask(command: CommandEnvelope, isCreate: boolean): CommandReceipt {
    const inputTask = taskFromPayload(command.payload);
    const taskId = inputTask.id;
    const current = this.repository.get("task", taskId, true);
    if (isCreate && current) {
      throw new ApplicationCommandError("CONFLICT", "同じTask IDが既に存在します。", {
        type: "task",
        id: taskId,
        conflictReason: "entity_already_exists",
      });
    }
    if (!isCreate && !current)
      throw new ApplicationCommandError("NOT_FOUND", "更新対象のTaskがありません。", {
        id: taskId,
      });
    this.runtime.assertExpectedVersion(command, "task", taskId, current);
    if (!isCreate && Object.prototype.hasOwnProperty.call(command.payload, "expectedSchedule")) {
      const expected = (command.payload as { expectedSchedule?: unknown }).expectedSchedule;
      if (
        expected !== null &&
        (!expected ||
          typeof expected !== "object" ||
          typeof (expected as { id?: unknown }).id !== "string" ||
          !Number.isInteger((expected as { version?: unknown }).version) ||
          Number((expected as { version?: unknown }).version) < 1)
      )
        throw new ApplicationCommandError("INVALID_PAYLOAD", "確認時の日程が不正です。");
      const schedule = this.repository
        .list("schedule")
        .find((entry) => entry.owner_type === "task" && entry.owner_id === taskId);
      const before = expected as { id: string; version: number } | null;
      if (
        before
          ? !schedule || schedule.id !== before.id || Number(schedule.version) !== before.version
          : Boolean(schedule)
      )
        throw new ApplicationCommandError(
          "CONFLICT",
          "日程が更新されています。現在の予定で提案を作り直してください。",
          { type: "schedule", conflictReason: "version_conflict" },
        );
    }

    if (
      !isCreate &&
      current &&
      Object.prototype.hasOwnProperty.call(inputTask, "intended_executor") &&
      String(current.intended_executor ?? "self") !== String(inputTask.intended_executor ?? "self")
    ) {
      // 担当（委任）は #755 束10b から書かない。保存の層（normalizeTaskAssignment）も断るが、
      // Commandでは理由の分かる失敗として返す。
      throw new ApplicationCommandError(
        "INVALID_TRANSITION",
        "Taskの担当（委任）は変えられません。AIへの委任と付け替えは外しました。",
        { id: taskId },
      );
    }
    const normalized = normalizeTaskForSave(inputTask, current || undefined);
    const task =
      normalized.state === "done" ? settleTaskCompletion(normalized, command) : normalized;
    const requestedImages = (task as { images?: unknown }).images;
    if (requestedImages !== undefined) {
      try {
        task.images = this.runtime.validateImageManifest(taskId, requestedImages);
      } catch {
        throw new ApplicationCommandError("INVALID_PAYLOAD", "Task画像のmanifestが不正です。");
      }
    } else if (!isCreate && current && Array.isArray((current as { images?: unknown }).images)) {
      task.images = (current as { images?: unknown }).images;
    }
    if (!isCreate && !this.runtime.hasExpectedVersion(command, "task", taskId)) {
      throw new ApplicationCommandError("CONFLICT", "UpdateTaskにはexpected versionが必要です。", {
        type: "task",
        id: taskId,
        conflictReason: "version_conflict",
      });
    }
    taskDefinition.parseUpdate(task);
    assertTaskThemeExists(this.repository, task);
    if (
      !isCreate &&
      current &&
      current.state !== task.state &&
      (current.state === "done" || task.state === "done")
    ) {
      throw new ApplicationCommandError(
        "INVALID_TRANSITION",
        "完了状態の変更はCompleteTask/ReopenTaskを使用してください。",
      );
    }
    if (
      !isCreate &&
      current &&
      Object.prototype.hasOwnProperty.call(inputTask, "work_state") &&
      currentTaskWorkState(current) !== currentTaskWorkState(task)
    ) {
      // 作業の状態は #755 束10b から書かない（委任・開始・報告・受け入れの流れは外した）。
      throw new ApplicationCommandError(
        "INVALID_TRANSITION",
        "Taskの作業の状態（work_state）は変えられません。AIへの委任の流れは外しました。",
        { id: taskId },
      );
    }

    const schedule = validateTaskScheduleWrite(
      this.repository,
      command,
      (command.payload as { schedule?: Entity | null }).schedule,
      taskId,
      isCreate,
      (type, id) => this.runtime.hasExpectedVersion(command, type, id),
      (type, id, entity) => this.runtime.assertExpectedVersion(command, type, id, entity),
    );
    const operations: SaveOperation[] = [{ action: "save", type: "task", entity: task }];
    if (schedule) operations.push({ action: "save", type: "schedule", entity: schedule });
    const event = this.runtime.annotateEvent(
      command,
      attachCreationProvenance(
        command,
        this.runtime.createEvent(
          command,
          "task",
          taskId,
          taskChangeType(current, task, command.name),
          current,
          task,
        ),
        isCreate,
      ),
    );
    operations.push({ action: "save", type: "change_event", entity: event });
    const previousSchedule = schedule ? this.repository.get("schedule", schedule.id, true) : null;
    const scheduleEvent = schedule
      ? this.runtime.annotateEvent(
          command,
          this.runtime.createEvent(
            command,
            "schedule",
            taskId,
            "rescheduled",
            previousSchedule,
            schedule,
          ),
        )
      : null;
    if (scheduleEvent)
      operations.push({ action: "save", type: "change_event", entity: scheduleEvent });
    operations.push(...taskReferenceOperations(this.repository, command, taskId));
    return this.runtime.persist(
      command,
      operations,
      [event.id, ...(scheduleEvent ? [scheduleEvent.id] : [])],
      operations.map((operation) => operation.type).filter((type) => type !== "change_event"),
    );
  }

  private transitionTask(command: CommandEnvelope, completing: boolean): CommandReceipt {
    const taskId = taskIdFromPayload(command.payload);
    const current = this.repository.get("task", taskId);
    if (!current)
      throw new ApplicationCommandError("NOT_FOUND", "対象Taskがありません。", { id: taskId });
    if (!this.runtime.hasExpectedVersion(command, "task", taskId)) {
      throw new ApplicationCommandError(
        "CONFLICT",
        `${command.name}にはexpected versionが必要です。`,
        {
          type: "task",
          id: taskId,
          conflictReason: "version_conflict",
        },
      );
    }
    this.runtime.assertExpectedVersion(command, "task", taskId, current);
    if (current.state === "cancelled")
      throw new ApplicationCommandError(
        "INVALID_TRANSITION",
        "キャンセル済みTaskはこのCommandで変更できません。",
        { id: taskId },
      );
    if (completing && !isHumanTaskOperation(command))
      assertHumanAcceptBeforeTaskCompletion(current);
    const requestedTask = (command.payload as { task?: Entity }).task;
    if (requestedTask) {
      taskFromPayload({ task: requestedTask });
      taskDefinition.parseUpdate(requestedTask);
    }
    const alreadyInTarget = completing ? current.state === "done" : current.state !== "done";
    if (alreadyInTarget) {
      if (requestedTask || (command.payload as { references?: Entity[] }).references?.length)
        return this.saveTask(command, false);
      return this.runtime.persistNoChange(command, taskId, current);
    }
    const next: Entity = completing
      ? {
          ...current,
          ...(requestedTask || {}),
          id: taskId,
          state: "done",
          // 取り消しで前の完了に戻すときだけ、前の完了日時をchangesで受け取る。
          completed_at:
            (requestedTask?.completed_at as string | null | undefined) ||
            (command.source === "mobile"
              ? new Date(command.issuedAt).toISOString()
              : this.runtime.now()),
          completion_note:
            (command.payload as { completionNote?: string | null }).completionNote ??
            current.completion_note ??
            null,
        }
      : { ...current, ...(requestedTask || {}), id: taskId, state: "todo", completed_at: null };
    const normalizedTask = normalizeTaskForSave(
      completing ? settleTaskCompletion(next, command) : next,
      current,
    );
    taskDefinition.parseUpdate(normalizedTask);
    assertTaskThemeExists(this.repository, normalizedTask);
    const event = this.runtime.annotateEvent(
      command,
      this.runtime.createEvent(
        command,
        "task",
        taskId,
        completing ? "completed" : "updated",
        current,
        normalizedTask,
      ),
    );
    const normalizedSchedule = validateTaskScheduleWrite(
      this.repository,
      command,
      (command.payload as { schedule?: Entity | null }).schedule,
      taskId,
      false,
      (type, id) => this.runtime.hasExpectedVersion(command, type, id),
      (type, id, entity) => this.runtime.assertExpectedVersion(command, type, id, entity),
    );
    const scheduleEvent = normalizedSchedule
      ? this.runtime.annotateEvent(
          command,
          this.runtime.createEvent(
            command,
            "schedule",
            taskId,
            "rescheduled",
            this.repository.get("schedule", normalizedSchedule.id, true),
            normalizedSchedule,
          ),
        )
      : null;
    const operations: SaveOperation[] = [
      { action: "save", type: "task", entity: normalizedTask },
      ...(normalizedSchedule
        ? [{ action: "save" as const, type: "schedule" as const, entity: normalizedSchedule }]
        : []),
      { action: "save", type: "change_event", entity: event },
      ...(scheduleEvent
        ? [{ action: "save" as const, type: "change_event" as const, entity: scheduleEvent }]
        : []),
      ...taskReferenceOperations(this.repository, command, taskId),
    ];
    return this.runtime.persist(
      command,
      operations,
      [event.id, ...(scheduleEvent ? [scheduleEvent.id] : [])],
      operations.map((operation) => operation.type).filter((type) => type !== "change_event"),
    );
  }

  /** 削除したTaskを、連鎖して消えたArtifact・Work Receiptごと戻し、Change Eventに残す。 */
  private restoreTask(command: CommandEnvelope): CommandReceipt {
    const taskId = taskIdFromPayload(command.payload);
    const current = this.repository.get("task", taskId, true);
    if (!current)
      throw new ApplicationCommandError("NOT_FOUND", "復元対象のTaskがありません。", {
        id: taskId,
      });
    if (!current.deleted_at)
      throw new ApplicationCommandError("INVALID_TRANSITION", "削除されていないTaskです。", {
        id: taskId,
      });
    if (!this.runtime.hasExpectedVersion(command, "task", taskId))
      throw new ApplicationCommandError("CONFLICT", "RestoreTaskにはexpected versionが必要です。", {
        type: "task",
        id: taskId,
        conflictReason: "version_conflict",
      });
    this.runtime.assertExpectedVersion(command, "task", taskId, current);
    const restored = this.repository.restoreTask(taskId);
    if (!restored) throw new Error("復元したTaskを読み戻せません。");
    const event = this.runtime.annotateEvent(
      command,
      this.runtime.createEvent(command, "task", taskId, "updated", current, restored),
    );
    return this.runtime.persistRestore(command, "task", restored, event);
  }

  private deleteTask(command: CommandEnvelope): CommandReceipt {
    const taskId = taskIdFromPayload(command.payload);
    const current = this.repository.get("task", taskId);
    if (!current)
      throw new ApplicationCommandError("NOT_FOUND", "削除対象のTaskがありません。", {
        id: taskId,
      });
    if (!this.runtime.hasExpectedVersion(command, "task", taskId)) {
      throw new ApplicationCommandError("CONFLICT", "DeleteTaskにはexpected versionが必要です。", {
        type: "task",
        id: taskId,
        conflictReason: "version_conflict",
      });
    }
    this.runtime.assertExpectedVersion(command, "task", taskId, current);
    const deleted = this.repository.removeTask(taskId);
    if (!deleted)
      throw new ApplicationCommandError("NOT_FOUND", "削除対象のTaskがありません。", {
        id: taskId,
      });
    const event = this.runtime.annotateEvent(
      command,
      this.runtime.createEvent(command, "task", taskId, "deleted", current, deleted),
    );
    return this.runtime.persistDelete(command, "task", deleted, event);
  }
}
