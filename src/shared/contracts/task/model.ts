import { aiCreationOriginSchema } from "./aiCreationOrigin.ts";
import * as z from "zod/v4";

import {
  entityIdSchema,
  entityVersionSchema,
  isoTimestampSchema,
  localDateSchema,
} from "../../kernel/public.ts";

export const taskIdSchema = entityIdSchema.brand<"TaskId">();
/** Taskの種別（#883）。未設定は既定の"task"として扱う。 */
export const taskKindSchema = z.enum(["task", "period", "milestone"]);
export const taskStateSchema = z.enum(["todo", "doing", "waiting", "review", "done", "cancelled"]);
export const taskPrioritySchema = z.enum(["normal", "high"]);
export const taskRequesterSchema = z.enum(["self", "human", "ai_agent", "external", "unknown"]);
export const taskIntendedExecutorSchema = z.enum(["self", "human", "ai_agent", "unassigned"]);
export const taskWorkStateSchema = z.enum([
  "not_delegated",
  "ready_for_agent",
  "in_progress",
  "reported_done",
  "needs_human_review",
  "accepted",
  "blocked",
  "failed",
]);
export const taskShelfSchema = z.enum([
  "maybe_today",
  "this_evening",
  "this_week",
  "someday",
  "backlog",
]);
export const taskScheduleDateKindSchema = z.enum(["point", "deadline", "range", "unknown"]);
export const taskScheduleRangeSemanticsSchema = z.enum(["once_within_window", "ongoing"]);
export const taskScheduleConfidenceSchema = z.enum(["rough", "tentative", "fixed"]);
export const taskScheduleGranularitySchema = z.enum(["day", "week", "month"]);

const optionalText = (maximum: number) => z.string().max(maximum).nullable().optional();
const optionalEntityId = entityIdSchema.nullable().optional();
const optionalTaskId = taskIdSchema.nullable().optional();
const optionalTimestamp = isoTimestampSchema.nullable().optional();

/**
 * リマインダーの時刻（#753）。時差つき（Z・+09:00。その瞬間）か、画面が書く時差なしの
 * 現地時刻（YYYY-MM-DDTHH:mm。開いた端末の現地の時刻として読む）。読む決まりは shared/taskNotifications.ts。
 */
export const taskReminderAtSchema = z.union([
  isoTimestampSchema,
  z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/),
]);

/**
 * 予定終了の日の時刻（#785）。終了日（無ければ開始日）のその時刻で、日付と同じく時差を持たない
 * 現地の時刻（各端末の現地として読む）。期限の知らせ（notify_before_minutes）はこの時刻の何分前か。
 * どちらも省いた欄は「保存済みの値のまま」、null は「外す」。読む決まりは shared/scheduleSemantics.mjs の scheduleEnd。
 */
export const taskScheduleEndTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** 0 = その時刻ちょうど。上限は 7 日前。 */
export const TASK_SCHEDULE_NOTIFY_BEFORE_MAX_MINUTES = 10080;
export const taskScheduleNotifyBeforeSchema = z
  .number()
  .int()
  .min(0)
  .max(TASK_SCHEDULE_NOTIFY_BEFORE_MAX_MINUTES);

function expectedScheduleDateKind(startDate: string | null, endDate: string | null) {
  if (!startDate && !endDate) return "unknown" as const;
  if (!startDate && endDate) return "deadline" as const;
  if (startDate && (!endDate || startDate === endDate)) return "point" as const;
  return "range" as const;
}

const taskScheduleFields = {
  id: entityIdSchema,
  owner_type: z.literal("task"),
  owner_id: taskIdSchema,
  start_date: localDateSchema.nullable(),
  end_date: localDateSchema.nullable(),
  date_kind: taskScheduleDateKindSchema,
  range_semantics: taskScheduleRangeSemanticsSchema.nullable(),
  confidence: taskScheduleConfidenceSchema,
  granularity: taskScheduleGranularitySchema,
  end_time: taskScheduleEndTimeSchema.nullable().optional(),
  notify_before_minutes: taskScheduleNotifyBeforeSchema.nullable().optional(),
};

function validateTaskScheduleDates(
  value: z.output<z.ZodObject<typeof taskScheduleFields>>,
  context: z.RefinementCtx,
) {
  if (value.start_date && value.end_date && value.end_date < value.start_date) {
    context.addIssue({
      code: "custom",
      path: ["end_date"],
      message: "end_dateはstart_date以降にしてください。",
    });
  }
  const isRange = Boolean(value.start_date && value.end_date && value.end_date > value.start_date);
  if (value.range_semantics !== null && !isRange) {
    context.addIssue({
      code: "custom",
      path: ["range_semantics"],
      message: "range_semanticsは開始日と終了日が異なる期間にだけ指定できます。",
    });
  }
}

function validateTaskSchedule(
  value: z.output<z.ZodObject<typeof taskScheduleFields>>,
  context: z.RefinementCtx,
) {
  validateTaskScheduleDates(value, context);
  if (value.date_kind !== expectedScheduleDateKind(value.start_date, value.end_date)) {
    context.addIssue({
      code: "custom",
      path: ["date_kind"],
      message: "date_kindはstart_date/end_dateから導出した値と一致する必要があります。",
    });
  }
  // 時刻の組（#785）。コマンドの入力だけで見る（読み出しの検査に入れると、保存済みの値 1 つで
  // Task の一覧全体が読めなくなる）。省いた欄は保存済みの値と合わせた後に Core がそろえる。
  if (value.end_time) {
    if (!value.start_date && !value.end_date) {
      context.addIssue({
        code: "custom",
        path: ["end_time"],
        message: "end_timeは開始日か終了日のある日程にだけ指定できます。",
      });
    }
    if (value.granularity !== "day") {
      context.addIssue({
        code: "custom",
        path: ["end_time"],
        message: "end_timeは日単位（granularity: day）の日程にだけ指定できます。",
      });
    }
  }
  if (
    value.notify_before_minutes !== null &&
    value.notify_before_minutes !== undefined &&
    value.end_time === null
  ) {
    context.addIssue({
      code: "custom",
      path: ["notify_before_minutes"],
      message: "notify_before_minutesはend_timeのある日程にだけ指定できます。",
    });
  }
}

/** Canonical Schedule write carried beside the Task aggregate. */
export const taskScheduleWriteSchema = z
  .object(taskScheduleFields)
  .strict()
  .superRefine(validateTaskSchedule);

const taskScheduleEditFields = {
  start_date: localDateSchema.nullable(),
  end_date: localDateSchema.nullable(),
  date_kind: taskScheduleDateKindSchema,
  range_semantics: taskScheduleRangeSemanticsSchema.nullable(),
  confidence: taskScheduleConfidenceSchema,
  granularity: taskScheduleGranularitySchema,
  end_time: taskScheduleEndTimeSchema.nullable().optional(),
  notify_before_minutes: taskScheduleNotifyBeforeSchema.nullable().optional(),
};

export const taskScheduleEditSchema = z
  .object(taskScheduleEditFields)
  .strict()
  .superRefine((value, context) => {
    validateTaskSchedule(
      {
        id: entityIdSchema.parse("schedule-contract-validation"),
        owner_type: "task",
        owner_id: taskIdSchema.parse("task-contract-validation"),
        ...value,
      },
      context,
    );
  });

/** Public nested projection. Schedule remains an independently versioned entity. */
export const taskScheduleReadModelSchema = z
  .object({
    ...taskScheduleFields,
    // 欄の無い古い保存値・受領も読める（無い = null）。読めない値は読み出しで null にする。
    end_time: taskScheduleEndTimeSchema.nullable().default(null),
    notify_before_minutes: taskScheduleNotifyBeforeSchema.nullable().default(null),
    version: entityVersionSchema,
    source: z.string().trim().min(1).max(100),
    created_at: isoTimestampSchema,
    updated_at: isoTimestampSchema,
    deleted_at: optionalTimestamp,
  })
  .strict()
  .superRefine(validateTaskScheduleDates);

export const taskRepeatRuleSchema = z
  .object({
    frequency: z.enum(["daily", "weekly", "monthly"]),
    interval: z.number().int().min(1).max(365),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    month_day: z.number().int().min(1).max(31).nullable().optional(),
    next_from: z.enum(["scheduled", "completed"]),
    until: localDateSchema.nullable().optional(),
  })
  .strict();

const placeReminderTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/**
 * 場所のリマインダー（#727）。スマホがこの場所に居続けたときに、そのTaskを通知する条件。
 * 場所と発火条件の正本はTask。`time_from > time_to`は日またぎ。`days`の空は毎日（0=日〜6=土）。
 * 入力で省かれた`radius_m`は300m、`days`は毎日、時間帯は無し。
 */
export const taskPlaceReminderSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    radius_m: z.number().int().min(100).max(2000).default(300),
    days: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    time_from: placeReminderTimeSchema.nullable().default(null),
    time_to: placeReminderTimeSchema.nullable().default(null),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.days.some((day, index) => index > 0 && day <= value.days[index - 1]))
      context.addIssue({
        code: "custom",
        path: ["days"],
        message: "daysは重複なしの昇順で指定してください。",
      });
    if ((value.time_from === null) !== (value.time_to === null))
      context.addIssue({
        code: "custom",
        path: ["time_to"],
        message: "time_fromとtime_toは両方指定するか、両方nullにしてください。",
      });
  });

export const taskChecklistItemSchema = z
  .object({
    id: entityIdSchema,
    title: z.string().trim().min(1).max(200),
    done: z.boolean(),
    sort_order: z.number().finite(),
    completed_at: optionalTimestamp,
  })
  .strict();

const aiSourceRefSchema = z
  .object({
    kind: z.enum([
      "url",
      "file",
      "canonical_document",
      "conversation",
      "meeting",
      "repository",
      "external_system",
    ]),
    locator: z.string().trim().min(1).max(4000),
    title: z.string().max(500).optional(),
    captured_at: isoTimestampSchema.optional(),
    last_checked_at: isoTimestampSchema.optional(),
    storage_root_id: entityIdSchema.optional(),
    relative_path: z.string().max(4000).optional(),
  })
  .strict();

const aiEntityRefSchema = z
  .object({
    type: z.string().trim().min(1).max(100),
    id: entityIdSchema,
  })
  .strict();

/** stage 済み画像 manifest。画像バイト（base64）は含めない。 */
export const taskImageManifestSchema = z
  .object({
    reference_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    file_name: z.string().trim().min(1).max(180),
    mime_type: z.enum(["image/png", "image/jpeg"]),
    size: z
      .number()
      .int()
      .positive()
      .max(12 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    url: z.string().trim().min(1).max(2000),
  })
  .strict();

const taskFields = {
  id: taskIdSchema,
  project_id: optionalEntityId,
  plan_node_id: optionalEntityId,
  parent_task_id: optionalTaskId,
  section_id: optionalEntityId,
  /** 工程表のフェーズ/期間("period")・マイルストーン("milestone")と通常タスク("task")の区別（#883）。 */
  task_kind: taskKindSchema.optional(),
  /** 工程表・WBSツリー内の並び順（#883）。未設定は末尾。 */
  sort_order: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  title: z.string().trim().min(1).max(500),
  description: optionalText(50000),
  state: taskStateSchema,
  requester: taskRequesterSchema.optional(),
  intended_executor: taskIntendedExecutorSchema.optional(),
  executor_identity: optionalText(200),
  work_state: taskWorkStateSchema.optional(),
  work_started_at: optionalTimestamp,
  work_reported_at: optionalTimestamp,
  work_review_note: optionalText(2000),
  /**
   * 現在参照している作業単位（Taskへの一回の委任）のID。
   * 再委任・明示的な再依頼で更新する。未設定の旧Taskでは遅着判定を行わない。
   */
  work_attempt_id: z.string().uuid().optional(),
  /**
   * AIへ任せたときの依頼内容（#598）。**Task本文は変えない。**
   * `intended_executor` + `executor_identity` が委任先、以下は依頼の記録。
   */
  handoff_expected_result: optionalText(2000),
  handoff_instruction: optionalText(4000),
  /** 確認したContext Previewの参照版。準備時と一致しなければ再確認させる。 */
  handoff_context_ref: optionalText(2000),
  handoff_requested_at: optionalTimestamp,
  priority: taskPrioritySchema,
  board_order: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  today_date: localDateSchema.nullable().optional(),
  planning_shelf: taskShelfSchema.nullable().optional(),
  planned_start_time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .nullable()
    .optional(),
  planned_duration_minutes: z.number().int().positive().max(10080).nullable().optional(),
  reminder_at: taskReminderAtSchema.nullable().optional(),
  place_reminder: taskPlaceReminderSchema.nullable().optional(),
  completed_at: optionalTimestamp,
  completion_note: optionalText(10000),
  repeat_rule: taskRepeatRuleSchema.nullable().optional(),
  repeat_series_id: optionalEntityId,
  repeat_parent_task_id: optionalTaskId,
  checklist_items: z.array(taskChecklistItemSchema).max(100).optional(),
  images: z.array(taskImageManifestSchema).max(8).optional(),
  source_record_id: optionalEntityId,
  legacy_item_id: optionalEntityId,
  repository_context_mode: z.enum(["inherit", "extend", "override"]).optional(),
  repository_context_ids: z.array(entityIdSchema).max(100).optional(),
  primary_repository_context_id: optionalEntityId,
  repository_subdirectory: optionalText(4000),
  repository_branch_hint: optionalText(500),
  repository_context_detachments: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
  ai_creation: aiCreationOriginSchema.optional(),
  ai_seen_at: optionalTimestamp,
  ai_summary: optionalText(20000),
  ai_summary_authority: z
    .enum(["user_confirmed", "rule_generated", "ai_generated", "excerpt"])
    .nullable()
    .optional(),
  ai_freshness: z.enum(["current", "stale", "superseded", "unknown"]).nullable().optional(),
  ai_authority: z
    .enum(["user_confirmed", "imported", "ai_generated", "inferred", "external_source"])
    .nullable()
    .optional(),
  ai_last_verified_at: optionalTimestamp,
  ai_superseded_by: aiEntityRefSchema.nullable().optional(),
  ai_source_refs: z.array(aiSourceRefSchema).max(100).optional(),
};

/** Public transport DTO. This is not a SQLite row or Renderer form state. */
export const taskReadModelSchema = z
  .object({
    ...taskFields,
    schedule: taskScheduleReadModelSchema.nullable(),
    version: entityVersionSchema,
    source: z.string().trim().min(1).max(100),
    created_at: isoTimestampSchema,
    updated_at: isoTimestampSchema,
    deleted_at: optionalTimestamp,
  })
  .strict();

/**
 * AI公開範囲は廃止した概念。更新前の端末がTaskの作成・変更に載せてくるキーを、
 * 拒否せずに受け取る（拒否すると同期が止まる）ためだけに残す。値は使わず、保存の正規化が捨てる。
 */
const retiredAiVisibilityFields = {
  ai_visibility: z.unknown().optional(),
};

/** Create input. IDs remain caller-generated so Desktop/Mobile can enqueue offline. */
export const taskDraftSchema = z.object({ ...taskFields, ...retiredAiVisibilityFields }).strict();

export const taskPatchSchema = taskDraftSchema
  .omit({ id: true, ai_creation: true, ai_seen_at: true })
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    message: "変更fieldを1件以上指定してください。",
  });

export type TaskId = z.output<typeof taskIdSchema>;
export type TaskKind = z.output<typeof taskKindSchema>;
export type TaskState = z.output<typeof taskStateSchema>;
export type TaskPriority = z.output<typeof taskPrioritySchema>;
export type TaskRequester = z.output<typeof taskRequesterSchema>;
export type TaskIntendedExecutor = z.output<typeof taskIntendedExecutorSchema>;
export type TaskWorkState = z.output<typeof taskWorkStateSchema>;
export type TaskShelf = z.output<typeof taskShelfSchema>;
export type TaskScheduleDateKind = z.output<typeof taskScheduleDateKindSchema>;
export type TaskScheduleRangeSemantics = z.output<typeof taskScheduleRangeSemanticsSchema>;
export type TaskScheduleConfidence = z.output<typeof taskScheduleConfidenceSchema>;
export type TaskScheduleGranularity = z.output<typeof taskScheduleGranularitySchema>;
export type TaskScheduleWrite = z.output<typeof taskScheduleWriteSchema>;
export type TaskScheduleEdit = z.output<typeof taskScheduleEditSchema>;
export type TaskScheduleReadModel = z.output<typeof taskScheduleReadModelSchema>;
export type TaskRepeatRule = z.output<typeof taskRepeatRuleSchema>;
/**
 * 保存済みの場所のリマインダーを読み出す。既知のキーだけに絞って検査し、合わなければnull（無い）にする。
 * 先の版が足した欄や広げた範囲の値を1件持つだけで、一覧の配列ごとが落ちないように。DBの生の値は変えない。
 */
export function readStoredPlaceReminder(
  value: unknown,
): z.output<typeof taskPlaceReminderSchema> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const known = Object.fromEntries(
    Object.keys(taskPlaceReminderSchema.shape)
      .filter((key) => Object.prototype.hasOwnProperty.call(record, key))
      .map((key) => [key, record[key]]),
  );
  const parsed = taskPlaceReminderSchema.safeParse(known);
  return parsed.success ? parsed.data : null;
}

export type TaskPlaceReminder = z.output<typeof taskPlaceReminderSchema>;
export type TaskChecklistItem = z.output<typeof taskChecklistItemSchema>;
export type TaskImageManifest = z.output<typeof taskImageManifestSchema>;
export type TaskReadModel = z.output<typeof taskReadModelSchema>;

/**
 * 保存済みのreceiptのTask snapshotを読み直す。更新前の版が書いたsnapshotは、廃止したai_visibilityを
 * 持つことがあり、strictなschemaで読むと委任の再送が失敗するので、先に落とす。
 */
export function parseStoredTaskSnapshot(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const { ai_visibility: _retired, ...rest } = value as Record<string, unknown>;
    return taskReadModelSchema.safeParse(rest);
  }
  return taskReadModelSchema.safeParse(value);
}
export type TaskDraft = z.output<typeof taskDraftSchema>;
export type TaskPatch = z.output<typeof taskPatchSchema>;
