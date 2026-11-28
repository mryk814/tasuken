import assert from "node:assert/strict";
import test from "node:test";

import { buildTaskenViewFiles } from "../src/shared/taskenViewMarkdown.mjs";
import { TASKEN_VIEW_SLUG_MAX_CHARS, taskenViewSlug } from "../src/shared/taskenViewNaming.mjs";

// #849 [802U2]：Markdown の形と名前。時計は固定する。
const NOW = new Date("2026-11-20T09:00:00+09:00");
const GENERATED_AT = "2026-11-20T09:00:00+09:00";

const NASTY_TITLES = [
  "CON",
  "aux.txt",
  "nul.",
  'a<b>c:d"e/f\\g|h?i*j',
  "   前後に空白   ",
  "末尾が点。。...",
  "[リンク](壊す)#見出し%20&?",
  "🧪試験管と😀絵文字",
  "長".repeat(300),
  "COM1.backup",
  "",
  "改行\nを含む\t題名",
];

function snapshotWith(titles) {
  const themes = titles.map((title, index) => ({
    id: `0000000${index}-theme-${index}`.slice(-24),
    name: title,
    code: index % 2 ? "" : `C${index}`,
    updated_at: "2026-11-18T01:00:00.000Z",
  }));
  const tasks = titles.map((title, index) => ({
    id: `task-${index}`,
    title,
    state: index % 3 ? "todo" : "doing",
    project_id: themes[index].id,
    description: `${title}の説明`,
    created_at: "2026-11-10T00:00:00.000Z",
    updated_at: "2026-11-10T00:00:00.000Z",
  }));
  const documents = titles.map((title, index) => ({
    id: `doc-${index}-0000`,
    title,
    task_id: tasks[index].id,
    theme_id: themes[index].id,
    html: `<h1>${index}</h1><p>本文</p>`,
    updated_at: "2026-11-12T00:00:00.000Z",
  }));
  const notes = titles.map((title, index) => ({
    id: `note-${index}-long`,
    title,
    body_markdown: "長い本文。".repeat(300),
    project_id: themes[index].id,
    updated_at: "2026-11-13T00:00:00.000Z",
  }));
  return {
    themes,
    tasks,
    schedules: [
      {
        id: "sch-0",
        owner_type: "task",
        owner_id: "task-0",
        end_date: "2026-11-19",
        date_kind: "deadline",
        updated_at: "2026-11-10T00:00:00.000Z",
      },
    ],
    notes,
    documents,
    resources: [],
    references: [
      {
        id: "ref-1",
        source_type: "task",
        source_id: "task-1",
        target_type: "note",
        target_id: "note-2-long",
        relation_type: "related_to",
        status: "asserted",
      },
    ],
    workReceipts: [],
    marks: {
      sourceAsOf: "2026-11-19T10:00:00+09:00",
      sourceWatermark: "device-a:3,device-b:9",
      publisherDevice: "device-a",
    },
  };
}

/** Windows・OneDrive で有効なファイル名か。 */
function assertValidSegment(segment, where) {
  assert.ok(segment.length > 0, `${where}: 空の名前`);
  assert.ok(!/[\\/:*?"<>|]/.test(segment), `${where}: 禁止文字 ${segment}`);
  assert.ok(!/\p{Cc}/u.test(segment), `${where}: 制御文字 ${segment}`);
  assert.ok(!/[. ]$/.test(segment), `${where}: 末尾が点か空白 ${segment}`);
  assert.ok(!/^ /.test(segment), `${where}: 先頭が空白 ${segment}`);
  const base = segment.split(".")[0];
  assert.ok(!/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(base), `${where}: 予約名 ${segment}`);
  assert.ok(new TextEncoder().encode(segment).length <= 255, `${where}: 長すぎる ${segment}`);
  assert.ok(!/^~\$/.test(segment) && segment.toLowerCase() !== "desktop.ini", where);
}

/** 中身の Markdown のリンクを全部拾う（[文字](先) と [文字](<先>)）。 */
function linksOf(content) {
  const links = [];
  // 逃がした \] はリンクの終わりではない（CommonMark）。
  const pattern = /(?<!\\)\]\((<[^>]*>|[^)\s]*)\)/g;
  // front matter は YAML で、Markdown のリンクではない。
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, "");
  for (const match of body.matchAll(pattern)) {
    links.push(match[1].replace(/^<|>$/g, ""));
  }
  return links;
}

function resolveRelative(from, href) {
  const parts = from.split("/").slice(0, -1);
  for (const part of decodeURIComponent(href).split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

test("#849 長い題名・記号の題名でも Windows と OneDrive で有効な名前になる", () => {
  const files = buildTaskenViewFiles(snapshotWith(NASTY_TITLES), {
    now: NOW,
    generatedAt: GENERATED_AT,
  });
  const seen = new Set();
  for (const relative of files.keys()) {
    for (const segment of relative.split("/")) assertValidSegment(segment, relative);
    assert.ok(Array.from(relative).length <= 80, `View の中の相対パスは短く: ${relative}`);
    assert.ok(!seen.has(relative.toLowerCase()), `大文字小文字の違いだけの重複: ${relative}`);
    seen.add(relative.toLowerCase());
  }
  // Theme が 12 件・文書と長いノートが 24 件・index。
  assert.equal(files.size, 1 + NASTY_TITLES.length + NASTY_TITLES.length * 2);
  for (const title of NASTY_TITLES) {
    const slug = taskenViewSlug(title);
    assert.ok(Array.from(slug).length <= TASKEN_VIEW_SLUG_MAX_CHARS + 1, slug);
    assertValidSegment(`${slug}_abcd1234.md`, title);
  }
});

test("#849 出力の相対リンクは、すべて出力の中のファイルを指す（リンク切れ 0）", () => {
  for (const titles of [NASTY_TITLES, ["普通の題名", "二つ目"]]) {
    const files = buildTaskenViewFiles(snapshotWith(titles), {
      now: NOW,
      generatedAt: GENERATED_AT,
    });
    let checked = 0;
    for (const [relative, content] of files) {
      for (const href of linksOf(content)) {
        // 本人の本文にある URL（https: など）は確かめる対象の外。
        if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
        const target = resolveRelative(relative, href);
        assert.ok(files.has(target), `${relative} → ${href}（${target}）が無い`);
        checked += 1;
      }
    }
    assert.ok(checked > titles.length * 3, `リンクを確かめた数: ${checked}`);
  }
});

test("#849 鮮度の印は index の front matter にだけ。ほかのファイルは id・title・status・content_updated_at だけ", () => {
  const files = buildTaskenViewFiles(snapshotWith(["触媒の条件出し"]), {
    now: NOW,
    generatedAt: GENERATED_AT,
  });
  const index = files.get("index.md");
  assert.match(
    index,
    /^---\nsource_as_of: 2026-11-19T10:00:00\+09:00\ngenerated_at: 2026-11-20T09:00:00\+09:00\nsource_watermark: "device-a:3,device-b:9"\npublisher_device: device-a\n---\n/,
  );
  for (const [relative, content] of files) {
    if (relative === "index.md") continue;
    const front = content.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(front, `${relative} に front matter`);
    const keys = front[1].split("\n").map((line) => line.split(":")[0]);
    for (const key of keys) {
      assert.ok(
        ["id", "title", "status", "content_updated_at"].includes(key),
        `${relative}: ${key}`,
      );
    }
    for (const mark of ["source_as_of", "generated_at", "source_watermark", "publisher_device"]) {
      assert.ok(!content.includes(mark), `${relative} に ${mark} を書かない`);
    }
  }
  // generated_at だけを変えても、index 以外は 1 バイトも変わらない。
  const later = buildTaskenViewFiles(snapshotWith(["触媒の条件出し"]), {
    now: new Date("2026-12-24T09:00:00+09:00"),
    generatedAt: "2026-12-24T09:00:00+09:00",
  });
  for (const [relative, content] of files) {
    if (relative !== "index.md") assert.equal(later.get(relative), content, relative);
  }
});

test("#849 Task は見出しとメタ行、index は Focus・Theme の表・文書の一覧", () => {
  const files = buildTaskenViewFiles(snapshotWith(["触媒の条件出し", "装置の立ち上げ"]), {
    now: NOW,
    generatedAt: GENERATED_AT,
  });
  const index = files.get("index.md");
  assert.match(
    index,
    /## Focus\n\n### 期限切れ（1）\n\n- \[触媒の条件出し\]\(themes\/C0-触媒の条件出し_[0-9a-z]+\.md\) — C0 触媒の条件出し ／ 期日: 2026-11-19 ／ ID: task-0/,
  );
  assert.match(index, /\| Theme \| 状態 \| 未完了 \| 期限切れ \|/);
  assert.match(
    index,
    /## 文書\n\n- \[装置の立ち上げ\]\(docs\/装置の立ち上げ_doc10000\.md\) — 文書 ／ /,
  );
  assert.ok(!index.includes("完了の保管"), "保管が無ければ結ばない");
  const themePath = [...files.keys()].find((key) => key.startsWith("themes/C0-"));
  const theme = files.get(themePath);
  assert.match(
    theme,
    /### 触媒の条件出し\n- ID: task-0 ／ 状態: 進行中 ／ 期日: 2026-11-19\n- 参照: \[触媒の条件出し\]\(\.\.\/docs\/[^)]+\)（文書）\n- 概要: 触媒の条件出しの説明\n/,
  );
  assert.ok(theme.endsWith("\n") && !theme.endsWith("\n\n"));
  assert.ok(!theme.includes("\r"));
  // 完了の保管があれば index から結ぶ。#852 でビルダーが完了の Task から作るように
  // なったので、snapshot に保管を差し込む形から、完了の Task を渡す形に替えた。
  const base = snapshotWith(["触媒の条件出し"]);
  const withArchive = buildTaskenViewFiles(
    {
      ...base,
      tasks: [
        ...base.tasks,
        ...["11-01T10:00", "11-19T10:00"].map((at, index) => ({
          id: `done-${index}`,
          title: `終えた件${index}`,
          state: "done",
          project_id: base.themes[0].id,
          completed_at: `2026-${at}:00+09:00`,
        })),
      ],
    },
    { now: NOW, generatedAt: GENERATED_AT },
  );
  assert.match(
    withArchive.get("index.md"),
    /## 完了の保管\n\n当月と前 2 か月に完了した Task を、月ごとに置いています（中止は含みません）。\n\n- \[2026-11\]\(completed\/2026-11\.md\) — 2 件/,
  );
});

test("#849 持ち主の Task が閉じた文書は、Theme の一覧でも docs/ と同じく閉じた印を出す", () => {
  const files = buildTaskenViewFiles(
    {
      themes: [{ id: "theme-1", name: "触媒", code: "C1" }],
      tasks: [
        { id: "task-done", title: "終わった件", state: "done", project_id: "theme-1" },
        { id: "task-cancel", title: "やめた件", state: "cancelled", project_id: "theme-1" },
        { id: "task-open", title: "続く件", state: "todo", project_id: "theme-1" },
      ],
      documents: [
        {
          id: "doc-done",
          title: "完了の報告",
          task_id: "task-done",
          theme_id: "theme-1",
          html: "",
        },
        {
          id: "doc-cancel",
          title: "中止の報告",
          task_id: "task-cancel",
          theme_id: "theme-1",
          html: "",
        },
        {
          id: "doc-open",
          title: "途中の報告",
          task_id: "task-open",
          theme_id: "theme-1",
          html: "",
        },
      ],
    },
    { now: NOW, generatedAt: GENERATED_AT },
  );
  const theme = files.get("themes/C1-触媒_theme1.md");
  assert.match(theme, /\[完了の報告\]\([^)]+\) — Task「終わった件」（完了）（ID: doc-done）/);
  assert.match(theme, /\[中止の報告\]\([^)]+\) — Task「やめた件」（中止）（ID: doc-cancel）/);
  assert.match(theme, /\[途中の報告\]\([^)]+\) — Task「続く件」（ID: doc-open）/);
  const doneDoc = [...files].find(([relative]) => relative.startsWith("docs/完了の報告"))[1];
  assert.match(doneDoc, /Task: 終わった件（ID: task-done・完了）/);
  const cancelDoc = [...files].find(([relative]) => relative.startsWith("docs/中止の報告"))[1];
  assert.match(cancelDoc, /Task: やめた件（ID: task-cancel・中止）/);
});

test("#852 完了の保管があっても、出力の相対リンクはすべて出力の中のファイルを指す（リンク切れ 0）", () => {
  for (const titles of [NASTY_TITLES, ["普通の題名", "二つ目"]]) {
    const base = snapshotWith(titles);
    const done = titles.map((title, index) => ({
      id: `done-${index}`,
      title: `${title}（完了）`,
      state: "done",
      // 半分は Theme なし（Theme なしのファイルが無いときは結ばない）。
      project_id: index % 2 ? base.themes[index].id : "",
      description: `[相対](../x.md) ${title}`,
      completion_note: "[メモ](note.md)",
      completed_at: `2026-${index % 3 ? "11" : "10"}-0${(index % 9) + 1}T10:00:00+09:00`,
    }));
    const documents = [
      ...base.documents,
      ...done.map((task, index) => ({
        id: `donedoc-${index}`,
        title: `${task.title}の報告`,
        task_id: task.id,
        html: "<p>本文</p>",
      })),
    ];
    const files = buildTaskenViewFiles(
      { ...base, tasks: [...base.tasks, ...done], documents },
      { now: NOW, generatedAt: GENERATED_AT },
    );
    const archives = [...files.keys()].filter((relative) => relative.startsWith("completed/"));
    assert.deepEqual(archives, ["completed/2026-11.md", "completed/2026-10.md"]);
    let checked = 0;
    let fromArchives = 0;
    for (const [relative, content] of files) {
      for (const href of linksOf(content)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
        const target = resolveRelative(relative, href);
        assert.ok(files.has(target), `${relative} → ${href}（${target}）が無い`);
        checked += 1;
        if (relative.startsWith("completed/")) fromArchives += 1;
      }
    }
    assert.ok(fromArchives >= titles.length, `保管から確かめたリンク: ${fromArchives}`);
    assert.ok(checked > titles.length * 4, `リンクを確かめた数: ${checked}`);
    // index は在る保管だけを結ぶ。Theme のファイルは保管を結ばない（時計に依らせない）。
    const index = files.get("index.md");
    for (const archive of archives) assert.ok(index.includes(`](${archive})`), archive);
    for (const [relative, content] of files) {
      if (!relative.startsWith("themes/")) continue;
      assert.ok(!content.includes("completed/"), `${relative} は保管を結ばない`);
      assert.ok(!/ID: done-\d+ /.test(content), `${relative} に完了の Task を出さない`);
    }
  }
});
