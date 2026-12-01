import { todayIso } from "../../../utils/dataFormat.js";
import { buildArtifactThemeSyncOperations } from "./artifactEntities";
import {
  buildSaveCaptureEntryOperations,
  buildSavePlanNodeOperations,
  buildSaveResourceOperations,
  buildSaveScheduleOperations,
  buildSaveTaskOperations,
} from "../domain-model/persistence";
import type {
  CaptureEntry,
  PlanNode,
  Resource,
  Schedule,
  ScheduleRangeSemantics,
  Task,
  TaskChecklistItem,
  TaskRepeatRule,
  WorkspaceDomain,
} from "../domain-model/types";
import type { DrawerEntityType, SaveOperation, WorkspaceData } from "../types";
import { inferChatServiceFromUrl } from "./chatServices";
import { resolveSubmittedChatCapturedAt } from "./chatRefs";
import { aiMetadataFromForm } from "./aiMetadataForm";
import { formText, uuid } from "./format";
import { placeReminderFromForm } from "./placeReminder";
import { reminderAtFromForm } from "./reminders";
import { listTaskSections, normalizeTaskSectionId } from "./taskSections";
import { normalizeTaskShelf } from "./taskShelves";
import {
  canonicalThemeId,
  normalizeThemeCharter,
  normalizeThemeState,
  type ThemeCharter,
  type ThemeState,
} from "../../../../../shared/themeRef.mjs";
import { normalizeRepositoryContext } from "../../../../../shared/repositoryContext.mjs";
import { buildDerivedFromReferenceOperation } from "./lineageOperations";
import { SCHEDULE_NOTIFY_CUSTOM } from "../domain-model/labels";

export type DrawerFormPlan =
  | {
      kind: "invalid";
      field?: string;
      message: string;
    }
  | {
      kind: "operations";
      operations: SaveOperation[];
      successMessage: string;
      navigateTo?: string;
    };

interface DrawerFormPlanContext {
  type: DrawerEntityType;
  values: FormData;
  base: Record<string, unknown>;
  data: WorkspaceData;
  domain: WorkspaceDomain;
  hasField: (name: string) => boolean;
}

function themeIntentLines(values: FormData, name: string): string[] {
  return formText(values, name)
    .split(/\r?\n/)
    .map((entry) => entry.trim().replace(/^[-*]\s+/, ""))
    .filter(Boolean);
}

function comparableThemeState(state: ThemeState | null): Omit<ThemeState, "updated_at"> | null {
  if (!state) return null;
  const { updated_at: _updatedAt, ...content } = state;
  return content;
}

export function themeIntentFromForm(
  values: FormData,
  base: Record<string, unknown>,
): { theme_charter: ThemeCharter | null; theme_state: ThemeState | null } {
  const themeCharter = normalizeThemeCharter({
    purpose: formText(values, "charter_purpose"),
    desired_outcome: formText(values, "charter_desired_outcome"),
    principles: themeIntentLines(values, "charter_principles"),
    scope: formText(values, "charter_scope"),
    non_goals: themeIntentLines(values, "charter_non_goals"),
    long_term_questions: themeIntentLines(values, "charter_long_term_questions"),
    learning_interests: themeIntentLines(values, "charter_learning_interests"),
  });
  const previousState = normalizeThemeState(base.theme_state);
  const nextStateContent = normalizeThemeState({
    current_direction: formText(values, "state_current_direction"),
    active_questions: themeIntentLines(values, "state_active_questions"),
    current_bets: themeIntentLines(values, "state_current_bets"),
    blockers: themeIntentLines(values, "state_blockers"),
    unresolved_decisions: themeIntentLines(values, "state_unresolved_decisions"),
    next_frontier: formText(values, "state_next_frontier"),
  });
  const stateChanged =
    JSON.stringify(comparableThemeState(previousState)) !==
    JSON.stringify(comparableThemeState(nextStateContent));
  const updatedAt = stateChanged ? new Date().toISOString() : previousState?.updated_at;
  return {
    theme_charter: themeCharter,
    theme_state: normalizeThemeState(nextStateContent, { updatedAt }),
  };
}

function taskRepeatRuleFromForm(values: FormData, fallbackDay: number): TaskRepeatRule | null {
  const frequency = formText(values, "repeat_frequency");
  if (!frequency) return null;
  const interval = Math.max(1, Number(formText(values, "repeat_interval") || 1));
  const weekdays = values
    .getAll("repeat_weekdays")
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6);
  const monthDay = Number(formText(values, "repeat_month_day") || fallbackDay || 1);
  return {
    frequency: frequency as TaskRepeatRule["frequency"],
    interval,
    weekdays: frequency === "weekly" ? weekdays : undefined,
    month_day: frequency === "monthly" ? monthDay : null,
    next_from: (formText(values, "repeat_next_from") || "scheduled") as TaskRepeatRule["next_from"],
    until: formText(values, "repeat_until") || null,
  };
}

function taskChecklistFromForm(values: FormData): TaskChecklistItem[] {
  const ids = values.getAll("checklist_id").map(String);
  const titles = values.getAll("checklist_title").map(String);
  return titles.flatMap((title, index): TaskChecklistItem[] => {
    const trimmed = title.trim();
    if (!trimmed) return [];
    const done = values.has(`checklist_done_${index}`);
    return [
      {
        id: ids[index] || uuid(),
        title: trimmed,
        done,
        sort_order: index,
        completed_at: done
          ? formText(values, `checklist_completed_at_${index}`) || new Date().toISOString()
          : null,
      },
    ];
  });
}

function monthStart(value: string): string | null {
  return value ? `${value}-01` : null;
}

function monthEnd(value: string): string | null {
  if (!value) return null;
  const [year, month] = value.split("-").map(Number);
  const last = new Date(year, month, 0);
  return `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, "0")}-${String(last.getDate()).padStart(2, "0")}`;
}

/** フォームの選択値だけを信じる。未知の値と空欄は「未分類」に倒す（#309）。 */
function normalizeRangeSemantics(value: string): ScheduleRangeSemantics | null {
  return value === "once_within_window" || value === "ongoing" ? value : null;
}

/**
 * 期限の時刻と知らせ（#785）をフォームから読む。時刻の欄が無いフォームでは欄ごと省く
 * （省いた欄は Core が保存値のまま残す）。欄があれば両方を明示し、外したときは null を送る。
 * 時刻が無い・日付が無いときは知らせも null。知らせの「ほか」は分の欄の値（0〜10080）。
 */
function scheduleEndFieldsFromForm(
  values: FormData,
  hasField: (name: string) => boolean,
  hasDate: boolean,
):
  | { ok: true; value: Pick<Schedule, "end_time" | "notify_before_minutes"> }
  | { ok: false; field: string; message: string } {
  if (!hasField("end_time")) return { ok: true, value: {} };
  const raw = formText(values, "end_time");
  const endTime = hasDate && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw : null;
  if (!endTime) return { ok: true, value: { end_time: null, notify_before_minutes: null } };
  const choice = formText(values, "notify_before_minutes");
  if (!choice) return { ok: true, value: { end_time: endTime, notify_before_minutes: null } };
  const minutesText =
    choice === SCHEDULE_NOTIFY_CUSTOM ? formText(values, "notify_before_custom") : choice;
  const minutes = Number(minutesText);
  if (!minutesText || !Number.isInteger(minutes) || minutes < 0 || minutes > 10080) {
    return {
      ok: false,
      field: "notify_before_custom",
      message: "知らせは期限の時刻の0〜10080分前（7日前まで）の整数で入力してください。",
    };
  }
  return { ok: true, value: { end_time: endTime, notify_before_minutes: minutes } };
}

function normalizeChatReferenceStatus(value: string): string {
  return value === "adopted" ? "adopted" : "inbox";
}

function themeIdFromForm(value: string): string | null {
  return canonicalThemeId(value, { defaultPersonal: true });
}

export function buildDomainDrawerFormPlan(context: DrawerFormPlanContext): DrawerFormPlan | null {
  const { type, values, base, data, domain, hasField } = context;

  if (type === "task") {
    const title = formText(values, "title");
    if (!title) return { kind: "invalid", field: "title", message: "タイトルを入力してください。" };
    const taskId = (base.id as string) || uuid();
    const projectId = themeIdFromForm(formText(values, "theme_id"));
    const taskSections = projectId ? listTaskSections(data.views || [], projectId) : [];
    // 場所の欄が無いフォーム（一括の編集など）では、保存済みの値をそのまま残す。
    const place = hasField("place_name")
      ? placeReminderFromForm(values)
      : { ok: true as const, value: (base.place_reminder as Task["place_reminder"]) ?? null };
    if (!place.ok) return { kind: "invalid", field: place.field, message: place.message };
    const rawTaskKind = hasField("task_kind")
      ? formText(values, "task_kind")
      : String(base.task_kind || "");
    const taskKind: Task["task_kind"] =
      rawTaskKind === "period" || rawTaskKind === "milestone" ? rawTaskKind : "task";
    const parentTaskId = hasField("parent_task_id")
      ? formText(values, "parent_task_id") || null
      : ((base.parent_task_id as string | null) ?? null);
    const task: Task = {
      id: taskId,
      title,
      project_id: projectId,
      section_id: normalizeTaskSectionId(formText(values, "section_id"), taskSections, projectId),
      task_kind: taskKind,
      parent_task_id: parentTaskId === taskId ? null : parentTaskId,
      ...(typeof base.sort_order === "number" ? { sort_order: base.sort_order } : {}),
      state: (formText(values, "state") || "todo") as Task["state"],
      requester: (formText(values, "requester") ||
        String(base.requester || "self")) as Task["requester"],
      // 委任の欄は書かない（#755 束10b）。保存済みの値だけをそのまま運ぶ（無ければ欄を持たない）。
      intended_executor: base.intended_executor as Task["intended_executor"],
      executor_identity: base.executor_identity as Task["executor_identity"],
      work_state: base.work_state as Task["work_state"],
      work_started_at: base.work_started_at as Task["work_started_at"],
      work_reported_at: base.work_reported_at as Task["work_reported_at"],
      work_review_note: base.work_review_note as Task["work_review_note"],
      priority: values.has("priority_flag") ? "high" : "normal",
      today_date: (base.today_date as string | null) ?? null,
      // 時間割の欄は Desktop から外した（#755 束6）。スマホや AI が書いた値は消さずにそのまま残す。
      planned_start_time: (base.planned_start_time as string | null) ?? null,
      planned_duration_minutes: (base.planned_duration_minutes as number | null) ?? null,
      planning_shelf: normalizeTaskShelf(formText(values, "planning_shelf")),
      reminder_at: reminderAtFromForm(formText(values, "reminder_at"), base.reminder_at),
      place_reminder: place.value,
      description: formText(values, "description") || null,
      completion_note: hasField("completion_note")
        ? formText(values, "completion_note") || null
        : ((base.completion_note as string | null) ?? null),
      repeat_rule: taskRepeatRuleFromForm(
        values,
        Number((formText(values, "end_date") || todayIso()).slice(-2)),
      ),
      repeat_series_id: formText(values, "repeat_frequency")
        ? String(base.repeat_series_id || base.id || taskId)
        : null,
      repeat_parent_task_id: (base.repeat_parent_task_id as string | null) ?? null,
      checklist_items: taskChecklistFromForm(values),
      repository_context_mode: (formText(values, "repository_context_mode") ||
        String(base.repository_context_mode || "inherit")) as Task["repository_context_mode"],
      repository_context_ids: hasField("repository_context_inputs_present")
        ? values.getAll("repository_context_ids").map(String)
        : Array.isArray(base.repository_context_ids)
          ? base.repository_context_ids.map(String)
          : [],
      primary_repository_context_id: hasField("repository_context_inputs_present")
        ? formText(values, "primary_repository_context_id") || null
        : ((base.primary_repository_context_id as string | null) ?? null),
      repository_subdirectory: formText(values, "repository_subdirectory") || null,
      repository_branch_hint: formText(values, "repository_branch_hint") || null,
      repository_context_detachments: Array.isArray(base.repository_context_detachments)
        ? (base.repository_context_detachments as Array<Record<string, unknown>>)
        : undefined,
      legacy_item_id: (base.legacy_item_id as string | null) ?? null,
      created_at: (base.created_at as string) || new Date().toISOString(),
      ...aiMetadataFromForm(values, base, hasField),
    };
    const operations = buildSaveTaskOperations(task);
    const startDate = formText(values, "start_date") || null;
    const endDate = formText(values, "end_date") || null;
    const scheduleId = formText(values, "_schedule_id");
    const endFields = scheduleEndFieldsFromForm(values, hasField, Boolean(startDate || endDate));
    if (!endFields.ok)
      return { kind: "invalid", field: endFields.field, message: endFields.message };
    if (startDate || endDate || scheduleId) {
      const isRange = Boolean(startDate && endDate && endDate > startDate);
      const schedule: Schedule = {
        id: scheduleId || uuid(),
        owner_type: "task",
        owner_id: taskId,
        start_date: startDate,
        end_date: endDate,
        date_kind:
          startDate && endDate && startDate !== endDate
            ? "range"
            : endDate
              ? "deadline"
              : startDate
                ? "point"
                : "unknown",
        // 範囲の意味は値から推定せず、フォームで選ばれたものだけを保存する（#309）。
        // 既存の未分類データは、編集画面で触られるまで未分類のまま残す。
        range_semantics: isRange
          ? normalizeRangeSemantics(formText(values, "range_semantics"))
          : null,
        confidence: "fixed",
        granularity: "day",
        ...endFields.value,
      };
      operations.push(...buildSaveScheduleOperations(schedule));
    }
    operations.push(
      ...buildArtifactThemeSyncOperations(data.artifacts || [], {
        sourceTypes: ["task"],
        sourceId: taskId,
        themeId: projectId,
      }),
    );
    const lineageReference = buildDerivedFromReferenceOperation(base, "task", taskId);
    if (lineageReference) operations.push(lineageReference);
    return {
      kind: "operations",
      operations,
      successMessage: base.id ? "変更を保存しました。" : "タスクを追加しました。",
    };
  }

  if (type === "theme") {
    const name = formText(values, "name");
    if (!name) return { kind: "invalid", field: "name", message: "テーマ名を入力してください。" };
    if (formText(values, "repository_context_inline_editing") === "true") {
      return {
        kind: "invalid",
        field: "repository_context_inline_editing_focus",
        message: "Repositoryの行内編集を保存またはキャンセルしてから、Themeを保存してください。",
      };
    }
    const { status: _status, ...rest } = base;
    const existingContextIds = values.getAll("repository_context_ids").map(String).filter(Boolean);
    const newLabel = formText(values, "repository_new_label");
    const newRemoteUrl = formText(values, "repository_new_url");
    const newLocalPath = formText(values, "repository_new_local_path");
    if (newLabel && !newRemoteUrl && !newLocalPath) {
      return {
        kind: "invalid",
        field: "repository_new_local_path",
        message: "新しいRepositoryにはRemote URLまたはLocal pathを入力してください。",
      };
    }
    const newContextOperations: SaveOperation[] = [];
    let newContextId: string | null = null;
    if (newRemoteUrl || newLocalPath) {
      newContextId = uuid();
      try {
        const context = normalizeRepositoryContext({
          id: newContextId,
          label: newLabel,
          provider: formText(values, "repository_new_provider"),
          remote_url: newRemoteUrl,
          local_path: newLocalPath,
          default_branch: formText(values, "repository_new_default_branch"),
          subdirectory: formText(values, "repository_new_subdirectory"),
        });
        newContextOperations.push({
          action: "save",
          type: "repository_context",
          entity: context as SaveOperation["entity"],
        });
      } catch (error) {
        return {
          kind: "invalid",
          field: "repository_new_url",
          message:
            error instanceof Error ? error.message : "RepositoryContextを正規化できませんでした。",
        };
      }
    }
    const repositoryContextIds = newContextId
      ? [...existingContextIds, newContextId]
      : existingContextIds;
    const primaryRepositoryContextId =
      formText(values, "primary_repository_context_id") ||
      newContextId ||
      repositoryContextIds[0] ||
      null;
    const entity = {
      ...rest,
      id: String(base.id || uuid()),
      name,
      code: formText(values, "code") || null,
      description: formText(values, "description"),
      ...themeIntentFromForm(values, base),
      color: formText(values, "color") || String(base.color || ""),
      group: formText(values, "group"),
      storage_root: formText(values, "storage_root") || null,
      repository_context_ids: repositoryContextIds,
      primary_repository_context_id: primaryRepositoryContextId,
    };
    return {
      kind: "operations",
      operations: [
        ...newContextOperations,
        { action: "save", type: "theme", entity: entity as SaveOperation["entity"] },
      ],
      successMessage: base.id ? "変更を保存しました。" : "Themeを追加しました。",
    };
  }

  if (type === "plan_node") {
    const title = formText(values, "title");
    if (!title) return { kind: "invalid", field: "title", message: "タイトルを入力してください。" };
    const nodeId = (base.id as string) || uuid();
    let parentPlanNodeId = (base.parent_plan_node_id as string | null) ?? null;
    if (!parentPlanNodeId && base._parent_plan_node_item_id) {
      const parentItemId = base._parent_plan_node_item_id as string;
      const parentNode = domain.plan_nodes.find(
        (node) => node.legacy_item_id === parentItemId || node.id === parentItemId,
      );
      parentPlanNodeId = parentNode?.id || parentItemId;
    }
    const planNode: PlanNode = {
      id: nodeId,
      title,
      project_id: themeIdFromForm(formText(values, "theme_id")),
      parent_plan_node_id: parentPlanNodeId,
      type: (formText(values, "node_type") || "phase") as PlanNode["type"],
      state: (formText(values, "node_state") || "planned") as PlanNode["state"],
      sort_order: Number(base.sort_order) || 0,
      description: formText(values, "description") || null,
      legacy_item_id: (base.legacy_item_id as string | null) ?? null,
      created_at: (base.created_at as string) || new Date().toISOString(),
      ...aiMetadataFromForm(values, base, hasField),
    };
    const operations = buildSavePlanNodeOperations(planNode);
    const inputUnit =
      formText(values, "schedule_input_unit") || formText(values, "schedule_granularity") || "day";
    const startInput = formText(values, "start_date");
    const endInput = formText(values, "end_date");
    const startDate = inputUnit === "month" ? monthStart(startInput) : startInput || null;
    const endDate =
      planNode.type === "milestone"
        ? startDate
        : inputUnit === "month"
          ? monthEnd(endInput)
          : endInput || null;
    const scheduleId = formText(values, "_schedule_id");
    if (planNode.type !== "phase" || startDate || endDate || scheduleId) {
      operations.push(
        ...buildSaveScheduleOperations({
          id: scheduleId || uuid(),
          owner_type: "plan_node",
          owner_id: nodeId,
          start_date: startDate,
          end_date: endDate,
          date_kind:
            startDate && endDate && startDate !== endDate
              ? "range"
              : endDate
                ? "deadline"
                : startDate
                  ? "point"
                  : "unknown",
          confidence: inputUnit === "month" ? "tentative" : "fixed",
          granularity: inputUnit === "month" ? "month" : "day",
        }),
      );
    }
    return {
      kind: "operations",
      operations,
      successMessage: base.id ? "変更を保存しました。" : "計画ノードを追加しました。",
    };
  }

  if (type === "capture_entry") {
    const rawText = String(values.get("text") ?? "");
    const text = rawText.trim() ? rawText : formText(values, "title");
    if (!text) return { kind: "invalid", field: "title", message: "内容を入力してください。" };
    const entry: CaptureEntry = {
      id: (base.id as string) || uuid(),
      text,
      title: formText(values, "title") || null,
      kind: (base.kind as string | null) ?? null,
      content_type: (base.content_type as CaptureEntry["content_type"]) ?? null,
      capture_method: (base.capture_method as CaptureEntry["capture_method"]) ?? null,
      media_status: (base.media_status as CaptureEntry["media_status"]) ?? null,
      transcription_status:
        (base.transcription_status as CaptureEntry["transcription_status"]) ?? null,
      url: (base.url as string | null) ?? null,
      captured_at:
        formText(values, "captured_at") ||
        (base.captured_at as string) ||
        new Date().toISOString().slice(0, 10),
      state: (formText(values, "entry_state") || "untriaged") as CaptureEntry["state"],
      project_id: (base.project_id as string | null) ?? null,
      source_record_id: (base.source_record_id as string | null) ?? null,
      triaged_to_type: (base.triaged_to_type as CaptureEntry["triaged_to_type"]) ?? null,
      triaged_to_id: (base.triaged_to_id as string | null) ?? null,
      legacy_item_id: (base.legacy_item_id as string | null) ?? null,
      properties_json: {
        ...((base.properties_json as Record<string, unknown>) || {}),
        ...(!base.id && base.kind === "micro_memo" ? { presentation: "floating" } : {}),
      },
      ...aiMetadataFromForm(values, base, hasField),
    };
    return {
      kind: "operations",
      operations: buildSaveCaptureEntryOperations(entry),
      successMessage: base.id ? "変更を保存しました。" : "付箋に追加しました。付箋で整理できます。",
      navigateTo: base.id ? undefined : "inbox",
    };
  }

  if (type === "resource") {
    const title = formText(values, "title");
    const url = formText(values, "url");
    if (!title) return { kind: "invalid", field: "title", message: "タイトルを入力してください。" };
    const bodyMarkdown = hasField("body_markdown")
      ? formText(values, "body_markdown")
      : String(base.body_markdown || "");
    if (!url && !bodyMarkdown)
      return { kind: "invalid", field: "url", message: "URLまたは会話ログを入力してください。" };
    const submittedLinkType = formText(values, "link_type");
    const inferredLinkType = inferChatServiceFromUrl(url);
    const sortOrder = Number(formText(values, "sort_order") || base.sort_order || 0);
    const resource: Resource = {
      id: (base.id as string) || uuid(),
      title,
      url: url || null,
      project_id: themeIdFromForm(formText(values, "project_id") || formText(values, "theme_id")),
      description: formText(values, "description") || null,
      body_markdown: hasField("body_markdown")
        ? formText(values, "body_markdown") || null
        : ((base.body_markdown as string | null) ?? null),
      source_record_id: (base.source_record_id as string | null) ?? null,
      link_type: hasField("link_type")
        ? submittedLinkType || (inferredLinkType !== "other" ? inferredLinkType : null)
        : ((base.link_type as string | null) ?? null),
      reference_status: formText(values, "reference_status")
        ? normalizeChatReferenceStatus(formText(values, "reference_status"))
        : base.reference_status
          ? normalizeChatReferenceStatus(String(base.reference_status))
          : null,
      importance: formText(values, "importance") || null,
      resource_scope: (base.resource_scope as Resource["resource_scope"]) ?? null,
      captured_at: resolveSubmittedChatCapturedAt(
        formText(values, "captured_at"),
        formText(values, "captured_at_timestamp") || ((base.captured_at as string | null) ?? null),
      ),
      chat_group: formText(values, "chat_group") || null,
      parent_resource_id: formText(values, "parent_resource_id") || null,
      sort_order: Number.isFinite(sortOrder) && sortOrder > 0 ? sortOrder : null,
      archived_at: (base.archived_at as string | null | undefined) ?? null,
      source_format: (base.source_format as string | null) ?? null,
      fidelity: (base.fidelity as string | null) ?? null,
      parser_version: (base.parser_version as string | null) ?? null,
      message_count: typeof base.message_count === "number" ? base.message_count : null,
      ...aiMetadataFromForm(values, base, hasField),
    };
    return {
      kind: "operations",
      operations: [
        ...buildSaveResourceOperations(resource),
        ...buildArtifactThemeSyncOperations(data.artifacts || [], {
          sourceTypes: ["chat_ref"],
          sourceId: resource.id,
          themeId: resource.project_id || null,
        }),
      ],
      successMessage: base.id ? "変更を保存しました。" : "リソースを追加しました。",
    };
  }

  return null;
}
