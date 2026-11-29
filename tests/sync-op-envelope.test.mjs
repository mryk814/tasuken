import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import {
  SharedFolderSyncService,
  SYNC_CONFIRMATION_FILE_PATTERN,
  SYNC_PACKET_FILE_PATTERN,
} from "../src/main/services/sharedFolderSync.mjs";
import { writePrimaryDesignation } from "../src/main/services/primaryDesignation.mjs";

// 差分の目印（#754 設計の確定 6・#841）：op_id＋base_seq と、本体の確定の知らせ（ACK）。
// 架空の端末・Workspace・同期フォルダだけで確かめる。

function task(id, title) {
  return { id, title, state: "todo", priority: "normal" };
}

function createWorld(t, { secondRuntime = "desktop" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-op-envelope-"));
  const shared = path.join(root, "shared");
  const devices = [];
  t.after(() => {
    for (const device of devices) if (device.database.db.open) device.database.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (name, runtime = "desktop") => {
    const database = new WorkspaceDatabase(path.join(root, name, "research-desk.sqlite"));
    const service = new SharedFolderSyncService(database, () => {}, "", "", { runtime });
    const device = { name, database, service };
    devices.push(device);
    return device;
  };
  return { root, shared, open, secondRuntime };
}

function ownPackets(shared, deviceId) {
  const directory = path.join(shared, "devices", deviceId);
  return fs
    .readdirSync(directory)
    .filter((name) => SYNC_PACKET_FILE_PATTERN.test(name))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")));
}

function confirmationFiles(shared, deviceId) {
  const directory = path.join(shared, "devices", deviceId, "confirmations");
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((name) => SYNC_CONFIRMATION_FILE_PATTERN.test(name));
}

test("差分は op_id（端末 ID:連番）と base_seq を持ち、本体が順に確定して、作った端末が確定を受け取る", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  assert.equal(primary.service.authority().primary, true);

  other.database.save("task", task("task-o1", "ほかの端末の 1"));
  await other.service.syncNow();
  const [packet] = ownPackets(world.shared, other.database.deviceId).slice(-1);
  assert.equal(packet.opId, `${other.database.deviceId}:${packet.deviceSequence}`);
  assert.ok(Number.isInteger(packet.baseSeq));
  assert.equal(other.service.status().unconfirmedCount > 0, true, "本体が確定するまでは未確定");

  await primary.service.syncNow();
  const seq = primary.database.syncConfirmedSeq(packet.opId);
  assert.ok(seq > 0, "本体が連番を振った");
  assert.ok(confirmationFiles(world.shared, primary.database.deviceId).length > 0);
  // 本体以外は知らせを書かない。
  assert.equal(confirmationFiles(world.shared, other.database.deviceId).length, 0);

  await other.service.syncNow();
  assert.equal(other.database.syncConfirmedSeq(packet.opId), seq);
  assert.equal(other.service.status().unconfirmedCount, 0);

  // 確定を受け取った後に作った差分は、その連番を基準位置に持つ。
  other.database.save("task", task("task-o2", "ほかの端末の 2"));
  const [next] = ownPackets(world.shared, other.database.deviceId).slice(-1);
  await other.service.syncNow();
  const [published] = ownPackets(world.shared, other.database.deviceId).slice(-1);
  assert.notEqual(published.opId, next.opId);
  assert.ok(published.baseSeq >= seq);
});

test("同じ差分を本体が二度読んでも、二重に採番しない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  other.database.save("task", task("task-a", "架空"));
  await other.service.syncNow();
  await primary.service.syncNow();
  const before = primary.database.db
    .prepare("SELECT op_id, seq FROM sync_op_ledger WHERE seq IS NOT NULL ORDER BY seq")
    .all();
  // 取り込みの位置を巻き戻し、同じ差分のファイルを最初から読み直させる。
  primary.database.setSyncCursor(other.database.deviceId, 0);
  await primary.service.syncNow();
  const after = primary.database.db
    .prepare("SELECT op_id, seq FROM sync_op_ledger WHERE seq IS NOT NULL ORDER BY seq")
    .all();
  assert.deepEqual(after, before);
});

test("本体が止まっている間に続けて作った差分は、戻った本体でその順のまま確定する", async (t) => {
  const world = createWorld(t, { secondRuntime: "headless" });
  const primary = world.open("primary", "headless");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  // 本体は同期しない（止まっている）。ほかの端末が 3 つ続けて書いて公開する。
  for (const index of [1, 2, 3]) {
    other.database.save("task", task(`task-offline-${index}`, `オフラインの ${index}`));
    await other.service.syncNow();
  }
  const ops = ownPackets(world.shared, other.database.deviceId)
    .filter((packet) => String(packet.entityId).startsWith("task-offline-"))
    .map((packet) => packet.opId);
  assert.equal(ops.length, 3);
  assert.equal(other.service.status().unconfirmedCount >= 3, true);

  await primary.service.syncNow();
  const seqs = ops.map((opId) => primary.database.syncConfirmedSeq(opId));
  assert.ok(seqs.every((seq) => seq > 0));
  assert.deepEqual(
    [...seqs].sort((a, b) => a - b),
    seqs,
    "端末の中の順と確定の連番の順が同じ",
  );
  await other.service.syncNow();
  assert.equal(other.service.status().unconfirmedCount, 0);
});

test("本体でない端末は採番せず、前の版の差分（op_id 無し）は台帳に入れない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  primary.database.save("task", task("task-p", "本体が書いた"));
  await primary.service.syncNow();
  await other.service.syncNow();
  // other は本体でないので、自分の手元で採番した行が無い。
  assert.equal(
    other.database.db
      .prepare("SELECT COUNT(*) AS n FROM sync_op_ledger WHERE confirmed_by = ?")
      .get(other.database.deviceId).n,
    0,
  );
  // 前の版の端末が書いた差分（op_id も base_seq も無い）を、台帳に入れない。
  const legacy = {
    format: "tasken-sync-change",
    formatVersion: 1,
    workspaceId: other.database.workspaceId,
    changeId: "legacy-change",
    revisionId: "legacy-change",
    parentRevisionIds: [],
    deviceId: "legacy-device",
    deviceSequence: 1,
    entityType: "task",
    entityId: "task-legacy",
    entity: task("task-legacy", "前の版"),
    createdAt: new Date().toISOString(),
  };
  assert.equal(other.database.recordSyncOp(legacy), false);
  // op_id が封筒と食い違う差分も入れない。
  assert.equal(other.database.recordSyncOp({ ...legacy, opId: "someone-else:9" }), false);
});

test("確定の知らせが台帳と食い違えば（二重の採番）、同期を止める", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  other.database.save("task", task("task-a", "架空"));
  await other.service.syncNow();
  await primary.service.syncNow();
  await other.service.syncNow();
  const directory = path.join(world.shared, "devices", primary.database.deviceId, "confirmations");
  const [name] = confirmationFiles(world.shared, primary.database.deviceId).sort().slice(-1);
  const value = JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
  // 同じ差分に別の連番を振った知らせを、後ろの名前で置く。
  const first = value.entries[0];
  const forged = {
    ...value,
    entries: [{ opId: first.opId, seq: first.seq + 1000 }],
  };
  fs.writeFileSync(
    path.join(
      directory,
      `${name.slice(0, 7)}${String(first.seq).padStart(12, "0")}-${String(first.seq + 1000).padStart(12, "0")}.json`,
    ),
    JSON.stringify(forged),
  );
  // 確定は記録の中身を変えない上乗せなので、食い違いで記録の同期は止めない。受け渡しだけを止めて出す。
  other.database.save("task", task("task-b", "食い違いの後も届く"));
  await other.service.syncNow();
  assert.match(other.service.status().confirmationError, /別の確定の連番/);
  assert.equal(other.service.status().state, "idle");
  assert.equal(other.database.syncConfirmedSeq(first.opId), first.seq, "台帳は書き換えない");
  await primary.service.syncNow();
  assert.equal(primary.database.get("task", "task-b").title, "食い違いの後も届く");
});

test("後の知らせのファイルが先に届いても、前のファイルを待って読み落とさない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  other.database.save("task", task("t1", "1"));
  await other.service.syncNow();
  await primary.service.syncNow();
  const directory = path.join(world.shared, "devices", primary.database.deviceId, "confirmations");
  const [f1] = confirmationFiles(world.shared, primary.database.deviceId).sort().slice(-1);
  primary.database.save("task", task("t2", "2"));
  await primary.service.syncNow();
  // 同期ソフトが後のファイルを先に運んだ状況：前のファイルを一度退ける。
  const held = path.join(world.root, "held.json");
  fs.renameSync(path.join(directory, f1), held);
  await other.service.syncNow();
  fs.renameSync(held, path.join(directory, f1));
  await other.service.syncNow();
  const opT1 = other.database.db
    .prepare("SELECT op_id FROM sync_op_ledger WHERE entity_id = 't1'")
    .get().op_id;
  assert.equal(other.database.syncConfirmedSeq(opT1), primary.database.syncConfirmedSeq(opT1));
  assert.equal(other.service.status().unconfirmedCount, 0);
  assert.equal(other.service.status().confirmationError, "");
});

test("本体でなくなった端末は、書き出していない連番を外し、新しい本体の連番と食い違わない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  other.database.save("task", task("o1", "o1"));
  await other.service.syncNow();
  // 本体の知らせの置き場をファイルで塞ぎ、書き出しを失敗させる（振った連番は手元にだけ残る）。
  const directory = path.join(world.shared, "devices", primary.database.deviceId, "confirmations");
  fs.rmSync(directory, { recursive: true, force: true });
  fs.writeFileSync(directory, "blocker");
  primary.database.save("task", task("p2", "p2"));
  await primary.service.syncNow();
  assert.notEqual(primary.service.status().confirmationError, "");
  fs.rmSync(directory);
  // 書き出せないうちに、本体が other へ移る（世代 2）。
  await writePrimaryDesignation(world.shared, {
    workspaceId: primary.database.workspaceId,
    primaryDeviceId: other.database.deviceId,
    epoch: 2,
    // 前の世代の確定は引き継がない（この試験は連番を見ない・振り直しでよい）。
    handoverSeq: 0,
  });
  await other.service.syncNow();
  await primary.service.syncNow();
  await other.service.syncNow();
  await primary.service.syncNow();
  for (const device of [primary, other])
    assert.equal(device.service.status().confirmationError, "");
  const seqs = (database) =>
    database.db
      .prepare(
        "SELECT entity_id, seq FROM sync_op_ledger WHERE entity_id IN ('o1', 'p2') ORDER BY entity_id",
      )
      .all();
  assert.deepEqual(seqs(primary.database), seqs(other.database));
  assert.ok(seqs(other.database).every((row) => row.seq > 0));
});

test("DB を控えから戻した本体は、書き出し済みの連番を取り戻してから振り、振り直さない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  const third = world.open("third");
  for (const device of [primary, other, third]) await device.service.configure(world.shared);
  for (const device of [primary, other, third]) await device.service.syncNow();
  const backup = path.join(world.root, "primary-backup.sqlite");
  await primary.database.db.backup(backup);
  other.database.save("task", task("oa", "oa"));
  await other.service.syncNow();
  third.database.save("task", task("qa", "qa"));
  await third.service.syncNow();
  await primary.service.syncNow();
  await other.service.syncNow();
  const before = other.database.db
    .prepare(
      "SELECT entity_id, seq FROM sync_op_ledger WHERE entity_id IN ('oa', 'qa') ORDER BY entity_id",
    )
    .all();
  assert.ok(before.every((row) => row.seq > 0));
  // 控えへ戻す（受け取っただけで自分の差分は出していないので、連番の後戻りの検知には掛からない）。
  primary.database.db.close();
  const dbPath = path.join(world.root, "primary", "research-desk.sqlite");
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
  fs.copyFileSync(backup, dbPath);
  const restored = world.open("primary");
  await restored.service.syncNow();
  const after = restored.database.db
    .prepare(
      "SELECT entity_id, seq FROM sync_op_ledger WHERE entity_id IN ('oa', 'qa') ORDER BY entity_id",
    )
    .all();
  assert.deepEqual(after, before);
  await other.service.syncNow();
  assert.equal(other.service.status().confirmationError, "");
});

test("本体が前の版の間に取り込んで台帳に無い差分も、作った端末の目印の始まりから足して確定する", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  // 本体がまだ決まっていない間に（採番されない）、other の差分を本体になる端末が取り込む。
  const designationPath = path.join(world.shared, "tasken-primary.json");
  fs.rmSync(designationPath);
  other.database.save("task", task("old-1", "前の版の本体が取り込んだ"));
  await other.service.syncNow();
  await primary.service.syncNow();
  // 前の版だった（台帳に入れなかった）状況を作る：本体になる端末の台帳から other の行を消す。
  primary.database.db
    .prepare("DELETE FROM sync_op_ledger WHERE device_id = ?")
    .run(other.database.deviceId);
  await writePrimaryDesignation(world.shared, {
    workspaceId: primary.database.workspaceId,
    primaryDeviceId: primary.database.deviceId,
    epoch: 2,
    // 前の世代の確定は引き継がない（この試験は連番を見ない・振り直しでよい）。
    handoverSeq: 0,
  });
  await primary.service.syncNow();
  await other.service.syncNow();
  assert.equal(other.service.status().unconfirmedCount, 0);
  assert.equal(other.service.status().confirmationError, "");
});

function ledgerSeqs(database, ids) {
  return database.db
    .prepare(
      `SELECT entity_id, seq FROM sync_op_ledger WHERE entity_id IN (${ids.map(() => "?").join(",")}) ORDER BY entity_id`,
    )
    .all(...ids);
}

function maxSeq(database) {
  return database.syncKnownConfirmedSeq();
}

test("書き出した後・印を付ける前に落ちてから降格しても、連番に穴をあけず、新しい本体の確定を受け取る", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  other.database.save("task", task("o1", "o1"));
  await other.service.syncNow();
  await primary.service.syncNow();
  // 知らせのファイルは書いたが、書き出し済みの印を付ける前に落ちた状況。
  primary.database.db.prepare("UPDATE sync_op_ledger SET published_at = NULL").run();
  await writePrimaryDesignation(world.shared, {
    workspaceId: primary.database.workspaceId,
    primaryDeviceId: other.database.deviceId,
    epoch: 2,
    handoverSeq: maxSeq(primary.database),
  });
  await other.service.syncNow();
  other.database.save("task", task("o2", "o2"));
  await other.service.syncNow();
  await primary.service.syncNow();
  await primary.service.syncNow();
  const ids = ["o1", "o2"];
  assert.deepEqual(ledgerSeqs(primary.database, ids), ledgerSeqs(other.database, ids));
  assert.ok(ledgerSeqs(primary.database, ids).every((row) => row.seq > 0));
  assert.equal(primary.service.status().confirmationWaiting, "");
});

test("降格に気づく前の旧本体が引き継ぎより上に振って書き出した連番は、全端末で無効になってそろう", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  other.database.save("task", task("o1", "o1"));
  await other.service.syncNow();
  await primary.service.syncNow();
  const handoverSeq = maxSeq(primary.database);
  // 旧本体は、新しい指定を見る前に、さらに振って書き出した。
  primary.database.save("task", task("p3", "p3"));
  other.database.save("task", task("o3", "o3"));
  await other.service.syncNow();
  await primary.service.syncNow();
  assert.ok(maxSeq(primary.database) > handoverSeq);
  await writePrimaryDesignation(world.shared, {
    workspaceId: primary.database.workspaceId,
    primaryDeviceId: other.database.deviceId,
    epoch: 2,
    handoverSeq,
  });
  await other.service.syncNow();
  await primary.service.syncNow();
  await other.service.syncNow();
  await primary.service.syncNow();
  const ids = ["o1", "o3", "p3"];
  assert.deepEqual(ledgerSeqs(primary.database, ids), ledgerSeqs(other.database, ids));
  assert.ok(ledgerSeqs(other.database, ids).every((row) => row.seq > 0));
  for (const device of [primary, other])
    assert.equal(device.service.status().confirmationError, "");
});

test("引き継ぎの連番 0 で世代が進んでも、遅れて届いた前の世代の知らせで止まらない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  const reader = world.open("reader");
  for (const device of [primary, other, reader]) await device.service.configure(world.shared);
  other.database.save("task", task("o1", "o1"));
  await other.service.syncNow();
  await primary.service.syncNow();
  // 前の本体の知らせを reader に届く前に退け、引き継ぎ 0 で other に移す。
  const directory = path.join(world.shared, "devices", primary.database.deviceId, "confirmations");
  const held = path.join(world.root, "held-confirmations");
  fs.renameSync(directory, held);
  await writePrimaryDesignation(world.shared, {
    workspaceId: primary.database.workspaceId,
    primaryDeviceId: other.database.deviceId,
    epoch: 2,
    handoverSeq: 0,
  });
  await other.service.syncNow();
  await reader.service.syncNow();
  fs.renameSync(held, directory);
  for (const device of [other, reader, primary, reader]) await device.service.syncNow();
  assert.deepEqual(ledgerSeqs(reader.database, ["o1"]), ledgerSeqs(other.database, ["o1"]));
  for (const device of [primary, other, reader])
    assert.equal(device.service.status().confirmationError, "");
});

test("前の本体のフォルダが消えた後に参加した端末も、今の世代の知らせを待ち続けない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  other.database.save("task", task("o1", "o1"));
  await other.service.syncNow();
  await primary.service.syncNow();
  await writePrimaryDesignation(world.shared, {
    workspaceId: primary.database.workspaceId,
    primaryDeviceId: other.database.deviceId,
    epoch: 2,
    handoverSeq: maxSeq(primary.database),
  });
  other.database.save("task", task("o2", "o2"));
  await other.service.syncNow();
  // 前の本体の確定の知らせだけが消えた（端末のフォルダの片付けなど）。
  fs.rmSync(path.join(world.shared, "devices", primary.database.deviceId, "confirmations"), {
    recursive: true,
    force: true,
  });
  const late = world.open("late");
  await late.service.configure(world.shared);
  await late.service.syncNow();
  assert.deepEqual(ledgerSeqs(late.database, ["o2"]), ledgerSeqs(other.database, ["o2"]));
  assert.equal(late.service.status().confirmationWaiting, "");
});

test("新しい本体は、前の本体の知らせが届いて引き継ぎの連番まで知るまで振らず、届いた後にそろえて振る", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  const reader = world.open("reader");
  for (const device of [primary, other, reader]) await device.service.configure(world.shared);
  primary.database.save("task", task("x", "前の本体が振った"));
  await primary.service.syncNow();
  await reader.service.syncNow();
  const handoverSeq = maxSeq(primary.database);
  // 前の本体の知らせが、同期ソフトの遅れで新しい本体にまだ届いていない。
  const directory = path.join(world.shared, "devices", primary.database.deviceId, "confirmations");
  const held = path.join(world.root, "held-confirmations");
  fs.renameSync(directory, held);
  await writePrimaryDesignation(world.shared, {
    workspaceId: primary.database.workspaceId,
    primaryDeviceId: other.database.deviceId,
    epoch: 2,
    handoverSeq,
  });
  other.database.save("task", task("y", "新しい本体で書いた"));
  await other.service.syncNow();
  assert.match(other.service.status().confirmationWaiting, /前の世代 1/);
  const xOp = other.database.db
    .prepare("SELECT op_id, seq FROM sync_op_ledger WHERE entity_id = 'x'")
    .get();
  assert.equal(xOp.seq, null, "前の世代の連番を知るまで振らない");
  fs.renameSync(held, directory);
  for (const device of [other, reader, primary, other, reader]) await device.service.syncNow();
  const ids = ["x", "y"];
  assert.deepEqual(ledgerSeqs(other.database, ids), ledgerSeqs(primary.database, ids));
  assert.deepEqual(ledgerSeqs(reader.database, ids), ledgerSeqs(primary.database, ids));
  assert.ok(ledgerSeqs(reader.database, ids).every((row) => row.seq > 0));
  for (const device of [primary, other, reader]) {
    assert.equal(device.service.status().confirmationError, "");
    assert.equal(device.service.status().confirmationWaiting, "");
  }
});
