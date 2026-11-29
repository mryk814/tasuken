import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import {
  TASKEN_VIEW_RETRY_DELAYS_MS,
  TaskenViewService,
  readTaskenViewLedger,
} from "../src/main/services/taskenView.mjs";
import { TASKEN_VIEW_LONG_NOTE_CHARS } from "../src/shared/taskenViewSnapshot.mjs";

// #850 [802U3]：差分の書き出し（その場で上書き・prune・リトライ）。時計は固定する。
const NOW = new Date("2026-11-20T09:00:00+09:00");
const THEME_A = "themes/EXP-A-触媒の条件出し_themeaaa.md";
const THEME_B = "themes/EXP-B-装置の立ち上げ_themebbb.md";
const LONG_NOTE = "docs/長い考察_notelong.md";
// Markdown のすべてに、同じ名前の docx が添えて書かれる。
const docxOf = (relative) => relative.replace(/\.md$/, ".docx");

function pin(database, id, at) {
  database.db
    .prepare("UPDATE entities SET created_at = ?, updated_at = ? WHERE id = ?")
    .run(at, at, id);
}

function seed(database) {
  database.save("theme", { id: "theme-aaa", name: "触媒の条件出し", code: "EXP-A" });
  database.save("theme", { id: "theme-bbb", name: "装置の立ち上げ", code: "EXP-B" });
  database.save("task", {
    id: "task-a1",
    title: "温度条件",
    state: "todo",
    project_id: "theme-aaa",
  });
  database.save("task", { id: "task-b1", title: "校正", state: "doing", project_id: "theme-bbb" });
  database.save("task", { id: "task-in", title: "個人の件", state: "todo" });
  database.save("note", {
    id: "note-long",
    title: "長い考察",
    body_markdown: "あ".repeat(TASKEN_VIEW_LONG_NOTE_CHARS + 10),
    project_id: "theme-bbb",
  });
  for (const id of ["theme-aaa", "theme-bbb", "task-a1", "task-b1", "task-in", "note-long"]) {
    pin(database, id, "2026-11-18T00:00:00.000Z");
  }
}

/** node:fs を包んで、書き込み・削除の回数を数え、指定した失敗を起こす。 */
function countingFs({ fail } = {}) {
  const calls = {
    writes: [],
    unlinks: [],
    rmdirs: [],
    renames: 0,
    renameTargets: [],
    attempts: [],
    reads: [],
  };
  const wrapper = {
    ...fs,
    readFileSync: (target, ...rest) => {
      calls.reads.push(String(target));
      return fs.readFileSync(target, ...rest);
    },
    readdirSync: (...args) => fs.readdirSync(...args),
    readlinkSync: (...args) => fs.readlinkSync(...args),
    statSync: (...args) => fs.statSync(...args),
    mkdirSync: (...args) => fs.mkdirSync(...args),
    writeFileSync: (target, ...rest) => {
      calls.attempts.push(String(target));
      const error = fail?.(String(target), "write");
      if (error) throw error;
      calls.writes.push(String(target));
      return fs.writeFileSync(target, ...rest);
    },
    unlinkSync: (target) => {
      const error = fail?.(String(target), "unlink");
      if (error) throw error;
      calls.unlinks.push(String(target));
      return fs.unlinkSync(target);
    },
    rmdirSync: (target) => {
      calls.rmdirs.push(String(target));
      return fs.rmdirSync(target);
    },
    renameSync: (from, to) => {
      const error = fail?.(String(from), "rename");
      if (error) throw error;
      calls.renames += 1;
      calls.renameTargets.push(String(to));
      return fs.renameSync(from, to);
    },
  };
  return { wrapper, calls };
}

function setup(t, { fail } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-view-writer-"));
  const database = new WorkspaceDatabase(path.join(base, "tasken.sqlite"));
  // 閉じてから消す（Windows は開いた SQLite を消せない。FAILURES.md 2026-11-16）。
  t.after(() => {
    if (database.db.open) database.db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const root = path.join(base, "Tasken");
  fs.mkdirSync(root, { recursive: true });
  database.setPreference("artifactDirectory", root);
  database.setPreference("taskenViewWriter", true);
  seed(database);
  const { wrapper, calls } = countingFs({ fail });
  const sleeps = [];
  const service = new TaskenViewService({
    repository: database,
    now: () => new Date(NOW.getTime()),
    env: {},
    fileSystem: wrapper,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { base, root, database, service, calls, sleeps, viewDirectory: path.join(root, "View") };
}

function mtimes(directory) {
  const result = new Map();
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(current, entry.name), relative);
      else result.set(relative, fs.statSync(path.join(current, entry.name)).mtimeMs);
    }
  };
  walk(directory, "");
  return result;
}

function relativeWrites(calls, viewDirectory) {
  return calls.writes.map((target) =>
    path.relative(viewDirectory, target).split(path.sep).join("/"),
  );
}

test("#850 変わりの無い作り直しは、書き込みも mtime の変化も 0。一時ファイルも rename も使わない", async (t) => {
  const { service, calls, viewDirectory } = setup(t);
  const first = await service.generateNow("test");
  assert.equal(first.status, "written");
  assert.deepEqual(first.written, [
    docxOf(LONG_NOTE),
    LONG_NOTE,
    docxOf(THEME_A),
    THEME_A,
    docxOf(THEME_B),
    THEME_B,
    "themes/_inbox.docx",
    "themes/_inbox.md",
    "index.docx",
    "index.md",
  ]);
  // 射影のファイルは一時ファイル＋rename を使わない。台帳だけは一時ファイル＋rename で
  // 書く（#850 のレビューでの本人の決定：台帳は小さく、形が保たれる方を取る）。
  const ledgerPath = path.join(viewDirectory, ".tasken-view.json");
  assert.deepEqual(calls.renameTargets, [ledgerPath], "rename は台帳だけ");
  assert.ok(
    calls.attempts
      .filter((target) => target.endsWith(".tmp"))
      .every((target) => path.basename(target).startsWith(".tasken-view.json.")),
    "一時ファイルは台帳のものだけ",
  );
  const before = mtimes(viewDirectory);
  calls.writes.length = 0;
  for (let round = 0; round < 3; round += 1) {
    const again = await service.generateNow("test");
    assert.equal(again.status, "unchanged");
  }
  assert.deepEqual(calls.writes, [], "台帳を含めて 1 つも書かない");
  assert.deepEqual(calls.unlinks, []);
  assert.deepEqual(mtimes(viewDirectory), before, "mtime も変わらない");
});

test("#850 1 つの Task の編集は、その Theme のファイルと index だけを書き換える", async (t) => {
  const { database, service, calls, viewDirectory } = setup(t);
  await service.generateNow("test");
  const before = mtimes(viewDirectory);

  calls.writes.length = 0;
  database.save("task", { ...database.get("task", "task-a1"), title: "温度条件（再）" });
  const edited = await service.generateNow("test");
  const edited4 = [docxOf(THEME_A), THEME_A, "index.docx", "index.md"];
  assert.deepEqual(edited.written, edited4);
  assert.deepEqual(edited.deleted, []);
  const writes = relativeWrites(calls, viewDirectory);
  assert.deepEqual(writes.slice(0, 4), edited4);
  assert.equal(writes.length, 5);
  assert.match(writes[4], /^\.tasken-view\.json\.\d+\.\d+\.tmp$/, "最後に台帳（一時ファイル経由）");
  const after = mtimes(viewDirectory);
  for (const relative of [
    THEME_B,
    docxOf(THEME_B),
    "themes/_inbox.md",
    "themes/_inbox.docx",
    LONG_NOTE,
    docxOf(LONG_NOTE),
  ]) {
    assert.equal(after.get(relative), before.get(relative), `${relative} は触らない`);
  }

  // 別の Theme の長いノートの編集は、その docs/ のファイルと index だけ。
  calls.writes.length = 0;
  database.save("note", {
    ...database.get("note", "note-long"),
    body_markdown: "い".repeat(TASKEN_VIEW_LONG_NOTE_CHARS + 10),
  });
  const noteEdited = await service.generateNow("test");
  // この回の index.md は generated_at（front matter）だけが動く。docx は front matter を
  // 落とすので index.docx のバイト列は同じで、書かない（時計だけで docx が揺れない）。
  assert.deepEqual(noteEdited.written, [docxOf(LONG_NOTE), LONG_NOTE, "index.md"]);

  // View に出ない記録（Timeline）の変更は、鮮度の印が進むので index だけ。
  database.save("plan_node", {
    id: "plan-1",
    title: "マイルストーン",
    type: "milestone",
    state: "planned",
    sort_order: 0,
    project_id: "theme-aaa",
  });
  const unrelated = await service.generateNow("test");
  // 動くのは index.md の front matter（generated_at）だけ。docx のバイト列は同じなので、
  // index.docx は書かない。
  assert.deepEqual(unrelated.written, ["index.md"]);
  assert.ok(
    !fs.readFileSync(path.join(viewDirectory, "index.md"), "utf8").includes("マイルストーン"),
  );
});

// #850 のレビューでの本人の決定で、消すのは書き手が作った物とその競合の複製だけに
// なり、見知らぬファイルは Inbox/View から退避/ へ移すようになった。前の版のこの試験は
// 「期待に無い物はすべて消す」を確かめていたので、消す物と移す物を分けて確かめる形に
// 書き直した。
test("#850 消した・完了した要素・前の形・競合の複製は消し、見知らぬファイルは退避する", async (t) => {
  const { base, root, database, service, viewDirectory } = setup(t);
  await service.generateNow("test");
  const strays = [
    "themes/EXP-A-触媒の条件出し_themeaaa (1).md",
    "index-DESKTOP-ABC123.md",
    ".tasken-view-DESKTOP-ABC123.json",
    "now.md",
    "now.docx",
    "README.md",
    "themes/EXP-B.docx",
    "archive/EXP-B/2025.md",
    "themes/EXP-B/notes/読書メモ--note-pla.md",
  ];
  const userFiles = ["本人が置いたメモ.txt", "themes/本人の下書き.md"];
  for (const relative of [...strays, ...userFiles]) {
    fs.mkdirSync(path.dirname(path.join(viewDirectory, relative)), { recursive: true });
    fs.writeFileSync(path.join(viewDirectory, relative), "期待に無いファイル", "utf8");
  }
  // OS が置くファイルは数えず、動かさない。
  fs.writeFileSync(path.join(viewDirectory, "themes", "desktop.ini"), "[.ShellClassInfo]", "utf8");
  // View の外のファイルと、View の中から外を指すリンク（junction）の先には触らない。
  const outside = path.join(base, "Tasken", "Themes", "EXP-A");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "外のメモ.md"), "外", "utf8");
  fs.writeFileSync(path.join(base, "Tasken", "ルートのメモ.md"), "ルート", "utf8");
  fs.symlinkSync(outside, path.join(viewDirectory, "linked"), "junction");
  const cleanup = (status) => status.cleanup.map((entry) => `${entry.action}:${entry.path}`).sort();
  assert.deepEqual(
    cleanup(service.status()),
    [
      ...strays.map((relative) => `remove:${relative}`),
      ...userFiles.map((relative) => `move:${relative}`),
    ].sort(),
    "Settings には、書き出しと同じ計算で消す物と退避する物が出る",
  );

  database.remove("theme", "theme-aaa");
  database.save("task", { ...database.get("task", "task-in"), state: "done" });
  database.remove("note", "note-long");
  const result = await service.generateNow("test");
  assert.equal(result.status, "written");
  assert.deepEqual(result.failures, []);
  const gone = [THEME_A, docxOf(THEME_A), LONG_NOTE, docxOf(LONG_NOTE)];
  assert.deepEqual([...result.deleted].sort(), [...strays, ...gone].sort());
  for (const relative of [...strays, ...userFiles, ...gone]) {
    assert.ok(
      !fs.existsSync(path.join(viewDirectory, relative)),
      `${relative} は View から無くなる`,
    );
  }
  // 見知らぬファイルは消さず、{root}/Inbox/View から退避/{日付}/ の同じ相対パスへ移る。
  assert.deepEqual(result.moved.map((entry) => entry.from).sort(), [...userFiles].sort());
  for (const relative of userFiles) {
    const moved = path.join(root, "Inbox", "View から退避", "2026-11-20", ...relative.split("/"));
    assert.equal(fs.readFileSync(moved, "utf8"), "期待に無いファイル", `${relative} を退避する`);
  }
  assert.ok(
    fs.existsSync(path.join(viewDirectory, "themes", "desktop.ini")),
    "OS のファイルは触らない",
  );
  assert.ok(!fs.existsSync(path.join(viewDirectory, "archive")), "空になったフォルダも消す");
  assert.ok(!fs.existsSync(path.join(viewDirectory, "themes", "EXP-B")));
  assert.ok(!fs.existsSync(path.join(viewDirectory, "docs")));
  assert.equal(fs.readFileSync(path.join(outside, "外のメモ.md"), "utf8"), "外");
  assert.equal(fs.readFileSync(path.join(base, "Tasken", "ルートのメモ.md"), "utf8"), "ルート");
  assert.ok(fs.existsSync(path.join(viewDirectory, "linked")), "リンクは辿らず消さない");
  // Theme を消したので、その Task は inbox に移る。完了した個人の件は inbox から消える。
  const inbox = fs.readFileSync(path.join(viewDirectory, "themes", "_inbox.md"), "utf8");
  assert.ok(inbox.includes("温度条件") && !inbox.includes("個人の件"));
  assert.ok(fs.existsSync(path.join(viewDirectory, THEME_B)));
  const ledger = readTaskenViewLedger(viewDirectory);
  assert.deepEqual(
    Object.keys(ledger.ledger.files).sort(),
    [
      "index.docx",
      "index.md",
      THEME_B,
      docxOf(THEME_B),
      "themes/_inbox.docx",
      "themes/_inbox.md",
    ].sort(),
  );
  assert.deepEqual(service.status().cleanup, []);
  assert.deepEqual(
    service
      .status()
      .recentlyMoved.map((entry) => entry.from)
      .sort(),
    [...userFiles].sort(),
    "退避した物は Settings に残る",
  );
  assert.ok(base);
});

test("#850 一時的なロックは 100ms → 300ms → 1000ms 待って試し直す", async (t) => {
  let remaining = 2;
  const busy = setup(t, {
    fail: (target) => {
      if (!target.endsWith("index.md") || remaining <= 0) return null;
      remaining -= 1;
      return Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    },
  });
  const ok = await busy.service.generateNow("test");
  assert.equal(ok.status, "written");
  assert.ok(ok.written.includes("index.md"));
  assert.deepEqual(busy.sleeps, [100, 300]);

  const locked = setup(t, {
    fail: (target) =>
      target.endsWith("index.md")
        ? Object.assign(new Error("operation not permitted"), { code: "EPERM" })
        : null,
  });
  const failed = await locked.service.generateNow("test");
  assert.equal(failed.status, "failed");
  assert.deepEqual(locked.sleeps, [...TASKEN_VIEW_RETRY_DELAYS_MS]);
  assert.equal(
    locked.calls.attempts.filter((target) => target.endsWith("index.md")).length,
    TASKEN_VIEW_RETRY_DELAYS_MS.length + 1,
    "最初の 1 回と合わせて 4 回",
  );
  assert.equal(
    readTaskenViewLedger(locked.viewDirectory).state,
    "missing",
    "落ちたら台帳は書かない",
  );

  // 待っても通らない失敗（容量不足など）は試し直さない。
  const full = setup(t, {
    fail: () => Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
  });
  assert.equal((await full.service.generateNow("test")).status, "failed");
  assert.deepEqual(full.sleeps, []);
});

test("#850 書き出しは同期の出来事を作らない", async (t) => {
  const { database, service } = setup(t);
  const before = database.syncPacketHeaders().length;
  await service.generateNow("test");
  database.save("task", { ...database.get("task", "task-a1"), title: "温度条件2" });
  const afterEdit = database.syncPacketHeaders().length;
  await service.generateNow("test");
  await service.rebuild();
  assert.equal(database.syncPacketHeaders().length, afterEdit, "書き出しで差分は増えない");
  assert.equal(afterEdit, before + 1, "増えたのは本人の編集の 1 件だけ");
});

// ---------------------------------------------------------------------------
// #850 のレビュー（2026-11-29）で足した試験。本人が置いた物を消さない・View がリンク
// なら片付けない・片付けの失敗で止めない・読めない台帳から戻れる・更新時刻だけの
// ずれで書き直さない。
// ---------------------------------------------------------------------------

function put(viewDirectory, relative, content = "置いた物") {
  const absolute = path.join(viewDirectory, ...relative.split("/"));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, "utf8");
}

const EVACUATED = ["Inbox", "View から退避", "2026-11-20"];

test("#850 台帳の無い最初の作り直しで、前の形の生成物は消し、本人のファイルは退避する", async (t) => {
  const { root, service, viewDirectory } = setup(t);
  for (const relative of ["now.md", "README.md", "themes/EXP-A.md", "archive/EXP-A/2025.md"]) {
    put(viewDirectory, relative, "前の形");
  }
  put(viewDirectory, "themes/本人のメモ.md", "本人の物");
  put(viewDirectory, "メモ.txt", "View の中のメモ");
  // 退避の先に同じ名前があれば、上書きせずに番号を付ける。
  put(path.join(root, ...EVACUATED), "メモ.txt", "前に退避した物");
  // 台帳が無くても、Settings には同じ計算で出る。
  assert.deepEqual(
    service
      .status()
      .cleanup.map((entry) => `${entry.action}:${entry.path}`)
      .sort(),
    [
      "remove:README.md",
      "remove:archive/EXP-A/2025.md",
      "remove:now.md",
      "remove:themes/EXP-A.md",
      "move:themes/本人のメモ.md",
      "move:メモ.txt",
    ].sort(),
  );
  const result = await service.generateNow("test");
  assert.deepEqual(result.failures, []);
  assert.deepEqual([...result.deleted].sort(), [
    "README.md",
    "archive/EXP-A/2025.md",
    "now.md",
    "themes/EXP-A.md",
  ]);
  assert.deepEqual(result.moved.map((entry) => `${entry.from} → ${entry.to}`).sort(), [
    "themes/本人のメモ.md → Inbox/View から退避/2026-11-20/themes/本人のメモ.md",
    "メモ.txt → Inbox/View から退避/2026-11-20/メモ (2).txt",
  ]);
  const evacuated = path.join(root, ...EVACUATED);
  assert.equal(fs.readFileSync(path.join(evacuated, "メモ.txt"), "utf8"), "前に退避した物");
  assert.equal(fs.readFileSync(path.join(evacuated, "メモ (2).txt"), "utf8"), "View の中のメモ");
  assert.equal(
    fs.readFileSync(path.join(evacuated, "themes", "本人のメモ.md"), "utf8"),
    "本人の物",
  );
});

test("#850 前の版の台帳がある更新の後は、台帳の物は消し、台帳に無い本人のファイルは退避する", async (t) => {
  const { root, service, viewDirectory } = setup(t);
  // 前の版（#811〜#849）の台帳。mtime を持たず、前の形のファイルを載せている。
  const oldFiles = ["now.md", "themes/EXP-A.md", "themes/EXP-A/documents/報告--document.md"];
  for (const relative of oldFiles) put(viewDirectory, relative, "前の形");
  put(viewDirectory, "themes/EXP-A/手書き.md", "本人が置いた物");
  fs.writeFileSync(
    path.join(viewDirectory, ".tasken-view.json"),
    `${JSON.stringify({
      schema: "tasken-view/v1",
      writerDeviceId: "",
      generatedAt: "2026-11-19T00:00:00.000Z",
      cursors: {},
      files: Object.fromEntries(oldFiles.map((relative) => [relative, { sha256: "x", size: 9 }])),
    })}\n`,
    "utf8",
  );
  const result = await service.generateNow("test");
  assert.deepEqual([...result.deleted].sort(), [...oldFiles].sort());
  assert.deepEqual(
    result.moved.map((entry) => entry.from),
    ["themes/EXP-A/手書き.md"],
  );
  assert.equal(
    fs.readFileSync(path.join(root, ...EVACUATED, "themes", "EXP-A", "手書き.md"), "utf8"),
    "本人が置いた物",
  );
  assert.ok(!fs.existsSync(path.join(viewDirectory, "themes", "EXP-A")), "空のフォルダは消す");
});

test("#850 View が junction なら、何も消さず移さず、Settings に知らせる", async (t) => {
  const { base, service, viewDirectory } = setup(t);
  const elsewhere = path.join(base, "elsewhere");
  put(elsewhere, "他所の大事なファイル.md", "他所");
  put(elsewhere, "now.md", "他所の now");
  fs.symlinkSync(elsewhere, viewDirectory, "junction");
  const status = service.status();
  assert.equal(status.viewLinked, true);
  assert.deepEqual(status.cleanup, []);
  const result = await service.generateNow("test");
  assert.equal(result.viewLinked, true);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.moved, []);
  assert.equal(fs.readFileSync(path.join(elsewhere, "他所の大事なファイル.md"), "utf8"), "他所");
  assert.equal(fs.readFileSync(path.join(elsewhere, "now.md"), "utf8"), "他所の now");
  assert.equal(service.lastRun.viewLinked, true);
});

test("#850 片付けで消せない・移せないファイルがあっても、index と台帳まで書き、次の回に消す", async (t) => {
  let locked = true;
  const busy = () => Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
  const { root, service, sleeps, viewDirectory } = setup(t, {
    fail: (target, action) => {
      if (!locked) return null;
      if (action === "unlink" && target.endsWith("now.md")) return busy();
      if (action === "rename" && target.endsWith("開いている.docx")) return busy();
      return null;
    },
  });
  put(viewDirectory, "now.md", "前の形");
  put(viewDirectory, "開いている.docx", "Word で開いている");
  const result = await service.generateNow("test");
  assert.equal(result.status, "written");
  assert.deepEqual(result.failures.map((entry) => `${entry.action}:${entry.path}`).sort(), [
    "move:開いている.docx",
    "remove:now.md",
  ]);
  assert.deepEqual(sleeps, [...TASKEN_VIEW_RETRY_DELAYS_MS, ...TASKEN_VIEW_RETRY_DELAYS_MS]);
  assert.ok(result.written.includes("index.md"), "index は書く");
  const ledger = readTaskenViewLedger(viewDirectory);
  assert.equal(ledger.state, "present", "台帳も書く");
  assert.deepEqual(ledger.ledger.leftovers, ["now.md"], "消し損ねた生成物を覚える");
  assert.ok(fs.existsSync(path.join(viewDirectory, "now.md")));
  assert.equal(
    fs.readFileSync(path.join(viewDirectory, "開いている.docx"), "utf8"),
    "Word で開いている",
    "移せなければその場に残す",
  );

  locked = false;
  const again = await service.generateNow("test");
  assert.deepEqual(again.deleted, ["now.md"]);
  assert.deepEqual(
    again.moved.map((entry) => entry.from),
    ["開いている.docx"],
  );
  assert.ok(fs.existsSync(path.join(root, ...EVACUATED, "開いている.docx")));
  assert.equal(readTaskenViewLedger(viewDirectory).ledger.leftovers, undefined);
});

test("#850 読めない台帳は、自動では書かず、引き継ぐ・作り直すで書き直せる", async (t) => {
  const { service, viewDirectory } = setup(t);
  await service.generateNow("test");
  const ledgerPath = path.join(viewDirectory, ".tasken-view.json");
  fs.writeFileSync(ledgerPath, "{途中で切れた", "utf8");
  assert.equal((await service.generateNow("test")).status, "ledger-invalid");
  assert.equal(service.status().writerState, "invalid");

  const taken = await service.takeOver();
  assert.ok(["written", "unchanged"].includes(taken.status), taken.status);
  assert.equal(readTaskenViewLedger(viewDirectory).state, "present");
  assert.equal(service.status().writerState, "self");
  assert.equal((await service.generateNow("test")).status, "unchanged");

  fs.writeFileSync(ledgerPath, "{また壊れた", "utf8");
  const rebuilt = await service.rebuild();
  assert.ok(["written", "unchanged"].includes(rebuilt.status), rebuilt.status);
  assert.equal(readTaskenViewLedger(viewDirectory).state, "present");
  // 書き直した台帳は前の名前を知らないが、期待のファイルは残る（消さない）。
  assert.ok(fs.existsSync(path.join(viewDirectory, THEME_A)));
});

test("#850 中身が同じで更新時刻だけがずれたファイルは書き直さず、切れたファイルは書き直す", async (t) => {
  const { service, calls, viewDirectory } = setup(t);
  await service.generateNow("test");
  const themePath = path.join(viewDirectory, THEME_A);
  const original = fs.readFileSync(themePath);
  const later = new Date(Date.now() + 3600 * 1000);
  fs.utimesSync(themePath, later, later);
  calls.writes.length = 0;
  calls.reads.length = 0;
  const drift = await service.generateNow("test");
  assert.equal(drift.status, "unchanged");
  assert.deepEqual(drift.written, []);
  assert.ok(!calls.writes.includes(themePath), "中身が同じなら書き直さない");
  assert.ok(calls.reads.includes(themePath), "更新時刻がずれた物だけ読んで比べる");
  assert.ok(
    !calls.reads.some((target) => target.endsWith(path.basename(THEME_B))),
    "ずれていない物は読まない",
  );
  // 台帳の時刻を直したので、次の回は 1 つも書かない。
  calls.writes.length = 0;
  assert.equal((await service.generateNow("test")).status, "unchanged");
  assert.deepEqual(calls.writes, []);

  // 大きさが同じで中身が違う（途中で切れた・外から書き換わった）ファイルは書き直す。
  const torn = Buffer.from(original);
  torn.fill(0x20, Math.floor(torn.length / 2));
  fs.writeFileSync(themePath, torn);
  const repaired = await service.generateNow("test");
  // 時計は固定なので generated_at は変わらず、index は同じまま（書き直すのはこの 1 つ）。
  assert.deepEqual(repaired.written, [THEME_A]);
  assert.ok(fs.readFileSync(themePath).equals(original));
});
