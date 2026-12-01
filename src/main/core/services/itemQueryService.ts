import {
  listOpenItemsRequestSchema,
  listOpenItemsResponseSchema,
  searchItemsRequestSchema,
  searchItemsResponseSchema,
  type ListOpenItemsRequest,
  type ListOpenItemsResponse,
  type SearchItemsRequest,
  type SearchItemsResponse,
} from "../../../shared/contracts/task/public.ts";
import { createHash } from "node:crypto";
import { scheduleEnd } from "../../../shared/scheduleSemantics.mjs";

/** planNodeRetirement.ts と同じ規則で plan_node から移行した Task ID を求める（層を跨がないためここに閉じる）。 */
function planNodeTaskId(planNodeId: string): string {
  const hash = createHash("sha256")
    .update(["tasken-retired-plan-node-task", planNodeId].join("\0"))
    .digest("hex");
  const value = `${hash.slice(0, 12)}5${hash.slice(13, 16)}8${hash.slice(17, 32)}`;
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}
import type {
  ItemQueryReadPort,
  ItemQueryRecord,
  ItemQuerySnapshot,
} from "../ports/itemQueryReadPort.ts";
import { ItemQueryAiProjectionPolicy } from "../policies/itemQueryAiProjectionPolicy.ts";
import {
  createTextSearch,
  orderByTextMatch,
  type TextSearch,
} from "../../../shared/searchdict/searchSpellings.ts";

const DEFAULT_LIMIT = 20;
const OPEN_ITEM_STATUSES = new Set(["todo", "doing", "waiting", "review", "inbox"]);
const AI_METADATA_KEYS = [
  "ai_summary",
  "ai_summary_authority",
  "ai_freshness",
  "ai_authority",
  "ai_last_verified_at",
  "ai_superseded_by",
  "ai_source_refs",
];

function text(value: unknown) {
  return value == null ? "" : String(value);
}

function pickAiMetadata(entity: ItemQueryRecord) {
  return Object.fromEntries(
    AI_METADATA_KEYS.filter((key) => entity[key] !== undefined).map((key) => [key, entity[key]]),
  );
}

function locator(entityType: "item" | "task" | "waiting" | "plan_node", entityId: string) {
  if (entityType === "task") {
    return {
      entity_type: entityType,
      entity_id: entityId,
      tool: "tasken.get_task_context",
      arguments: { task_id: entityId },
    };
  }
  return { entity_type: entityType, entity_id: entityId };
}

/**
 * 移行済みEntityの共通欄。`id`は他のtoolへ渡せる正本IDにし、旧Item IDは別欄へ残す。
 * 旧Item IDを`id`に置くと、AIがそれを`get_task_context`へ渡して見つからなくなる。
 */
function migratedIdentity(record: ItemQueryRecord) {
  return {
    id: text(record.id),
    ...(record.legacy_item_id ? { legacy_item_id: text(record.legacy_item_id) } : {}),
    lifecycle: record.deleted_at ? "archived" : "active",
  };
}

function projectItems(snapshot: ItemQuerySnapshot): ItemQueryRecord[] {
  const scheduleMap = new Map(
    snapshot.schedules.map((schedule) => [`${schedule.owner_type}:${schedule.owner_id}`, schedule]),
  );
  const migratedLegacyIds = new Set<string>();
  const projected: ItemQueryRecord[] = [];
  const taskIdSet = new Set(snapshot.tasks.map((task) => String(task.id)));

  for (const task of snapshot.tasks) {
    if (task.legacy_item_id) migratedLegacyIds.add(String(task.legacy_item_id));
    const schedule = scheduleMap.get(`task:${task.id}`);
    projected.push({
      ...migratedIdentity(task),
      title: task.title,
      kind: task.task_kind === "milestone" || task.task_kind === "period" ? task.task_kind : "task",
      status: task.state || "todo",
      priority: task.priority || "normal",
      theme_id: task.project_id || null,
      description: task.description || "",
      planned_start: schedule?.start_date || null,
      planned_end: schedule?.end_date || null,
      // 予定終了の日の時刻（#785。HH:mm、無ければ null）。
      planned_end_time: scheduleEnd(schedule)?.time ?? null,
      reminder_at: task.reminder_at ?? null,
      due_date: null,
      source_record_id: task.source_record_id,
      created_at: task.created_at,
      updated_at: task.updated_at,
      deleted_at: task.deleted_at,
      source: task.source,
      locator: locator("task", task.id),
      ...pickAiMetadata(task),
    });
  }
  // 待ち（waiting）は出さない（#755 束7）。待ちは Task に写してあり、写した Task が出る。元の待ちは
  // 読むだけで残り、状態が変わらないので、出すといつまでも開いた物として Task と二重に見える。
  // 工程表の plan_node も、Task へ移行済み（#883）のものは二重に出さない。
  for (const node of snapshot.planNodes) {
    if (taskIdSet.has(planNodeTaskId(String(node.id)))) continue;
    if (node.legacy_item_id) migratedLegacyIds.add(String(node.legacy_item_id));
    const schedule = scheduleMap.get(`plan_node:${node.id}`);
    projected.push({
      ...migratedIdentity(node),
      title: node.title,
      kind: node.type === "milestone" ? "milestone" : "period",
      status: node.state === "done" ? "done" : node.state === "cancelled" ? "cancelled" : "todo",
      priority: "normal",
      theme_id: node.project_id || null,
      description: node.description || "",
      planned_start: schedule?.start_date || null,
      planned_end: schedule?.end_date || null,
      due_date: null,
      source_record_id: node.source_record_id,
      created_at: node.created_at,
      updated_at: node.updated_at,
      deleted_at: node.deleted_at,
      source: node.source,
      locator: locator("plan_node", node.id),
      ...pickAiMetadata(node),
    });
  }

  const legacy: ItemQueryRecord[] = snapshot.items
    .filter((item) => !migratedLegacyIds.has(item.id))
    .map((item) => ({
      ...item,
      lifecycle: item.deleted_at ? "archived" : "active",
      locator: locator("item", item.id),
    }));
  return [...legacy, ...projected].sort((left, right) =>
    text(right.updated_at).localeCompare(text(left.updated_at)),
  );
}

function itemDate(item: ItemQueryRecord) {
  return text(item.planned_end || item.planned_start || item.due_date);
}

const SEARCH_FIELDS = ["title", "description", "next_action", "waiting_for"];

/**
 * 問いで絞り込む。共通の辞書でほかの書き方（引越し → 引っ越し）にも当て、書いたままの問いで
 * 当たった物を先に、ほかの書き方でだけ当たった物を後にする（それぞれの中は元の順のまま）。
 */
function filterByQuery(items: ItemQueryRecord[], search: TextSearch | null) {
  if (!search) return items;
  return orderByTextMatch(items, (item) => search.match(SEARCH_FIELDS.map((field) => item[field])));
}

const SEARCH_NEXT_TOOLS = [
  { tool: "tasken.get_task_context", description: "Taskのlocatorからbounded contextを取得する。" },
  { tool: "tasken.list_open_items", description: "検索語を外してopen workを期限順に確認する。" },
];

const OPEN_NEXT_TOOLS = [
  { tool: "tasken.get_task_context", description: "Taskのlocatorからbounded contextを取得する。" },
  { tool: "tasken.search_items", description: "title・description・次の行動で候補を絞り込む。" },
];

export class ItemQueryService {
  constructor(
    private readonly readPort: ItemQueryReadPort,
    private readonly projection = new ItemQueryAiProjectionPolicy(),
  ) {}

  searchItems(input: SearchItemsRequest): SearchItemsResponse {
    const request = searchItemsRequestSchema.parse(input);
    const snapshot = this.readPort.readItemQuerySnapshot(Boolean(request.include_archived));
    const candidates = filterByQuery(
      projectItems(snapshot),
      createTextSearch(request.query),
    ).filter((item) => !request.theme_id || item.theme_id === request.theme_id);
    const filtered = this.projection.project(candidates);
    const limit = request.limit ?? DEFAULT_LIMIT;
    const items = filtered.records.slice(0, limit);
    return searchItemsResponseSchema.parse({
      items,
      limit,
      read_only: true,
      next_tools: SEARCH_NEXT_TOOLS,
      result_meta: {
        contract_version: 1,
        returned_count: items.length,
        matched_visible_count: filtered.records.length,
        truncated: filtered.records.length > items.length,
      },
    });
  }

  listOpenItems(input: ListOpenItemsRequest): ListOpenItemsResponse {
    const request = listOpenItemsRequestSchema.parse(input);
    const snapshot = this.readPort.readItemQuerySnapshot(Boolean(request.include_archived));
    const candidates = projectItems(snapshot)
      .filter((item) => OPEN_ITEM_STATUSES.has(text(item.status || "todo")) && !item.deleted_at)
      .filter((item) => !request.theme_id || item.theme_id === request.theme_id)
      .sort((left, right) =>
        (itemDate(left) || "9999-12-31").localeCompare(itemDate(right) || "9999-12-31"),
      );
    const filtered = this.projection.project(candidates);
    const limit = request.limit ?? DEFAULT_LIMIT;
    const items = filtered.records.slice(0, limit);
    return listOpenItemsResponseSchema.parse({
      items,
      limit,
      read_only: true,
      next_tools: OPEN_NEXT_TOOLS,
      result_meta: {
        contract_version: 1,
        returned_count: items.length,
        matched_visible_count: filtered.records.length,
        truncated: filtered.records.length > items.length,
      },
    });
  }
}
