import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

async function importBundled(relativePath) {
  const result = await build({
    entryPoints: [path.resolve(relativePath)],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}

const { ApplicationCommandService } = await importBundled(
  "src/main/services/applicationCommandService.ts",
);
const { normalizeEntity, normalizeTaskAssignment } =
  await import("../src/main/repositories/domain.mjs");
const { WorkspaceDatabase } = await import("../src/main/repositories/workspaceRepository.mjs");
const { deriveAgentWorkState } = await import("../src/shared/contracts/task/public.ts");

function repository() {
  const records = new Map([
    [
      "theme:theme-personal-default",
      { __type: "theme", id: "theme-personal-default", name: "個人業務", version: 1 },
    ],
  ]);
  const key = (type, id) => `${type}:${id}`;
  return {
    records,
    list(type) {
      return [...records.values()].filter((entity) => entity.__type === type);
    },
    get(type, id, includeDeleted = false) {
      const entity = records.get(key(type, id)) || null;
      return entity && (!entity.deleted_at || includeDeleted) ? entity : null;
    },
    saveMany(operations) {
      return operations.map(({ type, entity }) => {
        const current = records.get(key(type, entity.id));
        const saved = { ...entity, __type: type, version: Number(current?.version || 0) + 1 };
        records.set(key(type, entity.id), saved);
        return saved;
      });
    },
    save(type, entity) {
      return this.saveMany([{ action: "save", type, entity }])[0];
    },
    remove() {
      return null;
    },
    runTransaction(callback) {
      return callback(this);
    },
  };
}

function envelope(
  name,
  payload,
  commandId,
  expectedVersions = [],
  actor = { kind: "user" },
  source = "main_ui",
) {
  return {
    commandId,
    name,
    payload,
    actor,
    source,
    expectedVersions,
    issuedAt: "2026-08-08T00:00:00.000Z",
  };
}

function createAiTask(service) {
  service.execute(
    envelope(
      "CreateTask",
      {
        task: {
          id: "task-ai",
          title: "AI work",
          state: "todo",
          project_id: "theme-personal-default",
          intended_executor: "ai_agent",
          requester: "self",
          work_state: "ready_for_agent",
        },
      },
      "create-ai",
    ),
  );
}

function saveWorkProposal(repo, task, fields = {}) {
  return repo.save("ai_proposal", {
    id: `proposal-${fields.action || "report_done"}-${repo.list("ai_proposal").length}`,
    source: "mcp",
    payload_type: "task_work",
    status: "pending",
    payload: {
      task_work: [
        {
          action: "report_done",
          task_id: task.id,
          expected_version: task.version,
          summary: "追加の検証を記録",
          reported_at: "2026-09-08T03:00:00.000Z",
          ...fields,
        },
      ],
    },
  });
}

function adoptWorkProposal(service, repo, proposal) {
  const task = repo.get("task", proposal.payload.task_work[0].task_id);
  return service.execute(
    envelope(
      "ApplyTaskWorkProposal",
      { proposalId: proposal.id, decision: "accept" },
      `${proposal.id}:accept`,
      [
        { type: "task", id: task.id, version: task.version },
        { type: "ai_proposal", id: proposal.id, version: proposal.version },
      ],
    ),
  );
}

test("repository/domain write invariant blocks every direct AI completion and refuses reassignment", () => {
  const base = {
    id: "task-invariant",
    title: "Invariant",
    state: "todo",
    project_id: "theme-personal-default",
    requester: "self",
  };
  assert.throws(
    () =>
      normalizeEntity("task", {
        ...base,
        intended_executor: "ai_agent",
        state: "done",
        work_state: "needs_human_review",
      }),
    /work_state=accepted/,
  );
  assert.equal(
    normalizeEntity("task", {
      ...base,
      intended_executor: "ai_agent",
      state: "done",
      work_state: "accepted",
    }).work_state,
    "accepted",
  );

  // 担当（委任）は #755 束10b から書かない。変える保存は断り、同じ値と欄の無いTaskは通す。
  // 作業の状態を書き換えて「委任しなおし」にすることもない。
  for (const [previous, next] of [
    ["human", "ai_agent"],
    ["ai_agent", "self"],
    [undefined, "ai_agent"],
  ])
    assert.throws(
      () =>
        normalizeTaskAssignment(
          { ...base, intended_executor: next, work_state: "accepted" },
          { ...base, intended_executor: previous, work_state: "in_progress" },
        ),
      /担当（委任）は変えられません/,
    );
  const kept = normalizeTaskAssignment(
    { ...base, intended_executor: "self", work_state: "in_progress" },
    { ...base, work_state: "in_progress" },
  );
  assert.equal(kept.work_state, "in_progress");
  assert.equal("work_started_at" in kept, false);
  assert.deepEqual(normalizeTaskAssignment({ ...base, intended_executor: "ai_agent" }, null), {
    ...base,
    intended_executor: "ai_agent",
  });

  const repo = repository();
  const service = new ApplicationCommandService(repo);
  service.execute(
    envelope("CreateTask", { task: { ...base, id: "task-reassign" } }, "create-reassign"),
  );
  const created = repo.get("task", "task-reassign");
  assert.equal("intended_executor" in created, false);
  assert.equal("work_state" in created, false);
  assert.throws(() =>
    service.execute(
      envelope("UpdateTask", { task: { ...created, intended_executor: "ai_agent" } }, "assign-ai", [
        { type: "task", id: "task-reassign", version: 1 },
      ]),
    ),
  );
  assert.throws(
    () =>
      service.execute(
        envelope(
          "UpdateTask",
          { task: { ...created, work_state: "ready_for_agent" } },
          "ready-ai",
          [{ type: "task", id: "task-reassign", version: 1 }],
        ),
      ),
    /作業の状態（work_state）は変えられません/,
  );
  assert.deepEqual(repo.get("task", "task-reassign"), created);
});

test("direct Save, Today, MCP proposal, and Focus completion all share the AI completion boundary", () => {
  const todo = readFileSync("src/renderer/src/features/workspace/pages/TodoPage.tsx", "utf8");
  const app = readFileSync("src/renderer/src/features/workspace/WorkspaceApp.tsx", "utf8");
  const domain = readFileSync("src/main/repositories/domain.mjs", "utf8");
  const repositorySource = readFileSync("src/main/repositories/workspaceRepository.mjs", "utf8");
  const mcp = readFileSync("src/main/mcp/server.mjs", "utf8");
  const proposalPanel = readFileSync(
    "src/renderer/src/features/workspace/components/AiProposalPanel.tsx",
    "utf8",
  );
  const drawer = readFileSync("src/renderer/src/features/workspace/components/drawer.tsx", "utf8");
  assert.match(todo, /buildCompleteTaskOperations/);
  // ドロワーの保存は、変えた欄だけに絞った計画（drawerTaskRebase）も同じsaveEntitiesへ渡す。
  assert.match(app, /saveEntities\(operations, domainPlan\.successMessage\)/);
  assert.match(
    domain,
    /input\.intended_executor === "ai_agent"\s*&&\s*input\.state === "done"\s*&&\s*input\.work_state !== "accepted"/,
  );
  assert.match(repositorySource, /normalizeTaskAssignment\(protectedInput, existing\)/);
  assert.doesNotMatch(mcp, /registerTool\("tasken\.accept_task_work"/);
  assert.doesNotMatch(mcp, /request_human_review|request_review/);
  assert.doesNotMatch(proposalPanel, /request_review/);
  // AIへの依頼の欄（依頼文のコピーとHandoff）は #755 束10a で外した。
  assert.doesNotMatch(drawer, /const isAiDelegationReady|TaskHandoffPanel|buildTaskAiRequest/);
  assert.doesNotMatch(drawer, /AIへ渡る内容を確認/);
  assert.doesNotMatch(drawer, /AIを起動して渡す/);
  assert.doesNotMatch(drawer, /StartTaskWork/);
  // 作業報告の追加・承認・差し戻し・質問への返答は #755 束10b で外した。作業履歴は読むだけ。
  assert.doesNotMatch(drawer, /ReportTaskDone|AcceptTaskWork|ReturnTaskWork|ReplyToAgentRequest/);
  assert.doesNotMatch(
    drawer,
    /useEffect\(\(\) => \{\s*if \(isAiDelegationReady\) setWorkOpen\(true\);/,
  );

  const repo = repository();
  const service = new ApplicationCommandService(repo);
  createAiTask(service);
  repo.save("note", {
    id: "focus-session-ai",
    title: "Focus Session: AI work",
    body_markdown: "scratch",
    project_id: "theme-personal-default",
    properties_json: {
      document_role: "focus_session",
      session_state: "active",
      task_id: "task-ai",
    },
  });
  const task = repo.get("task", "task-ai");
  // 本人がFocusの終わりに完了するのは、AIの担当でも通す（#755 束10a）。完了を受け入れとして残す。
  service.execute(
    envelope(
      "EndFocusSession",
      {
        session: {
          ...repo.get("note", "focus-session-ai"),
          properties_json: {
            document_role: "focus_session",
            session_state: "ended",
            task_id: "task-ai",
          },
        },
        task: { ...task, state: "done" },
        completeTask: true,
      },
      "focus-ai-complete",
      [
        { type: "note", id: "focus-session-ai", version: 1 },
        { type: "task", id: "task-ai", version: task.version },
      ],
    ),
  );
  assert.equal(repo.get("task", "task-ai").state, "done");
  assert.equal(repo.get("task", "task-ai").work_state, "accepted");

  repo.records.set("task:task-ai-proposal", {
    ...task,
    __type: "task",
    id: "task-ai-proposal",
    work_state: "needs_human_review",
    version: 2,
  });
  repo.save("ai_proposal", {
    id: "proposal-ai-done",
    source: "mcp",
    payload_type: "items",
    status: "pending",
  });
  assert.throws(
    () =>
      service.execute({
        ...envelope(
          "ApplyAiProposal",
          {
            proposal: { ...repo.get("ai_proposal", "proposal-ai-done"), status: "accepted" },
            candidates: [
              {
                type: "task",
                entity: {
                  ...repo.get("task", "task-ai-proposal"),
                  state: "done",
                  work_state: "accepted",
                },
              },
            ],
          },
          "mcp-ai-complete",
          [
            { type: "ai_proposal", id: "proposal-ai-done", version: 1 },
            { type: "task", id: "task-ai-proposal", version: 2 },
          ],
        ),
        source: "mcp",
      }),
    /受け入れ（work_state=accepted）を書けません/,
  );
});

test("ToDo一覧とボード詳細から編集Drawerへ進み、AI Readyの切り替えは無い（#755 束10a）", () => {
  const today = readFileSync("src/renderer/src/features/workspace/pages/TodayPage.tsx", "utf8");
  const todo = readFileSync("src/renderer/src/features/workspace/pages/TodoPage.tsx", "utf8");
  const drawer = readFileSync("src/renderer/src/features/workspace/components/drawer.tsx", "utf8");
  const taskFields = readFileSync(
    "src/renderer/src/features/workspace/components/drawerEntityFields.tsx",
    "utf8",
  );

  assert.doesNotMatch(today, /type: "task",\s*mode: "view"/);
  // 今日やることは人が手を動かす面。AI Readyの切替はToDo / Drawerへ寄せる。
  assert.doesNotMatch(today, /async function handleToggleAiReady/);
  assert.doesNotMatch(today, /onToggleAiReady/);
  assert.match(todo, /function openTaskDetail[\s\S]*?type: "task",\s*mode: "edit"/);
  assert.match(todo, /<TaskBoard[\s\S]*?onOpen=\{[\s\S]*?mode: "view"/);
  assert.match(drawer, /close\(\{ type: "task", mode: "edit", entity:/);
  assert.doesNotMatch(drawer, /onPrepareAiDelegation/);
  // AI Readyの切り替え（一覧の行と編集の欄）は外した。委任の欄は書かない（#755 束10b）ので、隠し欄も
  // 持たず、保存済みの値だけをそのまま運ぶ。
  assert.doesNotMatch(todo, /toggleAiReady|AI Readyにする/);
  assert.doesNotMatch(taskFields, /AI Ready|setIntendedExecutor|canToggleAiReady/);
  assert.doesNotMatch(taskFields, /name="intended_executor"|name="work_state"/);
});

test("SQLite repository enforces AI completion, append-only receipts, and task receipt cascade restore", async () => {
  const directory = await mkdtemp(path.join(process.cwd(), ".tasken-work-receipt-"));
  const database = new WorkspaceDatabase(path.join(directory, "workspace.sqlite"));
  try {
    database.loadWorkspace();
    const task = {
      id: "sqlite-task-ai",
      title: "SQLite AI task",
      state: "todo",
      project_id: "theme-personal-default",
      intended_executor: "ai_agent",
      requester: "self",
      work_state: "ready_for_agent",
    };
    const assignedTask = database.save("task", task);
    assert.equal(assignedTask.work_state, "ready_for_agent");
    const invalidDone = { ...assignedTask, state: "done", work_state: "needs_human_review" };
    assert.throws(() => database.save("task", invalidDone), /work_state=accepted/);
    assert.throws(
      () =>
        database.saveMany([
          { action: "save", type: "task", entity: { ...invalidDone, id: "sqlite-task-ai-batch" } },
        ]),
      /work_state=accepted/,
    );

    const acceptedTask = database.saveMany([
      {
        action: "save",
        type: "task",
        entity: { ...assignedTask, state: "done", work_state: "accepted" },
      },
    ]);
    assert.equal(acceptedTask[0].state, "done");
    assert.equal(acceptedTask[0].work_state, "accepted");
    const receipt = database.save("work_receipt", {
      id: "sqlite-receipt",
      task_id: "sqlite-task-ai",
      executor_kind: "ai_agent",
      executor_label: "AI agent",
      reported_at: "2026-08-08T00:02:00.000Z",
      summary: "SQLite receipt",
      completed_items: [],
      changed_or_created_items: [],
      source: "ai",
    });
    assert.equal(receipt.version, 1);
    assert.throws(
      () =>
        database.saveMany([
          {
            action: "save",
            type: "work_receipt",
            entity: { ...receipt, summary: "tampered" },
          },
        ]),
      /append-only/,
    );

    database.remove("task", "sqlite-task-ai");
    assert.equal(database.get("task", "sqlite-task-ai"), null);
    const cascadedReceipt = database.get("work_receipt", "sqlite-receipt", true);
    assert.ok(cascadedReceipt?.deleted_at);
    assert.deepEqual(cascadedReceipt.cascade_deleted_by, {
      parentType: "task",
      parentId: "sqlite-task-ai",
    });

    database.restore("task", "sqlite-task-ai");
    assert.equal(database.get("task", "sqlite-task-ai")?.state, "done");
    const restoredReceipt = database.get("work_receipt", "sqlite-receipt");
    assert.equal(restoredReceipt?.summary, "SQLite receipt");
    assert.equal(restoredReceipt?.deleted_at, null);
    assert.equal(restoredReceipt?.cascade_deleted_by, undefined);
  } finally {
    database.db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("作業単位IDと質問IDはSQLiteへ保存され、開き直しても残る（#595）", async () => {
  const directory = await mkdtemp(path.join(process.cwd(), ".tasken-work-receipt-"));
  const file = path.join(directory, "workspace.sqlite");
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const requestId = "33333333-3333-4333-8333-333333333333";
  let reopened = null;
  try {
    const database = new WorkspaceDatabase(file);
    database.loadWorkspace();
    const task = database.save("task", {
      id: "sqlite-attempt-task",
      title: "作業単位の保存",
      state: "doing",
      project_id: "theme-personal-default",
      intended_executor: "ai_agent",
      requester: "self",
      work_state: "in_progress",
      work_attempt_id: attemptId,
    });
    assert.equal(task.work_attempt_id, attemptId);
    database.save("work_receipt", {
      id: "sqlite-attempt-receipt",
      task_id: "sqlite-attempt-task",
      executor_kind: "ai_agent",
      executor_label: "Codex",
      reported_at: "2026-09-20T09:00:00.000Z",
      summary: "質問つきの停止報告",
      completed_items: [],
      changed_or_created_items: [],
      work_attempt_id: attemptId,
      request_id: requestId,
      report_sequence: 2,
      source: "ai",
    });

    // 開き直して、任意fieldが往復することを確認する。
    database.db.close();
    reopened = new WorkspaceDatabase(file);
    const workspace = reopened.loadWorkspace();
    const savedTask = workspace.tasks.find((item) => item.id === "sqlite-attempt-task");
    const savedReceipt = workspace.work_receipts.find(
      (item) => item.id === "sqlite-attempt-receipt",
    );
    assert.equal(savedTask.work_attempt_id, attemptId);
    assert.equal(savedReceipt.work_attempt_id, attemptId);
    assert.equal(savedReceipt.request_id, requestId);
    assert.equal(savedReceipt.report_sequence, 2);

    assert.throws(
      () => reopened.save("task", { ...savedTask, work_attempt_id: "not-a-uuid" }),
      /work_attempt_idが不正です/,
    );
    // Work Receiptはappend-onlyなので、不正値の検証は新規Receiptで確認する。
    assert.throws(
      () =>
        reopened.save("work_receipt", {
          ...savedReceipt,
          id: "sqlite-attempt-receipt-bad-request",
          request_id: "not-a-uuid",
        }),
      /request_idが不正です/,
    );
    assert.throws(
      () =>
        reopened.save("work_receipt", {
          ...savedReceipt,
          id: "sqlite-attempt-receipt-bad-sequence",
          report_sequence: -1,
        }),
      /report_sequenceが不正です/,
    );
  } finally {
    reopened?.db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// 本人の操作による完了は、AIの担当かどうかに関わらず常に通す（#755 束10a）。AI Readyの切り替えと
// 「委任を解除」を外したので、前の版で委任したTaskを本人が完了できないと、どこからも閉じられない。
// 受け入れ（work_state=accepted）が要るのは、AIが自分で完了にしようとする時だけ。
test("本人はAIに委任したTaskをどの作業状態からでも完了・再開でき、AIは受け入れ前に完了できない (#755 束10a)", () => {
  for (const workState of ["ready_for_agent", "in_progress", "needs_human_review", "blocked"]) {
    const repo = repository();
    const service = new ApplicationCommandService(repo);
    const taskId = `task-${workState}`;
    repo.save("task", {
      id: taskId,
      title: `AI ${workState}`,
      state: "todo",
      priority: "normal",
      project_id: "theme-personal-default",
      requester: "self",
      intended_executor: "ai_agent",
      work_state: workState,
    });
    const version = () => [{ type: "task", id: taskId, version: repo.get("task", taskId).version }];

    // AIが自分で完了にしようとする時は、これまでどおり受け入れが要る。
    assert.throws(
      () =>
        service.execute(
          envelope(
            "CompleteTask",
            { taskId },
            `ai-complete-${workState}`,
            version(),
            { kind: "ai_agent", id: "codex" },
            "mcp",
          ),
        ),
      /AIの報告だけではTaskを完了できません|変更・完了できません/,
      workState,
    );

    // ToDoの行・ドロワーの「完了にする」（CompleteTask）。
    service.execute(envelope("CompleteTask", { taskId }, `complete-${workState}`, version()));
    let task = repo.get("task", taskId);
    assert.equal(task.state, "done", workState);
    // 本人の完了を受け入れとして記録する。保存の層の決まり（AI担当のdoneはacceptedだけ）も満たす。
    assert.equal(task.work_state, "accepted", workState);
    assert.equal(task.intended_executor, "ai_agent", workState);
    assert.doesNotThrow(() => normalizeEntity("task", task), workState);

    // 完了の後は再開もできる。
    service.execute(envelope("ReopenTask", { taskId }, `reopen-${workState}`, version()));
    assert.equal(repo.get("task", taskId).state, "todo", workState);

    // カンバン・編集の欄からの完了も、状態の変わる保存は同じ CompleteTask になる（planTaskEdit）。
    // 再開した後にもう一度完了でき、編集の保存（UpdateTask）も完了済みのまま通る。
    service.execute(envelope("CompleteTask", { taskId }, `complete-again-${workState}`, version()));
    service.execute(
      envelope(
        "UpdateTask",
        { task: { ...repo.get("task", taskId), title: `AI ${workState} edited` } },
        `edit-done-${workState}`,
        version(),
      ),
    );
    task = repo.get("task", taskId);
    assert.equal(task.state, "done", workState);
    assert.doesNotThrow(() => normalizeEntity("task", task), workState);
  }
});

// #755 束10b: 前の版で届いた作業報告の案は、採っても見送っても Task・Work Receipt・work_state を
// 変えない。案の状態だけが決まり、報告の中身は案に残って作業の履歴として読める。
test("前の版の作業報告の案を採っても見送っても、Taskと作業報告（Receipt）は変わらない（#755 束10b）", () => {
  for (const [workState, action] of [
    ["in_progress", "report_done"],
    ["blocked", "report_blocked"],
    ["needs_human_review", "append_receipt"],
  ]) {
    const repo = repository();
    const service = new ApplicationCommandService(repo);
    repo.save("task", {
      id: "task-legacy",
      title: "前の版で委任したTask",
      state: "todo",
      priority: "normal",
      project_id: "theme-personal-default",
      requester: "self",
      intended_executor: "ai_agent",
      work_state: workState,
    });
    const before = repo.get("task", "task-legacy");
    const accepted = saveWorkProposal(repo, before, {
      action,
      completed_checklist_item_ids: ["checked-1"],
    });
    const rejected = saveWorkProposal(repo, before, { action });

    const receipt = adoptWorkProposal(service, repo, accepted);
    assert.equal(receipt.status, "applied", workState);
    assert.equal(repo.get("ai_proposal", accepted.id).status, "accepted", workState);
    // 同じ決定の再送（スマホの送信待ち・預かった決定）は、保存済みの答えを返して何も増やさない。
    const events = repo.list("change_event").length;
    const replay = service.execute(
      envelope(
        "ApplyTaskWorkProposal",
        { proposalId: accepted.id, decision: "accept" },
        `${accepted.id}:accept`,
        [
          { type: "task", id: before.id, version: before.version },
          { type: "ai_proposal", id: accepted.id, version: accepted.version },
        ],
      ),
    );
    assert.equal(replay.commandId, receipt.commandId, workState);
    assert.equal(replay.name, "ApplyTaskWorkProposal", workState);
    assert.equal(repo.list("change_event").length, events, workState);
    // Taskの版がずれていても（前の版の画面やスマホが古い版を送っても）採れる。
    service.execute(
      envelope(
        "ApplyTaskWorkProposal",
        { proposalId: rejected.id, decision: "reject" },
        `${rejected.id}:reject`,
        [
          { type: "task", id: before.id, version: 0 },
          { type: "ai_proposal", id: rejected.id, version: rejected.version },
        ],
      ),
    );
    assert.equal(repo.get("ai_proposal", rejected.id).status, "rejected", workState);

    assert.deepEqual(repo.get("task", "task-legacy"), before, workState);
    assert.equal(repo.list("work_receipt").length, 0, workState);
    // 採った報告は、案のまま作業の履歴として読める（Receiptは無い）。
    const model = deriveAgentWorkState({
      task: repo.get("task", "task-legacy"),
      proposals: repo.list("ai_proposal"),
      receipts: repo.list("work_receipt"),
    });
    const report = model.reports.find((entry) => entry.proposalId === accepted.id);
    assert.equal(report.proposalStatus, "accepted", workState);
    assert.equal(report.receiptId, null, workState);
    assert.equal("attention" in model, false);

    // 決めた案はもう一度決められない。作業報告ではない案はこの口で決めない。
    assert.throws(() => adoptWorkProposal(service, repo, repo.get("ai_proposal", accepted.id)));
    repo.save("ai_proposal", { id: "proposal-note", source: "mcp", payload_type: "notes" });
    assert.throws(
      () =>
        service.execute(
          envelope(
            "ApplyTaskWorkProposal",
            { proposalId: "proposal-note", decision: "accept" },
            "note-via-task-work",
            [{ type: "ai_proposal", id: "proposal-note", version: 1 }],
          ),
        ),
      /作業報告の案ではありません/,
    );
  }
});

// 委任の流れの受け口は外した。前の版の端末の送信待ちに残っても、知らない Command として断る。
test("外した委任の流れのCommandは、知らないCommandとして何も保存せずに断る（#755 束10b）", () => {
  const repo = repository();
  const service = new ApplicationCommandService(repo);
  createAiTask(service);
  const task = repo.get("task", "task-ai");
  for (const name of [
    "StartTaskWork",
    "AppendWorkReceipt",
    "ReportTaskDone",
    "ReportTaskBlocked",
    "AcceptTaskWork",
    "ReturnTaskWork",
    "ReassignTaskWork",
    "ReplyToAgentRequest",
    "DelegateTaskToAgent",
  ]) {
    assert.throws(
      () =>
        service.execute(
          envelope(name, { taskId: task.id }, `retired-${name}`, [
            { type: "task", id: task.id, version: task.version },
          ]),
        ),
      /Command名が不正です/,
      name,
    );
  }
  assert.deepEqual(repo.get("task", "task-ai"), task);
  assert.equal(repo.list("work_receipt").length, 0);
});
