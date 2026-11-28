import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";
import { build } from "esbuild";

import {
  WorkspaceDatabase,
  inspectWorkspaceBackup,
} from "../src/main/repositories/workspaceRepository.mjs";

const bundled = await build({
  entryPoints: [path.resolve("src/main/services/automaticSnapshotBackup.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
});
const { AutomaticSnapshotBackupService } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);

function databasePort(repository) {
  return {
    entityCount: () => repository.entityCount(),
    userEntityCount: () => repository.userEntityCount(),
    workspaceId: () => repository.workspaceId,
    backupTo: (filePath, shouldAbort) => repository.backupTo(filePath, shouldAbort),
    inspectBackup: (filePath) => inspectWorkspaceBackup(filePath),
  };
}

function fixture(t, { seed = true, generations = 2, database } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-auto-backup-"));
  const repository = new WorkspaceDatabase(path.join(root, "data", "research-desk.sqlite"));
  t.after(() => {
    repository.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  if (seed) repository.save("note", { id: "note-1", title: "守る対象", body_markdown: "本文" });
  let tick = 0;
  const service = new AutomaticSnapshotBackupService({
    database: database?.(repository) || databasePort(repository),
    defaultDirectory: path.join(root, "Backups"),
    directory: "",
    enabled: true,
    generations,
    now: () => new Date(`2026-08-13T01:02:${String(tick++).padStart(2, "0")}.000Z`),
  });
  return { root, repository, service, directory: path.join(root, "Backups") };
}

function titleIn(filePath, id) {
  const copy = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const row = copy
      .prepare("SELECT data_json FROM entities WHERE entity_type = 'note' AND id = ?")
      .get(id);
    return row ? JSON.parse(row.data_json).title : null;
  } finally {
    copy.close();
  }
}

test("自動バックアップはSQLiteの写しを確かめてから置き、設定した世代だけ残す", async (t) => {
  const { service, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "keep-me.zip"), "unmanaged");
  // 以前の形式（ZIP）の世代は数えず、消さない。
  const legacy = "tasken-auto-20261006T153704129Z-afda3365.zip";
  fs.writeFileSync(path.join(directory, legacy), "legacy snapshot");

  await service.run("startup");
  await service.run("startup");
  const status = await service.run("startup");
  const files = fs.readdirSync(directory);

  assert.equal(status.lastError, "");
  assert.equal(status.backupCount, 2);
  assert.equal(files.filter((name) => /^tasken-auto-.*\.sqlite$/.test(name)).length, 2);
  assert.equal(
    files.some((name) => name.includes(".tmp")),
    false,
  );
  // rollback journalの単体ファイルにしてあるので、-wal / -shm が並ばない。
  assert.equal(
    files.some((name) => /-(wal|shm|journal)$/.test(name)),
    false,
  );
  assert.equal(files.includes("keep-me.zip"), true);
  assert.equal(files.includes(legacy), true);
  assert.equal(titleIn(status.latestFilePath, "note-1"), "守る対象");
});

test("変更履歴が大きくてもバックアップできる（ZIPの1ファイル10MB上限で毎回失敗していた）", async (t) => {
  const { repository, service } = fixture(t, { generations: 1 });
  const body = "x".repeat(120_000);
  repository.saveMany(
    Array.from({ length: 100 }, (_, index) => ({
      action: "save",
      type: "note",
      entity: { id: `note-${index}`, title: `note ${index}`, body_markdown: body },
    })),
  );
  const status = await service.run("manual");
  assert.equal(status.lastError, "");
  assert.equal(status.backupCount, 1);
  assert.equal(inspectWorkspaceBackup(status.latestFilePath).entityCount, repository.entityCount());
  assert.ok(fs.statSync(status.latestFilePath).size > 10 * 1024 * 1024);
});

test("起動時は停止中なら作らず、手動では作れる。実行中の2回目は同じ結果を待つ", async (t) => {
  const { service } = fixture(t);
  service.configure({ enabled: false, directory: service.status().directory, generations: 5 });
  const skipped = await service.run("startup");
  assert.match(skipped.skippedReason, /停止中/);
  assert.equal(skipped.backupCount, 0);
  const [first, second] = await Promise.all([service.run("manual"), service.run("manual")]);
  assert.equal(first.lastError, "");
  assert.equal(second.backupCount, 1);
});

test("空の作業台は保存せず、保存先の失敗は投げずに報告する", async (t) => {
  const empty = fixture(t, { seed: false });
  assert.match((await empty.service.run("startup")).skippedReason, /データがまだない/);
  // 起動のたびに既定Themeが自動で作られる。それだけのDBも空として扱う（本物の世代を消さない）。
  empty.repository.ensurePersonalDefaultTheme();
  assert.equal(empty.repository.entityCount(), 1);
  assert.match((await empty.service.run("startup")).skippedReason, /データがまだない/);

  const deleted = fixture(t);
  deleted.repository.remove("note", "note-1");
  assert.equal((await deleted.service.run("startup")).backupCount, 1);

  const blocked = fixture(t);
  const filePath = path.join(blocked.root, "not-a-directory");
  fs.writeFileSync(filePath, "blocked");
  blocked.service.configure({ enabled: true, directory: filePath, generations: 99 });
  const status = await blocked.service.run("manual");
  assert.equal(status.generations, 20);
  assert.match(status.lastError, /保存先/);
});

test("確かめられない写しは、確かめ済みの世代を置き換えない", async (t) => {
  let backups = 0;
  const { service, directory } = fixture(t, {
    generations: 1,
    database: (repository) => ({
      ...databasePort(repository),
      backupTo: async (filePath, shouldAbort) => {
        if (backups++ === 0) return repository.backupTo(filePath, shouldAbort);
        fs.writeFileSync(filePath, "broken backup");
      },
    }),
  });

  const verified = await service.run("startup");
  const failed = await service.run("startup");

  assert.match(failed.lastError, /バックアップを作成できません/);
  assert.equal(failed.backupCount, 1);
  assert.equal(failed.latestFilePath, verified.latestFilePath);
  assert.equal(titleIn(verified.latestFilePath, "note-1"), "守る対象");
  assert.equal(
    fs.readdirSync(directory).some((name) => name.includes(".tmp")),
    false,
  );
});

test("終了時のcancelは作成途中の写しを止めて片付け、前回の作りかけも次の実行で消す", async (t) => {
  let release;
  const started = new Promise((resolve) => {
    release = resolve;
  });
  const { service, directory } = fixture(t, {
    database: (repository) => ({
      ...databasePort(repository),
      backupTo: async (filePath, shouldAbort) => {
        fs.writeFileSync(filePath, "partial");
        fs.writeFileSync(`${filePath}-journal`, "partial");
        release();
        while (!shouldAbort()) await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("バックアップを中止しました。");
      },
    }),
  });
  fs.mkdirSync(directory, { recursive: true });
  const stale = ".tasken-auto-20261101T000000000Z-0123abcd.sqlite.tmp";
  fs.writeFileSync(path.join(directory, stale), "left by a crash");
  fs.writeFileSync(path.join(directory, `${stale}-journal`), "left by a crash");

  const running = service.run("startup");
  await started;
  assert.equal(fs.existsSync(path.join(directory, stale)), false);
  await service.cancel();
  const status = await running;

  assert.match(status.skippedReason, /中止/);
  assert.equal(status.lastError, "");
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("別のWorkspaceの写しと開けない写しは、世代の入れ替えで消さない", async (t) => {
  const { root, service, directory } = fixture(t, { generations: 1 });
  // DBを作り直す前（別のWorkspace）の写しを、名前の時刻が古い世代として置く。
  const other = new WorkspaceDatabase(path.join(root, "other", "research-desk.sqlite"));
  other.save("note", { id: "note-other", title: "前のDB", body_markdown: "本文" });
  fs.mkdirSync(directory, { recursive: true });
  const foreign = path.join(directory, "tasken-auto-20260101T000000000Z-0000aaaa.sqlite");
  await other.backupTo(foreign);
  other.db.close();
  const broken = path.join(directory, "tasken-auto-20260102T000000000Z-0000bbbb.sqlite");
  fs.writeFileSync(broken, "not a database");

  await service.run("startup");
  const status = await service.run("startup");

  assert.equal(status.lastError, "");
  assert.equal(fs.existsSync(foreign), true);
  assert.equal(fs.existsSync(broken), true);
  assert.equal(titleIn(foreign, "note-other"), "前のDB");
  // 今のWorkspaceの写しは設定どおり1世代だけ残る。
  const own = fs
    .readdirSync(directory)
    .filter(
      (name) =>
        name.endsWith(".sqlite") && !name.includes("0000aaaa") && !name.includes("0000bbbb"),
    );
  assert.deepEqual(own, [path.basename(status.latestFilePath)]);
});

test("古い世代を消せなくても、作れた写しは成功として扱う", async (t) => {
  const warnings = [];
  const { service, directory } = fixture(t, { generations: 1 });
  await service.run("startup");
  const first = fs.readdirSync(directory).find((name) => name.endsWith(".sqlite"));
  const originalUnlink = fs.unlinkSync;
  fs.unlinkSync = () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  };
  t.after(() => {
    fs.unlinkSync = originalUnlink;
  });
  service["log"] = (level, message) => warnings.push([level, message]);
  const status = await service.run("startup");
  fs.unlinkSync = originalUnlink;

  assert.equal(status.lastError, "");
  assert.notEqual(path.basename(status.latestFilePath), first);
  assert.ok(warnings.some(([level]) => level === "warn"));
});

test("終了の後は、起動30秒後のタイマーが来ても写しを作らない", async (t) => {
  const { service, directory } = fixture(t);
  await service.cancel();
  const status = await service.run("startup");
  assert.equal(status.backupCount, 0);
  assert.equal(fs.existsSync(directory), false);
});

// 待ちを Task に写す前の控え（#755 束7）。自動の控えと別の名前で、世代の入れ替えで消えない。
test("写す前の控えは別の名前で作り、自動の控えの世代の入れ替えでも、止めていても消えない", async (t) => {
  const { service, directory } = fixture(t, { generations: 1 });
  service.configure({ enabled: false, directory: "", generations: 1 });
  const copy = await service.createRetirementCopy();
  assert.match(path.basename(copy), /^tasken-retirement-\d{8}T\d{9}Z-[0-9a-f]{8}\.sqlite$/u);
  assert.equal(titleIn(copy, "note-1"), "守る対象");
  // 自動の控えを何度作っても（1 世代だけ残す設定）、写す前の控えは残り、一覧にも数えない。
  service.configure({ enabled: true, directory: "", generations: 1 });
  await service.run("startup");
  await service.run("manual");
  const status = await service.run("manual");
  assert.equal(status.backupCount, 1);
  assert.ok(fs.existsSync(copy));
  assert.equal(
    fs.readdirSync(directory).filter((name) => name.startsWith("tasken-retirement-")).length,
    1,
  );
});

test("ルートがあれば控えは Backups/{端末}/ に入り、前の既定の場所の世代は消さず入れ替えにも数えない（#846）", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-auto-backup-root-"));
  const repository = new WorkspaceDatabase(path.join(base, "data", "research-desk.sqlite"));
  t.after(() => {
    repository.db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  repository.save("note", { id: "note-1", title: "守る対象", body_markdown: "本文" });
  const appData = path.join(base, "userData", "Backups");
  const root = path.join(base, "OneDrive", "Tasken");
  const rootBackups = path.join(root, "Backups", repository.deviceId);
  let currentRoot = root;
  let tick = 0;
  const make = (directory) =>
    new AutomaticSnapshotBackupService({
      database: databasePort(repository),
      defaultDirectory: appData,
      taskenRoot: () => ({ root: currentRoot, deviceId: repository.deviceId }),
      // 前の版の Settings が書き戻した既定の場所（アプリのデータ内）。
      directory,
      enabled: true,
      generations: 1,
      now: () => new Date(`2026-11-29T01:02:${String(tick++).padStart(2, "0")}.000Z`),
    });

  // 前の版が作った世代（1 世代設定でも、切り替えの後に消してはいけない最新の控え）。
  const before = make("");
  assert.equal(before.status().directorySource, "app_data", "ルートのフォルダがまだ無い");
  await before.run("manual");
  const previous = fs.readdirSync(appData).filter((name) => name.endsWith(".sqlite"));
  assert.equal(previous.length, 1);

  fs.mkdirSync(root, { recursive: true });
  const service = make(appData);
  // 書き戻された前の既定は選んだ場所と見なさず、ルートの Backups/{端末}/ を使う。
  assert.equal(service.configuredDirectory(), "");
  assert.equal(service.status().directory, rootBackups);
  assert.equal(service.status().directorySource, "root");
  assert.deepEqual(service.previousDirectories(), [appData]);
  await service.run("manual");
  const status = await service.run("manual");
  assert.equal(status.lastError, "");
  assert.equal(status.backupCount, 1, "入れ替えは今の保存先の世代だけを数える");
  assert.equal(path.dirname(status.latestFilePath), rootBackups);
  assert.equal(titleIn(status.latestFilePath, "note-1"), "守る対象");
  assert.deepEqual(
    fs.readdirSync(appData).filter((name) => name.endsWith(".sqlite")),
    previous,
    "前の既定の場所の世代は消さない",
  );
  // Settings が表示した場所を送り返しても、選んだ場所にはならない。選んだ場所は残る。
  service.configure({ enabled: true, directory: rootBackups, generations: 1 });
  assert.equal(service.configuredDirectory(), "");
  const chosen = path.join(base, "Chosen");
  service.configure({ enabled: true, directory: chosen, generations: 1 });
  assert.equal(service.configuredDirectory(), chosen);
  assert.equal(service.status().directorySource, "explicit");
  assert.deepEqual(service.previousDirectories(), []);

  // ルートが見えなくなったら（外れたドライブ）、ルートを作り直さずアプリのデータ内に置く。
  service.configure({ enabled: true, directory: "", generations: 1 });
  currentRoot = path.join(base, "Missing", "Tasken");
  const fallback = await service.run("manual");
  assert.equal(fallback.directorySource, "app_data");
  assert.equal(path.dirname(fallback.latestFilePath), appData);
  assert.equal(fs.existsSync(currentRoot), false);
  // アプリのデータ内へ戻ったときは、そこが今の保存先なので、#846 より前の世代も前と同じく数えて
  // 入れ替える（1 世代の設定なら、いま作った控えだけが残る）。
  assert.deepEqual(
    fs.readdirSync(appData).filter((name) => name.endsWith(".sqlite")),
    [path.basename(fallback.latestFilePath)],
  );
  assert.equal(previous.includes(path.basename(fallback.latestFilePath)), false);
});

test("つながらない NAS のルートで stat が投げても、起動・状態・作成を止めずアプリのデータ内に置く（#846）", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-auto-backup-unreachable-"));
  const repository = new WorkspaceDatabase(path.join(base, "data", "research-desk.sqlite"));
  const originalStatSync = fs.statSync;
  const root = path.join(base, "nas-offline", "Tasken");
  // つながらない UNC では、throwIfNoEntry: false でも UNKNOWN で投げる。それを再現する。
  fs.statSync = (target, ...rest) => {
    if (String(target).startsWith(root)) {
      throw Object.assign(new Error("UNKNOWN: unknown error, stat"), { code: "UNKNOWN" });
    }
    return originalStatSync(target, ...rest);
  };
  t.after(() => {
    fs.statSync = originalStatSync;
    repository.db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  repository.save("note", { id: "note-1", title: "守る対象", body_markdown: "本文" });
  const appData = path.join(base, "userData", "Backups");
  const make = (directory) =>
    new AutomaticSnapshotBackupService({
      database: databasePort(repository),
      defaultDirectory: appData,
      taskenRoot: () => ({ root, deviceId: repository.deviceId }),
      directory,
      enabled: true,
      generations: 2,
    });
  // 保存してある値が空でも、前の版が書き戻した既定でも、constructor は投げない。
  for (const directory of ["", appData]) {
    const service = make(directory);
    const status = service.status();
    assert.equal(status.directorySource, "app_data");
    assert.equal(status.directory, appData);
    assert.deepEqual(service.previousDirectories(), []);
  }
  const created = await make("").run("startup");
  assert.equal(created.lastError, "");
  assert.equal(path.dirname(created.latestFilePath), appData);
});

test("同じ端末 ID で同じ Backups/ に書く 2 台は、自分が作った世代だけを入れ替え、相手の控えを消さない（#846）", async (t) => {
  // 別の PC の控えから戻した PC は端末 ID を持ち越し、同じ {root}/Backups/{deviceId}/ に書く。
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-auto-backup-shared-"));
  const repository = new WorkspaceDatabase(path.join(base, "data", "research-desk.sqlite"));
  t.after(() => {
    repository.db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  repository.save("note", { id: "note-1", title: "守る対象", body_markdown: "本文" });
  const root = path.join(base, "OneDrive", "Tasken");
  fs.mkdirSync(root, { recursive: true });
  const shared = path.join(root, "Backups", repository.deviceId);
  let tick = 0;
  const now = () => new Date(`2026-11-29T03:04:${String(tick++).padStart(2, "0")}.000Z`);
  const make = (machine) =>
    new AutomaticSnapshotBackupService({
      database: databasePort(repository),
      defaultDirectory: path.join(base, machine, "userData", "Backups"),
      taskenRoot: () => ({ root, deviceId: repository.deviceId }),
      directory: "",
      enabled: true,
      generations: 1,
      now,
    });
  const pcA = make("pc-a");
  const pcB = make("pc-b");
  const a1 = await pcA.run("manual");
  const b1 = await pcB.run("manual");
  const a2 = await pcA.run("manual");
  const b2 = await pcB.run("manual");
  for (const status of [a1, b1, a2, b2]) assert.equal(path.dirname(status.latestFilePath), shared);
  const files = fs.readdirSync(shared).filter((name) => name.endsWith(".sqlite"));
  // それぞれ自分の古い世代だけを消し、相手の最新の控えは残る。
  assert.deepEqual(
    files.sort(),
    [path.basename(a2.latestFilePath), path.basename(b2.latestFilePath)].sort(),
  );
  // 台帳に無い世代（前の版や別の PC が置いた物）は、古くても消さない。一覧には数える。
  const stranger = path.join(shared, "tasken-auto-20260101T000000000Z-0000aaaa.sqlite");
  fs.copyFileSync(path.join(shared, files[0]), stranger);
  const a3 = await pcA.run("manual");
  assert.ok(fs.existsSync(stranger), "この PC が作っていない世代は消さない");
  assert.ok(fs.existsSync(b2.latestFilePath));
  assert.equal(fs.existsSync(a2.latestFilePath), false, "自分の古い世代は入れ替える");
  assert.equal(a3.backupCount, 3);

  // 選んだ場所でも同じ決まり。
  const chosen = path.join(base, "Chosen");
  pcA.configure({ enabled: true, directory: chosen, generations: 1 });
  pcB.configure({ enabled: true, directory: chosen, generations: 1 });
  assert.equal(pcA.status().directorySource, "explicit");
  const c1 = await pcA.run("manual");
  const c2 = await pcB.run("manual");
  await pcA.run("manual");
  assert.equal(fs.existsSync(c1.latestFilePath), false);
  assert.ok(fs.existsSync(c2.latestFilePath), "相手の控えは残る");
});
