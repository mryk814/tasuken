import { nodeExecPath } from "./helpers/childProcessNode.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { build } from "esbuild";
import { buildMcpBridge } from "../scripts/build-mcp-bridge.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import {
  SharedFolderSyncService,
  SYNC_PACKET_FILE_PATTERN,
} from "../src/main/services/sharedFolderSync.mjs";
import { TaskenCoreClient } from "../src/main/mcp/taskenCoreClient.mjs";
import { canonicalMarkdownBindingFromProperties } from "../src/shared/canonicalMarkdown.mjs";
import { createHash } from "node:crypto";

const bundles = fs.mkdtempSync(path.join(process.cwd(), ".ai-creation-test-"));
after(() => fs.rmSync(bundles, { recursive: true, force: true }));
const mcpDirectory = path.join(bundles, "mcp");
await buildMcpBridge({ outDir: mcpDirectory });
await build({
  stdin: {
    contents: `
    export { startTaskenHeadlessCore } from "./src/main/headless/taskenHeadlessCore.ts";
    export { WorkspaceService } from "./src/main/services/workspaceService.ts";
    export { ApplicationCommandService } from "./src/main/services/applicationCommandService.ts";
    export { AiItemCreationService } from "./src/main/core/services/aiItemCreationService.ts";
    export { createAiItemCreationPort } from "./src/main/composition/aiItemCreationPort.ts";
    export { TaskenCoreRuntime } from "./src/main/composition/taskenCoreRuntime.ts";
  `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  alias: { electron: path.resolve("src/main/headless/electronUnavailable.ts") },
  outfile: path.join(bundles, "core.mjs"),
  logLevel: "silent",
});
const {
  startTaskenHeadlessCore,
  WorkspaceService,
  ApplicationCommandService,
  AiItemCreationService,
  createAiItemCreationPort,
  TaskenCoreRuntime,
} = await import(pathToFileURL(path.join(bundles, "core.mjs")));

const request = (kind, key = kind) => ({
  kind,
  title: `${kind} from conversation`,
  body: "User's idea",
  caller: "dot",
  source_app: "test-dot",
  source_session: "conversation-1",
  idempotency_key: key,
  reason: "The user asked to keep this",
});

function temporary() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tasken-ai-create-"));
}
function open(dir) {
  const db = new WorkspaceDatabase(path.join(dir, "research-desk.sqlite"));
  db.loadWorkspace();
  return db;
}

test("explicit creation-only headless and actual stdio MCP: scope, persistence, retry, delete, old pending", async () => {
  const dir = temporary();
  let core, transport, client;
  const bootstrap = open(dir);
  bootstrap.save("ai_proposal", {
    id: "old-pending",
    source: "mcp",
    source_app: "old",
    payload_type: "notes",
    payload: { notes: [{ title: "Old", body: "pending" }] },
    status: "pending",
    received_at: new Date().toISOString(),
  });
  bootstrap.db.close();
  const connect = async (mode) => {
    core = await startTaskenHeadlessCore({ userDataPath: dir, writeMode: mode });
    transport = new StdioClientTransport({
      command: nodeExecPath,
      args: [path.join(mcpDirectory, "server.mjs")],
      env: { ...process.env, TASKEN_USER_DATA_DIR: dir, TASKEN_MCP_READ_ONLY: "0" },
      stderr: "pipe",
    });
    client = new Client({ name: "creation-test", version: "1" });
    await client.connect(transport);
  };
  const disconnect = async () => {
    await client?.close();
    await transport?.close();
    await core?.stop();
  };
  try {
    await connect("proposals");
    const legacyTools = (await client.listTools()).tools.map((t) => t.name);
    assert.equal(legacyTools.includes("tasken.create_task"), false);
    await assert.rejects(
      new TaskenCoreClient({ userDataPath: dir }).createAiItem(request("task")),
      (e) => e.code === "CAPABILITY_UNAVAILABLE",
    );
    await disconnect();
    await connect("create-only");
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert(names.includes("tasken.create_task"));
    assert(names.includes("tasken.create_note"));
    for (const name of [
      "tasken.update_task",
      "tasken.delete_task",
      "tasken.complete_task",
      "tasken.start_task_work",
    ])
      assert(!names.includes(name));
    const caps = (await client.callTool({ name: "tasken.get_capabilities", arguments: {} }))
      .structuredContent;
    assert.equal(caps.core.write_profile, "create-only");
    // Note提案は既定のwriteから外してopt-in（proposals_write）にした（#882）。
    // 直接作成（create_task / create_note / create_document）が既定。
    assert.equal(caps.writes.note_direct_create, true);
    assert.equal(caps.writes.document_create, true);
    assert.equal(caps.writes.note_edit, false);
    assert.equal(caps.writes.feed_reply, true);
    const coreClient = new TaskenCoreClient({ userDataPath: dir });
    for (const extra of [
      { workspace_id: "other" },
      { actor: { kind: "user" } },
      { task_id: "existing" },
      { state: "done" },
      { intended_executor: "ai_agent" },
      { canonical_path: "other.md" },
    ])
      await assert.rejects(
        coreClient.createAiItem({ ...request("task"), ...extra }),
        (e) => e.code === "VALIDATION_FAILED",
      );
    const result = await Promise.all([
      coreClient.createAiItem(request("task")),
      coreClient.createAiItem(request("task")),
    ]);
    assert.equal(result[0].entity.id, result[1].entity.id);
    assert.deepEqual(result.map((r) => r.status).sort(), ["created", "duplicate"]);
    const { kind: _kind, ...args } = request("note");
    const noteCall = await client.callTool({ name: "tasken.create_note", arguments: args });
    assert(!noteCall.isError, JSON.stringify(noteCall));
    const note = noteCall.structuredContent;
    assert.equal(note.status, "created");
    assert.equal(note.entity.ai_seen_at, null);
    assert.equal(note.entity.ai_creation.caller, "dot");
    await assert.rejects(
      coreClient.createAiItem({ ...request("task"), title: "Different" }),
      (e) => e.code === "IDEMPOTENCY_CONFLICT",
    );
    const discovery = JSON.parse(fs.readFileSync(path.join(dir, "tasken-core.json"), "utf8"));
    const unauthorized = await fetch(discovery.origin + "/v1/commands/create-ai-item", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request("task")),
    });
    assert.equal(unauthorized.status, 401);
    const broad = await fetch(discovery.origin + "/v1/task/command", {
      method: "POST",
      headers: { authorization: `Bearer ${discovery.token}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(broad.status, 404);
    await disconnect();
    const db = open(dir);
    try {
      const task = db.get("task", result[0].entity.id);
      assert.equal(task.requester, "self");
      assert.equal(task.intended_executor, undefined);
      assert.equal(task.work_state, undefined);
      assert.equal(task.ai_authority, "ai_generated");
      assert.equal(db.list("schedule").length, 0);
      assert.equal(db.list("task").length, 1);
      assert.equal(db.list("note").length, 1);
      assert.equal(db.get("ai_proposal", "old-pending").status, "pending");
      const workspace = new WorkspaceService(db, dir, undefined, undefined, () => {
        throw Error("no images");
      });
      workspace.markAiItemSeen("task", task.id);
      assert(db.get("task", task.id).ai_seen_at);
      assert.equal(db.get("task", task.id).ai_authority, "ai_generated");
      assert.deepEqual(db.get("task", task.id).ai_creation, task.ai_creation);
      db.remove("task", task.id);
    } finally {
      db.db.close();
    }
    await connect("create-only");
    const replay = await new TaskenCoreClient({ userDataPath: dir }).createAiItem(request("task"));
    assert.equal(replay.status, "duplicate");
    assert(replay.entity.deleted_at);
    assert.equal(
      (await new TaskenCoreClient({ userDataPath: dir }).createAiItem(request("note"))).entity.id,
      note.entity.id,
    );
  } finally {
    await disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("canonical Note, file failure, DB-after-file recovery and existing delete/Undo", () => {
  const dir = temporary();
  const db = open(dir);
  const workspace = new WorkspaceService(db, dir, undefined, undefined, () => {
    throw Error("no images");
  });
  const commands = new ApplicationCommandService(db);
  const creator = () =>
    new AiItemCreationService(db, createAiItemCreationPort(commands, workspace));
  try {
    creator().execute(request("task", "personal-task"));
    // The same canonical root preference used by Desktop is used by headless creation.
    db.setPreference("artifactDirectory", path.join(dir, "notes"));
    const saved = creator().execute(request("note", "canonical"));
    const entity = db.get("note", saved.entity.id);
    const binding = canonicalMarkdownBindingFromProperties(entity.properties_json, {
      noteId: entity.id,
    });
    assert(binding, JSON.stringify(entity));
    assert.equal(binding.sync_state, "in_sync");
    assert(fs.readFileSync(binding.canonical_path, "utf8").includes("User's idea"));
    workspace.markAiItemSeen("note", entity.id);
    assert(db.get("note", entity.id).ai_seen_at);
    assert.equal(db.get("note", entity.id).ai_authority, "ai_generated");
    assert.deepEqual(db.get("note", entity.id).ai_creation, entity.ai_creation);
    workspace.removeEntity("note", entity.id);
    assert(db.get("note", entity.id, true).deleted_at);
    assert(creator().execute(request("note", "canonical")).entity.deleted_at);
    workspace.restoreEntity("note", entity.id);
    assert.equal(db.get("note", entity.id).ai_authority, "ai_generated");
    assert(fs.existsSync(binding.canonical_path));
    const originalWrite = workspace.writeAtomicText;
    workspace.writeAtomicText = function (p, ...rest) {
      if (p.endsWith(".md")) throw Error("injected file failure");
      return originalWrite.call(this, p, ...rest);
    };
    const failedFile = creator().execute(request("note", "file-failure"));
    assert.equal(failedFile.entity.canonical_sync_state, "internal_ahead");
    assert.equal(creator().execute(request("note", "file-failure")).status, "duplicate");
    workspace.writeAtomicText = originalWrite;
    const originalSave = db.saveMany;
    db.saveMany = () => {
      throw Error("DB after file failure");
    };
    assert.throws(() => creator().execute(request("note", "db-failure")), /DB after file failure/);
    db.saveMany = originalSave;
    const recovered = creator().execute(request("note", "db-failure"));
    assert.equal(recovered.status, "duplicate");
    assert.equal(recovered.entity.canonical_sync_state, "in_sync");
    assert.equal(db.list("note").length, 3);
  } finally {
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Note with task_id: created already linked to the Task, in the same commit", () => {
  const dir = temporary();
  const db = open(dir);
  db.save("theme", { id: "theme-work", name: "仕事" });
  const workspace = new WorkspaceService(db, dir, undefined, undefined, () => {
    throw Error("no images");
  });
  const commands = new ApplicationCommandService(db);
  const creator = () =>
    new AiItemCreationService(db, createAiItemCreationPort(commands, workspace));
  try {
    const task = creator().execute({ ...request("task", "host-task"), theme_id: "theme-work" });
    const linked = creator().execute({
      ...request("note", "linked-note"),
      task_id: task.entity.id,
    });
    // 応答には紐づけ先と、Taskから引き継いだThemeが返る。AI印と未確認は従来どおり。
    assert.equal(linked.entity.task_id, task.entity.id);
    assert.equal(linked.entity.theme_id, "theme-work");
    assert.equal(linked.entity.ai_seen_at, null);
    assert.equal(linked.entity.ai_creation.caller, "dot");
    // 関連はNoteと同じコミットで1件だけ。形は related_to / operational / system_action。
    const references = db.list("reference");
    assert.equal(references.length, 1);
    const reference = references[0];
    assert.equal(reference.source_type, "note");
    assert.equal(reference.source_id, linked.entity.id);
    assert.equal(reference.target_type, "task");
    assert.equal(reference.target_id, task.entity.id);
    assert.equal(reference.relation_type, "related_to");
    assert.equal(reference.origin, "system_action");
    assert.equal(reference.status, "asserted");
    // 関連の作成イベントも、作成コマンドの名で残る。
    const linkEvent = db
      .list("change_event")
      .find(
        (event) => event.entity_id === reference.id && event.event_kind === "reference_created",
      );
    assert(linkEvent);
    assert.equal(linkEvent.command_id, linked.entity.ai_creation.command_id);
    assert.equal(linkEvent.actor_kind, "ai_agent");
    // 再送はduplicateで、関連は増えない。
    const replay = creator().execute({
      ...request("note", "linked-note"),
      task_id: task.entity.id,
    });
    assert.equal(replay.status, "duplicate");
    assert.equal(replay.entity.task_id, task.entity.id);
    assert.equal(db.list("reference").length, 1);
    // task_idの無いNoteには関連が付かず、応答のtask_idはnull。
    const plain = creator().execute(request("note", "plain-note"));
    assert.equal(plain.entity.task_id, null);
    assert.equal(db.list("reference").length, 1);
    // 無いTask・削除済みのTaskは INVALID_REFERENCE で断り、Noteも作らない。
    assert.throws(
      () => creator().execute({ ...request("note", "missing"), task_id: "no-such-task" }),
      (error) => error.code === "INVALID_REFERENCE" && error.details?.field === "task_id",
    );
    const gone = creator().execute(request("task", "gone-task"));
    db.remove("task", gone.entity.id);
    assert.throws(
      () => creator().execute({ ...request("note", "gone"), task_id: gone.entity.id }),
      (error) => error.code === "INVALID_REFERENCE",
    );
    assert.equal(db.list("note").length, 2);
    // task_idはTask作成では断る（Noteだけの欄）。
    assert.throws(
      () => creator().execute({ ...request("task", "bad-kind"), task_id: task.entity.id }),
      /task_id/,
    );
    // 本人が関連を消した後の再送では、関連は復活せず、応答のtask_idもnullに戻る。
    db.remove("reference", reference.id);
    const afterRemoval = creator().execute({
      ...request("note", "linked-note"),
      task_id: task.entity.id,
    });
    assert.equal(afterRemoval.status, "duplicate");
    assert.equal(afterRemoval.entity.task_id, null);
    assert.equal(db.list("reference").length, 0);
  } finally {
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("headless: a Note created with task_id appears in get_task_context without adoption", async () => {
  const dir = temporary();
  let core;
  try {
    core = await startTaskenHeadlessCore({ userDataPath: dir, writeMode: "create-only" });
    const client = new TaskenCoreClient({ userDataPath: dir });
    const task = await client.createAiItem(request("task", "context-task"));
    const note = await client.createAiItem({
      ...request("note", "context-note"),
      task_id: task.entity.id,
    });
    assert.equal(note.entity.task_id, task.entity.id);
    const context = await client.getTaskContext({ task_id: task.entity.id });
    const related = context.related.notes.filter((entry) => entry.id === note.entity.id);
    assert.equal(related.length, 1);
    assert.equal(related[0].included_because, "asserted_relation");
  } finally {
    await core?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Desktop: 直接の書き込みは設定をその場で読み、Theme・期限・優先度・チェックリスト・今日を受ける", async () => {
  const dir = temporary();
  const db = open(dir);
  db.save("theme", { id: "theme-work", name: "仕事" });
  const workspace = new WorkspaceService(db, dir, undefined, undefined, () => {
    throw Error("no images");
  });
  const commands = new ApplicationCommandService(db);
  // Desktopと同じ配線: 入口は常に公開し、使えるかは本人の設定を要求のたびに読む。
  const runtime = new TaskenCoreRuntime(dir, db, (command) => commands.execute(command));
  runtime.enableAiItemCreation(createAiItemCreationPort(commands, workspace), {
    isEnabled: () => db.readPreference("aiDirectWriteEnabled") === true,
    scope: "any",
  });
  await runtime.start();
  let transport, client;
  const capabilities = async () =>
    (await client.callTool({ name: "tasken.get_capabilities", arguments: {} })).structuredContent;
  try {
    const core = new TaskenCoreClient({ userDataPath: dir });
    assert.equal((await core.inspect()).direct_write_enabled, false);
    await assert.rejects(
      core.createAiItem(request("task", "while-off")),
      (e) => e.code === "DIRECT_WRITE_DISABLED" && e.status === 403 && /設定/.test(e.next_action),
    );
    assert.equal(db.list("task").length, 0);
    transport = new StdioClientTransport({
      command: nodeExecPath,
      args: [path.join(mcpDirectory, "server.mjs")],
      env: { ...process.env, TASKEN_USER_DATA_DIR: dir, TASKEN_MCP_READ_ONLY: "0" },
      stderr: "pipe",
    });
    client = new Client({ name: "desktop-direct-write-test", version: "1" });
    await client.connect(transport);
    // 設定を変えても接続し直さずに使えるよう、無効の間も一覧には出し、使えない理由を返す。
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert(names.includes("tasken.create_task") && names.includes("tasken.create_note"));
    let caps = await capabilities();
    assert.equal(caps.core.write_profile, "full");
    assert.equal(caps.core.direct_write_enabled, false);
    assert.equal(caps.writes.task_create, false);
    assert.equal(
      caps.tools.find((tool) => tool.name === "tasken.create_task").reason,
      "disabled_in_settings",
    );

    db.setPreference("aiDirectWriteEnabled", true);
    caps = await capabilities();
    assert.equal(caps.core.direct_write_enabled, true);
    assert.equal(caps.writes.task_create, true);
    const { kind: _kind, ...taskArgs } = {
      ...request("task", "rich-task"),
      theme_id: "theme-work",
      priority: "high",
      schedule: { end_date: "2026-11-20" },
      today_date: "2026-11-11",
      reminder_at: "2026-11-16T09:00:00+09:00",
      checklist: ["下書き", "見直し"],
      place_reminder: { name: "三ノ宮", latitude: 34.6937, longitude: 135.1956, days: [1] },
    };
    const created = await client.callTool({ name: "tasken.create_task", arguments: taskArgs });
    assert(!created.isError, JSON.stringify(created));
    assert.equal(created.structuredContent.entity.theme_id, "theme-work");
    const task = db.get("task", created.structuredContent.entity.id);
    assert.equal(task.project_id, "theme-work");
    assert.equal(task.priority, "high");
    assert.equal(task.today_date, "2026-11-11");
    // 時刻の知らせ（#753）: 作る時に付けた時刻が、Task に載る。
    assert.equal(task.reminder_at, "2026-11-16T09:00:00+09:00");
    // 場所のリマインダー（#727）: 省いた半径は300m・時間帯は無しで、Taskに載る。
    assert.deepEqual(task.place_reminder, {
      name: "三ノ宮",
      latitude: 34.6937,
      longitude: 135.1956,
      radius_m: 300,
      days: [1],
      time_from: null,
      time_to: null,
    });
    assert.deepEqual(
      task.checklist_items.map((item) => [item.title, item.done]),
      [
        ["下書き", false],
        ["見直し", false],
      ],
    );
    assert.equal(task.ai_authority, "ai_generated");
    assert.equal(task.intended_executor, undefined);
    const schedule = db.list("schedule").find((entry) => entry.owner_id === task.id);
    assert.equal(schedule.end_date, "2026-11-20");
    assert.equal(schedule.start_date, null);
    assert.equal(schedule.date_kind, "deadline");
    const again = await client.callTool({ name: "tasken.create_task", arguments: taskArgs });
    assert.equal(again.structuredContent.status, "duplicate");
    assert.equal(db.list("schedule").length, 1);

    const missingTheme = await client.callTool({
      name: "tasken.create_task",
      arguments: { ...taskArgs, idempotency_key: "missing-theme", theme_id: "no-such-theme" },
    });
    assert.equal(missingTheme.isError, true);
    assert.equal(missingTheme.structuredContent.error.code, "INVALID_REFERENCE");

    const note = await core.createAiItem({
      ...request("note", "themed-note"),
      theme_id: "theme-work",
      note_type: "prompt",
    });
    assert.equal(db.get("note", note.entity.id).project_id, "theme-work");
    assert.equal(db.get("note", note.entity.id).note_type, "prompt");
    // 日報の日付は、提案の採用と同じ場所（Debriefが読むproperties_json.daily_report）に置く。
    const report = await core.createAiItem({
      ...request("note", "daily-report"),
      note_type: "report",
      report_date: "2026-11-10",
    });
    const reportNote = db.get("note", report.entity.id);
    assert.equal(reportNote.note_type, "report");
    assert.deepEqual(reportNote.properties_json.daily_report, { date: "2026-11-10" });
    assert.equal(reportNote.report_date, undefined);
    for (const extra of [{ priority: "high" }, { schedule: { end_date: "2026-11-20" } }])
      await assert.rejects(
        core.createAiItem({ ...request("note", "wrong-kind"), ...extra }),
        (e) => e.code === "VALIDATION_FAILED",
      );
    await assert.rejects(
      core.createAiItem({ ...request("task", "wrong-kind"), note_type: "memo" }),
      (e) => e.code === "VALIDATION_FAILED",
    );

    // 本人が止めたら、その場で断る（Coreは作り直さない）。
    db.setPreference("aiDirectWriteEnabled", false);
    await assert.rejects(
      core.createAiItem(request("task", "after-off")),
      (e) => e.code === "DIRECT_WRITE_DISABLED",
    );
    // 汎用のTask変更口はloopbackに出さない。
    const discovery = JSON.parse(fs.readFileSync(path.join(dir, "tasken-core.json"), "utf8"));
    const broad = await fetch(discovery.origin + "/v1/task/command", {
      method: "POST",
      headers: { authorization: `Bearer ${discovery.token}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(broad.status, 404);
  } finally {
    await client?.close();
    await transport?.close();
    await runtime.stop();
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NAS replica も Desktop と同じ欄を受ける（Task の Theme・日程など、Note の種類と日報の日付）", () => {
  const dir = temporary();
  const db = open(dir);
  db.save("theme", { id: "theme-work", name: "仕事" });
  const workspace = new WorkspaceService(db, dir, undefined, undefined, () => {
    throw Error("no images");
  });
  const service = new AiItemCreationService(
    db,
    createAiItemCreationPort(new ApplicationCommandService(db), workspace),
  );
  try {
    // Museの依頼（2026-11-12）: 作ってからchange_taskで直す二段にしない。
    const wide = service.execute({
      ...request("task", "nas-wide"),
      theme_id: "theme-work",
      priority: "high",
      schedule: { end_date: "2026-11-20" },
      today_date: "2026-11-11",
      checklist: ["a"],
    });
    const task = db.get("task", wide.entity.id);
    assert.equal(task.project_id, "theme-work");
    assert.equal(task.priority, "high");
    assert.equal(task.today_date, "2026-11-11");
    assert.deepEqual(
      task.checklist_items.map((item) => item.title),
      ["a"],
    );
    const schedule = db.list("schedule").find((entry) => entry.owner_id === task.id);
    assert.equal(schedule.end_date, "2026-11-20");
    // 案内に載る欄を一部の接続先だけが断らない（#721）。
    const report = service.execute({
      ...request("note", "nas-report"),
      note_type: "report",
      report_date: "2026-11-10",
    });
    const note = db.get("note", report.entity.id);
    assert.equal(note.note_type, "report");
    assert.deepEqual(note.properties_json.daily_report, { date: "2026-11-10" });
    const saved = service.execute(request("task", "nas-basic"));
    assert.equal(db.get("task", saved.entity.id).project_id, "theme-personal-default");
  } finally {
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("creation-only replica joins while empty and publishes personal Task/Note to Desktop", async () => {
  const dir = temporary();
  const hostDirectory = path.join(dir, "desktop");
  fs.mkdirSync(hostDirectory);
  const host = open(hostDirectory);
  const shared = path.join(dir, "shared");
  const sync = new SharedFolderSyncService(host, () => {}, path.join(hostDirectory, "images"));
  let core;
  try {
    await sync.configure(shared);
    await sync.syncNow();
    core = await startTaskenHeadlessCore({
      userDataPath: path.join(dir, "replica"),
      syncDirectory: shared,
      writeMode: "create-only",
    });
    const client = new TaskenCoreClient({ userDataPath: path.join(dir, "replica") });
    const task = await client.createAiItem(request("task", "synced-task"));
    const note = await client.createAiItem(request("note", "synced-note"));
    assert.equal(task.workspace_id, host.workspaceId);
    await core.syncNow();
    await sync.syncNow();
    assert.equal(host.get("task", task.entity.id).intended_executor, undefined);
    assert.equal(host.get("note", note.entity.id).body_markdown, request("note").body);
    assert.deepEqual(host.get("task", task.entity.id).ai_creation, task.entity.ai_creation);
    assert.equal(host.get("note", note.entity.id).ai_seen_at, null);
  } finally {
    await core?.stop();
    await sync.stop();
    host.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Desktop と NAS の replica が読み合う、AI 作成の Task・Note の差分の形。replica はプル型で、main に
// 入ってから 5 分で新しい形を書き始めるが、Desktop は本人が上げるまで古いまま。形を変えると、古い
// Desktop が replica の差分を取り込めず止まりうる。形が変わったら、入れる前に一言の印を立てる
// （本人の判断、2026-11-08）。その印を、人の注意ではなくこの試験で求める。
const AI_ITEM_CONTRACT = path.resolve("contracts/sync/ai-item-packets.json");
const VARIABLE_TEXT = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, // ID（note:<id> のように途中に含むものも）
  /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/, // 日付・時刻
  /^[0-9a-f]{32,}$/i, // 要約値
  /[0-9a-f]{16,}/i, // 要約値を含むID（ai-change:<会話>:<鍵> など）
  /^[[{]/, // Change Event の before_json などに入れた JSON の文
];
/** キーと型の一覧。文字列は、ID・時刻・入力の文・path でなければ値まで写す（列挙の値の変化も拾う）。 */
function packetShape(value, inputs, prefix = "$", out = new Set()) {
  if (value === null) out.add(`${prefix}: null`);
  else if (Array.isArray(value)) {
    out.add(`${prefix}: array`);
    for (const item of value) packetShape(item, inputs, `${prefix}[]`, out);
  } else if (typeof value === "object") {
    out.add(`${prefix}: object`);
    for (const key of Object.keys(value).sort())
      packetShape(value[key], inputs, `${prefix}.${key}`, out);
  } else if (typeof value === "string") {
    const variable =
      inputs.has(value) || path.isAbsolute(value) || VARIABLE_TEXT.some((re) => re.test(value));
    out.add(variable ? `${prefix}: string` : `${prefix}: string=${JSON.stringify(value)}`);
  } else if (typeof value === "boolean") out.add(`${prefix}: boolean=${value}`);
  else out.add(`${prefix}: ${typeof value}`);
  return out;
}

test("replica が書く AI の Task・Note・Document の差分の形（作成・直接変更）が変わったら、contracts/sync/ai-item-packets.json に印が要る", async () => {
  const dir = temporary();
  const hostDirectory = path.join(dir, "desktop");
  fs.mkdirSync(hostDirectory);
  const host = open(hostDirectory);
  const shared = path.join(dir, "shared");
  const sync = new SharedFolderSyncService(host, () => {}, path.join(hostDirectory, "images"));
  let core;
  try {
    await sync.configure(shared);
    core = await startTaskenHeadlessCore({
      userDataPath: path.join(dir, "replica"),
      syncDirectory: shared,
      writeMode: "create-only",
      allowAiTaskChange: true,
    });
    const client = new TaskenCoreClient({ userDataPath: path.join(dir, "replica") });
    const task = await client.createAiItem(request("task", "contract-task"));
    const note = await client.createAiItem(request("note", "contract-note"));
    // task_id付きNote（#796）は、Noteの差分に加えて関連（Reference）の差分も書く。
    const linkedNote = await client.createAiItem({
      ...request("note", "contract-linked-note"),
      task_id: task.entity.id,
    });
    // replica の直接変更（#688）も、既存 Task の差分と Change Event を書く。
    const target = await client.createAiItem(request("task", "contract-change"));
    const changeRequest = {
      task_id: target.entity.id,
      expected_version: target.entity.version,
      action: "update",
      changes: {
        title: "contract changed title",
        place_reminder: { name: "contract place", latitude: 34.69, longitude: 135.19 },
      },
      why: "contract shape check",
      caller: "dot",
      source_app: "test-dot",
      source_session: "conversation-1",
      idempotency_key: "contract-change-1",
    };
    const changed = await client.changeTask(changeRequest);
    // AIの作業（#751）も、replicaがAIの書き込みで出す差分。古いDesktopは知らない種類を取り込めない。
    const workRequest = {
      idempotency_key: "contract-work-1",
      caller: "dot",
      source_app: "test-dot",
      source_session: "conversation-1",
      client_kind: "claude_code",
      status: "done",
      summary: "contract work summary",
      changed: ["src/contract.ts"],
      ended_at: "2026-11-14T10:00:00.000Z",
    };
    const work = await client.recordAgentWork(workRequest);
    // Document（#789）も、replicaがAIの書き込みで出す差分。古いDesktopは知らない種類を取り込めない。
    const documentRequest = {
      task_id: task.entity.id,
      title: "contract document",
      file_name: "contract-document.html",
      content: "<!doctype html><html><body><p>contract document body</p></body></html>",
      caller: "dot",
      source_app: "test-dot",
      source_session: "conversation-1",
      reason: "contract shape check",
      idempotency_key: "contract-document-1",
    };
    const document = await client.createAiDocument(documentRequest);
    await core.syncNow();
    // replica が共有フォルダへ実際に出したファイル（各 Entity の最後の差分）
    const replicaDevice = fs
      .readdirSync(path.join(shared, "devices"))
      .find((name) => name !== host.deviceId);
    const deviceDirectory = path.join(shared, "devices", replicaDevice);
    const packets = fs
      .readdirSync(deviceDirectory)
      .filter((name) => SYNC_PACKET_FILE_PATTERN.test(name))
      .sort()
      .map((name) => JSON.parse(fs.readFileSync(path.join(deviceDirectory, name), "utf8")));
    const latest = (id) => packets.filter((packet) => packet.entityId === id).at(-1);
    const inputs = new Set([
      ...Object.values(request("task", "contract-task")),
      ...Object.values(request("note", "contract-note")),
      ...Object.values(request("note", "contract-linked-note")),
      ...Object.values(request("task", "contract-change")),
      ...Object.values(changeRequest),
      ...Object.values(changeRequest.changes),
      ...Object.values(changeRequest.changes.place_reminder),
      ...Object.values(workRequest),
      ...workRequest.changed,
      ...Object.values(documentRequest),
      document.entity.file_name,
    ]);
    const changeEvent = packets
      .filter(
        (packet) =>
          packet.entityType === "change_event" &&
          packet.entity?.command_id === changed.change_id &&
          (packet.entity?.record_type ?? packet.entity?.entity_type) === "task",
      )
      .at(-1);
    assert.ok(changeEvent, "直接変更の Change Event が共有フォルダへ出ている");
    const linkPacket = packets
      .filter(
        (packet) =>
          packet.entityType === "reference" && packet.entity?.target_id === task.entity.id,
      )
      .at(-1);
    assert.ok(linkPacket, "task_id付きNoteの関連（Reference）が共有フォルダへ出ている");
    assert.equal(linkPacket.entity.source_id, linkedNote.entity.id);
    const shape = {
      task: [...packetShape(latest(task.entity.id), inputs)].sort(),
      note: [...packetShape(latest(note.entity.id), inputs)].sort(),
      note_task_link: [...packetShape(linkPacket, inputs)].sort(),
      task_change: [...packetShape(latest(target.entity.id), inputs)].sort(),
      task_change_event: [...packetShape(changeEvent, inputs)].sort(),
      agent_work_record: [...packetShape(latest(work.id), inputs)].sort(),
      document: [...packetShape(latest(document.entity.id), inputs)].sort(),
    };
    const digest = createHash("sha256").update(JSON.stringify(shape)).digest("hex");
    const contract = fs.existsSync(AI_ITEM_CONTRACT)
      ? JSON.parse(fs.readFileSync(AI_ITEM_CONTRACT, "utf8"))
      : { shape: null, flags: [] };
    const flag = contract.flags.at(-1);
    const howTo = [
      "AI 作成の Task・Note の差分の形（Desktop と NAS の replica が読み合う形）が変わった。",
      "replica は main に入ってから 5 分でこの形を書き始め、Desktop は本人が上げるまで古いまま。",
      "入れる前に、古い Desktop がこの形を取り込めるか（Desktop を先に上げる必要があるか）を決め、",
      `${path.relative(process.cwd(), AI_ITEM_CONTRACT)} の shape を下の新しい形にし、flags の末尾に`,
      `{ "date": "YYYY-MM-DD", "shape_sha256": "${digest}", "desktop_first": true|false, "note": "何が変わったか" }`,
      "を足す。PR の本文にも同じ一言を書く。",
      `新しい形: ${JSON.stringify(shape, null, 2)}`,
    ].join("\n");
    assert.deepEqual(contract.shape, shape, howTo);
    assert.equal(flag?.shape_sha256, digest, howTo);
    assert.equal(typeof flag.desktop_first, "boolean", howTo);
    assert.ok(typeof flag.note === "string" && flag.note.trim().length >= 10, howTo);
    assert.match(String(flag.date), /^\d{4}-\d{2}-\d{2}$/, howTo);
  } finally {
    await core?.stop();
    await sync.stop();
    host.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  "base64",
);

test("create_note with file_path image + task_id works over stdio MCP and syncs image from replica to Desktop (#790)", async () => {
  const dir = temporary();
  const hostDir = path.join(dir, "desktop");
  const replicaDir = path.join(dir, "replica");
  const shared = path.join(dir, "shared");
  const localMedia = path.join(dir, "local-media");
  fs.mkdirSync(hostDir);
  fs.mkdirSync(localMedia);
  const pngPath = path.join(localMedia, "result-chart.png");
  fs.writeFileSync(pngPath, TINY_PNG);

  const host = open(hostDir);
  const hostImagesDir = path.join(hostDir, "attachments", "markdown-images");
  const sync = new SharedFolderSyncService(host, () => {}, hostImagesDir);
  let core, transport, client;
  try {
    await sync.configure(shared);
    await sync.syncNow();
    core = await startTaskenHeadlessCore({
      userDataPath: replicaDir,
      syncDirectory: shared,
      writeMode: "create-only",
    });
    transport = new StdioClientTransport({
      command: nodeExecPath,
      args: [path.join(mcpDirectory, "server.mjs")],
      env: { ...process.env, TASKEN_USER_DATA_DIR: replicaDir, TASKEN_MCP_READ_ONLY: "0" },
      stderr: "pipe",
    });
    client = new Client({ name: "note-image-test", version: "1" });
    await client.connect(transport);

    const taskCall = await client.callTool({
      name: "tasken.create_task",
      arguments: {
        title: "画像テスト親タスク",
        caller: "dot",
        source_app: "test-dot",
        idempotency_key: "img-parent-task",
      },
    });
    assert.equal(taskCall.isError, undefined, JSON.stringify(taskCall));
    const taskId = taskCall.structuredContent.entity.id;

    // file_path で画像を添えて Task 紐づけ Note を直接作成
    const noteArgs = {
      title: "グラフ付きメモ",
      body: "実測結果です。\n\n![チャート](tasken-upload://chart1)",
      task_id: taskId,
      images: [{ reference_id: "chart1", file_path: pngPath }],
      caller: "dot",
      source_app: "test-dot",
      idempotency_key: "img-note-1",
    };
    const created = await client.callTool({ name: "tasken.create_note", arguments: noteArgs });
    assert.equal(created.isError, undefined, JSON.stringify(created));
    assert.equal(created.structuredContent.status, "created");
    assert.equal(created.structuredContent.entity.task_id, taskId);
    const body = created.structuredContent.entity.body;
    const match = body.match(/tasken-attachment:\/\/local\/([0-9a-f-]+\.png)\/result-chart\.png/);
    assert.ok(match, `expected rewritten attachment URL, got: ${body}`);
    const storedFileName = match[1];

    // 同一内容の再送は duplicate で成功する
    const dup = await client.callTool({ name: "tasken.create_note", arguments: noteArgs });
    assert.equal(dup.isError, undefined, JSON.stringify(dup));
    assert.equal(dup.structuredContent.status, "duplicate");
    assert.equal(dup.structuredContent.entity.id, created.structuredContent.entity.id);

    // 画像無しの tasken-upload:// プレースホルダーは拒否される
    const dangling = await client.callTool({
      name: "tasken.create_note",
      arguments: {
        title: "欠損",
        body: "![x](tasken-upload://missing)",
        caller: "dot",
        source_app: "test-dot",
        idempotency_key: "img-note-dangling",
      },
    });
    assert.equal(dangling.isError, true);
    assert.equal(dangling.structuredContent.error.code, "VALIDATION_FAILED");

    // Task への images 指定は拒否される
    const coreClient = new TaskenCoreClient({ userDataPath: replicaDir });
    await assert.rejects(
      coreClient.createAiItem({
        ...request("task", "task-with-image"),
        images: [
          {
            reference_id: "chart1",
            file_name: "result-chart.png",
            media_type: "image/png",
            data_base64: TINY_PNG.toString("base64"),
          },
        ],
      }),
      (e) => e.code === "VALIDATION_FAILED",
    );

    // replica → 共有フォルダ → Desktop へ Note 本文と画像実体の両方が同期される
    await core.syncNow();
    await sync.syncNow();
    const syncedNote = host.get("note", created.structuredContent.entity.id);
    assert.equal(syncedNote.body_markdown, body);
    const desktopImagePath = path.join(hostImagesDir, storedFileName);
    assert.equal(
      fs.existsSync(desktopImagePath),
      true,
      `Desktop did not receive ${storedFileName}`,
    );
    assert.deepEqual(fs.readFileSync(desktopImagePath), TINY_PNG);
  } finally {
    await client?.close().catch(() => {});
    await transport?.close().catch(() => {});
    await core?.stop().catch(() => {});
    await sync.stop().catch(() => {});
    host.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("期限の時刻（#785）: 作る時の時刻は知らせを省くと30分前、明示すればその値で、日程に載る", () => {
  const dir = temporary();
  const db = open(dir);
  const workspace = new WorkspaceService(db, dir, undefined, undefined, () => {
    throw Error("no images");
  });
  const service = new AiItemCreationService(
    db,
    createAiItemCreationPort(new ApplicationCommandService(db), workspace),
  );
  try {
    const scheduleOf = (result) =>
      db.list("schedule").find((entry) => entry.owner_id === result.entity.id);
    const defaulted = service.execute({
      ...request("task", "end-time-default"),
      schedule: { end_date: "2026-11-19", end_time: "02:00" },
    });
    assert.equal(scheduleOf(defaulted).end_time, "02:00");
    assert.equal(scheduleOf(defaulted).notify_before_minutes, 30);
    const explicit = service.execute({
      ...request("task", "end-time-none"),
      schedule: { end_date: "2026-11-19", end_time: "23:59", notify_before_minutes: null },
    });
    assert.equal(scheduleOf(explicit).end_time, "23:59");
    assert.equal(scheduleOf(explicit).notify_before_minutes, null);
    const dateOnly = service.execute({
      ...request("task", "end-time-date-only"),
      schedule: { end_date: "2026-11-19" },
    });
    assert.equal(scheduleOf(dateOnly).end_time ?? null, null);
    assert.equal(scheduleOf(dateOnly).notify_before_minutes ?? null, null);
  } finally {
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
