import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAttentionQueue,
  countAttention,
  isPassiveAgentSessionProposal,
} from "../src/shared/contracts/task/public.ts";
import {
  REQUEST_MEASUREMENT,
  TASK_ID,
  WORK_ATTEMPT_A,
  makeProposal,
  makeReceipt,
  makeTask,
} from "./fixtures/agentWorkScenarios.mjs";

/** Taskに紐づかないProposal（Note / Artifact等）。 */
function contentProposal(id, payloadType, overrides = {}) {
  return {
    id,
    status: "pending",
    source: "mcp",
    source_app: "codex",
    payload_type: payloadType,
    payload: { [payloadType]: [{}] },
    request: {},
    received_at: "2026-09-20T10:00:00.000Z",
    created_at: "2026-09-20T10:00:00.000Z",
    version: 1,
    ...overrides,
  };
}

function questionProposal(id, overrides = {}) {
  return makeProposal(
    id,
    {
      action: "report_blocked",
      work_attempt_id: WORK_ATTEMPT_A,
      request_id: REQUEST_MEASUREMENT,
      executor_label: "Codex",
      blocker: "測定温度が決まっていません。",
      needed_input: ["25℃と40℃のどちらで進めますか。"],
      reported_at: "2026-09-20T09:00:00.000Z",
    },
    overrides,
  );
}

test("解決したsourceはqueueから自然に消える", () => {
  const task = makeTask({ work_state: "accepted", work_attempt_id: WORK_ATTEMPT_A });
  const accepted = makeProposal(
    "done-1",
    {
      action: "report_done",
      work_attempt_id: WORK_ATTEMPT_A,
      summary: "比較表を作成しました",
      reported_at: "2026-09-20T09:20:00.000Z",
    },
    { status: "accepted" },
  );
  const rejected = contentProposal("note-1", "notes", { status: "rejected" });
  assert.equal(
    countAttention(buildAttentionQueue({ tasks: [task], proposals: [accepted, rejected] })),
    0,
  );
});

test("削除されたsourceは成功扱いせずqueueから消える", () => {
  const task = makeTask({ work_state: "blocked", work_attempt_id: WORK_ATTEMPT_A });
  const question = questionProposal("question-1", { deleted_at: "2026-09-21T00:00:00.000Z" });
  const note = contentProposal("note-1", "notes", { deleted_at: "2026-09-21T00:00:00.000Z" });
  const queue = buildAttentionQueue({ tasks: [task], proposals: [question, note] });
  assert.equal(countAttention(queue), 0);
});

test("接続hookのAgent Session観測は要対応に数えない", () => {
  const passive = contentProposal("session-1", "agent_sessions", {
    source_app: "tasken-session-hook:codex",
  });
  assert.equal(isPassiveAgentSessionProposal(passive), true);
  assert.equal(countAttention(buildAttentionQueue({ proposals: [passive] })), 0);
  // 同じagent_sessionsでも手動の提案は判断待ちとして残す。
  const manual = contentProposal("session-2", "agent_sessions", { source_app: "codex" });
  assert.equal(isPassiveAgentSessionProposal(manual), false);
  assert.equal(countAttention(buildAttentionQueue({ proposals: [manual] })), 1);
});

test("委任もProposalも無いTaskは要対応を生まない", () => {
  const task = makeTask({ work_state: "not_delegated", intended_executor: "unassigned" });
  assert.equal(countAttention(buildAttentionQueue({ tasks: [task] })), 0);
});

// #755 束10b: 要対応の列（質問・判断・成果確認・確認待ち）は外した。列に並ぶのは採否を待つ案だけで、
// 前の版の作業報告の案も、ほかの案と同じ1件として並ぶ。回答待ちの質問は数えない。
test("採否を待つ案だけを受信の古い順に並べ、前の版の作業報告の案もTaskを持つ1件にする", () => {
  const task = makeTask({
    work_state: "blocked",
    work_attempt_id: WORK_ATTEMPT_A,
    project_id: "theme-materials",
  });
  const question = questionProposal("question-1", { received_at: "2026-09-20T09:30:00.000Z" });
  const newer = contentProposal("note-new", "notes", { received_at: "2026-09-20T11:00:00.000Z" });
  const older = contentProposal("note-old", "notes", {
    received_at: "2026-09-20T10:00:00.000Z",
    request: { task_id: TASK_ID },
  });
  const queue = buildAttentionQueue({
    tasks: [task],
    proposals: [newer, question, older],
    themes: [{ id: "theme-materials", name: "高分子材料評価" }],
  });
  assert.equal(countAttention(queue), 3);
  assert.deepEqual(
    queue.map((item) => item.sourceId),
    ["question-1", "note-old", "note-new"],
  );
  assert.deepEqual(new Set(queue.map((item) => item.kind)), new Set(["proposal_pending"]));
  const [report] = queue;
  assert.equal(report.headline, "作業報告");
  assert.equal(report.summary, "測定温度が決まっていません。");
  assert.equal(report.taskId, TASK_ID);
  assert.equal(report.taskTitle, "粘度測定の条件を決める");
  assert.equal(report.themeName, "高分子材料評価");
  assert.equal(report.agentLabel, "Codex");
  assert.equal(report.sourceType, "ai_proposal");
  for (const removed of ["requestId", "workAttemptId", "availableActions"])
    assert.equal(removed in report, false, removed);
  assert.equal(queue[1].taskId, TASK_ID);
  assert.equal(queue[2].taskId, null);

  // 案が決まれば列から消える。人の返答のReceiptは列に関わらない。
  const decided = buildAttentionQueue({
    tasks: [task],
    proposals: [{ ...question, status: "accepted" }, newer, older],
  });
  assert.deepEqual(
    decided.map((item) => item.sourceId),
    ["note-old", "note-new"],
  );
  assert.equal(
    countAttention(
      buildAttentionQueue({
        tasks: [task],
        proposals: [{ ...question, status: "rejected" }],
        receipts: [makeReceipt("reply-1", { receipt_kind: "human_reply" })],
      }),
    ),
    0,
  );
});
