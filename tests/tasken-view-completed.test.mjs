import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { TaskenViewService, readTaskenViewLedger } from "../src/main/services/taskenView.mjs";
import { TASKEN_VIEW_LEDGER_FILE } from "../src/shared/taskenView.mjs";
import { buildTaskenViewFiles } from "../src/shared/taskenViewMarkdown.mjs";
import {
  TASKEN_VIEW_ARCHIVE_MONTH_LIMIT,
  buildTaskenViewModel,
} from "../src/shared/taskenViewSnapshot.mjs";

// #852 [802U5]：完了の Task の月ごとの保管（completed/YYYY-MM.md、当月＋前 2 か月）。
const NOW = new Date("2026-11-20T09:00:00+09:00");
const THEME_FILE = "themes/EXP-A-触媒の条件出し_themeexp.md";
// Markdown のすべてに、同じ名前の docx が添えて書かれる。
const docxOf = (relative) => relative.replace(/\.md$/, ".docx");

function theme() {
  return {
    id: "theme-exp",
    name: "触媒の条件出し",
    code: "EXP-A",
    updated_at: "2026-11-01T00:00:00Z",
  };
}

function doneTask(id, completedAt, extra = {}) {
  return {
    id,
    title: `${id} の題名`,
    state: "done",
    project_id: "theme-exp",
    completed_at: completedAt,
    created_at: "2026-08-01T00:00:00Z",
    updated_at: completedAt,
    ...extra,
  };
}

function snapshot(tasks, extra = {}) {
  return {
    themes: [theme()],
    tasks: [
      {
        id: "task-open",
        title: "続く件",
        state: "todo",
        project_id: "theme-exp",
        updated_at: "2026-11-01T00:00:00Z",
      },
      ...tasks,
    ],
    schedules: [],
    notes: [],
    documents: [],
    resources: [],
    references: [],
    workReceipts: [],
    marks: { sourceAsOf: "2026-11-19T10:00:00+09:00", sourceWatermark: "", publisherDevice: "" },
    ...extra,
  };
}

const archivePaths = (models) =>
  [...models.keys()].filter((relative) => relative.startsWith("completed/"));

test("#852 窓は当月＋前 2 か月で、月の境目は +09:00 で切る", () => {
  const tasks = [
    // 2026-08-31T15:30Z は +09:00 で 9 月 1 日 00:30（9 月の完了）。
    doneTask("sep-first", "2026-08-31T15:30:00Z"),
    // 2026-08-31T14:59Z は +09:00 で 8 月 31 日 23:59（8 月の完了）。
    doneTask("aug-last", "2026-08-31T14:59:00Z"),
    // 時差なしの値は +09:00 の壁時計として読む。
    doneTask("oct-first", "2026-10-01T00:00:00"),
    doneTask("nov-mid", "2026-11-15T12:00:00+09:00"),
  ];
  const at = (iso) => archivePaths(buildTaskenViewModel(snapshot(tasks), { now: new Date(iso) }));
  // 11 月 30 日 23:59:59（+09:00）までは 9〜11 月。
  assert.deepEqual(at("2026-11-30T14:59:59Z"), [
    "completed/2026-11.md",
    "completed/2026-10.md",
    "completed/2026-09.md",
  ]);
  // 12 月 1 日 00:00（+09:00）で 9 月が窓を出る。12 月は完了が無いのでファイルを作らない。
  assert.deepEqual(at("2026-11-30T15:00:00Z"), ["completed/2026-11.md", "completed/2026-10.md"]);
  // 9 月 30 日なら 7〜9 月で、8 月の完了も入る。窓の上の端は切らないので、書き手の
  // 時計より後の月の完了（別の端末の時計が進んでいた物）も落とさない。
  assert.deepEqual(at("2026-09-30T12:00:00Z"), [
    "completed/2026-11.md",
    "completed/2026-10.md",
    "completed/2026-09.md",
    "completed/2026-08.md",
  ]);
  const september = buildTaskenViewModel(snapshot(tasks), { now: NOW }).get("completed/2026-09.md");
  assert.deepEqual(
    september.groups.flatMap((group) => group.tasks.map((task) => [task.id, task.completedAt])),
    [["sep-first", "2026-09-01 00:30"]],
  );
  // 年をまたぐ窓（1 月なら前の年の 11・12 月）。
  assert.deepEqual(
    archivePaths(
      buildTaskenViewModel(
        snapshot([
          doneTask("y-nov", "2026-11-02T00:00:00+09:00"),
          doneTask("y-oct", "2026-10-31T23:00:00+09:00"),
        ]),
        { now: new Date("2027-01-10T09:00:00+09:00") },
      ),
    ),
    ["completed/2026-11.md"],
  );
});

test("#852 保管の中身は時計に依らない。時計で変わるのは、どの月のファイルがあるかと index だけ", () => {
  const tasks = [
    doneTask("a-oct", "2026-10-05T10:00:00+09:00"),
    doneTask("b-nov", "2026-11-15T12:00:00+09:00"),
    doneTask("c-sep", "2026-09-10T08:00:00+09:00"),
  ];
  const render = (iso) =>
    buildTaskenViewFiles(snapshot(tasks), {
      now: new Date(iso),
      generatedAt: "2026-11-20T09:00:00+09:00",
    });
  const november = render("2026-11-20T09:00:00+09:00");
  const lateNovember = render("2026-11-30T23:00:00+09:00");
  for (const [relative, content] of november) {
    if (relative !== "index.md") assert.equal(lateNovember.get(relative), content, relative);
  }
  const december = render("2026-12-05T09:00:00+09:00");
  assert.ok(!december.has("completed/2026-09.md"), "窓を出た月は出さない");
  for (const [relative, content] of december) {
    if (relative === "index.md") continue;
    assert.equal(content, november.get(relative), `${relative} は 1 バイトも変わらない`);
  }
  // 同じ入力・同じ時計なら完全に一致。
  assert.deepEqual([...render("2026-11-20T09:00:00+09:00")], [...november]);
});

test("#852 中止・completed_at の無い完了・消した記録は保管に入らない。Theme のファイルには完了が出ない", () => {
  const models = buildTaskenViewModel(
    snapshot(
      [
        doneTask("done-ok", "2026-11-10T10:00:00+09:00"),
        doneTask("done-tomb", "2026-11-11T10:00:00+09:00", {
          title: "消した完了の題名",
          deleted_at: "2026-11-12T00:00:00Z",
        }),
        doneTask("cancel-1", "2026-11-12T10:00:00+09:00", {
          state: "cancelled",
          title: "中止の題名",
        }),
        doneTask("done-nodate", null, { title: "日時の無い完了" }),
        // 消した Theme の完了は Theme なし・個人業務に入る。そのファイルが無ければ結ばない。
        doneTask("done-orphan", "2026-11-13T10:00:00+09:00", { project_id: "theme-gone" }),
      ],
      {
        themes: [
          theme(),
          {
            id: "theme-gone",
            name: "消した Theme",
            code: "GONE",
            deleted_at: "2026-11-01T00:00:00Z",
          },
        ],
      },
    ),
    { now: NOW },
  );
  const archive = models.get("completed/2026-11.md");
  const archived = JSON.stringify(archive);
  for (const absent of [
    "done-tomb",
    "消した完了の題名",
    "cancel-1",
    "中止の題名",
    "done-nodate",
    "日時の無い完了",
    "消した Theme",
  ]) {
    assert.ok(!archived.includes(absent), `${absent} は保管に出さない`);
  }
  assert.deepEqual(
    archive.groups.map((group) => [group.title, group.path, group.tasks.map((task) => task.id)]),
    [
      ["EXP-A 触媒の条件出し", THEME_FILE, ["done-ok"]],
      ["Theme なし・個人業務", null, ["done-orphan"]],
    ],
  );
  assert.equal(archive.count, 2);
  const themeModel = JSON.stringify(models.get(THEME_FILE));
  assert.ok(!themeModel.includes("done-ok") && !themeModel.includes("done-orphan"));
  assert.ok(!models.has("themes/_inbox.md"), "完了だけの Theme なしはファイルにならない");
});

test("#852 月の中は Theme ごと・完了の新しい順。上限を超えた古い方は数だけ書く", () => {
  const many = Array.from({ length: TASKEN_VIEW_ARCHIVE_MONTH_LIMIT + 5 }, (_, index) => {
    const minute = String(index % 60).padStart(2, "0");
    const hour = String(Math.floor(index / 60)).padStart(2, "0");
    return doneTask(
      `m-${String(index).padStart(3, "0")}`,
      `2026-11-02T${hour}:${minute}:00+09:00`,
      {
        description: `説明 ${index}`,
        completion_note: index === 0 ? "最初の完了メモ" : null,
      },
    );
  });
  const files = buildTaskenViewFiles(snapshot(many), { now: NOW, generatedAt: null });
  const content = files.get("completed/2026-11.md");
  const ids = [...content.matchAll(/- ID: (m-\d+) ／ 完了: /g)].map((match) => match[1]);
  assert.equal(ids.length, TASKEN_VIEW_ARCHIVE_MONTH_LIMIT);
  assert.equal(ids[0], `m-${TASKEN_VIEW_ARCHIVE_MONTH_LIMIT + 4}`, "新しい完了が先");
  assert.ok(!ids.includes("m-000") && !ids.includes("m-004"), "古い方の 5 件は載せない");
  assert.match(content, /ほかに、この月の早い方に完了した 5 件は載せていません/);
  assert.match(
    content,
    new RegExp(`2026-11 に完了した Task（${TASKEN_VIEW_ARCHIVE_MONTH_LIMIT + 5} 件）`),
  );
  assert.match(files.get("index.md"), /\[2026-11\]\(completed\/2026-11\.md\) — 305 件/);
  assert.ok(Buffer.byteLength(content) < 200 * 1024, `大きさ ${Buffer.byteLength(content)}`);
});

test("#852 保管の front matter と形", () => {
  const files = buildTaskenViewFiles(
    snapshot(
      [
        doneTask("done-a", "2026-11-10T10:00:00+09:00", {
          title: "条件の確定",
          description: "最初の段落。\n\n二段落目は載せない。",
          completion_note: "温度は 350 度で確定",
          updated_at: "2026-11-10T02:00:00Z",
        }),
        doneTask("done-b", "2026-11-12T10:00:00+09:00", {
          title: "後の完了",
          updated_at: "2026-11-12T01:00:00Z",
        }),
      ],
      {
        documents: [
          {
            id: "doc-1",
            title: "確定の報告",
            task_id: "done-a",
            theme_id: "theme-exp",
            html: "<p>本文</p>",
          },
        ],
      },
    ),
    { now: NOW, generatedAt: null },
  );
  const content = files.get("completed/2026-11.md");
  assert.equal(
    content,
    [
      "---",
      "id: completed-2026-11",
      'title: "2026-11 に完了した Task"',
      "content_updated_at: 2026-11-12T10:00:00+09:00",
      "---",
      "",
      "# 2026-11 に完了した Task",
      "",
      "2026-11 に完了した Task（2 件）。中止した Task は含みません。",
      "",
      "[全体の地図（index）](../index.md)",
      "",
      "## EXP-A 触媒の条件出し（2）",
      "",
      `[Theme のファイル](../${THEME_FILE})`,
      "",
      "### 後の完了",
      "- ID: done-b ／ 完了: 2026-11-12 10:00",
      "",
      "### 条件の確定",
      "- ID: done-a ／ 完了: 2026-11-10 10:00",
      "- 完了メモ: 温度は 350 度で確定",
      "- 概要: 最初の段落。",
      "- 文書: [確定の報告](../docs/確定の報告_doc1.md)",
      "",
    ].join("\n"),
  );
});

// ---------------------------------------------------------------------------
// 書き手（main の TaskenViewService）での出し入れ
// ---------------------------------------------------------------------------

function pin(database, id, at) {
  database.db
    .prepare("UPDATE entities SET created_at = ?, updated_at = ? WHERE id = ?")
    .run(at, at, id);
}

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-view-completed-"));
  const database = new WorkspaceDatabase(path.join(base, "tasken.sqlite"));
  t.after(() => {
    if (database.db.open) database.db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const root = path.join(base, "Tasken");
  fs.mkdirSync(root, { recursive: true });
  database.setPreference("artifactDirectory", root);
  database.setPreference("taskenViewWriter", true);
  database.save("theme", { id: "theme-exp", name: "触媒の条件出し", code: "EXP-A" });
  database.save("task", {
    id: "task-a",
    title: "温度条件",
    state: "todo",
    project_id: "theme-exp",
  });
  database.save("task", {
    id: "task-sep",
    title: "九月に終えた件",
    state: "done",
    project_id: "theme-exp",
    completed_at: "2026-09-20T10:00:00+09:00",
  });
  for (const id of ["theme-exp", "task-a", "task-sep"])
    pin(database, id, "2026-11-01T00:00:00.000Z");
  const clock = { current: NOW };
  const service = new TaskenViewService({
    repository: database,
    now: () => new Date(clock.current.getTime()),
    env: {},
  });
  return { database, root, service, clock, viewDirectory: path.join(root, "View") };
}

const read = (viewDirectory, relative) =>
  fs.readFileSync(path.join(viewDirectory, relative), "utf8");

test("#852 完了した Task は Theme のファイルから消えて当月の保管に現れ、再開すると戻る", async (t) => {
  const { database, service, viewDirectory } = setup(t);
  await service.generateNow("test");
  assert.match(read(viewDirectory, THEME_FILE), /### 温度条件/);
  assert.ok(!fs.existsSync(path.join(viewDirectory, "completed", "2026-11.md")));

  database.save("task", {
    ...database.get("task", "task-a"),
    state: "done",
    completed_at: "2026-11-20T08:30:00+09:00",
  });
  const completed = await service.generateNow("test");
  assert.deepEqual(completed.written, [
    docxOf(THEME_FILE),
    THEME_FILE,
    "completed/2026-11.docx",
    "completed/2026-11.md",
    "index.docx",
    "index.md",
  ]);
  assert.ok(!read(viewDirectory, THEME_FILE).includes("温度条件"), "Theme のファイルから消える");
  assert.match(
    read(viewDirectory, "completed/2026-11.md"),
    /### 温度条件\n- ID: task-a ／ 完了: 2026-11-20 08:30/,
  );
  assert.match(read(viewDirectory, "index.md"), /\[2026-11\]\(completed\/2026-11\.md\) — 1 件/);
  const ledger = readTaskenViewLedger(viewDirectory).ledger;
  assert.ok(ledger.files["completed/2026-11.md"], "保管も台帳に載る（窓を出たら台帳から消す）");

  database.save("task", { ...database.get("task", "task-a"), state: "todo", completed_at: null });
  const reopened = await service.generateNow("test");
  assert.deepEqual(
    reopened.deleted,
    ["completed/2026-11.docx", "completed/2026-11.md"],
    "その月の完了が無くなればファイル（docx の添えも）も消す",
  );
  assert.match(read(viewDirectory, THEME_FILE), /### 温度条件/, "Theme のファイルに戻る");
  assert.ok(
    !read(viewDirectory, "index.md").includes("completed/2026-11.md"),
    "index から結ばない",
  );
});

test("#852 窓を出た月のファイルは、作り直しで消す（退避しない）。台帳が無くても同じ", async (t) => {
  const { database, root, service, clock, viewDirectory } = setup(t);
  await service.generateNow("test");
  assert.match(read(viewDirectory, "completed/2026-09.md"), /九月に終えた件/);

  // 12 月 1 日（+09:00）になると 9 月が窓を出る。
  clock.current = new Date("2026-12-01T00:00:00+09:00");
  const rolled = await service.generateNow("test");
  assert.deepEqual(rolled.deleted, ["completed/2026-09.docx", "completed/2026-09.md"]);
  assert.deepEqual(rolled.moved, []);
  assert.ok(!fs.existsSync(path.join(viewDirectory, "completed")), "空になった completed/ も消す");
  assert.ok(!fs.existsSync(path.join(root, "Inbox")), "Inbox へは移さない");
  assert.ok(!read(viewDirectory, "index.md").includes("完了の保管"));
  assert.deepEqual(service.status().cleanup, []);

  // 台帳を失った後でも、保管の名前の古い月は書き手の出力として消す。
  database.save("task", {
    ...database.get("task", "task-a"),
    state: "done",
    completed_at: "2026-12-01T09:00:00+09:00",
  });
  await service.generateNow("test");
  fs.writeFileSync(path.join(viewDirectory, "completed", "2026-05.md"), "古い保管", "utf8");
  fs.rmSync(path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE));
  assert.deepEqual(service.status().cleanup, [{ path: "completed/2026-05.md", action: "remove" }]);
  const rebuilt = await service.generateNow("test");
  assert.deepEqual(rebuilt.deleted, ["completed/2026-05.md"]);
  assert.deepEqual(rebuilt.moved, []);
  assert.ok(fs.existsSync(path.join(viewDirectory, "completed", "2026-12.md")));
  assert.ok(!fs.existsSync(path.join(root, "Inbox")));
});
