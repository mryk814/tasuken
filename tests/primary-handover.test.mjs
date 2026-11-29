import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { SharedFolderSyncService } from "../src/main/services/sharedFolderSync.mjs";
import { readPrimaryDesignation } from "../src/main/services/primaryDesignation.mjs";

// 本体の引っ越し（#754 設計の確定 5・#843）。架空の端末・Workspace・同期フォルダだけで確かめる。

function task(id, title) {
  return { id, title, state: "todo", priority: "normal" };
}

function createWorld(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-primary-handover-"));
  const shared = path.join(root, "shared");
  const backups = path.join(root, "backups");
  fs.mkdirSync(backups, { recursive: true });
  const devices = [];
  const backupLog = [];
  t.after(() => {
    for (const device of devices) if (device.database.db.open) device.database.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (name, runtime = "desktop", { backup = true } = {}) => {
    const database = new WorkspaceDatabase(path.join(root, name, "research-desk.sqlite"));
    const service = new SharedFolderSyncService(database, () => {}, "", "", {
      runtime,
      ...(backup
        ? {
            backupBeforeHandover: ({ stage }) => {
              const file = path.join(backups, `${name}-${stage}-${backupLog.length}.sqlite`);
              fs.writeFileSync(file, "");
              backupLog.push({ name, stage, file });
              return file;
            },
          }
        : {}),
    });
    const device = { name, database, service };
    devices.push(device);
    return device;
  };
  return { root, shared, open, backupLog };
}

function confirmedSeqs(database) {
  return database.db
    .prepare("SELECT op_id, seq FROM sync_op_ledger WHERE seq IS NOT NULL ORDER BY seq")
    .all();
}

async function round(...devices) {
  for (const device of devices) await device.service.syncNow();
}

test("模擬の引っ越し（Desktop → NAS）で、確定の連番が欠けも重なりもなく引き継がれ、旧本体は自動で降格する", async (t) => {
  const world = createWorld(t);
  const desktop = world.open("desktop");
  const nas = world.open("nas", "headless");
  const phone = world.open("phone-side");
  for (const device of [desktop, nas, phone]) await device.service.configure(world.shared);
  for (const index of [1, 2]) {
    phone.database.save("task", task(`before-${index}`, `引っ越しの前 ${index}`));
    await round(phone, desktop, nas, phone);
  }
  assert.equal(desktop.service.authority().primary, true);

  // NAS が本体になりたいと依頼する（控えを取ってから依頼を置く）。
  await nas.service.requestPrimaryHandover();
  assert.equal(nas.service.status().handover.state, "requested");
  // 依頼の後にもほかの端末は書き続ける。
  phone.database.save("task", task("during", "引っ越しの途中"));
  await round(phone, desktop);
  assert.equal(
    desktop.service.status().handover.state,
    "frozen",
    "旧本体は用意を書いて採番を止める",
  );
  phone.database.save("task", task("after-freeze", "止めた後"));
  await round(phone, desktop);
  const frozenMax = desktop.database.syncKnownConfirmedSeq();
  await round(nas, nas);
  const designation = await readPrimaryDesignation(world.shared, desktop.database.workspaceId);
  assert.equal(designation.epoch, 2);
  assert.equal(designation.primaryDeviceId, nas.database.deviceId);
  assert.equal(designation.handoverSeq, frozenMax);
  assert.equal(nas.service.authority().primary, true);

  // 切り替えの直後に旧本体を起動し直しても、二重に採番せず、自動で降格する。
  const restarted = new SharedFolderSyncService(desktop.database, () => {}, "", "");
  const restartedDevice = { service: restarted };
  const byDesktopBefore = desktop.database.db
    .prepare("SELECT COUNT(*) AS n FROM sync_op_ledger WHERE confirmed_by = ? AND epoch = 2")
    .get(desktop.database.deviceId).n;
  phone.database.save("task", task("after-switch", "切り替えの後"));
  await round(phone, restartedDevice, nas, phone, restartedDevice, nas, phone, restartedDevice);
  assert.equal(restarted.authority().primary, false);
  assert.equal(restarted.authority().reason, "other");
  assert.equal(
    desktop.database.db
      .prepare("SELECT COUNT(*) AS n FROM sync_op_ledger WHERE confirmed_by = ? AND epoch = 2")
      .get(desktop.database.deviceId).n,
    byDesktopBefore,
    "旧本体は新しい世代で振らない",
  );
  assert.equal(
    fs.existsSync(
      path.join(world.shared, "devices", desktop.database.deviceId, "handover-ready.json"),
    ),
    false,
  );
  assert.equal(fs.existsSync(path.join(world.shared, "tasken-handover.json")), false);

  // 連番は 1 から欠けも重なりも無く、全員の台帳が同じ。
  const seqs = confirmedSeqs(nas.database);
  assert.deepEqual(
    seqs.map((row) => row.seq),
    seqs.map((_, index) => index + 1),
  );
  assert.deepEqual(confirmedSeqs(desktop.database), seqs);
  assert.deepEqual(confirmedSeqs(phone.database), seqs);
  assert.equal(phone.service.status().unconfirmedCount, 0);
  for (const device of [nas, phone]) assert.equal(device.service.status().confirmationError, "");
  assert.equal(restarted.status().confirmationError, "");

  // 控えは旧本体と新本体の両方で取り、受け渡しのファイルの写しも残す。
  assert.ok(world.backupLog.some((entry) => entry.name === "nas" && entry.stage === "requested"));
  assert.ok(
    world.backupLog.some((entry) => entry.name === "desktop" && entry.stage === "old-primary"),
  );
  const control = `${world.backupLog.find((entry) => entry.name === "desktop").file}.sync-control`;
  assert.ok(fs.existsSync(path.join(control, "tasken-primary.json")));
});

test("差し替えの前に依頼を取り下げると、旧本体は採番を再開し、世代は進まない", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  for (const device of [primary, other]) await device.service.configure(world.shared);
  await other.service.requestPrimaryHandover();
  await round(primary);
  assert.equal(primary.service.status().handover.state, "frozen");
  await other.service.cancelPrimaryHandover();
  other.database.save("task", task("after-cancel", "取り下げの後"));
  await round(other, primary, primary);
  assert.equal(primary.service.status().handover.state, "none");
  const op = other.database.db
    .prepare("SELECT op_id FROM sync_op_ledger WHERE entity_id = 'after-cancel'")
    .get().op_id;
  assert.ok(primary.database.syncConfirmedSeq(op) > 0, "取り下げの後は旧本体がまた振る");
  assert.equal((await readPrimaryDesignation(world.shared, primary.database.workspaceId)).epoch, 1);
});

test("旧本体を失った時の強制昇格：待たずに世代を進め、戻った旧本体の後書きは外れて全員そろう", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  for (const device of [primary, other]) await device.service.configure(world.shared);
  other.database.save("task", task("o1", "o1"));
  await round(other, primary, other);
  // 旧本体は止まったまま、さらに振って書き出していた（新しい本体には届いていない）。
  primary.database.save("task", task("p-late", "旧本体の後書き"));
  const lateDirectory = path.join(world.shared, "devices", primary.database.deviceId);
  await other.service.requestPrimaryHandover({ force: true });
  assert.equal(other.service.authority().primary, true);
  other.database.save("task", task("o2", "o2"));
  await round(other);
  // 旧本体が戻る。大きい世代を見て降格し、振っていなかった分は新しい本体が振る。
  await round(primary, other, primary, other);
  assert.equal(primary.service.authority().primary, false);
  assert.deepEqual(confirmedSeqs(primary.database), confirmedSeqs(other.database));
  for (const device of [primary, other])
    assert.equal(device.service.status().confirmationError, "");
  assert.ok(fs.existsSync(lateDirectory));
});

test("控えを作れない時は引っ越しを止め、未指定の同期フォルダでは控えの後に世代 1 の本体になる", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const noBackup = world.open("no-backup", "desktop", { backup: false });
  await primary.service.configure(world.shared);
  await noBackup.service.configure(world.shared);
  await assert.rejects(noBackup.service.requestPrimaryHandover(), /控えを作れない/);
  assert.equal(fs.existsSync(path.join(world.shared, "tasken-handover.json")), false);

  // 指定の無い同期フォルダ（今までの同期フォルダ）で、本人が本体を決める。
  fs.rmSync(path.join(world.shared, "tasken-primary.json"));
  const other = world.open("other");
  await other.service.configure(world.shared);
  await other.service.requestPrimaryHandover();
  const designation = await readPrimaryDesignation(world.shared, other.database.workspaceId);
  assert.equal(designation.epoch, 1);
  assert.equal(designation.primaryDeviceId, other.database.deviceId);
  assert.ok(world.backupLog.some((entry) => entry.name === "other" && entry.stage === "first"));
  await assert.rejects(other.service.requestPrimaryHandover(), /もう本体/);
});

test("依頼した端末が来なくなっても、ほかの端末から取りやめられ、24 時間たった依頼は旧本体が捨てる", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const requester = world.open("requester");
  const third = world.open("third");
  for (const device of [primary, requester, third]) await device.service.configure(world.shared);
  await requester.service.requestPrimaryHandover();
  await round(primary, third);
  assert.equal(primary.service.status().handover.state, "frozen");
  assert.equal(third.service.status().handover.state, "requested-by-other");
  // 依頼した端末は壊れて二度と来ない。ほかの端末から取りやめる。
  await third.service.cancelPrimaryHandover();
  third.database.save("task", task("t-after", "取りやめの後"));
  await round(third, primary, primary);
  assert.equal(primary.service.status().handover.state, "none");
  const op = third.database.db
    .prepare("SELECT op_id FROM sync_op_ledger WHERE entity_id = 't-after'")
    .get().op_id;
  assert.ok(primary.database.syncConfirmedSeq(op) > 0);

  // もう一度依頼されたまま 24 時間たつと、旧本体が依頼を捨てて採番を再開する。
  await requester.service.requestPrimaryHandover();
  await round(primary);
  assert.equal(primary.service.status().handover.state, "frozen");
  const requestPath = path.join(world.shared, "tasken-handover.json");
  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
  request.requestedAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  fs.writeFileSync(requestPath, JSON.stringify(request));
  await round(primary, primary);
  assert.equal(fs.existsSync(requestPath), false);
  assert.equal(primary.service.status().handover.state, "none");
});

test("旧本体が用意を書けずに回を重ねても、引っ越しの控えは依頼ごとに 1 回だけ取る", async (t) => {
  const world = createWorld(t);
  const primary = world.open("primary");
  const other = world.open("other");
  for (const device of [primary, other]) await device.service.configure(world.shared);
  await other.service.requestPrimaryHandover();
  // 用意のファイルの場所をふさぎ、書けないようにする。
  fs.mkdirSync(
    path.join(world.shared, "devices", primary.database.deviceId, "handover-ready.json"),
  );
  await round(primary, primary, primary, primary);
  assert.notEqual(primary.service.status().handover.error, "");
  assert.equal(
    world.backupLog.filter((entry) => entry.name === "primary" && entry.stage === "old-primary")
      .length,
    1,
  );
});
