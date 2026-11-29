// 古い AI の作業ログを畳む移行（#751 PR 4）。会話（agent_session）を、画面が今読んでいるカードと同じ
// 中身の記録（agent_work_record）へ一度だけ畳み、会話・会話の案・それらの来歴・結び付けを手元から
// 退かせる。送信済みの差分は行を消さずに封筒だけの空の差分へ書き換え、共有フォルダの同じファイルも
// 書き直す。ファイルは次の起動の VACUUM で縮める。同期の約束（2 台・3 台目）は agent-work-record の試験。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import {
  RETIRED_ENVELOPE_FIELDS,
  assertSyncPacket,
} from "../src/main/repositories/syncPacketContract.mjs";
import { derivedRootRevisionId } from "../src/main/repositories/derivedRecords.mjs";
import { SharedFolderSyncService } from "../src/main/services/sharedFolderSync.mjs";
import {
  planAgentSessionFold,
  runAgentSessionFoldOnce,
} from "../src/main/services/agentSessionFold.ts";
import { listAgentWorkCards } from "../src/shared/agentWorkCard.ts";

const TYPE = "agent_work_record";
const at = (clock) => `2026-11-14T${clock}:00.000Z`;

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-agent-session-fold-"));
  const opened = [];
  t.after(async () => {
    for (const close of opened.reverse()) await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    open(name = "device") {
      const db = new WorkspaceDatabase(path.join(dir, name, "research-desk.sqlite"));
      opened.push(() => db.db.open && db.db.close());
      return db;
    },
    sync(db, name) {
      const sync = new SharedFolderSyncService(
        db,
        () => {},
        path.join(dir, name, "attachments", "markdown-images"),
        path.join(dir, name, "attachments", "capture-images"),
      );
      opened.push(() => sync.stop());
      return sync;
    },
  };
}

/** index.ts の起動時配線と同じ形の repository adapter。 */
function repositoryFor(db) {
  return {
    list: (type, includeDeleted) => db.list(type, includeDeleted),
    get: (type, id, includeDeleted) => db.get(type, id, includeDeleted),
    agentSessionRetirementTargets: () => db.agentSessionRetirementTargets(),
    foldAgentSessions: (records, targets) => db.foldAgentSessions(records, targets),
    readRetiredExportMark: (name) => db.readRetiredExportMark(name),
    markRetiredExportDone: (name, value) => db.markRetiredExportDone(name, value),
  };
}

function backupSpy(dir) {
  const calls = [];
  return {
    calls,
    backup: async () => {
      const filePath = path.join(dir, `backup-${calls.length + 1}.sqlite`);
      fs.writeFileSync(filePath, "backup");
      calls.push(filePath);
      return filePath;
    },
  };
}

function session(id, patch = {}) {
  return {
    id,
    started_at: at("08:00"),
    ended_at: at("09:00"),
    status: "completed",
    client_kind: "codex",
    source_session_id: `conversation-${id}`,
    request_events: [],
    response_checkpoints: [],
    intent: { summary: `依頼 ${id}` },
    outcome: {
      summary: `結果 ${id}`,
      changed_items: ["src/a.ts"],
      verification: ["試験"],
      remaining_work: [],
    },
    source: "ai_proposal",
    ...patch,
  };
}

function sessionReference(id, sessionId, type, target) {
  return {
    id,
    source_type: "agent_session",
    source_id: sessionId,
    target_type: type,
    target_id: target,
    relation_type: "worked_on",
    layer: "provenance",
    status: "asserted",
    origin: "system_action",
  };
}

function proposal(id, payloadType, payload) {
  return {
    id,
    source: "mcp",
    source_app: "codex",
    payload_type: payloadType,
    status: "accepted",
    received_at: at("09:00"),
    created_at: at("09:00"),
    payload,
  };
}

/** 来歴 1 件。ID を渡さないと、古い形の来歴は同じ重複の鍵で 1 件にまとめられる。 */
function event(entityType, entityId) {
  return {
    id: `event-${entityType}-${entityId}`,
    entity_type: entityType,
    entity_id: entityId,
    changed_at: at("09:05"),
    change_type: "updated",
    source: "manual",
  };
}

/** 退かせる物と残す物を混ぜた手元。 */
function seed(db) {
  db.save("repository_context", { id: "repo-a", label: "repo-a", local_path: "C:/repo-a" });
  db.save("working_copy", {
    id: "copy-a",
    repository_context_id: "repo-a",
    device_id: "device-home",
    storage_root_id: "root-projects",
    active: true,
  });
  db.save("project", { id: "theme-a", name: "テーマ A", state: "active" });
  db.save("project", { id: "theme-b", name: "テーマ B", state: "active" });
  db.save("task", {
    id: "task-a",
    title: "Task A",
    state: "todo",
    priority: "normal",
    project_id: "theme-b",
  });
  db.save("task", { id: "task-other", title: "別の Task", state: "todo", priority: "normal" });

  db.save("agent_session", session("s-linked"));
  db.save("reference", sessionReference("ref-theme", "s-linked", "project", "theme-a"));
  db.save("reference", sessionReference("ref-task", "s-linked", "task", "task-a"));
  db.save("reference", sessionReference("ref-copy", "s-linked", "working_copy", "copy-a"));
  // 長い会話の ID と、端末の場所の形の「変えた物」は、記録の欄の決まりに合わせて直す。
  db.save(
    "agent_session",
    session("s-odd", {
      source_session_id: "x".repeat(300),
      outcome: {
        summary: "結果",
        changed_items: ["src/kept.ts", "C:/Users/someone/private.ts"],
      },
    }),
  );
  db.save("agent_session", session("s-erased"));
  db.remove("agent_session", "s-erased");
  // AI が書いた記録が範囲を覆っていて、画面が隠している会話。畳まずに退かせる。
  db.save(
    "agent_session",
    session("s-covered", { client_kind: "claude_code", source_session_id: "conv-covered" }),
  );
  db.save(TYPE, {
    id: "record-covering",
    started_at: at("08:00"),
    ended_at: at("09:00"),
    client_kind: "claude_code",
    client_label: null,
    model_label: null,
    source_session_id: "conv-covered",
    theme_ids: [],
    task_ids: [],
    repository_context_ids: [],
    intent: null,
    summary: "AI が書いた記録",
    changed: [],
    changed_more: 0,
    verified: [],
    remaining: [],
    status: "done",
    notice: null,
    basis: "ai_report",
    written_by: "claude-code",
    request_fingerprint: null,
  });

  db.save(
    "ai_proposal",
    proposal("p-session", "agent_sessions", {
      agent_sessions: [{ action: "capture", session: session("s-linked"), references: [] }],
    }),
  );
  db.save(
    "ai_proposal",
    proposal("p-task-work", "task_work", {
      task_work: [
        {
          task_id: "task-other",
          expected_version: 1,
          caller: "Codex",
          action: "progress",
          summary: "進めた",
          reported_at: at("09:00"),
        },
      ],
    }),
  );
  db.save("reference", {
    id: "ref-keep",
    source_type: "task",
    source_id: "task-a",
    target_type: "task",
    target_id: "task-other",
    relation_type: "related_to",
    layer: "operational",
    status: "asserted",
  });
  return {
    sessionEvent: db.save("change_event", event("agent_session", "s-linked")).id,
    proposalEvent: db.save("change_event", event("ai_proposal", "p-session")).id,
    referenceEvent: db.save("change_event", event("reference", "ref-theme")).id,
    keptProposalEvent: db.save("change_event", event("ai_proposal", "p-task-work")).id,
    keptTaskEvent: db.save("change_event", event("task", "task-a")).id,
    keptReferenceEvent: db.save("change_event", event("reference", "ref-keep")).id,
  };
}

const cardsOf = (db) =>
  listAgentWorkCards({
    records: db.list(TYPE),
    sessions: db.list("agent_session"),
    references: db.list("reference"),
    working_copies: db.list("working_copy"),
    tasks: db.list("task"),
  });

/** 移行の前後で変わってよいのは、どこから読んだかの印と書き手、古い会話にしか無い印だけ。 */
function comparable(card) {
  const {
    origin: _origin,
    written_by: _writtenBy,
    running: _running,
    end_recorded: _endRecorded,
    ...rest
  } = card;
  return rest;
}

const outboxRows = (db) =>
  db.db
    .prepare(
      "SELECT change_id, device_sequence, payload_json, published_at FROM sync_outbox ORDER BY device_sequence",
    )
    .all();

test("畳む: 記録の中身は画面のカードと同じ。ID は会話と同じで、消した会話は消した記録になる", async (t) => {
  const env = temporary(t);
  const db = env.open();
  seed(db);
  const before = cardsOf(db);
  const result = await runAgentSessionFoldOnce({
    repository: repositoryFor(db),
    backup: backupSpy(env.dir).backup,
  });
  assert.equal(result.state, "done");
  assert.equal(result.folded, 3);
  assert.equal(result.folded_deleted, 1);
  assert.equal(result.covered, 1);
  assert.equal(result.unfoldable, 0);

  // 画面に並ぶ物は変わらない（長い会話の ID と、端末の場所の形の名前だけは記録の決まりに直る）。
  const after = new Map(cardsOf(db).map((card) => [card.id, card]));
  assert.equal(after.size, before.length);
  for (const card of before) {
    const next = after.get(card.id);
    assert.ok(next, card.id);
    assert.equal(next.origin, "record");
    if (card.id !== "s-odd") assert.deepEqual(comparable(next), comparable(card));
  }
  const linked = db.get(TYPE, "s-linked");
  assert.equal(linked.basis, "folded");
  assert.equal(linked.written_by, "migration");
  assert.equal(linked.request_fingerprint, null);
  // 結び付け（Theme・Task・作業場所 → リポジトリ）と、Task の Theme を持つ。
  assert.deepEqual(linked.theme_ids, ["theme-a", "theme-b"]);
  assert.deepEqual(linked.task_ids, ["task-a"]);
  assert.deepEqual(linked.repository_context_ids, ["repo-a"]);
  assert.equal(
    db.syncHead(TYPE, "s-linked"),
    derivedRootRevisionId(TYPE, db.get(TYPE, "s-linked", true)),
  );

  const odd = db.get(TYPE, "s-odd");
  assert.equal(odd.source_session_id.length <= 200, true);
  assert.deepEqual(odd.changed, ["src/kept.ts"]);
  assert.equal(odd.changed_more, 1);

  // 本人が消した会話は、消した記録として残る（画面には出ない。拾い上げが拾い直さない）。
  assert.ok(db.get(TYPE, "s-erased", true).deleted_at);
  assert.equal(db.get(TYPE, "s-erased"), null);
  assert.equal(after.has("s-erased"), false);
  // 隠れていた会話は畳まない。
  assert.equal(db.get(TYPE, "s-covered", true), null);
  assert.equal(db.list("agent_session", true).length, 0);
});

test("退かせる: 会話・会話の案・それらの来歴と結び付けだけを消し、ほかの案・来歴・結び付けは残す", (t) => {
  const env = temporary(t);
  const db = env.open();
  const events = seed(db);
  const before = Object.fromEntries(
    ["ai_proposal", "change_event", "reference", "task", "project", "repository_context"].map(
      (type) => [type, db.list(type, true).length],
    ),
  );
  const targets = db.agentSessionRetirementTargets();
  assert.deepEqual(targets.agent_session.sort(), ["s-covered", "s-erased", "s-linked", "s-odd"]);
  assert.deepEqual(targets.ai_proposal, ["p-session"]);
  assert.deepEqual(targets.reference.sort(), ["ref-copy", "ref-task", "ref-theme"]);
  // 会話を指す来歴は、会話の保存・消した時に出来た物も含む。
  assert.ok(targets.change_event.includes(events.sessionEvent));
  assert.ok(targets.change_event.includes(events.proposalEvent));
  assert.ok(targets.change_event.includes(events.referenceEvent));

  const written = db.foldAgentSessions(planAgentSessionFold(db).records);
  assert.deepEqual(written.retired, {
    agent_session: 4,
    ai_proposal: 1,
    change_event: targets.change_event.length,
    reference: 3,
  });
  assert.equal(db.list("ai_proposal", true).length, before.ai_proposal - 1);
  assert.ok(db.get("ai_proposal", "p-task-work"));
  assert.equal(db.list("reference", true).length, before.reference - 3);
  assert.ok(db.get("reference", "ref-keep"));
  assert.equal(
    db.list("change_event", true).length,
    before.change_event - targets.change_event.length,
  );
  for (const kept of [events.keptProposalEvent, events.keptTaskEvent, events.keptReferenceEvent])
    assert.ok(db.get("change_event", kept, true), kept);
  for (const type of ["task", "project", "repository_context"])
    assert.equal(db.list(type, true).length, before[type]);
  // 退かせた物の head も残さない。残す物の head は残る。
  for (const [type, ids] of Object.entries(targets))
    for (const id of ids) assert.equal(db.syncHead(type, id), "", `${type}:${id}`);
  assert.notEqual(db.syncHead("ai_proposal", "p-task-work"), "");
  assert.notEqual(db.syncHead("task", "task-a"), "");
});

test("退かせる: 送信済みの差分は行も連番も残し、退かせた物の行だけを封筒の空の差分にして未公開に戻す", (t) => {
  const env = temporary(t);
  const db = env.open();
  seed(db);
  db.db.prepare("UPDATE sync_outbox SET published_at = ?").run(at("10:00"));
  const targets = db.agentSessionRetirementTargets();
  const targetKeys = new Set(
    Object.entries(targets).flatMap(([type, ids]) => ids.map((id) => `${type}:${id}`)),
  );
  const before = outboxRows(db);
  const written = db.foldAgentSessions(planAgentSessionFold(db).records);
  const after = outboxRows(db);
  // 行は消さない（畳んだ記録の差分が 3 つ増えるだけ）。
  assert.deepEqual(
    after.slice(0, before.length).map((row) => [row.change_id, row.device_sequence]),
    before.map((row) => [row.change_id, row.device_sequence]),
  );
  assert.equal(after.length, before.length + 3);
  let retired = 0;
  for (const [index, row] of before.entries()) {
    const original = JSON.parse(row.payload_json);
    const next = after[index];
    if (!targetKeys.has(`${original.entityType}:${original.entityId}`)) {
      assert.equal(next.payload_json, row.payload_json);
      assert.equal(next.published_at, row.published_at);
      continue;
    }
    retired += 1;
    const envelope = JSON.parse(next.payload_json);
    // 封筒の欄のうち、元の差分が持っていた物だけが残る（目印 opId・baseSeq は #841 より前の差分には無い）。
    const kept = RETIRED_ENVELOPE_FIELDS.filter((field) => original[field] !== undefined);
    assert.deepEqual(Object.keys(envelope).sort(), [...kept, "retired"].sort());
    for (const field of RETIRED_ENVELOPE_FIELDS)
      assert.deepEqual(envelope[field], original[field], field);
    assert.equal(envelope.retired, true);
    assert.doesNotThrow(() => assertSyncPacket(envelope, db.workspaceId));
    assert.equal(next.published_at, null);
  }
  assert.ok(retired > 0);
  assert.equal(written.outbox_retired, retired);
  // 畳んだ記録の差分は、中身から決めた版の ID の最初の版が 1 件ずつ。
  for (const row of after.slice(before.length)) {
    const packet = JSON.parse(row.payload_json);
    assert.equal(packet.entityType, TYPE);
    assert.equal(packet.revisionId, derivedRootRevisionId(TYPE, packet.entity));
    assert.equal(packet.changeId, packet.revisionId);
    assert.deepEqual(packet.parentRevisionIds, []);
  }
});

test("二度目は何もしない（控えも取らない）。後から届いた会話と来歴は、次の起動で畳んで退かせる", async (t) => {
  const env = temporary(t);
  const db = env.open();
  seed(db);
  const spy = backupSpy(env.dir);
  const run = () => runAgentSessionFoldOnce({ repository: repositoryFor(db), backup: spy.backup });
  assert.equal((await run()).state, "done");
  assert.equal(spy.calls.length, 1);
  const outboxAfter = outboxRows(db);
  const entitiesAfter = db.db.prepare("SELECT * FROM entities ORDER BY entity_type, id").all();
  assert.deepEqual(await run(), { state: "nothing" });
  assert.equal(spy.calls.length, 1);
  assert.deepEqual(outboxRows(db), outboxAfter);
  assert.deepEqual(
    db.db.prepare("SELECT * FROM entities ORDER BY entity_type, id").all(),
    entitiesAfter,
  );

  // 古い版の端末から、会話と、その来歴が後で届く（届いた物は自端末の送信履歴に入らない）。
  const other = "00000000-0000-4000-8000-0000000000bb";
  const packet = (sequence, entityType, entity) => ({
    format: "tasken-sync-change",
    formatVersion: 1,
    workspaceId: db.workspaceId,
    changeId: `00000000-0000-4000-8000-00000000000${sequence}`,
    revisionId: `00000000-0000-4000-8000-00000000000${sequence}`,
    parentRevisionIds: [],
    deviceId: other,
    deviceSequence: sequence,
    entityType,
    entityId: entity.id,
    entity: {
      created_at: at("09:00"),
      updated_at: at("09:00"),
      deleted_at: null,
      device_id: other,
      version: 1,
      ...entity,
    },
    createdAt: at("09:00"),
  });
  db.applySyncPacket(packet(1, "agent_session", session("s-late")));
  // 既に畳んだ会話が、古い端末から更新として届いた。記録はあるので畳まず、会話だけを退かせる。
  db.applySyncPacket(packet(2, "agent_session", session("s-linked")));
  db.applySyncPacket(
    packet(3, "change_event", { ...event("agent_session", "s-late"), id: "e-late" }),
  );
  const late = await run();
  assert.equal(late.state, "done");
  assert.equal(late.folded, 1);
  assert.equal(late.existing, 1);
  assert.deepEqual(late.retired, {
    agent_session: 2,
    ai_proposal: 0,
    change_event: 1,
    reference: 0,
  });
  assert.equal(db.get(TYPE, "s-late").summary, "結果 s-late");
  assert.equal(db.list("agent_session", true).length, 0);
  assert.equal(db.get("change_event", "e-late", true), null);
  assert.deepEqual(await run(), { state: "nothing" });
});

test("控えが取れない・同期が追いついていない時は何もしない。控えは同じ組なら取り直さない", async (t) => {
  const env = temporary(t);
  const db = env.open();
  seed(db);
  const snapshot = () => ({
    entities: db.db.prepare("SELECT COUNT(*) AS count FROM entities").get().count,
    outbox: outboxRows(db),
  });
  const before = snapshot();
  const failed = await runAgentSessionFoldOnce({
    repository: repositoryFor(db),
    backup: async () => null,
  });
  assert.deepEqual(failed, { state: "backup_failed", pending: 4 });
  const behind = await runAgentSessionFoldOnce({
    repository: repositoryFor(db),
    backup: async () => assert.fail("追いついていない時は控えも取らない"),
    isCaughtUp: async () => false,
  });
  assert.deepEqual(behind, { state: "not_caught_up", pending: 4 });
  assert.deepEqual(snapshot(), before);

  // 控えを取った後に畳めなかった（ここでは書く所で失敗させる）。次は同じ控えを使い回す。
  const spy = backupSpy(env.dir);
  const broken = {
    ...repositoryFor(db),
    foldAgentSessions: () => {
      throw Object.assign(new Error("disk"), { code: "SQLITE_FULL" });
    },
  };
  assert.deepEqual(await runAgentSessionFoldOnce({ repository: broken, backup: spy.backup }), {
    state: "error",
  });
  assert.deepEqual(snapshot(), before);
  assert.equal(
    (await runAgentSessionFoldOnce({ repository: repositoryFor(db), backup: spy.backup })).state,
    "done",
  );
  assert.equal(spy.calls.length, 1);
});

test("縮める: 退かせた起動で印を付け、次に開いた時に一度だけ VACUUM してファイルを縮める", (t) => {
  const env = temporary(t);
  const db = env.open();
  seed(db);
  // 縮んだことが分かる大きさにする（中身の大きい会話の案）。
  for (let index = 0; index < 40; index += 1)
    db.save(
      "ai_proposal",
      proposal(`p-bulk-${index}`, "agent_sessions", {
        agent_sessions: [
          {
            action: "capture",
            session: session(`s-bulk-${index}`, {
              outcome: { summary: "長".repeat(7000) },
            }),
            references: [],
          },
        ],
      }),
    );
  assert.equal(db.compactIfRequested(), null);
  db.foldAgentSessions(planAgentSessionFold(db).records);
  const compaction = db.compactIfRequested();
  assert.equal(compaction.state, "done");
  assert.ok(compaction.after < compaction.before, JSON.stringify(compaction));
  assert.equal(db.compactIfRequested(), null);
  // 何も退かせなかった時は印を付けない。
  db.foldAgentSessions([]);
  assert.equal(db.compactIfRequested(), null);
});

test("共有フォルダ: 空にした差分は、封筒が同じ自端末のファイルだけを書き直す。違えば止める", async (t) => {
  const env = temporary(t);
  const shared = path.join(env.dir, "shared");
  const first = env.open("first");
  const second = env.open("second");
  const firstSync = env.sync(first, "first");
  const secondSync = env.sync(second, "second");
  await firstSync.configure(shared);
  await secondSync.configure(shared);
  first.save("agent_session", session("s-1"));
  first.save("agent_session", session("s-2"));
  second.save("agent_session", session("s-3"));
  for (let round = 0; round < 3; round += 1) {
    await firstSync.syncNow();
    await secondSync.syncNow();
  }
  const firstDirectory = path.join(shared, "devices", first.deviceId);
  const secondDirectory = path.join(shared, "devices", second.deviceId);
  const read = (directory) =>
    Object.fromEntries(
      fs
        .readdirSync(directory)
        .filter((name) => /^\d{12}-/.test(name))
        .map((name) => [name, fs.readFileSync(path.join(directory, name), "utf8")]),
    );
  const secondFiles = read(secondDirectory);
  const sessionFiles = Object.entries(read(firstDirectory))
    .filter(([, body]) => JSON.parse(body).entityType === "agent_session")
    .sort(([left], [right]) => left.localeCompare(right));
  assert.equal(sessionFiles.length, 2);

  first.foldAgentSessions(planAgentSessionFold(first).records);
  // 片方のファイルを、封筒の違う物（別の記録の差分）にすり替えておく。
  const [tamperedName, tamperedBody] = sessionFiles[1];
  fs.writeFileSync(
    path.join(firstDirectory, tamperedName),
    JSON.stringify({ ...JSON.parse(tamperedBody), entityId: "someone-else" }),
  );
  await assert.rejects(firstSync.syncNow(), /一致しません/);
  // 封筒が同じファイルは、止まる前に空の差分へ書き直してある。
  const [rewrittenName] = sessionFiles[0];
  const rewritten = JSON.parse(fs.readFileSync(path.join(firstDirectory, rewrittenName), "utf8"));
  assert.equal(rewritten.retired, true);
  assert.equal(rewritten.entity, undefined);

  // すり替えを戻すと、残りも書き直して進む。ほかの端末のファイルには触らない。
  fs.writeFileSync(path.join(firstDirectory, tamperedName), tamperedBody);
  await firstSync.syncNow();
  for (const [name] of sessionFiles) {
    const body = JSON.parse(fs.readFileSync(path.join(firstDirectory, name), "utf8"));
    assert.equal(body.retired, true, name);
  }
  assert.deepEqual(read(secondDirectory), secondFiles);
  assert.equal(first.syncPendingCount(), 0);
  // 受け手は空の差分を飛ばして連番を進める。受け手の会話は受け手の移行が退かせる。
  await secondSync.syncNow();
  assert.equal(secondSync.status().state, "idle");
  assert.ok(second.get("agent_session", "s-1"));
  assert.ok(second.get(TYPE, "s-1"));

  // 空の差分でない差分が食い違う時は、今までどおり止める。
  const live = first.save("task", { id: "task-x", title: "x", state: "todo", priority: "normal" });
  await firstSync.syncNow();
  const liveName = fs
    .readdirSync(firstDirectory)
    .find((name) => fs.readFileSync(path.join(firstDirectory, name), "utf8").includes('"task-x"'));
  first.db.prepare("UPDATE sync_outbox SET published_at = NULL").run();
  const liveBody = JSON.parse(fs.readFileSync(path.join(firstDirectory, liveName), "utf8"));
  fs.writeFileSync(
    path.join(firstDirectory, liveName),
    JSON.stringify({ ...liveBody, entity: { ...liveBody.entity, title: "changed" } }),
  );
  await assert.rejects(firstSync.syncNow(), /一致しません/);
  assert.ok(live);
});

/** 古い版の端末から届いた差分（届いた物は自端末の送信履歴に入らない）。 */
function arrive(db, sequence, entityType, entity) {
  const other = "00000000-0000-4000-8000-0000000000cc";
  const id = `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
  return db.applySyncPacket({
    format: "tasken-sync-change",
    formatVersion: 1,
    workspaceId: db.workspaceId,
    changeId: id,
    revisionId: id,
    parentRevisionIds: [],
    deviceId: other,
    deviceSequence: sequence,
    entityType,
    entityId: entity.id,
    entity: {
      created_at: at("09:00"),
      updated_at: at("09:00"),
      deleted_at: null,
      device_id: other,
      version: 1,
      ...entity,
    },
    createdAt: at("09:00"),
  });
}

function sessionProposal(id, status, sessions, patch = {}) {
  return {
    ...proposal(id, "agent_sessions", {
      agent_sessions: sessions.map((entry) => ({
        action: "capture",
        session: entry,
        references: [],
      })),
    }),
    status,
    ...patch,
  };
}

test("採用待ちの案の会話も畳む。退けた案・消した案にだけある会話は畳まない。会話の行があれば行を取る", async (t) => {
  const env = temporary(t);
  const db = env.open();
  db.save("agent_session", session("s-row", { outcome: { summary: "行の結果" } }));
  db.save(
    "ai_proposal",
    sessionProposal(
      "p-pending-old",
      "pending",
      [session("s-pending", { outcome: { summary: "古い案" } })],
      {
        created_at: at("09:00"),
      },
    ),
  );
  db.save(
    "ai_proposal",
    sessionProposal(
      "p-pending",
      "pending",
      [
        session("s-pending", { outcome: { summary: "新しい案" } }),
        // 行と同じ ID の会話は、行を取る（日誌と同じ）。
        session("s-row", { outcome: { summary: "案の結果" } }),
      ],
      { created_at: at("10:00") },
    ),
  );
  db.save("ai_proposal", sessionProposal("p-rejected", "rejected", [session("s-rejected")]));
  db.save("ai_proposal", sessionProposal("p-erased", "pending", [session("s-erased-proposal")]));
  db.remove("ai_proposal", "p-erased");
  // AI が書いた記録が範囲を覆う会話は、案の会話でも畳まない（同じ作業を 2 枚にしない）。
  db.save(
    "ai_proposal",
    sessionProposal("p-covered", "pending", [
      session("s-pending-covered", { client_kind: "claude_code", source_session_id: "conv-p" }),
    ]),
  );
  db.save(TYPE, {
    id: "record-covering-p",
    started_at: at("08:00"),
    ended_at: at("09:00"),
    client_kind: "claude_code",
    client_label: null,
    model_label: null,
    source_session_id: "conv-p",
    theme_ids: [],
    task_ids: [],
    repository_context_ids: [],
    intent: null,
    summary: "AI が書いた記録",
    changed: [],
    changed_more: 0,
    verified: [],
    remaining: [],
    status: "done",
    notice: null,
    basis: "ai_report",
    written_by: "claude-code",
    request_fingerprint: null,
  });
  const logs = [];
  const result = await runAgentSessionFoldOnce({
    repository: repositoryFor(db),
    backup: backupSpy(env.dir).backup,
    log: (_level, message) => logs.push(message),
  });
  assert.equal(result.state, "done");
  assert.equal(result.folded, 2);
  assert.equal(result.pending_sessions, 2);
  assert.equal(result.pending_folded, 1);
  assert.equal(result.covered, 1);
  assert.equal(result.rejected_only, 1);
  assert.match(logs.join("\n"), /pending_folded=1 rejected_only=1/);
  assert.equal(db.get(TYPE, "s-pending").summary, "新しい案");
  assert.equal(db.get(TYPE, "s-row").summary, "行の結果");
  assert.equal(db.get(TYPE, "s-rejected", true), null);
  assert.equal(db.get(TYPE, "s-erased-proposal", true), null);
  assert.equal(db.get(TYPE, "s-pending-covered", true), null);
  // 案の会話の記録の時刻は案から決まる（端末の時計で決めない）。
  assert.equal(db.get(TYPE, "s-pending").created_at, at("10:00"));
  // 案は全部退かせる（会話の案だけ）。
  assert.equal(
    db.list("ai_proposal", true).filter((entry) => entry.payload_type === "agent_sessions").length,
    0,
  );
});

test("畳んだ後に古い版の端末で消された会話が届けば、記録もふつうの道で消し、他の端末へ届ける", async (t) => {
  const env = temporary(t);
  const db = env.open();
  db.save("agent_session", session("s-1"));
  const spy = backupSpy(env.dir);
  const run = () => runAgentSessionFoldOnce({ repository: repositoryFor(db), backup: spy.backup });
  assert.equal((await run()).folded, 1);
  assert.ok(db.get(TYPE, "s-1"));
  const outboxBefore = outboxRows(db).length;

  arrive(db, 1, "agent_session", { ...session("s-1"), deleted_at: at("11:00") });
  // 会話を持ち続ける端末（NAS の replica）でも、消した記録と同じ ID の会話は並べない。
  assert.deepEqual(
    listAgentWorkCards({
      records: db.list(TYPE, true),
      sessions: [{ ...session("s-1"), updated_at: at("09:00") }],
    }).map((card) => card.id),
    ["s-1"],
  );
  const result = await run();
  assert.equal(result.records_deleted, 1);
  assert.equal(result.retired.agent_session, 1);
  assert.equal(db.get(TYPE, "s-1"), null);
  assert.ok(db.get(TYPE, "s-1", true).deleted_at);
  const added = outboxRows(db).slice(outboxBefore);
  assert.equal(added.length, 1);
  const packet = JSON.parse(added[0].payload_json);
  assert.equal(packet.entityType, TYPE);
  assert.ok(packet.entity.deleted_at);
  assert.equal(
    listAgentWorkCards({ records: db.list(TYPE, true), sessions: [session("s-1")] }).length,
    0,
  );
  // 記録が既に消されていれば、もう一度は消さない。
  arrive(db, 2, "agent_session", { ...session("s-1"), deleted_at: at("12:00") });
  assert.equal((await run()).records_deleted, 0);
});

test("控えを取る間に届いた会話は、その回では畳まず退かせない。次の回で控えを取り直してから退かせる", async (t) => {
  const env = temporary(t);
  const db = env.open();
  db.save("agent_session", session("s-before"));
  const calls = [];
  const backup = async () => {
    calls.push("backup");
    // 控えを取っている間に、同期で会話と、会話の案が届く。
    if (calls.length === 1) {
      arrive(db, 1, "agent_session", session("s-during"));
      arrive(
        db,
        2,
        "ai_proposal",
        sessionProposal("p-during", "pending", [session("s-during-proposal")]),
      );
    }
    const filePath = path.join(env.dir, `backup-${calls.length}.sqlite`);
    fs.writeFileSync(filePath, "backup");
    return filePath;
  };
  const first = await runAgentSessionFoldOnce({ repository: repositoryFor(db), backup });
  assert.equal(first.folded, 1);
  assert.equal(first.retired.agent_session, 1);
  assert.ok(db.get("agent_session", "s-during"));
  assert.ok(db.get("ai_proposal", "p-during"));
  assert.equal(db.get(TYPE, "s-during", true), null);
  const second = await runAgentSessionFoldOnce({ repository: repositoryFor(db), backup });
  assert.equal(calls.length, 2);
  assert.equal(second.folded, 2);
  assert.equal(db.get("agent_session", "s-during", true), null);
  assert.equal(db.get("ai_proposal", "p-during", true), null);
  assert.ok(db.get(TYPE, "s-during-proposal"));
});

/** 自端末の会話の差分を 2 つ公開してから畳み、書き直しを待つ状態にする。 */
async function publishedThenFolded(t) {
  const env = temporary(t);
  const shared = path.join(env.dir, "shared");
  const first = env.open("first");
  const second = env.open("second");
  const firstSync = env.sync(first, "first");
  const secondSync = env.sync(second, "second");
  await firstSync.configure(shared);
  await secondSync.configure(shared);
  first.save("agent_session", session("s-1"));
  first.save("agent_session", session("s-2"));
  await firstSync.syncNow();
  await secondSync.syncNow();
  first.foldAgentSessions(planAgentSessionFold(first).records);
  const directory = path.join(shared, "devices", first.deviceId);
  const sessionFiles = fs
    .readdirSync(directory)
    .filter((name) => /^\d{12}-/.test(name))
    .filter(
      (name) =>
        JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")).entityType ===
        "agent_session",
    )
    .sort();
  return { env, first, second, firstSync, secondSync, directory, sessionFiles };
}

const isRetiredFile = (directory, name) =>
  JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")).retired === true;

test("共有フォルダ: 空の差分の書き直しで置き換えられないファイル（EPERM）は後へ回し、同期は止めない", async (t) => {
  const { first, second, firstSync, secondSync, directory, sessionFiles } =
    await publishedThenFolded(t);
  const locked = path.join(directory, sessionFiles[0]);
  // 読み取り専用のファイルへの置き換えは、Windows では EPERM になる（同期ソフトが掴んだ時と同じ失敗）。
  fs.chmodSync(locked, 0o444);
  t.after(() => fs.existsSync(locked) && fs.chmodSync(locked, 0o666));
  // 書き直しの後ろに続く、ふつうの差分も公開され、取り込みも止まらない。
  first.save("task", { id: "task-after", title: "後の Task", state: "todo", priority: "normal" });
  await firstSync.syncNow();
  assert.equal(firstSync.status().state, "idle");
  assert.equal(isRetiredFile(directory, sessionFiles[0]), false);
  assert.equal(isRetiredFile(directory, sessionFiles[1]), true);
  assert.equal(first.syncPendingCount(), 1);
  // 置き換えに失敗した書きかけ（.tmp）を残さない。
  assert.deepEqual(
    fs.readdirSync(directory).filter((name) => name.endsWith(".tmp")),
    [],
  );
  await secondSync.syncNow();
  assert.ok(second.get("task", "task-after"));
  // 掴みが外れれば、次の回で書き直して公開済みになる。
  fs.chmodSync(locked, 0o666);
  await firstSync.syncNow();
  assert.equal(isRetiredFile(directory, sessionFiles[0]), true);
  assert.equal(first.syncPendingCount(), 0);
});

test("共有フォルダ: 空の差分の書き直しで読めないファイル（壊れた・オンライン専用）は後へ回す。封筒の食い違いは止める", async (t) => {
  const { first, firstSync, directory, sessionFiles } = await publishedThenFolded(t);
  fs.writeFileSync(path.join(directory, sessionFiles[0]), "{ not json");
  await firstSync.syncNow();
  assert.equal(firstSync.status().state, "idle");
  assert.equal(isRetiredFile(directory, sessionFiles[1]), true);
  assert.equal(first.syncPendingCount(), 1);
  // 読める形に戻った（運び終えた）ファイルが別の差分の封筒なら、今までどおり止める。
  const other = JSON.parse(fs.readFileSync(path.join(directory, sessionFiles[1]), "utf8"));
  fs.writeFileSync(
    path.join(directory, sessionFiles[0]),
    JSON.stringify({ ...other, retired: undefined, entityId: "someone-else" }),
  );
  await assert.rejects(firstSync.syncNow(), /一致しません/);
});
