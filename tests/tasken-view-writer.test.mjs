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
  const calls = { writes: [], unlinks: [], rmdirs: [], renames: 0, attempts: [] };
  const wrapper = {
    ...fs,
    readFileSync: (...args) => fs.readFileSync(...args),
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
      calls.unlinks.push(String(target));
      return fs.unlinkSync(target);
    },
    rmdirSync: (target) => {
      calls.rmdirs.push(String(target));
      return fs.rmdirSync(target);
    },
    renameSync: (...args) => {
      calls.renames += 1;
      return fs.renameSync(...args);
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
    "docs/長い考察_notelong.md",
    THEME_A,
    THEME_B,
    "themes/_inbox.md",
    "index.md",
  ]);
  assert.equal(calls.renames, 0, "rename は使わない");
  assert.ok(
    calls.attempts.every((target) => !target.endsWith(".tmp")),
    "一時ファイルを作らない",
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
  assert.deepEqual(edited.written, [THEME_A, "index.md"]);
  assert.deepEqual(edited.deleted, []);
  assert.deepEqual(relativeWrites(calls, viewDirectory), [
    THEME_A,
    "index.md",
    ".tasken-view.json",
  ]);
  const after = mtimes(viewDirectory);
  for (const relative of [THEME_B, "themes/_inbox.md", LONG_NOTE]) {
    assert.equal(after.get(relative), before.get(relative), `${relative} は触らない`);
  }

  // 別の Theme の長いノートの編集は、その docs/ のファイルと index だけ。
  calls.writes.length = 0;
  database.save("note", {
    ...database.get("note", "note-long"),
    body_markdown: "い".repeat(TASKEN_VIEW_LONG_NOTE_CHARS + 10),
  });
  const noteEdited = await service.generateNow("test");
  assert.deepEqual(noteEdited.written, [LONG_NOTE, "index.md"]);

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
  assert.deepEqual(unrelated.written, ["index.md"]);
  assert.ok(
    !fs.readFileSync(path.join(viewDirectory, "index.md"), "utf8").includes("マイルストーン"),
  );
});

test("#850 消した・完了した要素のファイルと、期待に無いファイルを View の中だけ消す", async (t) => {
  const { base, database, service, viewDirectory } = setup(t);
  await service.generateNow("test");
  const strays = [
    "themes/EXP-A-触媒の条件出し_themeaaa (1).md",
    "index-DESKTOP-ABC123.md",
    ".tasken-view-DESKTOP-ABC123.json",
    "now.md",
    "now.docx",
    "README.md",
    "themes/EXP-A.docx",
    "archive/EXP-A/2025.md",
    "themes/EXP-A/notes/読書メモ--note-pla.md",
    "本人が置いたメモ.txt",
  ];
  for (const relative of strays) {
    fs.mkdirSync(path.dirname(path.join(viewDirectory, relative)), { recursive: true });
    fs.writeFileSync(path.join(viewDirectory, relative), "期待に無いファイル", "utf8");
  }
  // View の外のファイルと、View の中から外を指すリンク（junction）の先には触らない。
  const outside = path.join(base, "Tasken", "Themes", "EXP-A");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "外のメモ.md"), "外", "utf8");
  fs.writeFileSync(path.join(base, "Tasken", "ルートのメモ.md"), "ルート", "utf8");
  fs.symlinkSync(outside, path.join(viewDirectory, "linked"), "junction");
  assert.deepEqual(
    [...service.status().conflicts].sort(),
    [...strays].sort(),
    "Settings には、次に消すファイルとして出る",
  );

  database.remove("theme", "theme-aaa");
  database.save("task", { ...database.get("task", "task-in"), state: "done" });
  database.remove("note", "note-long");
  const result = await service.generateNow("test");
  assert.equal(result.status, "written");
  assert.deepEqual([...result.deleted].sort(), [...strays, THEME_A, LONG_NOTE].sort());
  for (const relative of [...strays, THEME_A, LONG_NOTE]) {
    assert.ok(!fs.existsSync(path.join(viewDirectory, relative)), `${relative} を消す`);
  }
  assert.ok(!fs.existsSync(path.join(viewDirectory, "archive")), "空になったフォルダも消す");
  assert.ok(!fs.existsSync(path.join(viewDirectory, "themes", "EXP-A")));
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
    ["index.md", THEME_B, "themes/_inbox.md"].sort(),
  );
  assert.deepEqual(service.status().conflicts, []);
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
