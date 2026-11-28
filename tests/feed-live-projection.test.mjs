import assert from "node:assert/strict";
import test from "node:test";

import { buildAttentionQueue, countAttention } from "../src/shared/contracts/task/public.ts";
import { buildLiveFeed } from "../src/renderer/src/features/workspace/lib/feedProjection.ts";
import {
  buildFeedProjection,
  selectNeedsYou,
} from "../src/renderer/src/features/workspace/lib/feedFixtures.ts";
import {
  REQUEST_MEASUREMENT,
  TASK_ID,
  WORK_ATTEMPT_A,
  makeProposal,
  makeReceipt,
  makeTask,
} from "./fixtures/agentWorkScenarios.mjs";

const TODAY = "2026-09-20";

/** 質問・成果確認・Note変更案・今日のTaskを1件ずつ持つ実データ相当のworkspace。 */
function workspace(overrides = {}) {
  const tasks = [
    makeTask({
      id: TASK_ID,
      title: "粘度測定の条件を決める",
      work_state: "blocked",
      work_attempt_id: WORK_ATTEMPT_A,
      project_id: "theme-materials",
      today_date: TODAY,
      version: 12,
      checklist_items: [{ id: "c1", title: "条件を確認", done: false, sort_order: 0 }],
    }),
    makeTask({
      id: "task-review",
      title: "比較表の作成",
      work_state: "needs_human_review",
      work_attempt_id: WORK_ATTEMPT_A,
      project_id: "theme-materials",
      version: 7,
    }),
    makeTask({
      id: "task-tomorrow",
      title: "明日扱うTask",
      work_state: "ready_for_agent",
      today_date: "2026-09-21",
      version: 2,
    }),
  ];
  const proposals = [
    makeProposal("ai-question", {
      action: "report_blocked",
      work_attempt_id: WORK_ATTEMPT_A,
      request_id: REQUEST_MEASUREMENT,
      executor_label: "Codex",
      blocker: "測定温度が決まっていません。",
      needed_input: ["測定温度を選んでください"],
      reported_at: "2026-09-20T09:10:00.000Z",
    }),
    makeProposal("ai-review", {
      task_id: TASK_ID,
      action: "report_done",
      work_attempt_id: WORK_ATTEMPT_A,
      executor_label: "Codex",
      summary: "3条件の比較表を作成しました。",
      reported_at: "2026-09-20T09:20:00.000Z",
    }),
    {
      id: "ai-note-proposal",
      status: "pending",
      source: "mcp",
      source_app: "codex",
      payload_type: "notes",
      payload: { notes: [{}] },
      request: {},
      received_at: "2026-09-20T09:30:00.000Z",
      created_at: "2026-09-20T09:30:00.000Z",
      version: 1,
    },
  ];
  // 成果確認のProposalはtask-reviewのものへ差し替える。
  proposals[1] = makeProposal(
    "ai-review",
    {
      task_id: "task-review",
      action: "report_done",
      work_attempt_id: WORK_ATTEMPT_A,
      executor_label: "Codex",
      summary: "3条件の比較表を作成しました。",
      reported_at: "2026-09-20T09:20:00.000Z",
    },
    {},
  );
  return {
    tasks,
    proposals,
    receipts: [],
    themes: [{ id: "theme-materials", name: "高分子材料評価" }],
    schedules: [{ owner_type: "task", owner_id: TASK_ID, end_date: "2026-09-25" }],
    today: TODAY,
    ...overrides,
  };
}

test("今日の行は today_date が今日のTaskだけで、締切はScheduleから読む（#604後半）", () => {
  const live = buildLiveFeed(workspace());
  const todayRows = live.items.filter((item) => item.kind === "today_task");

  assert.deepEqual(
    todayRows.map((item) => item.taskId),
    [TASK_ID],
  );
  // 締切はScheduleの値。Task本文から推測しない。
  assert.equal(todayRows[0].dueAt, "2026-09-25");
  assert.equal(todayRows[0].summary, "今日扱う。締切は9月25日。");
  assert.deepEqual(
    todayRows[0].actions.map((action) => action.id),
    ["open_task", "change_today_date"],
  );
  assert.equal(
    live.items.some((item) => item.taskId === "task-tomorrow"),
    false,
  );
});

test("常時表示する操作は型付きIDで2つまでにする（#604後半）", () => {
  const live = buildLiveFeed(workspace());
  const allowed = new Set([
    "open_task",
    "change_today_date",
    "view_proposal",
    "dismiss",
    "answer_request",
    "defer_attention",
    "review_report",
    "open_record",
    "complete_task",
  ]);

  for (const item of live.items) {
    assert.ok(item.actions.length > 0 && item.actions.length <= 2, `${item.id} の操作数`);
    for (const action of item.actions) {
      assert.ok(allowed.has(action.id), `${item.id} の未知の操作 ${action.id}`);
    }
    assert.ok(item.reasonShown.length > 0, `${item.id} に表示理由がない`);
  }
});

// #755 束10b: 質問・成果確認・確認待ちの行は外した。採否を待つ案（前の版の作業報告の案を含む）が
// 同じ形の行になり、件数はDesktopと同じ導出の数のまま。生成ラベルは案にだけ付く。
test("要対応の行は採否を待つ案だけで、件数はDesktopと同じ導出の数になる（#755 束10b）", () => {
  const empty = buildLiveFeed({ tasks: [], proposals: [], receipts: [], themes: [], today: TODAY });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.unresolved, 0);

  const input = workspace();
  const live = buildLiveFeed(input);
  const attention = buildAttentionQueue(input);
  assert.equal(live.unresolved, countAttention(attention));
  assert.equal(live.unresolved, 3);
  const rows = live.items.filter((item) => item.kind !== "today_task");
  assert.deepEqual(
    rows.map((item) => item.id),
    attention.map((item) => `feed:${item.attentionId}`),
  );
  for (const row of rows) {
    assert.equal(row.kind, "proposal_pending", row.id);
    assert.equal(row.group, "review", row.id);
    assert.equal(row.generated, "ai_suggestion", row.id);
    assert.equal(row.requestId, null, row.id);
    assert.deepEqual(
      row.actions.map((action) => action.id),
      ["view_proposal", "dismiss"],
    );
  }
  const question = rows.find((item) => item.sourceId === "ai-question");
  assert.equal(question.headline, "作業報告");
  assert.equal(question.taskId, TASK_ID);
  assert.equal(question.actorLabel, "Codex");
  assert.equal(question.actor, "codex");
  assert.equal(
    live.items.some((item) =>
      ["human_question", "review_ready", "progress_report"].includes(item.kind),
    ),
    false,
  );

  // 進捗の追記も、人の返答があっても、案が1件増えるだけで別の段は作らない。
  const progress = makeProposal("ai-progress", {
    action: "append_receipt",
    work_attempt_id: WORK_ATTEMPT_A,
    executor_label: "Codex",
    summary: "条件を比較中です。",
    reported_at: "2026-09-20T09:05:00.000Z",
  });
  const reply = makeReceipt("reply-1", {
    receipt_kind: "human_reply",
    request_id: REQUEST_MEASUREMENT,
    work_attempt_id: WORK_ATTEMPT_A,
  });
  const more = buildLiveFeed({
    ...input,
    proposals: [...input.proposals, progress],
    receipts: [reply],
  });
  assert.equal(more.unresolved, 4);
  assert.equal(
    more.items.some((item) => item.group === "confirmation" || item.group === "needs_you"),
    false,
  );

  // 後で見るは未解決の件数を減らさない。
  const deferred = buildFeedProjection(live.items, { deferred: new Set([question.id]) });
  assert.equal(deferred.deferredCount, 1);
  assert.equal(live.unresolved, 3);
  assert.equal(selectNeedsYou(deferred.items).length, 2);
});
