import assert from "node:assert/strict";
import test from "node:test";

import { deriveAgentWorkState } from "../src/shared/contracts/task/public.ts";
import {
  REQUEST_MEASUREMENT,
  REVISION_NOTE,
  WORK_ATTEMPT_A,
  WORK_ATTEMPT_B,
  legacyScenario,
  makeProposal,
  makeTask,
  outOfOrderScenario,
  questionThenProgressScenario,
  reassignedScenario,
  repeatedQuestionScenario,
  revisionRequestedScenario,
} from "./fixtures/agentWorkScenarios.mjs";

test("旧Taskは作業単位IDなしでも従来どおり導出できる", () => {
  const { task, proposals, receipts } = legacyScenario();
  const state = deriveAgentWorkState({ task, proposals, receipts });
  assert.equal(state.legacyAttemptTracking, true);
  assert.equal(state.workAttemptId, null);
  assert.equal(state.state, "working");
  assert.equal(state.reports.length, 1);
  assert.equal(state.reports[0].isCurrentAttempt, true);
  assert.deepEqual(state.evidence, ["legacy_attempt_tracking"]);
});

test("別作業単位からの遅い報告は過去の報告として読め、current判断を復活させない", () => {
  const { task, proposals, receipts } = reassignedScenario();
  const state = deriveAgentWorkState({ task, proposals, receipts });
  assert.equal(state.workAttemptId, WORK_ATTEMPT_B);
  assert.equal(state.legacyAttemptTracking, false);
  // B はまだ開始も報告もしていない。A の遅い done で確認待ちになってはいけない。
  assert.equal(state.state, "working");
  const late = state.reports.find((report) => report.workAttemptId === WORK_ATTEMPT_A);
  assert.ok(late, "A の報告が履歴として残っている");
  assert.equal(late.isCurrentAttempt, false);
  assert.equal(late.displayState, "past_attempt_report");
  assert.equal(
    state.reports.some((report) => report.displayState === "review_waiting"),
    false,
  );
});

test("再割当してもTaskは一つで、委任先と履歴が同じTaskに載る", () => {
  const { task, proposals, receipts } = reassignedScenario();
  const state = deriveAgentWorkState({ task, proposals, receipts });
  assert.equal(state.taskId, task.id);
  assert.deepEqual(new Set(state.reports.map((report) => report.taskId)), new Set([task.id]));
  assert.equal(state.delegate.intendedExecutor, "ai_agent");
  assert.equal(state.delegate.executorIdentity, "Codex");
  assert.equal(state.delegate.lastExecutorLabel, "Codex");
});

test("作業単位IDを持たないTaskではIDなし報告を遅着扱いしない", () => {
  const task = makeTask({ work_state: "in_progress", work_attempt_id: WORK_ATTEMPT_B });
  const idless = makeProposal("idless-done", {
    action: "report_done",
    summary: "IDなしの完了報告",
    reported_at: "2026-09-20T12:00:00.000Z",
  });
  const state = deriveAgentWorkState({ task, proposals: [idless], receipts: [] });
  assert.equal(state.legacyAttemptTracking, false);
  const report = state.reports[0];
  assert.equal(report.isCurrentAttempt, false);
  assert.equal(report.displayState, "past_attempt_report");
  assert.equal(state.state, "working");
});

test("report_sequence は到着順と発信時刻より優先して並びを決める", () => {
  const { task, proposals, receipts } = outOfOrderScenario();
  const state = deriveAgentWorkState({ task, proposals, receipts });
  assert.deepEqual(
    state.reports.map((report) => report.proposalId),
    ["first", "second"],
  );
  // currentは最後に読む報告。到着が遅い1番目ではなく、2番目がcurrentになる。
  assert.equal(state.reports.at(-1).proposalId, "second");
  // progressは判断ではない。順不同で届いても要対応の行を作らない（端末差になる値が無い）。
  assert.equal(state.state, "working");
});

test("採用済みでTaskが継続のときは受入れ済みとして区別する", () => {
  const accepted = deriveAgentWorkState({
    task: makeTask({ work_state: "accepted", work_attempt_id: WORK_ATTEMPT_A }),
  });
  assert.equal(accepted.state, "accepted_continuing");
  const completed = deriveAgentWorkState({
    task: makeTask({ state: "done", work_state: "accepted", work_attempt_id: WORK_ATTEMPT_A }),
  });
  assert.equal(completed.state, "accepted_completed");
});

test("委任前のTaskはnot_delegatedとして扱う", () => {
  const state = deriveAgentWorkState({
    task: makeTask({ work_state: "not_delegated", intended_executor: "unassigned" }),
  });
  assert.equal(state.state, "not_delegated");
});

test("sourceを取得できないときは最後の確定状態を保持し、更新を確認できませんを返す", () => {
  const { task, proposals, receipts } = reassignedScenario();
  const state = deriveAgentWorkState({ task, proposals, receipts, sourceAvailable: false });
  assert.equal(state.state, "unknown_source");
  assert.equal(state.workAttemptId, WORK_ATTEMPT_B);
  assert.equal(state.reports.length, 0);
  assert.deepEqual(state.evidence, ["source_unavailable"]);
});

test("削除済みTaskと削除済み報告は導出に含めない", () => {
  assert.equal(
    deriveAgentWorkState({ task: makeTask({ deleted_at: "2026-09-21T00:00:00.000Z" }) }),
    null,
  );
  const task = makeTask({ work_state: "in_progress", work_attempt_id: WORK_ATTEMPT_A });
  const removed = makeProposal(
    "removed",
    { action: "append_receipt", work_attempt_id: WORK_ATTEMPT_A, summary: "削除済み" },
    { deleted_at: "2026-09-21T00:00:00.000Z" },
  );
  const state = deriveAgentWorkState({ task, proposals: [removed], receipts: [] });
  assert.equal(state.reports.length, 0);
  assert.equal(state.state, "working");
});

// #755 束10b: 要対応（質問・判断・成果確認）と確認待ちの導出は外した。前の版の報告は履歴として
// 読め、表示の状態は保存済みの work_state だけから決まる（新しい報告で状態は動かない）。
test("前の版の質問・成果報告は履歴として読め、要対応を作らず、状態は保存済みのwork_stateで決まる", () => {
  for (const scenario of [
    repeatedQuestionScenario,
    questionThenProgressScenario,
    revisionRequestedScenario,
  ]) {
    const { task, proposals, receipts } = scenario();
    const state = deriveAgentWorkState({ task, proposals, receipts });
    assert.equal("attention" in state, false, scenario.name);
    assert.equal("confirmations" in state, false, scenario.name);
    assert.ok(state.reports.length > 0, scenario.name);
    const before = state.state;
    const done = makeProposal("done-later", {
      action: "report_done",
      work_attempt_id: WORK_ATTEMPT_A,
      summary: "後から届いた成果報告",
      reported_at: "2026-09-20T13:00:00.000Z",
    });
    const later = deriveAgentWorkState({ task, proposals: [...proposals, done], receipts });
    assert.equal(later.state, before, scenario.name);
    assert.ok(later.reports.some((report) => report.proposalId === "done-later"));
  }
  const { task } = repeatedQuestionScenario();
  assert.equal(task.work_state, "blocked");
  assert.equal(deriveAgentWorkState({ task }).state, "decision_waiting");
  const review = makeTask({ work_state: "needs_human_review", work_attempt_id: WORK_ATTEMPT_A });
  assert.equal(deriveAgentWorkState({ task: review }).state, "review_waiting");
  const returned = revisionRequestedScenario();
  assert.equal(deriveAgentWorkState(returned).state, "start_waiting");
  assert.equal(returned.task.work_review_note, REVISION_NOTE);
});
