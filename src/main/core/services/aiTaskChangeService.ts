import { createHash } from "node:crypto";

import {
  TASK_CONTRACT_SCHEMA_VERSION,
  aiChangeUndoRequestSchema,
  aiChangeUndoResponseSchema,
  aiTaskChangeRequestSchema,
  aiTaskChangeResponseSchema,
  taskScheduleEditFromAiInput,
  type AiChangeUndoRequest,
  type AiChangeUndoResponse,
  type AiTaskChangeRequest,
  type AiTaskChangeResponse,
  type TaskCommand,
  type TaskCommandResponse,
  type TaskReadModel,
} from "../../../shared/contracts/task/public.ts";
import type { CanonicalNoteEditCompanion, Entity } from "../../../shared/types/workspace.ts";
import { scheduleEnd } from "../../../shared/scheduleSemantics.mjs";
import {
  roadmapBundleScheduleContentHash,
  roadmapBundleTaskContentHash,
} from "./aiRoadmapBundleService.ts";
import { CorePublicError, directWriteDisabled } from "./corePublicError.ts";

/** 一つの会話（source_session）が、本人に確かめずに変えてよいTaskの数（本人の判断、2026-11-08）。 */
export const AI_DIRECT_CHANGE_BULK_LIMIT = 30;

/** 取り消しで前の値に戻す欄。AIが直接変えてよい欄（aiTaskEditSchema）の、保存上の名前。 */
const REVERTIBLE_TASK_FIELDS = [
  "title",
  "description",
  "project_id",
  "task_kind",
  "parent_task_id",
  "sort_order",
  "priority",
  "today_date",
  "planning_shelf",
  "planned_start_time",
  "planned_duration_minutes",
  "reminder_at",
  "place_reminder",
  "checklist_items",
] as const;

/** 元のTaskに無かった欄を戻すときの値（nullを受けない欄だけ）。 */
const EMPTY_TASK_FIELD: Record<string, unknown> = {
  checklist_items: [],
  priority: "normal",
  task_kind: "task",
};

interface Persistence {
  readonly workspaceId: string;
  get(type: string, id: string, includeDeleted?: boolean): Entity | null;
  save(type: "change_event", entity: Entity): Entity;
  listChangeEventsByCommandId(commandId: string): Entity[];
  changeEventCommandIdsWithPrefix(prefix: string): Set<string>;
  listChangeEventsForEntity(recordType: string, entityId: string): Entity[];
  hasSyncConflict(entityType: string, entityId: string): boolean;
}

export interface AiTaskChangePort {
  /** Task commandをai_agentとして実行し、`annotation`を全Change Eventの`metadata.ai_direct`に付ける。 */
  executeTaskCommand(
    command: TaskCommand,
    annotation: Record<string, unknown>,
  ): TaskCommandResponse;
  /** 削除したTaskを戻す（削除の取り消し）。 */
  restoreTask(
    input: {
      commandId: string;
      taskId: string;
      expectedVersion: number;
      actor: { kind: "ai_agent" | "user"; id?: string };
      source: "mcp" | "main_ui";
      issuedAt: string;
    },
    annotation: Record<string, unknown>,
  ): void;
  /** 削除済みを含む今のTask（日程つき）。 */
  readTask(taskId: string): TaskReadModel | null;
  /** Noteの直接編集を取り消すときに前の本文・題名へ戻す（#882）。 */
  saveNote?(
    note: Entity,
    expectedRevision: number,
    companion: CanonicalNoteEditCompanion,
  ): Record<string, unknown>;
  /** AIが直接作成したNoteを取り消す（soft delete。#882）。 */
  removeNote?(noteId: string): Record<string, unknown> | null;
  /** AIが直接作成したDocumentを取り消す（soft delete。#882）。 */
  removeDocument?(documentId: string): Record<string, unknown> | null;
  /** AIが一括投入した工程表バッチを取り消す（1トランザクションでsoft delete。#883）。 */
  removeRoadmapBundle?(input: {
    taskIds: string[];
    scheduleIds: string[];
    dependencyIds: string[];
  }): void;
}

export interface AiTaskChangeOptions {
  /** 本人が設定で直接の書き込みを許しているか。要求のたびに読む。 */
  isEnabled: () => boolean;
  now?: () => string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * 会話の鍵。会話の名前はAIが自分で付けるので、呼び出し元（source_app。NASのHTTPでは
 * 認証したclientごとに固定）と組にする。別のAIが同じ名前を使っても、まとめての取り消しと
 * 30件の数え方が混ざらない。
 */
function sessionKey(app: string, session: string): string {
  return sha256(JSON.stringify([app, session])).slice(0, 16);
}

/**
 * AIの直接変更のcommand_id。会話ごとの接頭辞を付け、command_idの索引だけで
 * 「この会話で変えたもの」を引けるようにする（新しい表を作らない）。
 */
function changePrefix(app: string, session: string): string {
  return `ai-change:${sessionKey(app, session)}:`;
}
function undoPrefix(app: string, session: string): string {
  return `ai-undo:${sessionKey(app, session)}:`;
}

function eventRecordType(event: Entity | undefined): string {
  return String(
    event?.record_type ||
      event?.entity_type ||
      (event?.entity_ref as { type?: unknown } | undefined)?.type ||
      "",
  );
}

function aiDirect(event: Entity | undefined): Record<string, unknown> | null {
  const metadata = event?.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>).ai_direct;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJson(value: unknown): Entity | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Entity)
      : null;
  } catch {
    return null;
  }
}

/**
 * 日程の全欄（取り消しの元と戻す先に使う）。時刻の組（#785）も必ず明示する：省くと
 * 「保存済みの値のまま」になり、AI が変えた時刻を取り消しても新しい時刻が残る。
 * 欄の無い古い日程や読めない値は null（時刻なし）として扱う。
 */
function scheduleEdit(schedule: Record<string, unknown>) {
  const end = scheduleEnd(schedule);
  return {
    start_date: (schedule.start_date as string | null) ?? null,
    end_date: (schedule.end_date as string | null) ?? null,
    date_kind: schedule.date_kind,
    range_semantics: (schedule.range_semantics as string | null) ?? null,
    confidence: schedule.confidence,
    granularity: schedule.granularity,
    end_time: end?.time ?? null,
    notify_before_minutes: end?.notifyBeforeMinutes ?? null,
  } as never;
}

function stableChecklistId(changeId: string, index: number): string {
  const h = sha256(`${changeId}:checklist:${index}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * AIが本人の言葉を根拠に既存のTaskを直接変える限定の入口（#703）。
 * actorとsourceはCoreが固定し、変えてよい欄は許可リストに限る。根拠は全Change Eventに残し、
 * 取り消せるようにする。
 * Desktop（Claude Codeなどのstdio接続）と、配備で明示したNAS replica（Museなどの HTTP。#688）に出す。
 */
export class AiTaskChangeService {
  private readonly now: () => string;

  constructor(
    private readonly persistence: Persistence,
    private readonly port: AiTaskChangePort,
    private readonly options: AiTaskChangeOptions,
  ) {
    this.now = options.now || (() => new Date().toISOString());
  }

  change(input: AiTaskChangeRequest): AiTaskChangeResponse {
    if (!this.options.isEnabled()) throw directWriteDisabled();
    const request = aiTaskChangeRequestSchema.parse(input);
    const changeId = `${changePrefix(request.source_app, request.source_session)}${sha256(
      JSON.stringify([this.persistence.workspaceId, request.source_app, request.idempotency_key]),
    ).slice(0, 40)}`;
    const fingerprint = sha256(JSON.stringify(request));
    const previous = this.persistence.listChangeEventsByCommandId(changeId);
    if (previous.length > 0) {
      if (aiDirect(previous[0])?.request_fingerprint !== fingerprint)
        throw new CorePublicError(
          "IDEMPOTENCY_CONFLICT",
          "同じidempotency_keyの内容が異なります。",
          409,
        );
      const current = this.persistence.get("task", request.task_id, true);
      if (!current)
        throw new CorePublicError("NOT_FOUND", "Taskがありません。", 404, {
          task_id: request.task_id,
        });
      return this.changeResponse("duplicate", changeId, request.task_id);
    }
    const task = this.persistence.get("task", request.task_id, true);
    if (!task || task.deleted_at)
      throw new CorePublicError("NOT_FOUND", "Taskがありません。", 404, {
        task_id: request.task_id,
      });
    if (Number(task.version) !== request.expected_version) throw this.conflict(request.task_id);
    this.refuse(task, request.action);
    this.refuseNewDelegation(task, request);
    this.checkBulk(request);
    const command = this.taskCommand(request, task, changeId);
    if (!command) return this.changeResponse("no_change", changeId, request.task_id);
    const why = request.why ?? request.reason;
    const result = this.port.executeTaskCommand(command, {
      schema: "tasken-ai-direct/v1",
      action: request.action,
      ...(request.said ? { said: request.said } : { why }),
      caller: request.caller,
      source_app: request.source_app,
      source_session: request.source_session,
      request_fingerprint: fingerprint,
      ...(request.confirm_bulk ? { confirm_bulk: true } : {}),
    });
    if (!result.ok) throw this.taskError(result.error, request.task_id);
    return this.changeResponse(
      result.value.status === "no_change" ? "no_change" : "applied",
      changeId,
      request.task_id,
    );
  }

  undo(input: AiChangeUndoRequest): AiChangeUndoResponse {
    if (!this.options.isEnabled()) throw directWriteDisabled();
    const request = aiChangeUndoRequestSchema.parse(input);
    const undoBase = `${undoPrefix(request.source_app, request.source_session)}${sha256(
      JSON.stringify([this.persistence.workspaceId, request.source_app, request.idempotency_key]),
    ).slice(0, 40)}`;
    const fingerprint = sha256(JSON.stringify(request));
    const replayed = [...this.persistence.changeEventCommandIdsWithPrefix(`${undoBase}:`)];
    if (replayed.length > 0) return this.undoReplay(replayed, fingerprint);

    const targets = request.change_id
      ? [request.change_id]
      : this.sessionChanges(request.source_app, request.undo_session as string)
          .filter((change) => !aiDirect(change.events[0])?.undone_by)
          .map((change) => change.commandId);
    const plans = targets.map((commandId) => this.undoPlan(commandId));
    const undone: AiChangeUndoResponse["undone"] = [];
    let stopped: AiChangeUndoResponse["stopped"] = null;
    // この取り消しの中で戻したEntityは、今の版が「戻した変更の前の版」と同じ中身になる。
    // 同じ会話で同じTask・Noteを二度変えていても、新しい方を戻した後に古い方を続けて戻せるようにする。
    const equivalent = new Map<string, { version: number; sameAs: number }>();
    const why = request.why ?? request.reason;
    const who: UndoActor = {
      actor: { kind: "ai_agent", id: request.caller },
      source: "mcp",
      annotation: {
        schema: "tasken-ai-direct/v1",
        action: "undo",
        ...(request.said ? { said: request.said } : { why }),
        caller: request.caller,
        source_app: request.source_app,
        source_session: request.source_session,
        request_fingerprint: fingerprint,
      },
    };
    for (const [index, plan] of plans.entries()) {
      const undoChangeId = `${undoBase}:${index}`;
      const failure = plan.failure || this.applyUndo(plan, undoChangeId, who, equivalent);
      if (failure) {
        stopped = { change_id: plan.commandId, ...failure };
        break;
      }
      const entityKey = `${plan.recordType}:${plan.entityId}`;
      const now = this.persistence.get(plan.recordType, plan.entityId, true);
      if (now && plan.before && Number.isInteger(plan.before.version))
        equivalent.set(entityKey, {
          version: Number(now.version),
          sameAs: Number(plan.before.version),
        });
      undone.push(this.undoneEntry(plan.recordType, plan.commandId, undoChangeId, plan.entityId));
    }
    return aiChangeUndoResponseSchema.parse({
      schema: "tasken-ai-change-undo/v1",
      undone,
      stopped,
    });
  }

  /**
   * 本人がDesktopの画面（Activity）からAIの直接変更・作成を一つ取り消す。本人の操作として記録し、
   * 設定で直接の書き込みを止めた後でも使える。同じ変更は一度しか戻さない。
   */
  undoByUser(changeId: string): AiChangeUndoResponse {
    const plan = this.undoPlan(changeId);
    const undoChangeId = `user-undo:${sha256(changeId).slice(0, 40)}`;
    const failure =
      plan.failure ||
      this.applyUndo(
        plan,
        undoChangeId,
        {
          actor: { kind: "user" },
          source: "desktop",
          annotation: { schema: "tasken-ai-direct/v1", action: "undo", by: "user" },
        },
        new Map(),
      );
    return aiChangeUndoResponseSchema.parse({
      schema: "tasken-ai-change-undo/v1",
      undone: failure
        ? []
        : [this.undoneEntry(plan.recordType, changeId, undoChangeId, plan.entityId)],
      stopped: failure ? { change_id: changeId, ...failure } : null,
    });
  }

  /**
   * 委任の欄（intended_executor・依頼文）は書かない（#755 束10a で新しい委任を、束10b で書くことを外した）。
   * AIは本人の言葉を根拠にTaskを直接動かせるので、委任は要らない。前の版の値はそのまま残る。
   * 欄そのものを schema から消すと SDK の汎用の入力エラーになり理由が伝わらないので、残して断る。
   */
  private refuseNewDelegation(_task: Entity, request: AiTaskChangeRequest): void {
    if (request.action !== "update" || !request.changes) return;
    const field = (
      ["intended_executor", "handoff_expected_result", "handoff_instruction"] as const
    ).find((key) => request.changes![key] !== undefined);
    if (field)
      throw new CorePublicError(
        "DELEGATION_RETIRED",
        "AIへの委任は外しました。AIは本人の言葉を根拠に、このTaskをchange_taskで直接動かせます（編集・完了・再開）。委任や依頼文の欄は書けません。",
        422,
        { field: field === "intended_executor" ? "intended_executor" : "handoff" },
      );
  }

  /**
   * 断る変更: 前の版でAIに委任したTaskの完了、繰り返しの完了（次の回をCoreが作れない）、同期の競合中。
   * 委任したTaskは、保存の層の決まり（AI担当のdoneは受け入れ済みだけ）があり、受け入れの流れと担当を
   * 戻す道は #755 束10a・10b で外した。本人の画面からの完了だけが受け入れとして通る（settleTaskCompletion）。
   * 保存まで進めて汎用の INVALID_TRANSITION で断るのではなく、本人に頼むことが分かる形で先に断る。
   */
  private refuse(task: Entity, action: string): void {
    if (
      action === "complete" &&
      task.intended_executor === "ai_agent" &&
      task.work_state !== "accepted"
    )
      throw new CorePublicError(
        "COMPLETE_IN_DESKTOP",
        "前の版でAIに委任したTaskは、本人がTasken Desktopの画面で完了します。本人に完了を頼んでください（題や期限などの編集はchange_taskでできます）。",
        422,
        { intended_executor: task.intended_executor },
      );
    if (action === "complete" && task.repeat_rule)
      throw new CorePublicError(
        "COMPLETE_IN_DESKTOP",
        "繰り返しのTaskは、次の回を作るためDesktopの画面で完了してください。",
        422,
      );
    if (this.persistence.hasSyncConflict("task", String(task.id)))
      throw new CorePublicError(
        "SYNC_CONFLICT",
        "このTaskは同期の競合を本人が選ぶ前なので、変えられません。",
        409,
      );
  }

  /** この会話の直接変更（Task・Note）。新しい順。`confirm_bulk`は変えたTaskの数え直しの起点。 */
  private sessionChanges(
    app: string,
    session: string,
  ): Array<{ commandId: string; events: Entity[]; at: string; version: number }> {
    return (
      [...this.persistence.changeEventCommandIdsWithPrefix(changePrefix(app, session))]
        .map((commandId) => {
          const events = this.persistence.listChangeEventsByCommandId(commandId).filter((event) => {
            const kind = eventRecordType(event);
            return kind === "task" || kind === "note";
          });
          const version = Number(parseJson(events[0]?.after_json)?.version || 0);
          return { commandId, events, at: String(events[0]?.created_at || ""), version };
        })
        .filter((change) => change.events.length > 0)
        // 同じミリ秒の変更もあるので、同じEntityならあとの版を新しいとみなす。
        .sort((left, right) => right.at.localeCompare(left.at) || right.version - left.version)
    );
  }

  private checkBulk(request: ReturnType<typeof aiTaskChangeRequestSchema.parse>): void {
    if (request.confirm_bulk) return;
    const changes = this.sessionChanges(request.source_app, request.source_session).filter(
      (change) => eventRecordType(change.events[0]) === "task",
    );
    const lastConfirm = changes.findIndex((change) => aiDirect(change.events[0])?.confirm_bulk);
    const window = new Set(
      (lastConfirm >= 0 ? changes.slice(0, lastConfirm + 1) : changes).map((change) =>
        String(change.events[0].entity_id),
      ),
    );
    if (window.has(request.task_id) || window.size < AI_DIRECT_CHANGE_BULK_LIMIT) return;
    throw new CorePublicError(
      "ASK_USER",
      `この会話で直接変えたTaskが${AI_DIRECT_CHANGE_BULK_LIMIT}件に達しました。保存していません。`,
      422,
      { reason: "bulk_limit", changed_tasks: window.size, limit: AI_DIRECT_CHANGE_BULK_LIMIT },
    );
  }

  private taskCommand(
    request: ReturnType<typeof aiTaskChangeRequestSchema.parse>,
    task: Entity,
    changeId: string,
  ): TaskCommand | null {
    const base = {
      schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
      command_id: changeId,
      actor: { kind: "ai_agent", id: request.caller },
      source: "mcp",
      entrypoint: "mcp",
      issued_at: this.now(),
    };
    const target = { task_id: request.task_id, expected_version: request.expected_version };
    if (request.action === "complete")
      return {
        ...base,
        name: "CompleteTask",
        payload: {
          ...target,
          ...(request.completion_note !== undefined
            ? { completion_note: request.completion_note }
            : {}),
        },
      } as TaskCommand;
    if (request.action === "reopen")
      return { ...base, name: "ReopenTask", payload: target } as TaskCommand;
    if (request.action === "delete")
      return { ...base, name: "DeleteTask", payload: target } as TaskCommand;
    const edit = request.changes!;
    const changes: Record<string, unknown> = {};
    for (const key of [
      "title",
      "description",
      "task_kind",
      "parent_task_id",
      "sort_order",
      "priority",
      "today_date",
      "planning_shelf",
      "planned_start_time",
      "planned_duration_minutes",
      "reminder_at",
      "place_reminder",
    ] as const) {
      if (edit[key] !== undefined) changes[key] = edit[key];
    }
    if (edit.parent_task_id) {
      if (edit.parent_task_id === request.task_id) {
        throw new CorePublicError("VALIDATION_FAILED", "Task自身を親Taskにはできません。", 400, {
          field: "parent_task_id",
        });
      }
      const parentTask = this.persistence.get("task", edit.parent_task_id);
      if (!parentTask) {
        throw new CorePublicError("INVALID_REFERENCE", "指定した親Taskがありません。", 400, {
          field: "parent_task_id",
        });
      }
    }
    if (edit.theme_id !== undefined) {
      const theme = this.persistence.get("theme", edit.theme_id);
      if (!theme)
        throw new CorePublicError("INVALID_REFERENCE", "指定したThemeがありません。", 400, {
          field: "theme_id",
        });
      changes.project_id = edit.theme_id;
    }
    if (edit.checklist !== undefined) {
      const existing = new Map(
        (Array.isArray(task.checklist_items) ? (task.checklist_items as Entity[]) : []).map(
          (item) => [String(item.id), item],
        ),
      );
      changes.checklist_items = edit.checklist.map((item, index) => {
        if (item.id && !existing.has(item.id))
          throw new CorePublicError("INVALID_REFERENCE", "チェック項目のIDがありません。", 400, {
            field: "checklist",
            id: item.id,
          });
        const before = item.id ? existing.get(item.id) : undefined;
        // doneを省いた既存の項目は今の状態のまま（省いただけで済みが外れないように）。
        const done = item.done ?? Boolean(before?.done);
        return {
          id: item.id || stableChecklistId(changeId, index),
          title: item.title,
          done,
          sort_order: index,
          completed_at: done
            ? before?.done && before.completed_at
              ? before.completed_at
              : this.now()
            : null,
        };
      });
    }
    let scheduleChange: Record<string, unknown> | undefined;
    if (edit.schedule !== undefined) {
      const current = this.port.readTask(request.task_id)?.schedule || null;
      if (edit.schedule === null) {
        if (current)
          scheduleChange = {
            changes: scheduleEdit({
              ...current,
              start_date: null,
              end_date: null,
              date_kind: "unknown",
              range_semantics: null,
              end_time: null,
              notify_before_minutes: null,
            }),
            base: scheduleEdit(current),
            expected_version: current.version,
          };
      } else
        scheduleChange = {
          changes: taskScheduleEditFromAiInput(edit.schedule, current),
          base: current ? scheduleEdit(current) : null,
          expected_version: current ? current.version : null,
        };
    }
    if (Object.keys(changes).length === 0 && !scheduleChange) return null;
    return {
      ...base,
      name: "UpdateTask",
      payload: {
        ...target,
        ...(Object.keys(changes).length > 0 ? { changes } : {}),
        ...(scheduleChange ? { schedule_change: scheduleChange } : {}),
      },
    } as TaskCommand;
  }

  private undoPlan(commandId: string): UndoPlan {
    const events = this.persistence.listChangeEventsByCommandId(commandId);
    const taskEvent = events.find((event) => eventRecordType(event) === "task" && !event.no_change);
    const noteEvent = !taskEvent
      ? events.find(
          (event) =>
            eventRecordType(event) === "note" &&
            (event.command_name === "CreateAiItem" || event.command_name === "EditAiNote"),
        )
      : undefined;
    const documentEvent =
      !taskEvent && !noteEvent
        ? events.find(
            (event) =>
              eventRecordType(event) === "document" && event.command_name === "CreateAiDocument",
          )
        : undefined;
    const primaryEvent = taskEvent || noteEvent || documentEvent;
    const recordType: UndoRecordType = noteEvent ? "note" : documentEvent ? "document" : "task";
    const entityId = String(primaryEvent?.entity_id || events[0]?.entity_id || "");
    const plan = (failure: UndoPlan["failure"]): UndoPlan => ({
      commandId,
      recordType,
      entityId,
      commandName: "",
      failure,
    });
    if (!primaryEvent)
      return plan({
        code: "NOT_FOUND",
        message: "取り消せる変更がありません。",
        current_task: null,
      });
    const marker = aiDirect(events.find((event) => aiDirect(event)) || primaryEvent);
    const isAiCreation = events.some(
      (event) =>
        event.command_name === "CreateAiItem" ||
        event.command_name === "CreateAiDocument" ||
        event.command_name === "ApplyRoadmapBundle",
    );
    if (!marker && !isAiCreation)
      return plan({
        code: "NOT_AI_CHANGE",
        message: "AIの直接変更・新規作成ではないので、ここからは取り消せません。",
        current_task: null,
      });
    if (marker?.undone_by)
      return plan({
        code: "ALREADY_UNDONE",
        message: "この変更は取り消し済みです。",
        current_task: null,
      });
    // 取り消しそのものは取り消さない。やり直すならchange_taskやedit_noteで改めて変える。
    if (marker?.action === "undo")
      return plan({
        code: "NOT_AI_CHANGE",
        message: "取り消しは取り消せません。やり直すなら改めて変更してください。",
        current_task: null,
      });
    const commandName = String(primaryEvent.command_name || "");
    if (commandName === "ApplyRoadmapBundle") {
      return {
        commandId,
        recordType: "task",
        entityId,
        commandName,
        events,
        failure: null,
      };
    }
    if (recordType === "note" || recordType === "document") {
      const after = parseJson(primaryEvent.after_json);
      const afterVersion =
        commandName === "CreateAiItem" || commandName === "CreateAiDocument"
          ? 1
          : Number(after?.version || 0) || null;
      return {
        commandId,
        recordType,
        entityId,
        commandName,
        afterVersion,
        before: parseJson(primaryEvent.before_json),
        after,
        events,
        failure: null,
      };
    }
    const scheduleEvent = events.find((event) => eventRecordType(event) === "schedule");
    const receipt = parseJson(primaryEvent.receipt_json) as {
      changes?: Array<{ type: string; entity: Entity }>;
    } | null;
    const after = receipt?.changes?.find((change) => change.type === "task")?.entity;
    return {
      commandId,
      recordType: "task",
      entityId,
      commandName,
      afterVersion: after ? Number(after.version) : null,
      before: parseJson(primaryEvent.before_json),
      after: parseJson(primaryEvent.after_json),
      scheduleBefore: scheduleEvent ? parseJson(scheduleEvent.before_json) : undefined,
      scheduleAfterVersion: scheduleEvent
        ? Number(parseJson(scheduleEvent.after_json)?.version || 0)
        : undefined,
      events,
      failure: null,
    };
  }

  private applyUndo(
    plan: UndoPlan,
    undoChangeId: string,
    who: UndoActor,
    equivalent: Map<string, { version: number; sameAs: number }>,
  ): UndoPlan["failure"] {
    if (plan.recordType === "note") return this.applyNoteUndo(plan, undoChangeId, who, equivalent);
    if (plan.recordType === "document") return this.applyDocumentUndo(plan, undoChangeId, who);
    if (plan.commandName === "ApplyRoadmapBundle")
      return this.applyRoadmapBundleUndo(plan, undoChangeId, who);

    const current = this.persistence.get("task", plan.entityId, true);
    const same = equivalent.get(`task:${plan.entityId}`);
    const untouched =
      Number(current?.version) === plan.afterVersion ||
      (same !== undefined &&
        same.version === Number(current?.version) &&
        same.sameAs === plan.afterVersion);
    if (!current || plan.afterVersion === null || !untouched)
      return {
        code: "CONFLICT",
        message: "後から別の変更が入っているので戻せません。",
        current_task: this.port.readTask(plan.entityId),
      };
    if (this.persistence.hasSyncConflict("task", plan.entityId))
      return {
        code: "SYNC_CONFLICT",
        message: "同期の競合を本人が選ぶ前なので戻せません。",
        current_task: this.port.readTask(plan.entityId),
      };
    const annotation = { ...who.annotation, undo_of: plan.commandId };
    const issuedAt = this.now();
    const base = {
      schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
      command_id: undoChangeId,
      actor: who.actor,
      source: who.source,
      entrypoint: who.source === "mcp" ? "mcp" : "main_ui",
      issued_at: issuedAt,
    };
    const target = { task_id: plan.entityId, expected_version: Number(current.version) };
    let command: TaskCommand;
    if (plan.commandName === "DeleteTask") {
      try {
        this.port.restoreTask(
          {
            commandId: undoChangeId,
            taskId: plan.entityId,
            expectedVersion: Number(current.version),
            actor: who.actor,
            source: who.source === "mcp" ? "mcp" : "main_ui",
            issuedAt,
          },
          annotation,
        );
        return null;
      } catch (error) {
        return {
          code: String((error as { code?: unknown }).code || "INTERNAL_ERROR"),
          message: error instanceof Error ? error.message : "Taskを戻せませんでした。",
          current_task: this.port.readTask(plan.entityId),
        };
      }
    } else if (plan.commandName === "CompleteTask")
      // 完了で上書きした完了メモも元に戻す。
      command = {
        ...base,
        name: "ReopenTask",
        payload: { ...target, changes: { completion_note: plan.before?.completion_note ?? null } },
      } as TaskCommand;
    else if (plan.commandName === "ReopenTask")
      // 前の完了日時と完了メモのまま完了に戻す（取り消した時刻にしない）。
      command = {
        ...base,
        name: "CompleteTask",
        payload: {
          ...target,
          completion_note: (plan.before?.completion_note as string | null | undefined) ?? null,
          ...(plan.before?.completed_at
            ? { changes: { completed_at: plan.before.completed_at } }
            : {}),
        },
      } as TaskCommand;
    else if (plan.commandName === "CreateTask" || plan.commandName === "RestoreTask")
      command = { ...base, name: "DeleteTask", payload: target } as TaskCommand;
    else if (plan.commandName === "UpdateTask") {
      // 前の版で委任の欄を変えた変更は、戻すと委任の値を書くことになる（#755 束10b から書かない）。
      // 一部の欄だけを戻すと正確でないので、取り消しを断る。
      if (
        (["intended_executor", "handoff_expected_result", "handoff_instruction"] as const).some(
          (key) =>
            JSON.stringify(plan.before?.[key] ?? null) !==
            JSON.stringify(plan.after?.[key] ?? null),
        )
      )
        return {
          code: "CANNOT_UNDO_EXACTLY",
          message: "委任の欄を変えた前の版の変更は、委任の値を書かないので取り消せません。",
          current_task: this.port.readTask(plan.entityId),
        };
      const changes: Record<string, unknown> = {};
      for (const key of REVERTIBLE_TASK_FIELDS) {
        const before = plan.before?.[key] ?? EMPTY_TASK_FIELD[key] ?? null;
        const after = plan.after?.[key] ?? EMPTY_TASK_FIELD[key] ?? null;
        if (JSON.stringify(before) !== JSON.stringify(after)) changes[key] = before;
      }
      let scheduleChange: Record<string, unknown> | undefined;
      if (plan.scheduleBefore !== undefined) {
        const schedule = this.port.readTask(plan.entityId)?.schedule || null;
        // 日程だけが後から変わっていないかも確かめる。
        if (schedule && plan.scheduleAfterVersion && schedule.version !== plan.scheduleAfterVersion)
          return {
            code: "CONFLICT",
            message: "後から日程が変わっているので戻せません。",
            current_task: this.port.readTask(plan.entityId),
          };
        if (schedule)
          scheduleChange = {
            changes: scheduleEdit(
              plan.scheduleBefore || {
                ...schedule,
                start_date: null,
                end_date: null,
                date_kind: "unknown",
                range_semantics: null,
                end_time: null,
                notify_before_minutes: null,
              },
            ),
            base: scheduleEdit(schedule),
            expected_version: schedule.version,
          };
      }
      if (Object.keys(changes).length === 0 && !scheduleChange) {
        // 戻すものが無い（値の変わらない変更だった）。印だけ付け、二度は対象にしない。
        this.markUndone(plan, undoChangeId);
        return null;
      }
      command = {
        ...base,
        name: "UpdateTask",
        payload: {
          ...target,
          ...(Object.keys(changes).length > 0 ? { changes } : {}),
          ...(scheduleChange ? { schedule_change: scheduleChange } : {}),
        },
      } as TaskCommand;
    } else
      return {
        code: "NOT_AI_CHANGE",
        message: "この種類の変更は取り消せません。",
        current_task: null,
      };
    const result = this.port.executeTaskCommand(command, annotation);
    if (result.ok) return null;
    return {
      code: result.error.code,
      message: result.error.message,
      current_task: this.port.readTask(plan.entityId),
    };
  }

  private applyNoteUndo(
    plan: UndoPlan,
    undoChangeId: string,
    who: UndoActor,
    equivalent: Map<string, { version: number; sameAs: number }>,
  ): UndoPlan["failure"] {
    const current = this.persistence.get("note", plan.entityId, true);
    const same = equivalent.get(`note:${plan.entityId}`);
    const untouched =
      Number(current?.version) === plan.afterVersion ||
      (same !== undefined &&
        same.version === Number(current?.version) &&
        same.sameAs === plan.afterVersion);
    if (!current || current.deleted_at || plan.afterVersion === null || !untouched)
      return {
        code: "CONFLICT",
        message: "後から別の変更が入っているのでNoteを戻せません。",
        current_task: null,
      };
    if (this.persistence.hasSyncConflict("note", plan.entityId))
      return {
        code: "SYNC_CONFLICT",
        message: "同期の競合を本人が選ぶ前なので戻せません。",
        current_task: null,
      };
    const annotation = { ...who.annotation, undo_of: plan.commandId };
    const issuedAt = this.now();
    if (plan.commandName === "CreateAiItem") {
      if (!this.port.removeNote)
        return {
          code: "NOT_AI_CHANGE",
          message: "この環境ではNote作成の取り消しを利用できません。",
          current_task: null,
        };
      try {
        this.port.removeNote(plan.entityId);
      } catch (error) {
        return {
          code: "SAVE_FAILED",
          message: error instanceof Error ? error.message : "Noteを取り消せませんでした。",
          current_task: null,
        };
      }
      this.persistence.save("change_event", {
        id: `ai-undo-note-${sha256(undoChangeId).slice(0, 32)}`,
        entity_type: "note",
        record_type: "note",
        entity_id: plan.entityId,
        change_type: "deleted",
        changed_at: issuedAt,
        event_kind: "entity_deleted",
        occurred_at: issuedAt,
        entity_ref: { type: "note", id: plan.entityId },
        actor_kind: who.actor.kind,
        ...(who.actor.id ? { actor_id: who.actor.id } : {}),
        source: who.source === "mcp" ? "ai" : "manual",
        command_source: who.source === "mcp" ? "mcp" : "main_ui",
        command_id: undoChangeId,
        command_name: "UndoAiNoteCreation",
        command_fingerprint: sha256(undoChangeId),
        before_json: JSON.stringify(current),
        after_json: "null",
        metadata: { include_in_activity: true, ai_direct: annotation },
      });
      this.markUndone(plan, undoChangeId);
      return null;
    }
    if (plan.commandName === "EditAiNote") {
      if (!this.port.saveNote || !plan.before)
        return {
          code: "NOT_AI_CHANGE",
          message: "この環境ではNote編集の取り消しを利用できません。",
          current_task: null,
        };
      const restored: Entity = {
        ...current,
        title: String(plan.before.title ?? current.title ?? "無題"),
        body_markdown: String(plan.before.body_markdown ?? ""),
      };
      const nextVersion = Number(current.version || 0) + 1;
      const undoEvent: Entity = {
        id: `ai-undo-note-${sha256(undoChangeId).slice(0, 32)}`,
        entity_type: "note",
        record_type: "note",
        entity_id: plan.entityId,
        change_type: "updated",
        changed_at: issuedAt,
        event_kind: "note_updated",
        occurred_at: issuedAt,
        entity_ref: { type: "note", id: plan.entityId },
        changed_fields: ["title", "body_markdown"],
        actor_kind: who.actor.kind,
        ...(who.actor.id ? { actor_id: who.actor.id } : {}),
        source: who.source === "mcp" ? "ai" : "manual",
        command_source: who.source === "mcp" ? "mcp" : "main_ui",
        command_id: undoChangeId,
        command_name: "EditAiNote",
        command_fingerprint: sha256(undoChangeId),
        before_json: JSON.stringify(current),
        after_json: JSON.stringify({ ...restored, version: nextVersion }),
        metadata: { include_in_activity: true, ai_direct: annotation },
      };
      try {
        this.port.saveNote(restored, Number(current.version || 0), {
          schema: "tasken-note-edit-companion/v1",
          noteId: plan.entityId,
          commandId: undoChangeId,
          event: undoEvent,
        });
      } catch (error) {
        return {
          code: "SAVE_FAILED",
          message: error instanceof Error ? error.message : "Noteを元に戻せませんでした。",
          current_task: null,
        };
      }
      this.markUndone(plan, undoChangeId);
      return null;
    }
    return {
      code: "NOT_AI_CHANGE",
      message: "この種類のNote変更は取り消せません。",
      current_task: null,
    };
  }

  private applyDocumentUndo(
    plan: UndoPlan,
    undoChangeId: string,
    who: UndoActor,
  ): UndoPlan["failure"] {
    const current = this.persistence.get("document", plan.entityId, true);
    if (!current || current.deleted_at || Number(current.version) !== plan.afterVersion)
      return {
        code: "CONFLICT",
        message: "後から変更が入っているためDocumentを取り消せません。",
        current_task: null,
      };
    if (!this.port.removeDocument)
      return {
        code: "NOT_AI_CHANGE",
        message: "この環境ではDocument作成の取り消しを利用できません。",
        current_task: null,
      };
    const annotation = { ...who.annotation, undo_of: plan.commandId };
    const issuedAt = this.now();
    try {
      this.port.removeDocument(plan.entityId);
    } catch (error) {
      return {
        code: "SAVE_FAILED",
        message: error instanceof Error ? error.message : "Documentを取り消せませんでした。",
        current_task: null,
      };
    }
    this.persistence.save("change_event", {
      id: `ai-undo-document-${sha256(undoChangeId).slice(0, 32)}`,
      entity_type: "document",
      record_type: "document",
      entity_id: plan.entityId,
      change_type: "deleted",
      changed_at: issuedAt,
      event_kind: "entity_deleted",
      occurred_at: issuedAt,
      entity_ref: { type: "document", id: plan.entityId },
      actor_kind: who.actor.kind,
      ...(who.actor.id ? { actor_id: who.actor.id } : {}),
      source: who.source === "mcp" ? "ai" : "manual",
      command_source: who.source === "mcp" ? "mcp" : "main_ui",
      command_id: undoChangeId,
      command_name: "UndoAiDocumentCreation",
      command_fingerprint: sha256(undoChangeId),
      before_json: JSON.stringify(current),
      after_json: "null",
      metadata: { include_in_activity: true, ai_direct: annotation },
    });
    this.markUndone(plan, undoChangeId);
    return null;
  }

  private applyRoadmapBundleUndo(
    plan: UndoPlan,
    undoChangeId: string,
    who: UndoActor,
  ): UndoPlan["failure"] {
    if (!this.port.removeRoadmapBundle) {
      return {
        code: "NOT_AI_CHANGE",
        message: "この環境では工程表バッチの取り消しを利用できません。",
        current_task: null,
      };
    }
    const primaryEvent = plan.events?.[0];
    const metadata =
      primaryEvent?.metadata && typeof primaryEvent.metadata === "object"
        ? (primaryEvent.metadata as Record<string, unknown>)
        : {};
    const bundle =
      metadata.roadmap_bundle && typeof metadata.roadmap_bundle === "object"
        ? (metadata.roadmap_bundle as Record<string, unknown>)
        : null;
    if (!bundle) {
      return {
        code: "NOT_FOUND",
        message: "取り消す工程表バッチの記録が見つかりません。",
        current_task: null,
      };
    }
    const taskIds = Array.isArray(bundle.task_ids) ? bundle.task_ids.map(String) : [];
    const scheduleIds = Array.isArray(bundle.schedule_ids) ? bundle.schedule_ids.map(String) : [];
    const dependencyIds = Array.isArray(bundle.dependency_ids)
      ? bundle.dependency_ids.map(String)
      : [];
    const taskHashes =
      bundle.task_hashes && typeof bundle.task_hashes === "object"
        ? (bundle.task_hashes as Record<string, string>)
        : {};
    const scheduleHashes =
      bundle.schedule_hashes && typeof bundle.schedule_hashes === "object"
        ? (bundle.schedule_hashes as Record<string, string>)
        : {};

    const liveTaskIds: string[] = [];
    for (const taskId of taskIds) {
      const current = this.persistence.get("task", taskId, true);
      if (!current || current.deleted_at) continue;
      if (this.persistence.hasSyncConflict("task", taskId)) {
        return {
          code: "SYNC_CONFLICT",
          message: "同期の競合を本人が選ぶ前なので戻せません。",
          current_task: this.port.readTask(taskId),
        };
      }
      const expectedHash = taskHashes[taskId];
      if (expectedHash && roadmapBundleTaskContentHash(current) !== expectedHash) {
        return {
          code: "CONFLICT",
          message: "バッチ内の項目に後から変更が入っているため、まとめて取り消せません。",
          current_task: this.port.readTask(taskId),
        };
      }
      liveTaskIds.push(taskId);
    }

    const liveScheduleIds: string[] = [];
    for (const scheduleId of scheduleIds) {
      const current = this.persistence.get("schedule", scheduleId, true);
      if (!current || current.deleted_at) continue;
      const expectedHash = scheduleHashes[scheduleId];
      if (expectedHash && roadmapBundleScheduleContentHash(current) !== expectedHash) {
        return {
          code: "CONFLICT",
          message: "バッチ内の日程に後から変更が入っているため、まとめて取り消せません。",
          current_task:
            typeof current.owner_id === "string" ? this.port.readTask(current.owner_id) : null,
        };
      }
      liveScheduleIds.push(scheduleId);
    }

    const liveDependencyIds = dependencyIds.filter((depId) => {
      const current = this.persistence.get("task_dependency", depId, true);
      return Boolean(current && !current.deleted_at);
    });

    try {
      // 子→親の順に削除するため taskIds は逆順で渡す。
      this.port.removeRoadmapBundle({
        taskIds: [...liveTaskIds].reverse(),
        scheduleIds: liveScheduleIds,
        dependencyIds: liveDependencyIds,
      });
    } catch (error) {
      return {
        code: "SAVE_FAILED",
        message: error instanceof Error ? error.message : "工程表バッチを取り消せませんでした。",
        current_task: null,
      };
    }

    const annotation = { ...who.annotation, undo_of: plan.commandId };
    const issuedAt = this.now();
    this.persistence.save("change_event", {
      id: `ai-undo-roadmap-${sha256(undoChangeId).slice(0, 32)}`,
      entity_type: "task",
      record_type: "task",
      entity_id: plan.entityId,
      change_type: "deleted",
      changed_at: issuedAt,
      event_kind: "entity_deleted",
      occurred_at: issuedAt,
      entity_ref: { type: "task", id: plan.entityId },
      actor_kind: who.actor.kind,
      ...(who.actor.id ? { actor_id: who.actor.id } : {}),
      source: who.source === "mcp" ? "ai" : "manual",
      command_source: who.source === "mcp" ? "mcp" : "main_ui",
      command_id: undoChangeId,
      command_name: "UndoRoadmapBundle",
      command_fingerprint: sha256(undoChangeId),
      before_json: JSON.stringify({
        task_ids: liveTaskIds,
        schedule_ids: liveScheduleIds,
        dependency_ids: liveDependencyIds,
      }),
      after_json: "null",
      metadata: { include_in_activity: true, ai_direct: annotation },
    });
    this.markUndone(plan, undoChangeId);
    return null;
  }

  private undoneEntry(
    recordType: UndoRecordType,
    changeId: string,
    undoChangeId: string,
    entityId: string,
  ): AiChangeUndoResponse["undone"][number] {
    if (recordType === "note")
      return { change_id: changeId, undo_change_id: undoChangeId, note_id: entityId };
    if (recordType === "document")
      return { change_id: changeId, undo_change_id: undoChangeId, document_id: entityId };
    return { change_id: changeId, undo_change_id: undoChangeId, task_id: entityId };
  }

  private markUndone(plan: UndoPlan, undoChangeId: string): void {
    for (const event of plan.events || []) {
      const metadata =
        event.metadata && typeof event.metadata === "object" && !Array.isArray(event.metadata)
          ? (event.metadata as Record<string, unknown>)
          : {};
      this.persistence.save("change_event", {
        ...event,
        metadata: {
          ...metadata,
          ai_direct: { ...(aiDirect(event) || {}), undone_by: undoChangeId },
        },
      });
    }
  }

  /** 同じ取り消しの再送。残っている取り消しの記録から、前と同じ結果を返す。 */
  private undoReplay(commandIds: string[], fingerprint: string): AiChangeUndoResponse {
    const done = commandIds
      .map((commandId) => {
        const events = this.persistence.listChangeEventsByCommandId(commandId);
        return { commandId, marker: aiDirect(events.find((event) => aiDirect(event))), events };
      })
      .sort((left, right) => left.commandId.localeCompare(right.commandId));
    if (done.some((entry) => entry.marker?.request_fingerprint !== fingerprint))
      throw new CorePublicError(
        "IDEMPOTENCY_CONFLICT",
        "同じidempotency_keyの内容が異なります。",
        409,
      );
    return aiChangeUndoResponseSchema.parse({
      schema: "tasken-ai-change-undo/v1",
      undone: done.map((entry) => {
        const first = entry.events[0];
        const kind = eventRecordType(first);
        const recordType: UndoRecordType =
          kind === "note" ? "note" : kind === "document" ? "document" : "task";
        return this.undoneEntry(
          recordType,
          String(entry.marker?.undo_of || ""),
          entry.commandId,
          String(first?.entity_id || ""),
        );
      }),
      stopped: null,
    });
  }

  private conflict(taskId: string): CorePublicError {
    return new CorePublicError(
      "CONFLICT",
      "Taskが更新されています。読み直して、今の版で送り直してください。",
      409,
      { current_task: this.port.readTask(taskId) },
    );
  }

  private taskError(error: { code: string; message: string; details?: unknown }, taskId: string) {
    if (error.code === "CONFLICT") return this.conflict(taskId);
    const status =
      error.code === "NOT_FOUND" ? 404 : error.code === "INVALID_TRANSITION" ? 422 : 400;
    return new CorePublicError(
      error.code === "INVALID_COMMAND" ? "VALIDATION_FAILED" : error.code,
      error.message,
      status,
    );
  }

  private changeResponse(
    status: AiTaskChangeResponse["status"],
    changeId: string,
    taskId: string,
  ): AiTaskChangeResponse {
    const task = this.port.readTask(taskId);
    if (!task) throw new Error("変更したTaskを読み戻せません。");
    return aiTaskChangeResponseSchema.parse({
      schema: "tasken-ai-task-change/v1",
      status,
      change_id: changeId,
      task,
    });
  }
}

/** 取り消す人。AI（MCP）か、Desktopの画面の本人。 */
interface UndoActor {
  actor: { kind: "ai_agent" | "user"; id?: string };
  source: "mcp" | "desktop";
  annotation: Record<string, unknown>;
}

type UndoRecordType = "task" | "note" | "document";

interface UndoPlan {
  commandId: string;
  recordType: UndoRecordType;
  entityId: string;
  commandName: string;
  afterVersion?: number | null;
  before?: Entity | null;
  after?: Entity | null;
  /** 元の変更が日程も変えたときだけ。nullは「元は日程が無かった」。 */
  scheduleBefore?: Entity | null;
  scheduleAfterVersion?: number;
  events?: Entity[];
  failure: { code: string; message: string; current_task: TaskReadModel | null } | null;
}
