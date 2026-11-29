import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { SharedFolderSyncService } from "../src/main/services/sharedFolderSync.mjs";
import { buildConnectionRows } from "../src/shared/connectionRows.mjs";

// 本体が止まっている間の「受けて貯める」と、戻った時の確定・競合の候補の保留（#754 設計の確定 4・#842）。
// 架空の端末・Workspace・同期フォルダだけで確かめる。

const T0 = Date.parse("2026-11-29T09:00:00.000Z");
const MINUTE = 60_000;

function task(id, title) {
  return { id, title, state: "todo", priority: "normal" };
}

function createWorld(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-primary-offline-"));
  const shared = path.join(root, "shared");
  const devices = [];
  t.after(() => {
    for (const device of devices) if (device.database.db.open) device.database.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (name, runtime = "desktop") => {
    const database = new WorkspaceDatabase(path.join(root, name, "research-desk.sqlite"));
    const clock = { now: T0 };
    const service = new SharedFolderSyncService(database, () => {}, "", "", {
      runtime,
      now: () => clock.now,
    });
    const device = { database, service, clock };
    devices.push(device);
    return device;
  };
  return { shared, open };
}

function opOf(database, entityId) {
  return database.db
    .prepare(
      "SELECT op_id, seq FROM sync_op_ledger WHERE entity_id = ? ORDER BY device_sequence DESC",
    )
    .get(entityId);
}

test("本体が止まっている間も書き込みは手元に入り、「本体オフライン」と未確定の数が出て、戻った本体で確定する", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary", "headless");
  const phone = world.open("phone-side");
  await primary.service.configure(world.shared);
  await phone.service.configure(world.shared);
  assert.equal(phone.service.status().primaryOffline, false);

  // 本体が止まったまま 2 時間たつ。ほかの端末はメモを取り、ふだんどおり手元に入って差分を溜める。
  phone.clock.now = T0 + 120 * MINUTE;
  phone.database.save("task", task("memo-1", "止まっている間に取ったメモ"));
  await phone.service.syncNow();
  assert.equal(phone.database.get("task", "memo-1").title, "止まっている間に取ったメモ");
  const status = phone.service.status();
  assert.equal(status.primaryOffline, true);
  assert.ok(status.unconfirmedCount >= 1);
  assert.equal(status.state, "idle", "読み取り専用にも、エラーにもしない");

  // 本体が戻る。溜まった差分を取り込み、競合が無いので自動で確定する。
  primary.clock.now = T0 + 121 * MINUTE;
  await primary.service.syncNow();
  assert.ok(opOf(primary.database, "memo-1").seq > 0);
  phone.clock.now = T0 + 122 * MINUTE;
  await phone.service.syncNow();
  assert.equal(phone.service.status().unconfirmedCount, 0);
  assert.equal(phone.service.status().primaryOffline, false);
});

test("同じ記録で実際にぶつかった差分だけを競合の候補として保留し、本人が選んだ後に確定する", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  primary.database.save("task", task("shared-task", "元の題"));
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  assert.equal(other.database.get("task", "shared-task").title, "元の題");

  // 本体が止まっている間に、両方が同じ Task を直す（other は別の Task も作る）。
  other.database.save("task", {
    ...other.database.get("task", "shared-task"),
    title: "other の題",
  });
  other.database.save("task", task("other-only", "ぶつからない新しい Task"));
  await other.service.syncNow();
  primary.database.save("task", {
    ...primary.database.get("task", "shared-task"),
    title: "本体の題",
  });

  // 本体が戻って取り込む。ぶつかったのは shared-task だけ。
  await primary.service.syncNow();
  const conflicts = primary.database.listSyncConflicts();
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].entityId ?? conflicts[0].entity_id, "shared-task");
  assert.ok(opOf(primary.database, "other-only").seq > 0, "ぶつからない差分は自動で確定");
  const held = other.database.db
    .prepare("SELECT op_id FROM sync_op_ledger WHERE entity_id = 'shared-task' AND device_id = ?")
    .all(other.database.deviceId)
    .map((row) => row.op_id);
  for (const opId of held) assert.equal(primary.database.syncConfirmedSeq(opId), null);
  // 本体自身の同じ記録への直しも、本人が選ぶまで両方とも保留する。
  const pendingOnTask = primary.database.db
    .prepare(
      "SELECT COUNT(*) AS n FROM sync_op_ledger WHERE entity_id = 'shared-task' AND seq IS NULL",
    )
    .get().n;
  assert.equal(primary.service.status().heldForConflictCount, pendingOnTask);
  assert.ok(pendingOnTask > held.length);
  // 端末の時計の新しい方で黙って上書きしない（本体の手元は本体の題のまま）。
  assert.equal(primary.database.get("task", "shared-task").title, "本体の題");

  // 本人が other の題を選ぶ。選んだ結果は新しい差分として確定し、保留した差分も確定する。
  // Headless の本体には選ぶ画面が無いので、保留の数を status.json に出し、ほかの端末のつなぎ先に見せる。
  await primary.service.syncNow();
  await other.service.syncNow();
  const peers = await other.service.peerDevices();
  const primaryRow = buildConnectionRows({
    now: T0,
    sync: other.service.status(),
    peers,
    mobileDevices: [],
    aiWriters: [],
    aiDirectWriteEnabled: false,
    view: null,
    backup: null,
    gitWorklog: null,
    activityExport: null,
  }).find((row) => row.primary);
  assert.match(primaryRow.detail, /競合の選択待ち \d+ 件/);

  primary.service.resolveConflict(conflicts[0].id, "incoming");
  await primary.service.syncNow();
  for (const opId of held) assert.ok(primary.database.syncConfirmedSeq(opId) > 0);
  assert.equal(primary.service.status().heldForConflictCount, 0);
  await other.service.syncNow();
  assert.equal(other.service.status().unconfirmedCount, 0);
  assert.equal(other.database.get("task", "shared-task").title, "other の題");
});

test("起動してすぐ本体の status.json が読めなくても、30 分見張るまで本体オフラインと言わない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  await primary.service.configure(world.shared);
  await other.service.configure(world.shared);
  // 置き直しの最中で本体の status.json が無い時に、ほかの端末が起動した。
  fs.rmSync(path.join(world.shared, "devices", primary.database.deviceId, "status.json"));
  const clock = { now: T0 + 5 * MINUTE };
  const restarted = new SharedFolderSyncService(other.database, () => {}, "", "", {
    now: () => clock.now,
  });
  await restarted.syncNow();
  assert.equal(restarted.status().primaryOffline, false);
  clock.now += 31 * MINUTE;
  await restarted.syncNow();
  assert.equal(restarted.status().primaryOffline, true, "見張って 30 分来なければ本体オフライン");
});
