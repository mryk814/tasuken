// 前の版の report_work（task_id 付き）が残した、採用待ちの作業報告の案（payload_type = task_work）。
// 束10b（#755）で案を作る道は無くなったので、試験は保存済みの形を DB に直に置く。形は前の版の
// ProposeTaskWorkService が保存していた物と同じ。
import { createHash } from "node:crypto";

function stableId(value) {
  const hash = createHash("sha256").update(value).digest("hex");
  const hex = `${hash.slice(0, 12)}5${hash.slice(13, 16)}8${hash.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * @param {{ save(type: string, entity: Record<string, unknown>): Record<string, unknown> }} db
 * @param {{
 *   taskId: string,
 *   expectedVersion?: number,
 *   action?: "append_receipt" | "report_done" | "report_blocked",
 *   summary?: string,
 *   key?: string,
 *   caller?: string,
 *   sourceApp?: string,
 *   receivedAt?: string,
 *   entry?: Record<string, unknown>,
 * }} options
 */
export function seedLegacyTaskWorkProposal(db, options) {
  const action = options.action || "report_done";
  const sourceApp = options.sourceApp || "claude-code";
  const caller = options.caller || "Claude Code";
  const key = options.key || `legacy-${action}-${options.taskId}`;
  const summary = options.summary || "誤字を3か所直した";
  const entry = {
    action,
    task_id: options.taskId,
    expected_version: options.expectedVersion ?? 1,
    caller,
    source_session: null,
    repository_context: null,
    executor_kind: "ai_agent",
    executor_label: caller,
    summary,
    completed_items: [],
    changed_or_created_items: [],
    verification: action === "report_blocked" ? [] : ["見直した"],
    remaining_work: [],
    external_references: [],
    reported_at: null,
    runtime_metadata: action === "report_blocked" ? { report_kind: "blocked" } : null,
    ...options.entry,
  };
  return db.save("ai_proposal", {
    id: stableId(`${sourceApp}\0task_work\0${key}`),
    source: "mcp",
    source_app: sourceApp,
    payload_type: "task_work",
    payload: { task_work: [entry] },
    request: {
      tool: "tasken.report_task_done",
      expected_version: entry.expected_version,
      idempotency_key: key,
      caller,
      actor: { kind: "ai_agent" },
      source: "mcp",
      source_session: null,
    },
    status: "pending",
    received_at: options.receivedAt || new Date().toISOString(),
  });
}
