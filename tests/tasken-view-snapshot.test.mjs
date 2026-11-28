import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import {
  TASKEN_VIEW_LONG_NOTE_CHARS,
  buildTaskenViewModel,
  collectTaskenViewSnapshot,
  formatTaskenViewWatermark,
  parseTaskenViewWatermark,
} from "../src/shared/taskenViewSnapshot.mjs";
import {
  assignTaskenViewPaths,
  taskenViewRelativeHref,
  taskenViewSlug,
} from "../src/shared/taskenViewNaming.mjs";

// #848 [802U1]：射影のスナップショットと内容モデル。時計は固定して比べる。
const NOW = new Date("2026-11-20T09:00:00+09:00");
const LATER = new Date("2026-12-24T23:30:00+09:00");

function pin(database, id, createdAt, updatedAt) {
  database.db
    .prepare("UPDATE entities SET created_at = ?, updated_at = ? WHERE id = ?")
    .run(createdAt, updatedAt, id);
}

function openDatabase(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-view-snapshot-"));
  const database = new WorkspaceDatabase(path.join(base, "tasken.sqlite"));
  // 閉じてから消す（Windows は開いた SQLite を消せない。FAILURES.md 2026-11-16）。
  t.after(() => {
    if (database.db.open) database.db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return database;
}

function seed(database) {
  database.save("theme", {
    id: "3f2a9c1e-theme-exp",
    name: "触媒の条件出し",
    code: "EXP-A",
    status: "on_track",
    description: "概要テキスト",
  });
  pin(database, "3f2a9c1e-theme-exp", "2026-11-01T00:00:00.000Z", "2026-11-18T01:00:00.000Z");
  database.save("task", {
    id: "a1b2c3d4-doing",
    title: "温度条件の再測定",
    state: "doing",
    project_id: "3f2a9c1e-theme-exp",
    description: "本文の最初の段落。\n\n## 手順\n\n二つ目の段落。",
    reminder_at: "2026-11-24T09:30:00+09:00",
    checklist_items: [
      { id: "cl-2", title: "測定", done: false, sort_order: 1 },
      { id: "cl-1", title: "試薬の手配", done: true, sort_order: 0 },
    ],
  });
  pin(database, "a1b2c3d4-doing", "2026-11-10T00:00:00.000Z", "2026-11-19T01:00:00.000Z");
  database.save("schedule", {
    id: "sch-doing",
    owner_type: "task",
    owner_id: "a1b2c3d4-doing",
    start_date: null,
    end_date: "2026-11-25",
    date_kind: "deadline",
    range_semantics: null,
    confidence: "fixed",
    granularity: "day",
  });
  database.save("task", {
    id: "b2c3d4e5-child",
    title: "子タスク",
    state: "todo",
    project_id: "3f2a9c1e-theme-exp",
    parent_task_id: "a1b2c3d4-doing",
  });
  database.save("task", {
    id: "c3d4e5f6-overdue",
    title: "期限切れの件",
    state: "todo",
    project_id: "3f2a9c1e-theme-exp",
  });
  database.save("schedule", {
    id: "sch-overdue",
    owner_type: "task",
    owner_id: "c3d4e5f6-overdue",
    start_date: null,
    end_date: "2026-11-19",
    date_kind: "deadline",
    range_semantics: null,
    confidence: "fixed",
    granularity: "day",
  });
  database.save("task", {
    id: "d4e5f6a7-done",
    title: "終わった件の題名",
    state: "done",
    project_id: "3f2a9c1e-theme-exp",
    completed_at: "2026-11-15T12:00:00+09:00",
  });
  database.save("task", {
    id: "e5f6a7b8-cancel",
    title: "中止した件の題名",
    state: "cancelled",
    project_id: "3f2a9c1e-theme-exp",
  });
  database.save("task", {
    id: "f6a7b8c9-deleted",
    title: "消した件の題名",
    state: "todo",
    project_id: "3f2a9c1e-theme-exp",
  });
  database.remove("task", "f6a7b8c9-deleted");
  database.save("task", { id: "a7b8c9d0-inbox", title: "個人の件", state: "todo" });

  // 進捗（Work Receipt）。進行中の Task に 3 件、未着手の Task に 1 件。
  for (const [id, reportedAt, summary] of [
    ["r-1", "2026-11-17T01:00:00.000Z", "古い進捗"],
    ["r-2", "2026-11-18T01:00:00.000Z", "二番目の進捗"],
    ["r-3", "2026-11-19T01:00:00.000Z", "最新の進捗"],
  ]) {
    database.save("work_receipt", {
      id,
      task_id: "a1b2c3d4-doing",
      executor_kind: "ai_agent",
      executor_label: "Claude Code",
      reported_at: reportedAt,
      summary,
      completed_items: [],
      changed_or_created_items: [],
    });
  }
  database.save("work_receipt", {
    id: "r-todo",
    task_id: "c3d4e5f6-overdue",
    executor_kind: "ai_agent",
    executor_label: "Claude Code",
    reported_at: "2026-11-19T02:00:00.000Z",
    summary: "未着手の Task の報告",
    completed_items: [],
    changed_or_created_items: [],
  });

  database.save("note", {
    id: "11112222-short",
    title: "読書メモ",
    body_markdown: "短い本文",
    project_id: "3f2a9c1e-theme-exp",
  });
  database.save("note", {
    id: "33334444-long",
    title: "長い考察",
    body_markdown: "あ".repeat(TASKEN_VIEW_LONG_NOTE_CHARS + 1),
    project_id: "3f2a9c1e-theme-exp",
  });
  database.save("note", {
    id: "55556666-deleted-note",
    title: "消したノートの題名",
    body_markdown: "消したノートの本文",
    project_id: "3f2a9c1e-theme-exp",
  });
  database.remove("note", "55556666-deleted-note");
  database.save("document", {
    id: "77778888-doc",
    title: "報告書",
    filename: "report.html",
    task_id: "a1b2c3d4-doing",
    theme_id: "3f2a9c1e-theme-exp",
  });
  database.save("resource", {
    id: "99990000-chat",
    title: "条件の相談",
    url: "https://chatgpt.com/c/secret-thread",
    description: "会話の説明は写さない",
    body_markdown: "会話の本文は写さない",
    resource_scope: "chat_ref",
    project_id: "3f2a9c1e-theme-exp",
    captured_at: "2026-11-12T01:00:00.000Z",
  });
  database.save("resource", {
    id: "aaaa0000-archived-chat",
    title: "外した会話の題名",
    resource_scope: "chat_ref",
    project_id: "3f2a9c1e-theme-exp",
    archived_at: "2026-11-13T01:00:00.000Z",
  });
  database.save("reference", {
    id: "ref-chat",
    source_type: "task",
    source_id: "a1b2c3d4-doing",
    target_type: "resource",
    target_id: "99990000-chat",
    relation_type: "derived_from",
    layer: "provenance",
    status: "asserted",
    origin: "system_action",
  });
  // Timeline（plan_node）は射影に入れない。
  database.save("plan_node", {
    id: "plan-milestone",
    title: "Timeline のマイルストーン",
    type: "milestone",
    state: "planned",
    sort_order: 0,
    project_id: "3f2a9c1e-theme-exp",
  });
}

function collect(database) {
  return collectTaskenViewSnapshot(database, {
    readDocumentHtml: (document) =>
      document.filename === "report.html" ? "<h1>見出し</h1><p>本文</p>" : null,
  });
}

test("#848 同じ DB の状態から、時計が違っても index の Focus 以外は同じモデルになる", (t) => {
  const database = openDatabase(t);
  seed(database);
  const snapshot = collect(database);
  const first = buildTaskenViewModel(snapshot, { now: NOW });
  const again = buildTaskenViewModel(collect(database), { now: NOW });
  assert.deepEqual([...again.entries()], [...first.entries()], "同じ時計なら完全に一致");

  const later = buildTaskenViewModel(snapshot, { now: LATER });
  assert.deepEqual([...later.keys()], [...first.keys()], "ファイルの並びは時計に依らない");
  for (const [relative, model] of first) {
    if (relative === "index.md") continue;
    assert.deepEqual(later.get(relative), model, `${relative} は時計に依らない`);
  }
  const {
    focus: focusNow,
    today: todayNow,
    themes: themesNow,
    ...indexNow
  } = first.get("index.md");
  const {
    focus: focusLater,
    today: todayLater,
    themes: themesLater,
    ...indexLater
  } = later.get("index.md");
  assert.deepEqual(indexLater, indexNow, "index の Focus と期限切れの数以外は同じ");
  assert.deepEqual(
    themesLater.map(({ overdueCount: _count, ...row }) => row),
    themesNow.map(({ overdueCount: _count, ...row }) => row),
  );
  assert.equal(todayNow, "2026-11-20");
  assert.equal(todayLater, "2026-12-24");
  assert.deepEqual(
    focusNow.overdue.map((entry) => entry.id),
    ["c3d4e5f6-overdue"],
  );
  assert.deepEqual(
    focusNow.dueSoon.map((entry) => entry.id),
    ["a1b2c3d4-doing"],
  );
  assert.deepEqual(
    focusNow.reminders.map((entry) => entry.id),
    ["a1b2c3d4-doing"],
  );
  assert.deepEqual(
    focusLater.overdue.map((entry) => entry.id),
    ["c3d4e5f6-overdue", "a1b2c3d4-doing"],
  );
  assert.deepEqual(focusLater.dueSoon, []);
});

test("#848 消した記録・完了と中止の Task・Timeline・外した会話録・来歴はモデルに入らない", (t) => {
  const database = openDatabase(t);
  seed(database);
  const snapshot = collect(database);
  const models = buildTaskenViewModel(snapshot, { now: NOW });
  // #852 で完了（done）の Task は completed/ の保管に出るようになったので、保管の
  // ファイルは除いて確かめる（保管の側は下で、完了だけが入ることを確かめる）。
  const serialized = JSON.stringify(
    [...models.entries()].filter(([relative]) => !relative.startsWith("completed/")),
  );
  const archived = JSON.stringify(
    [...models.entries()].filter(([relative]) => relative.startsWith("completed/")),
  );
  assert.ok(archived.includes("d4e5f6a7-done"), "完了は保管に入る");
  for (const absent of ["e5f6a7b8-cancel", "f6a7b8c9-deleted", "消した件の題名"]) {
    assert.ok(!archived.includes(absent), `${absent} は保管にも出さない`);
  }
  for (const absent of [
    "f6a7b8c9-deleted",
    "消した件の題名",
    "55556666-deleted-note",
    "消したノートの題名",
    "d4e5f6a7-done",
    "終わった件の題名",
    "e5f6a7b8-cancel",
    "中止した件の題名",
    "plan-milestone",
    "Timeline のマイルストーン",
    "aaaa0000-archived-chat",
    "外した会話の題名",
  ]) {
    assert.ok(!serialized.includes(absent), `${absent} は出さない`);
  }
  // 会話録は題名・日時・ID だけ。URL・説明・本文は写さない。
  assert.ok(!serialized.includes("secret-thread"));
  assert.ok(!serialized.includes("会話の説明は写さない"));
  assert.ok(!serialized.includes("会話の本文は写さない"));
  // 集めた材料にも Timeline・来歴・AI の作業は入らない（消した記録も）。
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "documents",
    "marks",
    "notes",
    "references",
    "resources",
    "schedules",
    "tasks",
    "themes",
    "workReceipts",
  ]);
  for (const list of Object.values(snapshot)) {
    if (!Array.isArray(list)) continue;
    assert.ok(
      list.every((record) => !record.deleted_at),
      "消した記録は集めない",
    );
  }

  // 消した記録を渡されても（古い snapshot など）、組む側で落とす。
  const withTombstones = {
    ...snapshot,
    tasks: [
      ...snapshot.tasks,
      { id: "tomb-1", title: "墓標の題名", state: "todo", deleted_at: "2026-11-19T00:00:00Z" },
    ],
    notes: [...snapshot.notes, { id: "tomb-2", title: "墓標ノート", deleted_at: "2026-11-19" }],
  };
  const serializedTomb = JSON.stringify([
    ...buildTaskenViewModel(withTombstones, { now: NOW }).entries(),
  ]);
  assert.ok(!serializedTomb.includes("墓標"));
});

test("#848 進行中の Task に最新の進捗を 2 件だけ埋める。進行中でない Task には埋めない", (t) => {
  const database = openDatabase(t);
  seed(database);
  const models = buildTaskenViewModel(collect(database), { now: NOW });
  const theme = [...models.values()].find(
    (model) => model.kind === "theme" && model.frontMatter.id === "3f2a9c1e-theme-exp",
  );
  const doing = theme.tasks.find((task) => task.id === "a1b2c3d4-doing");
  assert.deepEqual(
    doing.progress.map((entry) => entry.summary),
    ["最新の進捗", "二番目の進捗"],
  );
  assert.equal(doing.progress[0].at, "2026-11-19 10:00");
  assert.equal(doing.progress[0].by, "Claude Code");
  const overdue = theme.tasks.find((task) => task.id === "c3d4e5f6-overdue");
  assert.deepEqual(overdue.progress, []);
  // 子は親の下に。参照には会話録と持ち物の文書。
  assert.deepEqual(
    doing.children.map((task) => task.id),
    ["b2c3d4e5-child"],
  );
  assert.deepEqual(
    doing.references.map((reference) => [reference.kind, reference.title]),
    [
      ["chat_ref", "条件の相談"],
      ["document", "報告書"],
    ],
  );
  assert.equal(doing.due, "2026-11-25");
  assert.deepEqual(doing.reminders, ["2026-11-24 09:30"]);
  assert.equal(doing.summary, "本文の最初の段落。");
  assert.match(doing.description, /## 手順/, "概要に収まらない説明は全文を残す");
  assert.deepEqual(
    doing.checklist.map((item) => item.title),
    ["試薬の手配", "測定"],
  );
});

test("#848 ファイルの置き場: Theme・inbox・長いノートと文書は docs/、短いノートは埋める", (t) => {
  const database = openDatabase(t);
  seed(database);
  const models = buildTaskenViewModel(collect(database), { now: NOW });
  assert.deepEqual(
    [...models.keys()],
    [
      "index.md",
      "themes/EXP-A-触媒の条件出し_3f2a9c1e.md",
      "themes/_inbox.md",
      "docs/報告書_77778888.md",
      "docs/長い考察_33334444.md",
      // #852：2026-11-15 に完了した Task の保管。
      "completed/2026-11.md",
    ],
  );
  const theme = models.get("themes/EXP-A-触媒の条件出し_3f2a9c1e.md");
  assert.deepEqual(theme.frontMatter, {
    id: "3f2a9c1e-theme-exp",
    title: "触媒の条件出し",
    status: "on_track",
    content_updated_at: theme.frontMatter.content_updated_at,
  });
  assert.deepEqual(
    theme.notes.map((note) => [note.title, note.mode]),
    [
      ["読書メモ", "inline"],
      ["長い考察", "doc"],
    ],
  );
  assert.equal(theme.notes[0].body, "短い本文");
  assert.deepEqual(
    theme.chatRefs.map((chat) => [chat.id, chat.title, chat.at]),
    [["99990000-chat", "条件の相談", "2026-11-12 10:00"]],
  );
  const document = models.get("docs/報告書_77778888.md");
  assert.equal(document.kind, "document");
  assert.equal(document.ownerTask.title, "温度条件の再測定");
  assert.match(document.body, /# 見出し/);
  const index = models.get("index.md");
  assert.deepEqual(
    index.themes.map((row) => [row.title, row.openCount, row.overdueCount]),
    [
      ["EXP-A 触媒の条件出し", 3, 1],
      ["Theme なし・個人業務", 1, 0],
    ],
  );
  // #852 で完了の保管ができたので、空の確かめを、出たファイルを結ぶ確かめに替えた。
  assert.deepEqual(index.completedArchives, [
    { path: "completed/2026-11.md", title: "2026-11", count: 1 },
  ]);
});

test("#848 鮮度の材料: 同期の到達点にこの端末の連番を足し、消すと source_as_of が進む", (t) => {
  const database = openDatabase(t);
  seed(database);
  database.setSyncCursor("device-other", 7);
  const before = collect(database);
  const watermark = parseTaskenViewWatermark(before.marks.sourceWatermark);
  assert.equal(watermark["device-other"], 7);
  assert.ok(watermark[database.deviceId] > 0, "この端末が出した差分の連番");
  assert.equal(before.marks.publisherDevice, database.deviceId);
  assert.equal(formatTaskenViewWatermark(watermark), before.marks.sourceWatermark);

  database.db
    .prepare("UPDATE entities SET updated_at = ? WHERE 1 = 1")
    .run("2026-11-19T00:00:00.000Z");
  const pinned = collect(database);
  assert.equal(pinned.marks.sourceAsOf, "2026-11-19T09:00:00+09:00");
  database.remove("task", "c3d4e5f6-overdue");
  const after = collect(database);
  assert.ok(after.marks.sourceAsOf > pinned.marks.sourceAsOf, "消した記録の時刻も数える");
  assert.ok(
    parseTaskenViewWatermark(after.marks.sourceWatermark)[database.deviceId] >
      watermark[database.deviceId],
  );
});

test("#848 名前: shortId がぶつかった物だけ伸ばし、相対リンクを作れる", () => {
  const paths = assignTaskenViewPaths("docs", [
    { key: "a", id: "document-1", title: "報告" },
    { key: "b", id: "document-2", title: "報告" },
    { key: "c", id: "1234abcd-xyz", title: "別の報告" },
  ]);
  assert.equal(paths.get("a"), "docs/報告_document1.md");
  assert.equal(paths.get("b"), "docs/報告_document2.md");
  assert.equal(paths.get("c"), "docs/別の報告_1234abcd.md");
  assert.equal(taskenViewSlug('a/b:c*d?e"f<g>h|i'), "a-b-c-d-e-f-g-h-i");
  assert.equal(taskenViewRelativeHref("themes/a.md", "docs/b.md"), "../docs/b.md");
  assert.equal(taskenViewRelativeHref("index.md", "themes/a.md"), "themes/a.md");
  assert.equal(taskenViewRelativeHref("docs/b.md", "index.md"), "../index.md");
});
