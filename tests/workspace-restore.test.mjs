import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { build } from "esbuild";

import {
  WorkspaceDatabase,
  inspectWorkspaceBackup,
  prepareRestoredCopy,
} from "../src/main/repositories/workspaceRepository.mjs";
import {
  SharedFolderSyncService,
  SYNC_PACKET_FILE_PATTERN,
} from "../src/main/services/sharedFolderSync.mjs";

async function load(entry) {
  const bundled = await build({
    entryPoints: [path.resolve(entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
  );
}

const { AutomaticSnapshotBackupService } = await load(
  "src/main/services/automaticSnapshotBackup.ts",
);
const { applyPendingRestore, cancelStagedRestore, listBackups, readRestoreOutcome, stageRestore } =
  await load("src/main/services/workspaceRestore.ts");

const DATABASE = "research-desk.sqlite";

/** 一時の userData に、記録と添付のある作業台を作る。 */
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-restore-"));
  const userData = path.join(root, "userData");
  const backups = path.join(root, "Backups");
  const state = { repository: new WorkspaceDatabase(path.join(userData, DATABASE)) };
  t.after(() => {
    if (state.repository?.db.open) state.repository.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const attachment = (directory, name) => path.join(userData, "attachments", directory, name);
  const writeAttachment = (directory, name, content) => {
    fs.mkdirSync(path.dirname(attachment(directory, name)), { recursive: true });
    fs.writeFileSync(attachment(directory, name), content);
  };
  const database = () => ({
    entityCount: () => state.repository.entityCount(),
    userEntityCount: () => state.repository.userEntityCount(),
    workspaceId: () => state.repository.workspaceId,
    backupTo: (filePath, shouldAbort) => state.repository.backupTo(filePath, shouldAbort),
    inspectBackup: (filePath) => inspectWorkspaceBackup(filePath),
  });
  let tick = 0;
  const now = () => new Date(`2026-11-14T01:02:${String(tick++).padStart(2, "0")}.000Z`);
  return {
    root,
    userData,
    backups,
    state,
    attachment,
    writeAttachment,
    now,
    /** 「控えを今すぐ作る」と同じ道。 */
    async backup() {
      const service = new AutomaticSnapshotBackupService({
        database: database(),
        defaultDirectory: backups,
        attachmentDirectory: path.join(userData, "attachments"),
        directory: "",
        enabled: true,
        generations: 5,
        now,
      });
      const status = await service.run("manual");
      assert.equal(status.lastError, "");
      return status.latestFilePath;
    },
    stage(sourcePath) {
      return stageRestore({
        userDataPath: userData,
        sourcePath,
        backupDirectory: backups,
        database: database(),
        inspect: inspectWorkspaceBackup,
        prepare: prepareRestoredCopy,
        now,
      });
    },
    /** アプリの終了。 */
    quit() {
      state.repository.db.close();
    },
    /** 次の起動の最初（DBを開く前）。 */
    apply(extra = {}) {
      return applyPendingRestore({
        userDataPath: userData,
        inspect: inspectWorkspaceBackup,
        now,
        ...extra,
      });
    },
    /** 起動してDBを開く。 */
    open() {
      state.repository = new WorkspaceDatabase(path.join(userData, DATABASE));
      return state.repository;
    },
  };
}

function seed(ws) {
  ws.state.repository.save("note", { id: "note-1", title: "控えた時のノート", body_markdown: "a" });
  ws.state.repository.save("note", { id: "note-2", title: "後で消すノート", body_markdown: "b" });
  ws.state.repository.save("note", { id: "note-keep", title: "控えた時の題", body_markdown: "k" });
  ws.writeAttachment("markdown-images", "11111111-1111-4111-8111-111111111111.png", "note image");
  ws.writeAttachment("capture-images", "capture-1-photo.jpg", "captured photo");
}

function ids(repository, type) {
  return repository
    .list(type, true)
    .map((entity) => entity.id)
    .sort();
}

test("控えから戻すと、再起動の後に件数と添付が控えた時と一致し、戻す前の控えが残る", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const countAtBackup = ws.state.repository.entityCount();
  const noteIdsAtBackup = ids(ws.state.repository, "note");
  const backupPath = await ws.backup();
  // 添付は保存先の attachments/ に控えてある。
  assert.equal(
    fs.readFileSync(path.join(ws.backups, "attachments", "capture-images", "capture-1-photo.jpg"), {
      encoding: "utf8",
    }),
    "captured photo",
  );

  // 控えた後に、記録を足す・消す。添付も足す・失う。
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した", body_markdown: "c" });
  ws.state.repository.remove("note", "note-2");
  ws.state.repository.save("note", {
    ...ws.state.repository.get("note", "note-keep"),
    title: "控えの後に変えた",
  });
  ws.writeAttachment("markdown-images", "22222222-2222-4222-8222-222222222222.png", "added later");
  fs.rmSync(ws.attachment("capture-images", "capture-1-photo.jpg"));
  const countBeforeRestore = ws.state.repository.entityCount();
  assert.notEqual(countBeforeRestore, countAtBackup);

  const plan = await ws.stage(backupPath);
  // 準備の段では、今のDBは変わらない。
  assert.equal(ws.state.repository.entityCount(), countBeforeRestore);
  assert.equal(ws.state.repository.get("note", "note-3").title, "控えの後に足した");
  assert.equal(plan.entityCount, countAtBackup);
  assert.equal(plan.attachmentsInBackup, true);

  ws.quit();
  const outcome = ws.apply();
  assert.equal(outcome.status, "restored");
  assert.equal(outcome.entityCount, countAtBackup);
  assert.equal(outcome.error, "");
  assert.deepEqual(readRestoreOutcome(ws.userData), outcome);

  const restored = ws.open();
  assert.equal(restored.entityCount(), countAtBackup);
  assert.deepEqual(ids(restored, "note"), noteIdsAtBackup);
  assert.equal(restored.get("note", "note-2").deleted_at, null);
  assert.equal(restored.get("note", "note-3"), null);
  assert.equal(restored.get("note", "note-keep").title, "控えた時の題");
  // 失った添付が戻る。控えの後に足した添付は消さない。
  assert.equal(
    fs.readFileSync(ws.attachment("capture-images", "capture-1-photo.jpg"), "utf8"),
    "captured photo",
  );
  assert.equal(
    fs.readFileSync(
      ws.attachment("markdown-images", "11111111-1111-4111-8111-111111111111.png"),
      "utf8",
    ),
    "note image",
  );
  assert.equal(
    fs.existsSync(ws.attachment("markdown-images", "22222222-2222-4222-8222-222222222222.png")),
    true,
  );

  // 戻す前の控えが残り、戻す直前の状態（足したノート）を持っている。
  assert.match(path.basename(outcome.previousBackupPath), /^tasken-before-restore-.*\.sqlite$/);
  assert.equal(inspectWorkspaceBackup(outcome.previousBackupPath).entityCount, countBeforeRestore);
  const before = new WorkspaceDatabase(outcome.previousBackupPath);
  try {
    assert.equal(before.get("note", "note-3").title, "控えの後に足した");
  } finally {
    before.db.close();
  }
  // 戻す前の控えは、自動バックアップの世代に数えない（入れ替えで消えない）。一覧には出る。
  assert.deepEqual(
    listBackups(ws.backups).map((entry) => entry.kind),
    ["before-restore", "auto"],
  );
  // 作業用のファイルを残さない。
  assert.deepEqual(
    fs.readdirSync(ws.userData).filter((name) => /restore-(staged|replaced|plan)/.test(name)),
    [],
  );
});

test("壊れた控え・Taskenの控えでないファイルは準備で断り、今のDBは失われない", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  const count = ws.state.repository.entityCount();

  const notSqlite = path.join(ws.root, "not-a-backup.sqlite");
  fs.writeFileSync(notSqlite, "this is not sqlite");
  // 途中で切れた写し（コピーが途中で止まった）。
  const truncated = path.join(ws.root, "truncated.sqlite");
  const bytes = fs.readFileSync(backupPath);
  fs.writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));

  for (const broken of [notSqlite, truncated, path.join(ws.root, "missing.sqlite")]) {
    await assert.rejects(ws.stage(broken));
    assert.equal(ws.state.repository.entityCount(), count);
    assert.deepEqual(
      fs.readdirSync(ws.userData).filter((name) => /restore-(staged|plan)/.test(name)),
      [],
    );
  }
  // 今使っているDBそのものも選べない。
  await assert.rejects(ws.stage(path.join(ws.userData, DATABASE)), /控えとして選べません/);

  // 予定が無いので、次の起動は何もしない。
  ws.quit();
  assert.equal(ws.apply(), null);
  assert.equal(ws.open().entityCount(), count);
  assert.equal(ws.state.repository.get("note", "note-1").title, "控えた時のノート");
});

test("今のDBを控えられない時は、戻さない", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  const failing = {
    entityCount: () => ws.state.repository.entityCount(),
    userEntityCount: () => ws.state.repository.userEntityCount(),
    backupTo: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  };
  await assert.rejects(
    stageRestore({
      userDataPath: ws.userData,
      sourcePath: backupPath,
      backupDirectory: ws.backups,
      database: failing,
      inspect: inspectWorkspaceBackup,
      prepare: prepareRestoredCopy,
    }),
    /今のデータを控えられなかった/,
  );
  ws.quit();
  assert.equal(ws.apply(), null);
});

for (const step of ["set-aside", "place", "verify"]) {
  test(`差し替えの途中（${step}）で失敗しても、今のDBが元の名前で残る`, async (t) => {
    const ws = workspace(t);
    seed(ws);
    const backupPath = await ws.backup();
    ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
    const count = ws.state.repository.entityCount();
    await ws.stage(backupPath);
    ws.quit();

    const outcome = ws.apply({
      beforeStep: (current) => {
        if (current === step) throw new Error(`injected failure at ${step}`);
      },
    });
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error, /データは戻す前のままです/);

    const reopened = ws.open();
    assert.equal(reopened.entityCount(), count);
    assert.equal(reopened.get("note", "note-3").title, "控えの後に足した");
    assert.deepEqual(
      fs.readdirSync(ws.userData).filter((name) => /restore-(staged|replaced|plan)/.test(name)),
      [],
    );
    // 失敗の後の起動では、もう差し替えない。
    reopened.db.close();
    assert.equal(ws.apply(), null);
    ws.open();
  });
}

test("準備の後に写しが壊れたら差し替えず、今のDBが残る", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  const count = ws.state.repository.entityCount();
  await ws.stage(backupPath);
  ws.quit();
  fs.writeFileSync(path.join(ws.userData, `${DATABASE}.restore-staged`), "corrupted");

  assert.equal(ws.apply().status, "failed");
  assert.equal(ws.open().entityCount(), count);
});

test("差し替えの途中でプロセスが止まっても、次の起動でやり直して戻せる", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const countAtBackup = ws.state.repository.entityCount();
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  const plan = await ws.stage(backupPath);
  ws.quit();
  // 正本を退けた直後（写しを置く前）に止まった状況。
  const live = path.join(ws.userData, DATABASE);
  fs.renameSync(live, path.join(ws.userData, plan.setAsideName));

  assert.equal(ws.apply().status, "restored");
  assert.equal(ws.open().entityCount(), countAtBackup);
});

test("写しを置いた後・片付ける前に止まっても、古いDBを上へ戻さない", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const countAtBackup = ws.state.repository.entityCount();
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  const plan = await ws.stage(backupPath);
  ws.quit();
  const live = path.join(ws.userData, DATABASE);
  const setAside = path.join(ws.userData, plan.setAsideName);
  fs.renameSync(live, setAside);
  fs.renameSync(`${live}.restore-staged`, live);

  const outcome = ws.apply();
  assert.equal(outcome.status, "restored");
  const restored = ws.open();
  assert.equal(restored.entityCount(), countAtBackup);
  assert.equal(restored.get("note", "note-3"), null);
  // 退けた正本は消さずに残る。
  assert.equal(outcome.setAsidePath, setAside);
  assert.equal(fs.existsSync(setAside), true);
});

test("戻すのを取りやめると、次の起動で差し替わらない", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  const count = ws.state.repository.entityCount();
  await ws.stage(backupPath);
  cancelStagedRestore(ws.userData);
  ws.quit();
  assert.equal(ws.apply(), null);
  assert.equal(ws.open().entityCount(), count);
});

test("空の作業台（新しい端末）へ戻す時は、戻す前の控えを作らない", async (t) => {
  const source = workspace(t);
  seed(source);
  const count = source.state.repository.entityCount();
  const backupPath = await source.backup();

  const target = workspace(t);
  target.state.repository.ensurePersonalDefaultTheme?.();
  const plan = await target.stage(backupPath);
  assert.equal(plan.previousBackupPath, "");
  target.quit();
  assert.equal(target.apply().status, "restored");
  const moved = target.open();
  assert.equal(moved.entityCount(), count);
  // 控えの隣の添付も一緒に移る。
  assert.equal(
    fs.readFileSync(target.attachment("capture-images", "capture-1-photo.jpg"), "utf8"),
    "captured photo",
  );
});

test("同期している端末で控えから戻すと、同期が止まる。古い写しのまま再開しても公開しない", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const shared = path.join(ws.root, "shared");
  const syncFor = (repository) =>
    new SharedFolderSyncService(
      repository,
      () => {},
      path.join(ws.userData, "attachments", "markdown-images"),
      path.join(ws.userData, "attachments", "capture-images"),
    );
  await syncFor(ws.state.repository).configure(shared);
  const backupPath = await ws.backup();
  // 控えの後の変更も、共有フォルダへ公開済み。
  ws.state.repository.save("note", { id: "note-published", title: "控えの後に公開した" });
  await syncFor(ws.state.repository).syncNow();
  const deviceDirectory = path.join(shared, "devices", ws.state.repository.deviceId);
  const published = () =>
    fs
      .readdirSync(deviceDirectory)
      .filter((name) => SYNC_PACKET_FILE_PATTERN.test(name))
      .sort();
  const publishedBefore = published();

  const plan = await ws.stage(backupPath);
  assert.equal(plan.syncWasEnabled, true);
  // 準備の段では、動いているDBの同期は止めない（戻すのを取りやめられる）。
  assert.equal(ws.state.repository.getPreference("sharedSyncEnabled"), true);
  ws.quit();
  const outcome = ws.apply();
  assert.equal(outcome.status, "restored");
  assert.equal(outcome.syncStopped, true);

  const restored = ws.open();
  assert.equal(restored.getPreference("sharedSyncEnabled"), false);
  // 同期フォルダの場所は覚えたまま（本人が再開を決められる）。
  assert.equal(restored.getPreference("sharedSyncDirectory"), shared);
  const sync = syncFor(restored);
  restored.save("note", { id: "note-after", title: "戻した後の変更" });
  assert.equal((await sync.syncNow()).state, "off");
  assert.deepEqual(published(), publishedBefore);

  // 古い写しのまま同期を再開しても、連番が重なる前に止まる（NASのnodeと同じ守り）。
  await assert.rejects(sync.configure(shared), (error) => {
    assert.equal(error.code, "SYNC_SEQUENCE_ROLLBACK");
    assert.match(error.message, /空の端末として/);
    return true;
  });
  assert.equal(sync.isPublishBlocked(), true);
  assert.deepEqual(published(), publishedBefore);
});

/** fs の関数を、userData の中の名前が pattern に合う時だけ失敗させる（片付け・名前替えの失敗の再現）。 */
function failFsFor(t, ws, name, pattern) {
  const original = fs[name];
  const userData = path.resolve(ws.userData);
  fs[name] = (target, ...rest) => {
    const resolved = path.resolve(String(target));
    if (path.dirname(resolved) === userData && pattern.test(path.basename(resolved))) {
      throw Object.assign(new Error(`injected ${name} failure`), { code: "EBUSY" });
    }
    return original(target, ...rest);
  };
  const restore = () => {
    fs[name] = original;
  };
  t.after(restore);
  return restore;
}

test("戻した後の片付けに失敗しても、次の起動で戻した後の記録を消さない", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  await ws.stage(backupPath);
  ws.quit();

  // 退けた正本と予定の片付け（rmSync）が、ほかのプログラムに掴まれて失敗する。
  const restoreRm = failFsFor(t, ws, "rmSync", /restore-(replaced|plan)/);
  const outcome = ws.apply();
  restoreRm();
  assert.equal(outcome.status, "restored");

  // 戻したDBで一日仕事をする。
  const restored = ws.open();
  restored.save("note", { id: "note-after-restore", title: "戻した後の一日の仕事" });
  const countAfterWork = restored.entityCount();
  ws.quit();

  // 次の起動で、古い正本を上へ戻さない。
  assert.notEqual(ws.apply()?.status, "failed");
  const reopened = ws.open();
  assert.equal(reopened.entityCount(), countAfterWork);
  assert.equal(reopened.get("note", "note-after-restore").title, "戻した後の一日の仕事");
  assert.equal(reopened.get("note", "note-3"), null);
  // その次の起動でも同じ。
  ws.quit();
  assert.equal(ws.apply(), null);
  assert.equal(ws.open().get("note", "note-after-restore").title, "戻した後の一日の仕事");
});

test("準備の後に書いた記録は、戻した後も退けた正本（before-restore）に残る", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  const plan = await ws.stage(backupPath);
  // 準備の後、終了までの間の書き込み（MCP・Androidの受け口・共有フォルダの受信など）。
  ws.state.repository.save("note", { id: "note-late", title: "準備の後に届いた記録" });
  ws.quit();

  const outcome = ws.apply();
  assert.equal(outcome.status, "restored");
  const setAside = path.join(ws.userData, plan.setAsideName);
  assert.match(plan.setAsideName, /^research-desk\.before-restore-\d{8}T\d{9}Z\.sqlite$/);
  assert.equal(outcome.setAsidePath, setAside);
  assert.equal(readRestoreOutcome(ws.userData).setAsidePath, setAside);
  // 戻す前の控え（準備の最初に取る）には入っていない。
  const before = new WorkspaceDatabase(outcome.previousBackupPath);
  try {
    assert.equal(before.get("note", "note-late"), null);
  } finally {
    before.db.close();
  }
  // 戻したDBには無く、退けた正本には -wal ごと残る。
  assert.equal(ws.open().get("note", "note-late"), null);
  const setAsideDatabase = new WorkspaceDatabase(setAside);
  try {
    assert.equal(setAsideDatabase.get("note", "note-late").title, "準備の後に届いた記録");
  } finally {
    setAsideDatabase.db.close();
  }
  // 次の起動でも消さない。
  ws.quit();
  assert.equal(ws.apply(), null);
  assert.equal(fs.existsSync(setAside), true);
});

test("確かめた後に committed を書けなければ、戻す前のDBへ戻す", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  const count = ws.state.repository.entityCount();
  await ws.stage(backupPath);
  ws.quit();

  const outcome = ws.apply({
    beforeStep: (step) => {
      if (step === "commit") throw new Error("injected failure at commit");
    },
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.setAsidePath, "");
  const reopened = ws.open();
  assert.equal(reopened.entityCount(), count);
  assert.equal(reopened.get("note", "note-3").title, "控えの後に足した");
  assert.deepEqual(
    fs.readdirSync(ws.userData).filter((name) => /restore-(staged|plan)|before-restore/.test(name)),
    [],
  );
});

test("失敗を元へ戻すのにも失敗したら起動を止め（halted）、次の起動で続きから元へ戻す", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  const count = ws.state.repository.entityCount();
  await ws.stage(backupPath);
  ws.quit();

  // 確かめで失敗し、退けた本体を元の名前へ戻す rename も掴まれて失敗する。
  const restoreRename = failFsFor(
    t,
    ws,
    "renameSync",
    /^research-desk\.before-restore-.*\.sqlite$/,
  );
  const halted = ws.apply({
    beforeStep: (step) => {
      if (step === "verify") throw new Error("injected failure at verify");
    },
  });
  restoreRename();
  assert.equal(halted.status, "halted");
  assert.match(halted.error, /research-desk\.before-restore-/);
  // 正本の名前には何も無い（ここで開けば空のDBを作ってしまう）。予定は残っている。
  assert.equal(fs.existsSync(path.join(ws.userData, DATABASE)), false);
  assert.equal(fs.existsSync(path.join(ws.userData, "restore-plan.json")), true);

  // 掴んでいたプログラムが離れた後の起動で、元へ戻す。
  const outcome = ws.apply();
  assert.equal(outcome.status, "failed");
  assert.match(outcome.error, /データは戻す前のままです/);
  const reopened = ws.open();
  assert.equal(reopened.entityCount(), count);
  assert.equal(reopened.get("note", "note-3").title, "控えの後に足した");
  assert.deepEqual(
    fs.readdirSync(ws.userData).filter((name) => /restore-(staged|plan)|before-restore/.test(name)),
    [],
  );
});

test("元へ戻す時に、退けた正本も正本も無ければ起動を止め（halted）、空のDBを作らせない", async (t) => {
  for (const phase of ["rolling-back", "placed"]) {
    await t.test(phase, async (t) => {
      const ws = workspace(t);
      seed(ws);
      const backupPath = await ws.backup();
      const plan = await ws.stage(backupPath);
      ws.quit();
      // 退けた正本も、正本の名前の本体も、ほかのプログラムに持ち去られた状況。
      const live = path.join(ws.userData, DATABASE);
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${live}${suffix}`, { force: true });
      const planPath = path.join(ws.userData, "restore-plan.json");
      fs.writeFileSync(planPath, JSON.stringify({ ...plan, phase }));

      const halted = ws.apply();
      assert.equal(halted?.status, "halted");
      // 本人が戻せるよう、戻す前の控えの場所と手順を知らせる。
      assert.ok(halted.error.includes(plan.previousBackupPath));
      assert.match(halted.error, /restore-plan\.json を消して/);
      assert.equal(fs.existsSync(live), false);
      assert.equal(fs.existsSync(planPath), true);
      // 次の起動でも同じく止まる。
      assert.equal(ws.apply()?.status, "halted");
    });
  }
});

test("予定のファイルが一時的に読めない時は、予定を消さずに起動を止め、次の起動で戻す", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const countAtBackup = ws.state.repository.entityCount();
  const backupPath = await ws.backup();
  ws.state.repository.save("note", { id: "note-3", title: "控えの後に足した" });
  await ws.stage(backupPath);
  ws.quit();

  const restoreRead = failFsFor(t, ws, "readFileSync", /^restore-plan\.json$/);
  const halted = ws.apply();
  restoreRead();
  assert.equal(halted?.status, "halted");
  assert.match(halted.error, /restore-plan\.json/);
  // 予定も写しも残り、正本はまだ戻す前のまま。
  assert.equal(fs.existsSync(path.join(ws.userData, "restore-plan.json")), true);
  assert.equal(fs.existsSync(path.join(ws.userData, `${DATABASE}.restore-staged`)), true);

  assert.equal(ws.apply().status, "restored");
  assert.equal(ws.open().entityCount(), countAtBackup);
});

test("予定が壊れて正本も無い時の知らせに、いちばん新しい退けた正本の名前と戻す手順が入る", async (t) => {
  const ws = workspace(t);
  seed(ws);
  ws.quit();
  const live = path.join(ws.userData, DATABASE);
  const older = "research-desk.before-restore-20261101T000000000Z.sqlite";
  const newer = "research-desk.before-restore-20261114T010203000Z.sqlite";
  fs.copyFileSync(live, path.join(ws.userData, older));
  fs.renameSync(live, path.join(ws.userData, newer));
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${live}${suffix}`, { force: true });
  fs.writeFileSync(path.join(ws.userData, "restore-plan.json"), "{ broken");

  const halted = ws.apply();
  assert.equal(halted?.status, "halted");
  assert.ok(halted.error.includes(newer));
  assert.ok(!halted.error.includes(older));
  assert.match(halted.error, /research-desk\.sqlite の名前に替え/);
  assert.match(halted.error, /restore-plan\.json を消して/);
  assert.ok(halted.error.includes(ws.userData));
});

// 待ちを Task に写す前の控え（#755 束7）も、戻す一覧に出す。自動の世代の入れ替えには入らない。
test("待ちを写す前の控えは、戻す一覧に出て、ほかの控えと時刻の順に並ぶ", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-restore-list-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of [
    "tasken-auto-20261116T010000000Z-aaaaaaaa.sqlite",
    "tasken-retirement-20261116T020000000Z-bbbbbbbb.sqlite",
    "tasken-before-restore-20261116T030000000Z-cccccccc.sqlite",
    "tasken-other-20261116T040000000Z-dddddddd.sqlite",
  ])
    fs.writeFileSync(path.join(directory, name), "copy");
  assert.deepEqual(
    listBackups(directory).map((entry) => [entry.kind, entry.createdAt]),
    [
      ["before-restore", "2026-11-16T03:00:00.000Z"],
      ["retirement", "2026-11-16T02:00:00.000Z"],
      ["auto", "2026-11-16T01:00:00.000Z"],
    ],
  );
});

test("ルートの Backups/ へ移った後も、前の既定の場所の控えが戻す一覧に時刻の順で並ぶ（#846）", async (t) => {
  const { WorkspaceRestoreController } = await load(
    "src/main/services/workspaceRestoreController.ts",
  );
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-restore-previous-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const current = path.join(base, "Tasken", "Backups", "device-a");
  const previous = path.join(base, "userData", "Backups");
  fs.mkdirSync(current, { recursive: true });
  fs.mkdirSync(previous, { recursive: true });
  fs.writeFileSync(path.join(current, "tasken-auto-20261129T020000000Z-aaaaaaaa.sqlite"), "new");
  fs.writeFileSync(path.join(previous, "tasken-auto-20261128T010000000Z-bbbbbbbb.sqlite"), "old");
  const controller = new WorkspaceRestoreController({
    userDataPath: path.join(base, "userData"),
    backupDirectory: () => current,
    previousBackupDirectories: () => [previous, current],
    database: {},
    inspect: () => ({ entityCount: 0, workspaceId: "" }),
    prepare: () => ({ entityCount: 0, syncWasEnabled: false }),
    chooseFile: async () => "",
    flush: async () => true,
    relaunch: () => {},
  });
  const list = controller.list();
  assert.equal(list.directory, current);
  assert.deepEqual(
    list.backups.map((entry) => [entry.fileName, entry.createdAt]),
    [
      ["tasken-auto-20261129T020000000Z-aaaaaaaa.sqlite", "2026-11-29T02:00:00.000Z"],
      ["tasken-auto-20261128T010000000Z-bbbbbbbb.sqlite", "2026-11-28T01:00:00.000Z"],
    ],
  );
});

// 直接の書き込みは新しい版の最初の起動で一度だけ有効になる（#755 束10a）。本人が無効にした後に、
// 更新より前の控え（一度だけの印が無い）から戻しても、次の起動でまた有効にならない。
test("更新より前の控えから戻しても、本人が無効にした直接の書き込みは無効のまま", async (t) => {
  const ws = workspace(t);
  seed(ws);
  const backupPath = await ws.backup(); // 更新より前の控え（印が無い）
  // 更新した版の最初の起動で有効になり、本人が後で無効にした。
  assert.equal(ws.state.repository.enableAiDirectWriteOnce(), true);
  ws.state.repository.setPreference("aiDirectWriteEnabled", false);

  const plan = await stageRestore({
    userDataPath: ws.userData,
    sourcePath: backupPath,
    backupDirectory: ws.backups,
    database: {
      entityCount: () => ws.state.repository.entityCount(),
      userEntityCount: () => ws.state.repository.userEntityCount(),
      workspaceId: () => ws.state.repository.workspaceId,
      backupTo: (filePath, shouldAbort) => ws.state.repository.backupTo(filePath, shouldAbort),
      inspectBackup: (filePath) => inspectWorkspaceBackup(filePath),
    },
    inspect: inspectWorkspaceBackup,
    // index.ts と同じ: 今のDBの印と値を、戻す写しへ持ち越す。
    prepare: (filePath) =>
      prepareRestoredCopy(filePath, ws.state.repository.readAiDirectWriteDefaultCarry()),
    now: ws.now,
  });
  assert.ok(plan);
  ws.quit();
  assert.equal(ws.apply().status, "restored");
  const restored = ws.open();
  // 次の起動（index.ts が DB を開いた直後に呼ぶ）でも、有効に戻さない。
  assert.equal(restored.enableAiDirectWriteOnce(), false);
  assert.equal(restored.readPreference("aiDirectWriteEnabled"), false);
  // 戻した中身は控えた時のまま。
  assert.ok(ids(restored, "note").includes("note-1"));
});
