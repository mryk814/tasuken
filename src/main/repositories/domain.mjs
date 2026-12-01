import { hasAiMetadataContract, normalizeAiMetadata } from "../../shared/aiMetadata.mjs";
import {
  isRootRelativePathRef,
  normalizeRootRelativePathRef,
} from "../../shared/rootRelativePath.mjs";
import { inferArtifactLinkType } from "../../shared/artifactLinks.mjs";
import { normalizeActivityEvent, ACTIVITY_EVENT_KINDS } from "../../shared/activityEvent.mjs";
import {
  normalizeRepositoryContext,
  normalizeRepositoryLinkFields,
} from "../../shared/repositoryContext.mjs";
import { normalizeAgentSession, normalizeWorkingCopy } from "../../shared/agentSession.mjs";
import { normalizeExternalReferences } from "../../shared/externalReference.mjs";
import { normalizeReferenceAssertion } from "../../shared/relationAssertion.mjs";
import { normalizeThemeCharter, normalizeThemeState } from "../../shared/themeRef.mjs";
import {
  validateAudioArtifactMetadata,
  validateAudioCaptureEntry,
  validateVideoArtifactMetadata,
} from "../../shared/mediaArtifact.mjs";
import {
  assertEntityPayload,
  assertEntityType as assertRegistryEntityType,
  entityKeepsChangeHistory,
  entityTypes,
  requiredFieldsForEntityType,
} from "../../shared/entityRegistry.mjs";
import { normalizeTaskAssignment as normalizeTaskAssignmentInModule } from "../modules/task/public.ts";
import { normalizeAgentWorkRecord } from "../../shared/contracts/task/public.ts";

export const workspaceEntityTypes = entityTypes;

const isoDateFields = [
  "baseline_start",
  "baseline_end",
  "planned_start",
  "planned_end",
  "actual_start",
  "actual_end",
  "due_date",
  "date",
  "value_date",
  "today_date",
  "start_date",
  "end_date",
];

const urlFields = ["url", "source_url"];
const allowedUrlProtocols = new Set(["https:", "http:", "mailto:"]);
const knowledgeNodeTypes = new Set([
  "source",
  "evidence",
  "claim",
  "question",
  "decision",
  "insight",
]);
const knowledgeEdgeTypes = new Set([
  "supports",
  "contradicts",
  "explains",
  "causes",
  "example_of",
  "generalizes",
  "depends_on",
  "derived_from",
  "answers",
  "raises",
  "similar_to",
  "leads_to",
]);
const knowledgeDirectionalRelationTypes = new Set(["depends_on", "causes", "leads_to"]);
const confidenceValues = new Set(["low", "medium", "high"]);
const knowledgeStatusValues = new Set(["active", "resolved", "deprecated", "rejected"]);
const proposalSources = new Set(["mcp", "ai_import", "manual", "embedded_llm"]);
const proposalPayloadTypes = new Set([
  "items",
  "notes",
  "links",
  "knowledge_nodes",
  "sketches",
  "artifacts",
  "status_update",
  "task_work",
  "repository_contexts",
  "agent_sessions",
  // 読み物の投稿と、その投稿への返答（2026-09-21計画 第2・3段階）。要対応ではなくFeedが読む。
  "feed_posts",
  "feed_replies",
]);
const proposalStatuses = new Set([
  "pending",
  "accepted",
  "rejected",
  "partially_accepted",
  "quarantined",
]);
const projectStates = new Set(["idea", "active", "paused", "closed"]);
const captureEntryStates = new Set(["untriaged", "triaged", "archived"]);
const taskStates = new Set(["todo", "doing", "waiting", "review", "done", "cancelled"]);
const taskKinds = new Set(["task", "period", "milestone"]);
const taskRequesters = new Set(["self", "human", "ai_agent", "external", "unknown"]);
const taskIntendedExecutors = new Set(["self", "human", "ai_agent", "unassigned"]);
const taskExecutorKinds = new Set(["self", "human", "ai_agent", "external", "unknown"]);
/** Work Receiptの種別。省略時は従来のAI報告として読む（#597）。 */
const workReceiptKinds = new Set(["ai_report", "human_reply"]);
const taskWorkStates = new Set([
  "not_delegated",
  "ready_for_agent",
  "in_progress",
  "reported_done",
  "needs_human_review",
  "accepted",
  "blocked",
  "failed",
]);
const taskRepeatFrequencies = new Set(["daily", "weekly", "monthly"]);
const taskRepeatNextFromValues = new Set(["scheduled", "completed"]);
const waitingStates = new Set(["waiting", "received", "cancelled"]);
// Habitの最小実験（#454後半）。記録は手動だけで、Taskを自動生成しない。
const habitScheduleKinds = new Set(["daily", "weekly"]);
const habitStates = new Set(["active", "paused"]);
// 読者の状態。投稿そのものへの判断（採用・却下）とは別に持つ。
// `known` は「既に知っていた」という自己申告で、次の題材選びの材料にする（#604後半）。
const feedReactionKinds = new Set(["bookmark", "interesting", "hidden", "known"]);
/** 返信の書き手。人が書いた返信とAIの返答を同じスレッドへ並べる。 */
const feedReplyAuthorKinds = new Set(["self", "ai"]);
/** 手動貼付の由来。既存返信はそのまま読めるよう任意フィールドにする。 */
const feedReplyOrigins = new Set(["manual_paste"]);
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const planNodeTypes = new Set(["phase", "milestone", "deliverable"]);
const planNodeStates = new Set(["planned", "active", "done", "cancelled"]);
const scheduleOwnerTypes = new Set(["task", "waiting", "plan_node"]);
const scheduleDateKinds = new Set(["point", "deadline", "range", "unknown"]);
const scheduleConfidenceValues = new Set(["rough", "tentative", "fixed"]);
const scheduleGranularityValues = new Set(["day", "week", "month"]);
// 日付範囲の意味（#309）。start/endの値からは推定せず、明示された値だけを信じる。
// 未設定は「未分類の既存範囲」を意味し、#95の既存Today表示規則をそのまま使う。
const scheduleRangeSemantics = new Set(["once_within_window", "ongoing"]);
// Themeの種別（#282）。personal_default は常設の既定Themeで、削除・アーカイブ・改名できない。
// 表示名の文字列比較で特別扱いせず、この値と安定IDで識別する。
const themeSystemKinds = new Set(["personal_default"]);
/** 作業単位ID・質問IDは等値比較に使うため、形式を保存時に固定する。 */
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const entityRefTypes = new Set([
  "project",
  "capture_entry",
  "task",
  "waiting",
  "plan_node",
  "note",
  "feed_post",
  "resource",
  "knowledge_node",
  "sketch",
  "artifact",
]);
// 来歴を取らない種類（AI の作業など、entityRegistry の changeHistory: false）の来歴は保存させない。
const changeEventEntityTypes = new Set(
  entityTypes.filter((type) => type !== "change_event" && entityKeepsChangeHistory(type)),
);
const changeTypes = new Set([
  "created",
  "updated",
  "completed",
  "rescheduled",
  "triaged",
  "deleted",
]);
const changeSources = new Set(["manual", "import", "ai", "migration"]);
const repositoryContextRecordFields = new Set([
  "id",
  "created_at",
  "updated_at",
  "deleted_at",
  "device_id",
  "source",
  "version",
  "label",
  "provider",
  "canonical_url",
  "canonical_identity",
  "web_url",
  "local_path",
  "repository_slug",
  "owner",
  "name",
  "remote_aliases",
  "repository_root_hint",
  "default_branch",
  "subdirectory",
  "active",
  "metadata",
]);

// Artifactのsource_typeは意味ラベル。実体エンティティ種別への対応はこの1箇所で管理する
// （chat_refはresource、reportはnoteとして保存されている）。
export const artifactSourceEntityTypes = {
  chat_ref: "resource",
  feed_post: "feed_post",
  task: "task",
  note: "note",
  report: "note",
  theme: "theme",
  capture_entry: "capture_entry",
  ai_proposal: "ai_proposal",
};
const artifactSourceTypes = new Set(Object.keys(artifactSourceEntityTypes));
const artifactGeneratedByValues = new Set([
  "chatgpt",
  "claude",
  "copilot",
  "gemini",
  "openai",
  "manual",
]);
const artifactStorageModes = new Set(["managed", "linked"]);
const artifactLinkTypes = new Set([
  "url",
  "local_path",
  "shared_path",
  "onedrive",
  "sharepoint",
  "teams",
]);
const artifactLinkStatuses = new Set(["unknown", "ok", "broken", "inaccessible"]);
const mediaAvailabilities = new Set([
  "available",
  "missing",
  "changed",
  "unsafe_source",
  "unsupported_codec",
]);

function localDateIso(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateWorkItemList(value, field, maxItems = 100) {
  if (value == null) return;
  if (!Array.isArray(value) || value.length > maxItems)
    throw new Error(`${field}は${maxItems}件以内の配列にしてください。`);
  for (const item of value) {
    if (typeof item !== "string" || !item.trim())
      throw new Error(`${field}は空でない文字列の配列にしてください。`);
    if (item.length > 1000) throw new Error(`${field}の各項目は1000文字以内にしてください。`);
  }
}

function isIsoDate(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(new Date(`${value}T00:00:00`).getTime())
  );
}

function isAllowedExternalUrl(value) {
  try {
    return allowedUrlProtocols.has(new URL(value).protocol);
  } catch {
    return false;
  }
}

function validateTaskRepeatRule(rule) {
  if (rule == null || rule === "") return;
  if (!isPlainObject(rule)) throw new Error("task.repeat_ruleが不正です。");
  if (!taskRepeatFrequencies.has(rule.frequency))
    throw new Error("task.repeat_rule.frequencyが不正です。");
  const interval = Number(rule.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
    throw new Error("task.repeat_rule.intervalは1以上365以下で指定してください。");
  }
  if (!taskRepeatNextFromValues.has(rule.next_from))
    throw new Error("task.repeat_rule.next_fromが不正です。");
  if (rule.until != null && rule.until !== "" && !isIsoDate(rule.until)) {
    throw new Error("task.repeat_rule.untilはYYYY-MM-DD形式で指定してください。");
  }
  if (rule.weekdays != null) {
    if (!Array.isArray(rule.weekdays)) throw new Error("task.repeat_rule.weekdaysが不正です。");
    for (const weekday of rule.weekdays) {
      if (!Number.isInteger(Number(weekday)) || Number(weekday) < 0 || Number(weekday) > 6) {
        throw new Error("task.repeat_rule.weekdaysは0から6で指定してください。");
      }
    }
  }
  if (rule.month_day != null && rule.month_day !== "") {
    const monthDay = Number(rule.month_day);
    if (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31) {
      throw new Error("task.repeat_rule.month_dayは1から31で指定してください。");
    }
  }
}

/**
 * 場所のリマインダー（#727）。同期・取り込みの経路でもここを通るので、見るのは「nullか普通のobjectか」だけ。
 * 範囲・昇順・時間帯の組は、コマンド入力のzod（taskPlaceReminderSchema）が断る。ここで厳しくすると、
 * 先の版が範囲を広げたり欄を足したりしたとき、この版の端末が差分を取り込めず同期が止まる
 * （画面の無いNASは気づけない）。読み出し側は、読めない値をnullとして返す。
 */
function validateTaskPlaceReminder(value) {
  if (value == null) return;
  if (!isPlainObject(value)) throw new Error("task.place_reminderが不正です。");
}

function validateTaskChecklist(items) {
  if (items == null) return;
  if (!Array.isArray(items)) throw new Error("task.checklist_itemsが不正です。");
  if (items.length > 100) throw new Error("task.checklist_itemsは100件以内にしてください。");
  for (const item of items) {
    if (!isPlainObject(item)) throw new Error("task.checklist_itemsが不正です。");
    if (typeof item.id !== "string" || !item.id.trim())
      throw new Error("task.checklist_items.idを入力してください。");
    if (typeof item.title !== "string" || !item.title.trim())
      throw new Error("task.checklist_items.titleを入力してください。");
    if (item.title.length > 200)
      throw new Error("task.checklist_items.titleは200文字以内で入力してください。");
    if (typeof item.done !== "boolean") throw new Error("task.checklist_items.doneが不正です。");
    if (!Number.isFinite(Number(item.sort_order)))
      throw new Error("task.checklist_items.sort_orderが不正です。");
    if (
      item.completed_at != null &&
      item.completed_at !== "" &&
      Number.isNaN(new Date(item.completed_at).getTime())
    ) {
      throw new Error("task.checklist_items.completed_atが不正です。");
    }
  }
}

function validateSketchDocument(document) {
  if (!isPlainObject(document)) throw new Error("sketch.documentが不正です。");
  if (document.schema_version !== 1) throw new Error("sketch.document.schema_versionが不正です。");
  if (document.mode != null && !["page", "infinite"].includes(document.mode)) {
    throw new Error("sketch.document.modeが不正です。");
  }
  if (document.viewport != null) {
    if (
      !isPlainObject(document.viewport) ||
      !Number.isFinite(document.viewport.x) ||
      !Number.isFinite(document.viewport.y) ||
      !Number.isFinite(document.viewport.zoom) ||
      document.viewport.zoom < 0.1 ||
      document.viewport.zoom > 8
    ) {
      throw new Error("sketch.document.viewportが不正です。");
    }
  }
  if (!Array.isArray(document.pages) || !document.pages.length) {
    throw new Error("sketch.document.pagesを1件以上指定してください。");
  }
  if (document.pages.length > 200)
    throw new Error("sketch.document.pagesは200ページ以内にしてください。");
  for (const page of document.pages) {
    if (!isPlainObject(page) || typeof page.id !== "string" || !page.id.trim()) {
      throw new Error("sketch.document.pagesの形式が不正です。");
    }
    if (
      !Number.isInteger(page.width) ||
      !Number.isInteger(page.height) ||
      page.width <= 0 ||
      page.height <= 0 ||
      page.width > 100000 ||
      page.height > 100000
    ) {
      throw new Error("sketchのページ幅・高さが不正です。");
    }
    if (!Array.isArray(page.objects) || page.objects.length > 5000) {
      throw new Error("sketchの1ページは5000要素以内にしてください。");
    }
  }
}

export function hasPath(edges, fromId, toId) {
  const graph = new Map();
  for (const [sourceId, targetId] of edges) {
    if (!sourceId || !targetId) continue;
    const targets = graph.get(sourceId) || [];
    targets.push(targetId);
    graph.set(sourceId, targets);
  }
  const stack = [fromId];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    if (current === toId) return true;
    seen.add(current);
    stack.push(...(graph.get(current) || []));
  }
  return false;
}

export function assertItemParentAcyclic(
  items,
  entity,
  message = "親Itemに自分自身または子孫を指定すると循環します。別の親Itemを選んでください。",
) {
  if (!entity.parent_item_id) return;
  const entityId = String(entity.id);
  const byId = new Map(
    items.filter((item) => !item.deleted_at).map((item) => [String(item.id), item]),
  );
  byId.set(entityId, entity);

  const seen = new Set([entityId]);
  let currentId = String(entity.parent_item_id);
  while (currentId) {
    if (seen.has(currentId)) throw new Error(message);
    seen.add(currentId);
    currentId = String(byId.get(currentId)?.parent_item_id || "");
  }
}

export function assertEntityType(type) {
  return assertRegistryEntityType(type);
}

export function validateEntity(type, input) {
  assertEntityType(type);
  assertEntityPayload(type, input);
  if (!isPlainObject(input)) throw new Error(`${type}の保存内容が不正です。`);

  // Legacy rows remain readable/importable. Validation uses their canonical
  // projection without mutating the persisted input.
  if (type === "reference") input = normalizeReferenceAssertion(input);

  // AI共通metadata（#294）は正規化と同じ規則で検証する。規則の正本は aiMetadata.mjs 側。
  if (hasAiMetadataContract(type)) normalizeAiMetadata(type, input);

  for (const field of requiredFieldsForEntityType(type)) {
    if (typeof input[field] !== "string" || !input[field].trim()) {
      throw new Error(`${type}.${field}を入力してください。`);
    }
  }

  if (type === "repository_context") normalizeRepositoryContext(input);
  if (type === "working_copy") normalizeWorkingCopy(input);
  if (type === "agent_session") normalizeAgentSession(input);
  if (type === "agent_work_record") normalizeAgentWorkRecord(input);
  if (type === "theme" || type === "project" || type === "task")
    normalizeRepositoryLinkFields(type, input);

  for (const field of isoDateFields) {
    if (input[field] != null && input[field] !== "" && !isIsoDate(input[field])) {
      throw new Error(`${type}.${field}はYYYY-MM-DD形式で指定してください。`);
    }
  }

  for (const field of urlFields) {
    if (input[field] != null && input[field] !== "" && !isAllowedExternalUrl(input[field])) {
      throw new Error(
        `${type}.${field}はhttps、http、mailtoのURLを指定してください。fileや未知の形式は開けません。`,
      );
    }
  }

  if (type === "item") {
    const progress = Number(input.progress ?? 0);
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
      throw new Error("item.progressは0から100で指定してください。");
    }
    if (input.planned_start && input.planned_end && input.planned_end < input.planned_start) {
      throw new Error("item.planned_endはplanned_start以降にしてください。");
    }
    if (input.id && input.parent_item_id && String(input.id) === String(input.parent_item_id)) {
      throw new Error("Item自身を親Itemにはできません。");
    }
  }

  if (type === "knowledge_node") {
    if (!knowledgeNodeTypes.has(input.node_type))
      throw new Error("knowledge_node.node_typeが不正です。");
    if (
      input.confidence != null &&
      input.confidence !== "" &&
      !confidenceValues.has(input.confidence)
    ) {
      throw new Error("knowledge_node.confidenceが不正です。");
    }
    if (input.status != null && input.status !== "" && !knowledgeStatusValues.has(input.status)) {
      throw new Error("knowledge_node.statusが不正です。");
    }
    if (String(input.title || "").length > 200)
      throw new Error("knowledge_node.titleは200文字以内で入力してください。");
    if (String(input.body || "").length > 20000)
      throw new Error("knowledge_node.bodyは20000文字以内で入力してください。");
  }

  if (type === "ai_proposal") {
    if (!proposalSources.has(input.source)) throw new Error("ai_proposal.sourceが不正です。");
    if (!proposalPayloadTypes.has(input.payload_type))
      throw new Error("ai_proposal.payload_typeが不正です。");
    if (!proposalStatuses.has(input.status)) throw new Error("ai_proposal.statusが不正です。");
    if (input.payload == null) throw new Error("ai_proposal.payloadを入力してください。");
  }

  if (type === "project" && !projectStates.has(input.state))
    throw new Error("project.stateが不正です。");
  if (type === "capture_entry") {
    if (!captureEntryStates.has(input.state)) throw new Error("capture_entry.stateが不正です。");
    if (input.content_type === "audio" || input.kind === "voice_memo")
      validateAudioCaptureEntry(input);
    if (
      input.triaged_to_type != null &&
      input.triaged_to_type !== "" &&
      !entityRefTypes.has(input.triaged_to_type)
    ) {
      throw new Error("capture_entry.triaged_to_typeが不正です。");
    }
  }
  if (type === "task") {
    if (!taskStates.has(input.state)) throw new Error("task.stateが不正です。");
    if (input.task_kind != null && input.task_kind !== "" && !taskKinds.has(input.task_kind)) {
      throw new Error("task.task_kindが不正です。");
    }
    if (
      input.sort_order !== undefined &&
      input.sort_order !== null &&
      (!Number.isSafeInteger(input.sort_order) || input.sort_order < 0)
    ) {
      throw new Error("task.sort_orderは0以上の安全な整数で指定してください。");
    }
    if (
      input.board_order !== undefined &&
      (!Number.isSafeInteger(input.board_order) || input.board_order < 0)
    ) {
      throw new Error("task.board_orderは0以上の安全な整数で指定してください。");
    }
    if (
      input.priority != null &&
      input.priority !== "" &&
      !["normal", "high"].includes(input.priority)
    ) {
      throw new Error("task.priorityが不正です。");
    }
    validateTaskRepeatRule(input.repeat_rule);
    validateTaskPlaceReminder(input.place_reminder);
    validateTaskChecklist(input.checklist_items);
    if (input.requester != null && !taskRequesters.has(input.requester))
      throw new Error("task.requesterが不正です。");
    if (input.intended_executor != null && !taskIntendedExecutors.has(input.intended_executor))
      throw new Error("task.intended_executorが不正です。");
    if (
      input.executor_identity != null &&
      input.executor_identity !== "" &&
      (typeof input.executor_identity !== "string" || input.executor_identity.length > 200)
    )
      throw new Error("task.executor_identityは200文字以内で入力してください。");
    if (input.work_state != null && !taskWorkStates.has(input.work_state))
      throw new Error("task.work_stateが不正です。");
    if (
      input.intended_executor === "ai_agent" &&
      input.state === "done" &&
      input.work_state !== "accepted"
    ) {
      throw new Error("AI担当のdone Taskは、人間確認済みのwork_state=acceptedだけ保存できます。");
    }
    for (const field of ["work_started_at", "work_reported_at"]) {
      if (
        input[field] != null &&
        input[field] !== "" &&
        Number.isNaN(new Date(input[field]).getTime())
      )
        throw new Error(`task.${field}が不正です。`);
    }
    if (input.work_review_note != null && input.work_review_note.length > 2000)
      throw new Error("task.work_review_noteは2000文字以内で入力してください。");
    if (
      input.work_attempt_id != null &&
      input.work_attempt_id !== "" &&
      (typeof input.work_attempt_id !== "string" || !uuidPattern.test(input.work_attempt_id))
    )
      throw new Error("task.work_attempt_idが不正です。");
    for (const [field, limit] of [
      ["handoff_expected_result", 2000],
      ["handoff_instruction", 4000],
      ["handoff_context_ref", 2000],
    ]) {
      if (
        input[field] != null &&
        input[field] !== "" &&
        (typeof input[field] !== "string" || input[field].length > limit)
      )
        throw new Error(`task.${field}は${limit}文字以内で入力してください。`);
    }
    if (
      input.handoff_requested_at != null &&
      input.handoff_requested_at !== "" &&
      Number.isNaN(new Date(input.handoff_requested_at).getTime())
    )
      throw new Error("task.handoff_requested_atが不正です。");
  }
  if (type === "work_receipt") {
    if (typeof input.task_id !== "string" || !input.task_id.trim())
      throw new Error("work_receipt.task_idを入力してください。");
    if (!taskExecutorKinds.has(input.executor_kind))
      throw new Error("work_receipt.executor_kindが不正です。");
    if (
      typeof input.executor_label !== "string" ||
      !input.executor_label.trim() ||
      input.executor_label.length > 200
    )
      throw new Error("work_receipt.executor_labelは1〜200文字で入力してください。");
    if (
      typeof input.reported_at !== "string" ||
      Number.isNaN(new Date(input.reported_at).getTime())
    )
      throw new Error("work_receipt.reported_atが不正です。");
    if (
      input.started_at != null &&
      input.started_at !== "" &&
      Number.isNaN(new Date(input.started_at).getTime())
    )
      throw new Error("work_receipt.started_atが不正です。");
    if (typeof input.summary !== "string" || !input.summary.trim() || input.summary.length > 10000)
      throw new Error("work_receipt.summaryは1〜10000文字で入力してください。");
    validateWorkItemList(input.completed_items, "work_receipt.completed_items");
    if (
      input.completed_checklist_item_ids !== undefined &&
      (!Array.isArray(input.completed_checklist_item_ids) ||
        input.completed_checklist_item_ids.length > 100 ||
        input.completed_checklist_item_ids.some(
          (id) => typeof id !== "string" || !id.trim() || id.length > 200,
        ) ||
        new Set(input.completed_checklist_item_ids).size !==
          input.completed_checklist_item_ids.length)
    )
      throw new Error("work_receipt.completed_checklist_item_idsが不正です。");
    validateWorkItemList(input.changed_or_created_items, "work_receipt.changed_or_created_items");
    validateWorkItemList(input.verification, "work_receipt.verification");
    validateWorkItemList(input.remaining_work, "work_receipt.remaining_work");
    if (input.external_references != null) normalizeExternalReferences(input.external_references);
    for (const field of ["repository_context", "runtime_metadata"]) {
      if (input[field] != null && !isPlainObject(input[field]))
        throw new Error(`work_receipt.${field}が不正です。`);
    }
    if (
      input.source_session != null &&
      input.source_session !== "" &&
      (typeof input.source_session !== "string" || input.source_session.length > 200)
    )
      throw new Error("work_receipt.source_sessionは200文字以内で入力してください。");
    if (input.provenance != null && !isPlainObject(input.provenance))
      throw new Error("work_receipt.provenanceが不正です。");
    for (const field of ["work_attempt_id", "request_id"]) {
      if (
        input[field] != null &&
        input[field] !== "" &&
        (typeof input[field] !== "string" || !uuidPattern.test(input[field]))
      )
        throw new Error(`work_receipt.${field}が不正です。`);
    }
    if (
      input.report_sequence != null &&
      (!Number.isInteger(input.report_sequence) ||
        input.report_sequence < 0 ||
        input.report_sequence > 100000)
    )
      throw new Error("work_receipt.report_sequenceが不正です。");
    if (
      input.receipt_kind != null &&
      input.receipt_kind !== "" &&
      !workReceiptKinds.has(input.receipt_kind)
    )
      throw new Error("work_receipt.receipt_kindが不正です。");
    if (
      input.reply_choice_id != null &&
      input.reply_choice_id !== "" &&
      (typeof input.reply_choice_id !== "string" || input.reply_choice_id.length > 200)
    )
      throw new Error("work_receipt.reply_choice_idは200文字以内で入力してください。");
    if (
      input.reply_note != null &&
      input.reply_note !== "" &&
      (typeof input.reply_note !== "string" || input.reply_note.length > 2000)
    )
      throw new Error("work_receipt.reply_noteは2000文字以内で入力してください。");
  }
  if (type === "waiting" && !waitingStates.has(input.state))
    throw new Error("waiting.stateが不正です。");
  if (type === "plan_node") {
    if (!planNodeTypes.has(input.type)) throw new Error("plan_node.typeが不正です。");
    if (!planNodeStates.has(input.state)) throw new Error("plan_node.stateが不正です。");
  }
  // 既定Themeの識別子（#282）。未知の種別を保存させない。
  if (
    type === "theme" &&
    input.system_kind != null &&
    input.system_kind !== "" &&
    !themeSystemKinds.has(input.system_kind)
  ) {
    throw new Error("theme.system_kindが不正です。");
  }
  if (type === "schedule") {
    if (!scheduleOwnerTypes.has(input.owner_type))
      throw new Error("schedule.owner_typeが不正です。");
    if (!scheduleDateKinds.has(input.date_kind)) throw new Error("schedule.date_kindが不正です。");
    if (!scheduleConfidenceValues.has(input.confidence))
      throw new Error("schedule.confidenceが不正です。");
    if (!scheduleGranularityValues.has(input.granularity))
      throw new Error("schedule.granularityが不正です。");
    if (input.start_date && input.end_date && input.end_date < input.start_date) {
      throw new Error("schedule.end_dateはstart_date以降にしてください。");
    }
    if (
      input.range_semantics != null &&
      input.range_semantics !== "" &&
      !scheduleRangeSemantics.has(input.range_semantics)
    ) {
      throw new Error("schedule.range_semanticsが不正です。");
    }
    if (
      input.range_semantics &&
      !(input.start_date && input.end_date && input.end_date > input.start_date)
    ) {
      throw new Error("schedule.range_semanticsは開始日と終了日が異なる範囲にだけ設定できます。");
    }
    // 予定終了の時刻と知らせ（#785）。同期・取り込みの経路でも通るので、型だけを見る
    // （place_reminder と同じ。形と組はコマンド入力の zod が断り、読み出しは読めない値を null にする）。
    if (input.end_time != null && typeof input.end_time !== "string")
      throw new Error("schedule.end_timeが不正です。");
    if (input.notify_before_minutes != null && typeof input.notify_before_minutes !== "number")
      throw new Error("schedule.notify_before_minutesが不正です。");
  }
  if (type === "reference") {
    // normalizeReferenceAssertion owns the complete assertion validation.
    // Keep this branch explicit so Reference does not silently fall back to a
    // generic record contract.
    normalizeReferenceAssertion(input);
  }
  if (type === "task_dependency" && input.task_id === input.depends_on_task_id) {
    throw new Error("TaskDependencyで自分自身は参照できません。");
  }
  if (type === "plan_dependency" && input.plan_node_id === input.depends_on_plan_node_id) {
    throw new Error("PlanDependencyで自分自身は参照できません。");
  }
  if (type === "knowledge_edge" && input.source_node_id === input.target_node_id) {
    throw new Error("KnowledgeEdgeで自分自身は参照できません。");
  }
  if (type === "knowledge_edge" && !knowledgeEdgeTypes.has(input.relation_type)) {
    throw new Error("KnowledgeEdge.relation_typeが不正です。");
  }
  if (type === "change_event") {
    if (!changeEventEntityTypes.has(input.entity_type))
      throw new Error("change_event.entity_typeが不正です。");
    if (!changeTypes.has(input.change_type))
      throw new Error("change_event.change_typeが不正です。");
    if (!changeSources.has(input.source)) throw new Error("change_event.sourceが不正です。");
    if (input.event_kind != null || input.entity_ref != null || input.occurred_at != null) {
      const normalized = normalizeActivityEvent(input);
      if (!ACTIVITY_EVENT_KINDS.includes(normalized.event_kind))
        throw new Error("change_event.event_kindが不正です。");
      if (!normalized.entity_ref?.type || !normalized.entity_ref?.id)
        throw new Error("change_event.entity_refが不正です。");
      if (Number.isNaN(new Date(normalized.occurred_at).getTime()))
        throw new Error("change_event.occurred_atが不正です。");
    }
  }
  if (type === "sketch") {
    validateSketchDocument(input.document);
    if (input.project_id != null && typeof input.project_id !== "string") {
      throw new Error("sketch.project_idが不正です。");
    }
    if (input.origin_capture_id != null && typeof input.origin_capture_id !== "string") {
      throw new Error("sketch.origin_capture_idが不正です。");
    }
  }
  if (type === "habit") {
    // Habitの最小実験（#454後半）。手動記録だけを扱い、日付ごとのTaskを自動生成しない。
    if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200)
      throw new Error("habit.titleは1〜200文字で入力してください。");
    if (!habitScheduleKinds.has(input.schedule_kind))
      throw new Error("habit.schedule_kindが不正です。");
    if (!habitStates.has(input.state)) throw new Error("habit.stateが不正です。");
    if (input.schedule_kind === "weekly") {
      if (
        !Number.isInteger(input.weekly_target) ||
        input.weekly_target < 1 ||
        input.weekly_target > 7
      )
        throw new Error("habit.weekly_targetは1〜7で入力してください。");
    } else if (input.weekly_target != null && input.weekly_target !== "") {
      throw new Error("毎日のHabitにweekly_targetは指定できません。");
    }
    if (input.project_id != null && input.project_id !== "" && typeof input.project_id !== "string")
      throw new Error("habit.project_idが不正です。");
    for (const field of ["started_on", "last_performed_on"]) {
      if (
        input[field] != null &&
        input[field] !== "" &&
        (typeof input[field] !== "string" || !datePattern.test(input[field]))
      )
        throw new Error(`habit.${field}はYYYY-MM-DDで入力してください。`);
    }
    for (const field of ["paused_at", "resumed_at"]) {
      if (
        input[field] != null &&
        input[field] !== "" &&
        (typeof input[field] !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(input[field]))
      )
        throw new Error(`habit.${field}が不正です。`);
    }
    if (
      input.note != null &&
      input.note !== "" &&
      (typeof input.note !== "string" || input.note.length > 1000)
    )
      throw new Error("habit.noteは1000文字以内で入力してください。");
  }
  if (type === "habit_entry") {
    if (typeof input.habit_id !== "string" || !input.habit_id.trim())
      throw new Error("habit_entry.habit_idを入力してください。");
    if (typeof input.performed_on !== "string" || !datePattern.test(input.performed_on))
      throw new Error("habit_entry.performed_onはYYYY-MM-DDで入力してください。");
    if (!Number.isInteger(input.sequence) || input.sequence < 1 || input.sequence > 50)
      throw new Error("habit_entry.sequenceは1〜50で入力してください。");
    if (typeof input.recorded_at !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(input.recorded_at))
      throw new Error("habit_entry.recorded_atが不正です。");
    if (
      input.corrected_at != null &&
      input.corrected_at !== "" &&
      (typeof input.corrected_at !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(input.corrected_at))
    )
      throw new Error("habit_entry.corrected_atが不正です。");
    if (
      input.note != null &&
      input.note !== "" &&
      (typeof input.note !== "string" || input.note.length > 1000)
    )
      throw new Error("habit_entry.noteは1000文字以内で入力してください。");
    // スマホが「1回足す」で送った記録の commandId（送り直しで増やさないための鍵）。任意で、無い記録もある。
    if (
      input.source_command_id != null &&
      (typeof input.source_command_id !== "string" ||
        !input.source_command_id.trim() ||
        input.source_command_id.length > 200)
    )
      throw new Error("habit_entry.source_command_idは1〜200文字で入力してください。");
  }
  if (type === "feed_reaction") {
    // 読者の状態（ブックマーク・興味・非表示）。投稿の正本でも判断でもない（SNS型Feedの第2段階）。
    if (typeof input.post_id !== "string" || !input.post_id.trim() || input.post_id.length > 200)
      throw new Error("feed_reaction.post_idは1〜200文字で入力してください。");
    if (!feedReactionKinds.has(input.kind)) throw new Error("feed_reaction.kindが不正です。");
    if (typeof input.created_at !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(input.created_at))
      throw new Error("feed_reaction.created_atが不正です。");
  }
  if (type === "feed_reply") {
    // 投稿への返信（SNS型Feedの第3段階）。人とAIの会話は投稿のIDに紐づけて残す。
    // 外部AIクリップボード往復の手動貼付は任意メタデータで由来を表す。本文埋め込みでは判定しない。
    if (typeof input.post_id !== "string" || !input.post_id.trim() || input.post_id.length > 200)
      throw new Error("feed_reply.post_idは1〜200文字で入力してください。");
    if (typeof input.body !== "string" || !input.body.trim() || input.body.length > 4000)
      throw new Error("feed_reply.bodyは1〜4000文字で入力してください。");
    if (typeof input.created_at !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(input.created_at))
      throw new Error("feed_reply.created_atが不正です。");
    if (input.author_kind != null && !feedReplyAuthorKinds.has(input.author_kind))
      throw new Error("feed_reply.author_kindが不正です。");
    if (input.author_label != null && typeof input.author_label !== "string")
      throw new Error("feed_reply.author_labelが不正です。");
    if (
      input.reply_to != null &&
      (typeof input.reply_to !== "string" || !input.reply_to.trim() || input.reply_to.length > 200)
    )
      throw new Error("feed_reply.reply_toは1〜200文字で入力してください。");
    if (
      input.ai_requested_at != null &&
      (typeof input.ai_requested_at !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T/u.test(input.ai_requested_at))
    )
      throw new Error("feed_reply.ai_requested_atが不正です。");
    if (
      input.ai_answered_at != null &&
      (typeof input.ai_answered_at !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T/u.test(input.ai_answered_at))
    )
      throw new Error("feed_reply.ai_answered_atが不正です。");
    if (input.origin != null && !feedReplyOrigins.has(input.origin))
      throw new Error("feed_reply.originが不正です。");
    if (
      input.question != null &&
      (typeof input.question !== "string" || !input.question.trim() || input.question.length > 2000)
    )
      throw new Error("feed_reply.questionは1〜2000文字で入力してください。");
    if (
      input.external_source != null &&
      (typeof input.external_source !== "string" ||
        !input.external_source.trim() ||
        input.external_source.length > 100)
    )
      throw new Error("feed_reply.external_sourceは1〜100文字で入力してください。");
    if (input.external_source != null && input.origin !== "manual_paste")
      throw new Error("feed_reply.external_sourceは手動貼付だけに付けられます。");
    if (
      input.external_url != null &&
      (typeof input.external_url !== "string" ||
        !input.external_url.trim() ||
        input.external_url.length > 2000 ||
        !/^(https:|http:|mailto:)/u.test(input.external_url.trim()))
    )
      throw new Error("feed_reply.external_urlはhttps / http / mailtoで入力してください。");
    if (input.external_url != null && input.origin !== "manual_paste")
      throw new Error("feed_reply.external_urlは手動貼付だけに付けられます。");
    if (
      input.comment != null &&
      (typeof input.comment !== "string" || !input.comment.trim() || input.comment.length > 1000)
    )
      throw new Error("feed_reply.commentは1〜1000文字で入力してください。");
    if (input.comment != null && input.origin !== "manual_paste")
      throw new Error("feed_reply.commentは手動貼付だけに付けられます。");
    if (input.question != null && input.origin !== "manual_paste")
      throw new Error("feed_reply.questionは手動貼付だけに付けられます。");
  }
  if (type === "maintenance") {
    // 手入れの目安（#454後半）。目安は推奨間隔からの提案で、Taskの締切ではない。
    if (typeof input.target !== "string" || !input.target.trim() || input.target.length > 200)
      throw new Error("maintenance.targetは1〜200文字で入力してください。");
    if (typeof input.action !== "string" || !input.action.trim() || input.action.length > 200)
      throw new Error("maintenance.actionは1〜200文字で入力してください。");
    if (
      input.interval_days != null &&
      input.interval_days !== "" &&
      (!Number.isInteger(Number(input.interval_days)) ||
        Number(input.interval_days) < 1 ||
        Number(input.interval_days) > 3650)
    )
      throw new Error("maintenance.interval_daysは1〜3650で入力してください。");
    for (const field of ["last_performed_on", "next_due_on", "started_on"]) {
      if (
        input[field] != null &&
        input[field] !== "" &&
        (typeof input[field] !== "string" || !datePattern.test(input[field]))
      )
        throw new Error(`maintenance.${field}はYYYY-MM-DDで入力してください。`);
    }
    if (
      input.note != null &&
      input.note !== "" &&
      (typeof input.note !== "string" || input.note.length > 1000)
    )
      throw new Error("maintenance.noteは1000文字以内で入力してください。");
    if (input.project_id != null && input.project_id !== "" && typeof input.project_id !== "string")
      throw new Error("maintenance.project_idが不正です。");
  }
  if (type === "maintenance_entry") {
    if (typeof input.maintenance_id !== "string" || !input.maintenance_id.trim())
      throw new Error("maintenance_entry.maintenance_idを入力してください。");
    if (typeof input.performed_on !== "string" || !datePattern.test(input.performed_on))
      throw new Error("maintenance_entry.performed_onはYYYY-MM-DDで入力してください。");
    if (typeof input.recorded_at !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(input.recorded_at))
      throw new Error("maintenance_entry.recorded_atが不正です。");
    for (const field of ["next_due_on", "previous_due_on", "previous_performed_on"]) {
      if (
        input[field] != null &&
        input[field] !== "" &&
        (typeof input[field] !== "string" || !datePattern.test(input[field]))
      )
        throw new Error(`maintenance_entry.${field}はYYYY-MM-DDで入力してください。`);
    }
    if (
      input.note != null &&
      input.note !== "" &&
      (typeof input.note !== "string" || input.note.length > 1000)
    )
      throw new Error("maintenance_entry.noteは1000文字以内で入力してください。");
  }
  if (type === "artifact") {
    if (!artifactSourceTypes.has(input.source_type))
      throw new Error("artifact.source_typeが不正です。");
    if (
      input.generated_by != null &&
      input.generated_by !== "" &&
      !artifactGeneratedByValues.has(input.generated_by)
    ) {
      throw new Error("artifact.generated_byが不正です。");
    }
    if (
      input.file_size != null &&
      (!Number.isFinite(Number(input.file_size)) || Number(input.file_size) < 0)
    ) {
      throw new Error("artifact.file_sizeが不正です。");
    }
    const storageMode = input.storage_mode === "linked" ? "linked" : "managed";
    if (
      input.storage_mode != null &&
      input.storage_mode !== "" &&
      !artifactStorageModes.has(input.storage_mode)
    ) {
      throw new Error("artifact.storage_modeが不正です。");
    }
    if (storageMode === "managed") {
      // stored_path は絶対パスの文字列か、ルート相対の参照 { storage_root_id, relative_path }
      // （#814）。参照の形が崩れているものは、絶対パスとして扱わずに止める。
      if (
        typeof input.stored_path === "string"
          ? !input.stored_path.trim()
          : !isRootRelativePathRef(input.stored_path)
      ) {
        throw new Error("artifact.stored_pathを入力してください。");
      }
    } else {
      if (typeof input.target !== "string" || !input.target.trim()) {
        throw new Error("artifact.targetを入力してください。");
      }
      if (!artifactLinkTypes.has(input.link_type)) {
        throw new Error("artifact.link_typeが不正です。");
      }
    }
    if (
      input.link_status != null &&
      input.link_status !== "" &&
      !artifactLinkStatuses.has(input.link_status)
    ) {
      throw new Error("artifact.link_statusが不正です。");
    }
    if (input.origin_note_id != null && typeof input.origin_note_id !== "string") {
      throw new Error("artifact.origin_note_idが不正です。");
    }
    if (
      input.export_format != null &&
      input.export_format !== "" &&
      !["markdown", "pdf"].includes(input.export_format)
    ) {
      throw new Error("artifact.export_formatが不正です。");
    }
    if (input.media_kind === "audio") validateAudioArtifactMetadata(input);
    if (input.media_kind === "video") validateVideoArtifactMetadata(input);
    if (input.media_availability != null && !mediaAvailabilities.has(input.media_availability)) {
      throw new Error("artifact.media_availabilityが不正です。");
    }
  }

  return input;
}

/**
 * 担当（intended_executor）の規則はこの関数へ集約する。Repositoryが最終write時にも同じ関数を適用する。
 * 担当と作業の状態は #755 束10b から書かないので、担当を変える保存は拒否する（値は残す）。
 * @template {Record<string, unknown>} T
 * @param {T} input
 * @param {T | null | undefined} [previous]
 * @returns {T}
 */
export function normalizeTaskAssignment(input, previous = null) {
  return normalizeTaskAssignmentInModule(input, previous);
}

const RETIRED_AI_VISIBILITY_KEYS = ["ai_visibility", "default_ai_visibility"];

/**
 * AI公開範囲は廃止した概念（2026-11-12）。更新前の端末（NAS replica・別PCのDesktop・Android）が
 * 同期やコマンドで送ってくるキーは、拒否せず、保存せずに捨てる。拒否すると同期が止まる。
 * 保存済みの行に残る値は移行せず、どこからも読まれない。
 */
export function withoutRetiredAiVisibility(record) {
  const result = { ...record };
  for (const key of RETIRED_AI_VISIBILITY_KEYS) delete result[key];
  return result;
}

export function normalizeEntity(type, input) {
  const normalized = withoutRetiredAiVisibility(input);
  if (type === "reference")
    Object.assign(normalized, normalizeReferenceAssertion(normalized, { writeBoundary: true }));
  if (type === "change_event") Object.assign(normalized, normalizeActivityEvent(normalized));
  // AI共通metadata（#294）。本文フィールドには触れず、概要・鮮度・根拠だけを揃える。
  if (hasAiMetadataContract(type)) Object.assign(normalized, normalizeAiMetadata(type, normalized));
  if (type === "repository_context") {
    const safeContext = normalizeRepositoryContext(normalized);
    for (const key of Object.keys(normalized)) {
      if (!repositoryContextRecordFields.has(key)) delete normalized[key];
    }
    Object.assign(normalized, safeContext);
  }
  if (type === "working_copy" || type === "agent_session") {
    const safeRecord =
      type === "working_copy"
        ? normalizeWorkingCopy(normalized)
        : normalizeAgentSession(normalized);
    for (const key of Object.keys(normalized)) {
      if (!(key in safeRecord)) delete normalized[key];
    }
    Object.assign(normalized, safeRecord);
  }
  if (type === "agent_work_record") {
    // 決まった欄だけを残す（知らない欄を保存しない）。
    const record = normalizeAgentWorkRecord(normalized);
    for (const key of Object.keys(normalized)) if (!(key in record)) delete normalized[key];
    Object.assign(normalized, record);
  }
  if (type === "work_receipt" && normalized.external_references != null) {
    normalized.external_references = normalizeExternalReferences(normalized.external_references);
  }
  if (type === "theme" || type === "project" || type === "task") {
    Object.assign(normalized, normalizeRepositoryLinkFields(type, normalized));
  }
  if (type === "theme" || type === "project") {
    normalized.theme_charter = normalizeThemeCharter(normalized.theme_charter);
    normalized.theme_state = normalizeThemeState(normalized.theme_state);
  }
  for (const field of requiredFieldsForEntityType(type)) {
    // Capture本文は付箋のEnter・pasteを含む原文が正本。validationでは空白だけを
    // 拒否するが、保存時に先頭末尾の改行を削らない（#376）。
    if (typeof normalized[field] === "string" && !(type === "capture_entry" && field === "text")) {
      normalized[field] = normalized[field].trim();
    }
  }
  if (type === "item") {
    normalized.schedule_status =
      normalized.planned_start || normalized.planned_end ? "scheduled" : "unscheduled";
    normalized.progress = Math.max(0, Math.min(100, Number(normalized.progress ?? 0)));
    if (normalized.status === "done") {
      normalized.progress = 100;
      normalized.completed_at ||= new Date().toISOString();
      normalized.actual_end ||= localDateIso();
    } else if (normalized.completed_at) {
      normalized.completed_at = null;
    }
  }
  if (type === "knowledge_node") {
    normalized.status ||= "active";
    normalized.confidence ||= "medium";
  }
  if (type === "ai_proposal") normalized.status ||= "pending";
  if (type === "task") {
    if (normalized.repeat_rule) {
      normalized.repeat_rule = {
        ...normalized.repeat_rule,
        interval: Number(normalized.repeat_rule.interval || 1),
        weekdays: Array.isArray(normalized.repeat_rule.weekdays)
          ? [...new Set(normalized.repeat_rule.weekdays.map((weekday) => Number(weekday)))].sort(
              (a, b) => a - b,
            )
          : undefined,
        month_day:
          normalized.repeat_rule.month_day == null || normalized.repeat_rule.month_day === ""
            ? null
            : Number(normalized.repeat_rule.month_day),
        until: normalized.repeat_rule.until || null,
      };
    }
    if (Array.isArray(normalized.checklist_items)) {
      normalized.checklist_items = normalized.checklist_items
        .map((item, index) => ({
          ...item,
          title: typeof item.title === "string" ? item.title.trim() : item.title,
          sort_order: Number(item.sort_order ?? index),
        }))
        .filter((item) => item.title);
    }
  }
  if (type === "schedule") {
    // 範囲でなくなったscheduleに範囲の意味を残さない（#309）。
    // 例: 8/10〜8/15 の「期間内に一度」を 8/12 単日へ直したら point に戻す。
    const isRange = Boolean(
      normalized.start_date && normalized.end_date && normalized.end_date > normalized.start_date,
    );
    // 未分類は「キーがない」ではなく null として明示的に持つ。
    if (!isRange || !normalized.range_semantics) normalized.range_semantics = null;
  }
  if (type === "artifact") {
    // 既存データ互換: storage_mode 未設定は managed。物理パスは移動しない。
    normalized.storage_mode = normalized.storage_mode === "linked" ? "linked" : "managed";
    if (typeof normalized.stored_path === "string")
      normalized.stored_path = normalized.stored_path.trim();
    else if (isRootRelativePathRef(normalized.stored_path))
      normalized.stored_path = normalizeRootRelativePathRef(normalized.stored_path);
    else if (normalized.storage_mode === "linked") normalized.stored_path = "";
    if (typeof normalized.target === "string") normalized.target = normalized.target.trim();
    if (typeof normalized.filename === "string") normalized.filename = normalized.filename.trim();
    if (normalized.storage_mode === "linked" && !normalized.link_type && normalized.target) {
      normalized.link_type = inferArtifactLinkType(normalized.target);
    }
  }
  validateEntity(type, normalized);
  return normalized;
}

export function isKnowledgeDirectionalRelationType(value) {
  return knowledgeDirectionalRelationTypes.has(value);
}
