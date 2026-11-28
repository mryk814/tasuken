import * as z from "zod/v4";

import { taskWorkEntry } from "./taskWorkProposal.ts";

/**
 * Agent work の表示状態。**保存しない read model**。
 * `Task.work_state` とは別物で、この値を新しい enum として永続化しない。
 * 対応表は docs/agent-collaboration.md §6.3。
 */
export const agentWorkDisplayStateSchema = z.enum([
  "not_delegated",
  "start_waiting",
  "working",
  "decision_waiting",
  "answered_resume_waiting",
  "review_waiting",
  "accepted_continuing",
  "accepted_completed",
  "revision_requested",
  "past_attempt_report",
  "unknown_source",
]);

export type AgentWorkDisplayState = z.output<typeof agentWorkDisplayStateSchema>;

/**
 * 前の版で委任したTaskに残った報告（作業報告の案と work_receipt）の一件。
 * 要対応（質問・判断・成果確認）と確認待ちの導出は #755 束10b で外し、読むだけにした。
 */
export interface AgentWorkReportView {
  proposalId: string | null;
  receiptId: string | null;
  taskId: string;
  workAttemptId: string | null;
  isCurrentAttempt: boolean;
  displayState: AgentWorkDisplayState;
  action: string;
  summary: string;
  executorLabel: string;
  reportedAt: string | null;
  receivedAt: string | null;
  sequence: number | null;
  /** 人が採用済みか。pending のままかは proposalStatus で分かる。 */
  proposalStatus: string | null;
}

export interface AgentWorkReadModel {
  taskId: string;
  state: AgentWorkDisplayState;
  /** 現在参照している作業単位。未採番の旧Taskでは null。 */
  workAttemptId: string | null;
  /** 作業単位を識別できない旧データかどうか。true の間は遅着判定を行わない。 */
  legacyAttemptTracking: boolean;
  delegate: {
    intendedExecutor: string | null;
    executorIdentity: string | null;
    lastExecutorLabel: string | null;
  };
  currentReceiptId: string | null;
  reports: AgentWorkReportView[];
  /** この状態を導出した根拠。UIやテストが表示理由を説明できるようにする。 */
  evidence: string[];
}

type WorkRecord = { id: string; [key: string]: unknown };

const RECORDED_ACTIONS = new Set(["append_receipt", "report_done", "report_blocked"]);

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function attemptIdOf(record: Record<string, unknown> | null | undefined): string | null {
  const value = record?.work_attempt_id ?? record?.workAttemptId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sequenceOf(record: Record<string, unknown> | null | undefined): number | null {
  const value = record?.report_sequence ?? record?.reportSequence;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function timeOf(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

/**
 * 同じ作業単位の中での並び順。
 * 発信側の時計 (`reported_at`) だけで current を選ばないため、
 * `report_sequence` → 受信時刻 → 発信時刻 の順に強い根拠を使う。
 */
export function agentWorkOrderKey(report: AgentWorkReportView): [number, number, string] {
  const sequence = report.sequence;
  if (sequence !== null) return [0, sequence, report.proposalId || report.receiptId || ""];
  const received = report.receivedAt ? Date.parse(report.receivedAt) : Number.NaN;
  if (Number.isFinite(received)) return [1, received, report.proposalId || report.receiptId || ""];
  const reported = report.reportedAt ? Date.parse(report.reportedAt) : Number.NaN;
  return [2, Number.isFinite(reported) ? reported : 0, report.proposalId || report.receiptId || ""];
}

function compareReports(a: AgentWorkReportView, b: AgentWorkReportView): number {
  const [aRank, aValue, aId] = agentWorkOrderKey(a);
  const [bRank, bValue, bId] = agentWorkOrderKey(b);
  return aRank - bRank || aValue - bValue || aId.localeCompare(bId);
}

/**
 * Task一件のAI作業状態を、既存データだけから導出する。
 *
 * - 新しいEntityやenumを保存しない。
 * - `work_attempt_id` を持たない旧Taskでは、従来どおり全報告を current として扱う（遅着判定をしない）。
 * - `work_attempt_id` を持つTaskでは、IDなしの報告を current 状態を確定する証拠に使わない。
 */
export function deriveAgentWorkState(input: {
  task: WorkRecord | null;
  proposals?: WorkRecord[];
  receipts?: WorkRecord[];
  /** 取得元を読めなかった場合。最後の確定状態を保持する意味を呼び出し側へ伝える。 */
  sourceAvailable?: boolean;
}): AgentWorkReadModel | null {
  const task = input.task;
  if (!task || task.deleted_at) return null;
  const taskId = String(task.id);
  const currentAttemptId = attemptIdOf(task);
  const legacyAttemptTracking = currentAttemptId === null;

  if (input.sourceAvailable === false) {
    return {
      taskId,
      state: "unknown_source",
      workAttemptId: currentAttemptId,
      legacyAttemptTracking,
      delegate: {
        intendedExecutor: text(task.intended_executor) || null,
        executorIdentity: text(task.executor_identity) || null,
        lastExecutorLabel: null,
      },
      currentReceiptId: null,
      reports: [],
      evidence: ["source_unavailable"],
    };
  }

  const proposals = (input.proposals || []).filter((item) => !item.deleted_at);
  const receipts = (input.receipts || []).filter((item) => !item.deleted_at);
  const receiptById = new Map(receipts.map((item) => [String(item.id), item]));
  const reports: AgentWorkReportView[] = [];

  for (const proposal of proposals) {
    const entry = taskWorkEntry(proposal);
    if (!entry) continue;
    if (String(entry.task_id) !== taskId) continue;
    const action = text(entry.action);
    if (!RECORDED_ACTIONS.has(action)) continue;
    const receipt = receiptById.get(String(proposal.id));
    const attemptId = attemptIdOf(entry) ?? attemptIdOf(receipt);
    reports.push({
      proposalId: String(proposal.id),
      // 採った報告がReceiptになったのは前の版だけ（#755 束10b から採っても Receipt は作らない）。
      receiptId: receipt ? String(proposal.id) : null,
      taskId,
      workAttemptId: attemptId,
      isCurrentAttempt: legacyAttemptTracking || attemptId === currentAttemptId,
      displayState: "working",
      action,
      summary: text(entry.summary) || text(entry.blocker),
      executorLabel: text(entry.executor_label) || text(task.executor_identity) || "AI",
      reportedAt: timeOf(entry.reported_at) ?? timeOf(entry.started_at),
      receivedAt: timeOf(proposal.received_at) ?? timeOf(proposal.created_at),
      sequence: sequenceOf(entry),
      proposalStatus: proposal.status ? String(proposal.status) : null,
    });
  }

  for (const receipt of receipts) {
    if (String(receipt.task_id) !== taskId) continue;
    if (receipt.provenance && (receipt.provenance as Record<string, unknown>).proposal_id) continue;
    if (reports.some((report) => report.receiptId === String(receipt.id))) continue;
    const metadata = receipt.runtime_metadata as Record<string, unknown> | undefined;
    const kind = text(metadata?.report_kind);
    // 人の返答は型付きの receipt_kind で判別する。旧データは runtime_metadata で読む（#597）。
    const isHumanReply = text(receipt.receipt_kind) === "human_reply" || kind === "human_reply";
    const attemptId = attemptIdOf(receipt);
    reports.push({
      proposalId: null,
      receiptId: String(receipt.id),
      taskId,
      workAttemptId: attemptId,
      isCurrentAttempt: legacyAttemptTracking || attemptId === currentAttemptId,
      displayState: "working",
      action: isHumanReply
        ? "human_reply"
        : kind === "done"
          ? "report_done"
          : kind === "blocked"
            ? "report_blocked"
            : "append_receipt",
      summary: text(receipt.summary),
      executorLabel: text(receipt.executor_label) || text(task.executor_identity) || "AI",
      reportedAt: timeOf(receipt.reported_at),
      receivedAt: timeOf(receipt.created_at),
      sequence: sequenceOf(receipt),
      proposalStatus: "accepted",
    });
  }

  reports.sort(compareReports);

  const evidence: string[] = [];
  if (legacyAttemptTracking) evidence.push("legacy_attempt_tracking");
  else evidence.push(`work_attempt:${currentAttemptId}`);

  const answered = receipts.some((receipt) => {
    const metadata = receipt.runtime_metadata as Record<string, unknown> | undefined;
    return (
      String(receipt.task_id) === taskId &&
      (text(receipt.receipt_kind) === "human_reply" ||
        text(metadata?.report_kind) === "human_reply")
    );
  });
  const currentReports = reports.filter((report) => report.isCurrentAttempt);
  const latestReceipt = currentReports.filter((report) => report.receiptId !== null).at(-1) || null;
  const workState = text(task.work_state);
  const taskState = text(task.state);

  for (const report of reports) {
    if (report.isCurrentAttempt) continue;
    report.displayState = "past_attempt_report";
  }

  // 表示の状態は、保存済みの work_state（#755 束10b からは書かない）だけから読む。
  let state: AgentWorkDisplayState = "not_delegated";
  if (taskState === "done" && workState === "accepted") state = "accepted_completed";
  else if (workState === "accepted") state = "accepted_continuing";
  else if (workState === "in_progress") state = "working";
  else if (workState === "ready_for_agent") state = "start_waiting";
  else if (workState === "reported_done" || workState === "needs_human_review")
    state = "review_waiting";
  else if (workState === "blocked")
    state = answered ? "answered_resume_waiting" : "decision_waiting";
  else if (workState === "failed" || text(task.work_review_note)) state = "revision_requested";

  if (!legacyAttemptTracking && currentReports.length === 0) {
    evidence.push("no_report_in_current_attempt");
  }

  return {
    taskId,
    state,
    workAttemptId: currentAttemptId,
    legacyAttemptTracking,
    delegate: {
      intendedExecutor: text(task.intended_executor) || null,
      executorIdentity: text(task.executor_identity) || null,
      // 現在の作業単位に報告がまだ無い場合、委任先の識別子だけが分かる。
      lastExecutorLabel: latestReceipt?.executorLabel || text(task.executor_identity) || null,
    },
    currentReceiptId: latestReceipt?.receiptId || null,
    reports,
    evidence,
  };
}
