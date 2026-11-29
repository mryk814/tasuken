import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { SharedFolderSyncService } from "../src/main/services/sharedFolderSync.mjs";
import {
  PRIMARY_DESIGNATION_FILE,
  readPrimaryDesignation,
  syncAuthority,
  writePrimaryDesignation,
} from "../src/main/services/primaryDesignation.mjs";

// 本体の指定（#754 設計の確定 1・#838）。架空の端末・Workspace・同期フォルダだけで確かめる。

test("判定: 同期フォルダの指定と自分の端末 ID だけで決まり、ほかの手掛かりを使わない", () => {
  const valid = (primaryDeviceId, epoch = 1) => ({ state: "valid", primaryDeviceId, epoch });
  assert.deepEqual(syncAuthority({ syncEnabled: false, designation: null, deviceId: "device-a" }), {
    primary: true,
    reason: "standalone",
    primaryDeviceId: "",
    epoch: 0,
    handoverSeq: 0,
  });
  assert.equal(
    syncAuthority({ syncEnabled: true, designation: valid("device-a"), deviceId: "device-a" })
      .reason,
    "designated",
  );
  const other = syncAuthority({
    syncEnabled: true,
    designation: valid("device-b", 2),
    deviceId: "device-a",
  });
  assert.deepEqual(other, {
    primary: false,
    reason: "other",
    primaryDeviceId: "device-b",
    epoch: 2,
    handoverSeq: 0,
  });
  for (const state of ["absent", "invalid", "unreadable"]) {
    const result = syncAuthority({ syncEnabled: true, designation: { state }, deviceId: "a" });
    assert.equal(result.primary, false, state);
  }
  // 前に世代 3 を見ていたら、世代 2 の自分宛ての指定（古い写し）は信じない。
  const superseded = syncAuthority({
    syncEnabled: true,
    designation: valid("device-a", 2),
    deviceId: "device-a",
    highestEpochSeen: 3,
  });
  assert.equal(superseded.primary, false);
  assert.equal(superseded.reason, "superseded");
  assert.equal(superseded.primaryDeviceId, "", "古い世代の指定先は出さない");
});

function createDevices({ secondRole = "replica" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-primary-designation-"));
  const shared = path.join(root, "shared");
  const devices = ["first", "second"].map((name, index) => {
    const deviceRoot = path.join(root, name);
    const database = new WorkspaceDatabase(path.join(deviceRoot, "research-desk.sqlite"));
    const service = new SharedFolderSyncService(
      database,
      () => {},
      path.join(deviceRoot, "attachments", "markdown-images"),
      path.join(deviceRoot, "attachments", "capture-images"),
      index === 1 && secondRole === "replica" ? { runtime: "headless" } : {},
    );
    return { database, service };
  });
  return {
    root,
    shared,
    first: devices[0],
    second: devices[1],
    close() {
      for (const device of devices) if (device.database.db.open) device.database.db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function localMeta(database) {
  return database.db.prepare("SELECT key, value FROM workspace_meta ORDER BY key").all();
}
const preferenceDump = (database) => JSON.stringify(localMeta(database));
const metaKeys = (database) =>
  localMeta(database)
    .map((row) => row.key)
    .join(",");

test("同期フォルダを作った端末が世代 1 の本体になり、参加した端末は指定を書かない", async () => {
  const world = createDevices();
  try {
    await world.first.service.configure(world.shared);
    await world.second.service.configure(world.shared);
    const designation = await readPrimaryDesignation(
      world.shared,
      world.first.database.workspaceId,
    );
    assert.deepEqual(designation, {
      state: "valid",
      primaryDeviceId: world.first.database.deviceId,
      epoch: 1,
      handoverSeq: 0,
      history: [{ epoch: 1, primaryDeviceId: world.first.database.deviceId, startAfter: 0 }],
    });
    assert.equal(world.first.service.status().authority.primary, true);
    assert.equal(world.first.service.status().authority.reason, "designated");
    // ヘッドレス（replica）でも、判定の元は指定のファイルだけ。
    assert.equal(world.second.service.status().authority.reason, "other");
    assert.equal(world.second.service.designatedPrimaryDeviceId(), world.first.database.deviceId);
  } finally {
    world.close();
  }
});

test("端末のローカル設定には本体の印も本体の端末 ID も残らない（正本は同期フォルダの 1 つだけ）", async () => {
  const world = createDevices();
  try {
    await world.first.service.configure(world.shared);
    await world.second.service.configure(world.shared);
    const firstId = world.first.database.deviceId;
    // 参加した端末の DB に、本体（first）の端末 ID はどこにも無い。
    const secondMeta = preferenceDump(world.second.database);
    assert.doesNotMatch(secondMeta, new RegExp(firstId));
    assert.doesNotMatch(metaKeys(world.second.database), /primary|designat/i);
    // 本体の側にも「本体である」印は無い（自分の端末 ID は device_id として持つだけ）。
    assert.doesNotMatch(metaKeys(world.first.database), /primary|designat/i);
    // 同期フォルダの指定を消すと、どちらの端末も本体を言えなくなる。
    fs.rmSync(path.join(world.shared, PRIMARY_DESIGNATION_FILE));
    await world.first.service.syncNow();
    await world.second.service.syncNow();
    assert.equal(world.first.service.status().authority.reason, "undesignated");
    assert.equal(world.second.service.status().authority.reason, "undesignated");
    assert.equal(world.first.service.designatedPrimaryDeviceId(), "");
  } finally {
    world.close();
  }
});

test("本体を引っ越した後、オフラインだった旧本体は戻った最初の回で自分が本体でないと分かる", async () => {
  const world = createDevices();
  try {
    await world.first.service.configure(world.shared);
    await world.second.service.configure(world.shared);
    assert.equal(world.first.service.authority().primary, true);
    // first がオフラインの間に、second（ヘッドレス）へ本体を移す（世代 2）。
    await writePrimaryDesignation(world.shared, {
      workspaceId: world.first.database.workspaceId,
      primaryDeviceId: world.second.database.deviceId,
      epoch: 2,
      // 前の世代の確定は引き継がない（この試験は連番を見ない・振り直しでよい）。
      handoverSeq: 0,
    });
    await world.second.service.syncNow();
    assert.equal(world.second.service.authority().primary, true);
    // 旧本体を作り直す（再起動の代わり）。ローカルに何も持っていないので、読んだ指定がすべて。
    const restarted = new SharedFolderSyncService(world.first.database, () => {}, "", "");
    assert.equal(restarted.authority().primary, false, "同期の回の前は本体として振る舞わない");
    await restarted.syncNow();
    const authority = restarted.authority();
    assert.equal(authority.primary, false);
    assert.equal(authority.reason, "other");
    assert.equal(authority.epoch, 2);
    // 同じ起動の中で、古い世代の写しに戻されても信じない。
    fs.writeFileSync(
      path.join(world.shared, PRIMARY_DESIGNATION_FILE),
      JSON.stringify({
        format: "tasken-primary-designation",
        formatVersion: 1,
        workspaceId: world.first.database.workspaceId,
        primaryDeviceId: world.first.database.deviceId,
        epoch: 1,
      }),
    );
    await restarted.syncNow();
    assert.equal(restarted.authority().primary, false);
    assert.equal(restarted.authority().reason, "superseded");
  } finally {
    world.close();
  }
});

test("指定は世代を巻き戻して書けず、壊れた・別の Workspace の指定は本体と認めない", async () => {
  const world = createDevices();
  try {
    await world.first.service.configure(world.shared);
    const workspaceId = world.first.database.workspaceId;
    await assert.rejects(
      writePrimaryDesignation(world.shared, { workspaceId, primaryDeviceId: "device-x", epoch: 1 }),
      /世代 1 まで進んでいます/,
    );
    const filePath = path.join(world.shared, PRIMARY_DESIGNATION_FILE);
    fs.writeFileSync(filePath, "{ broken");
    assert.equal((await readPrimaryDesignation(world.shared, workspaceId)).state, "invalid");
    await world.first.service.syncNow();
    assert.equal(world.first.service.authority().reason, "unknown");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        format: "tasken-primary-designation",
        formatVersion: 1,
        workspaceId: "another-workspace",
        primaryDeviceId: world.first.database.deviceId,
        epoch: 5,
      }),
    );
    // 壊れた指定があっても差分の同期は止めない。
    await world.first.service.syncNow();
    assert.equal(world.first.service.status().state, "idle");
    assert.equal(world.first.service.authority().primary, false);
  } finally {
    world.close();
  }
});

test("同期を切った端末は、相手がいないので自分の記録の本体（standalone）として扱う", async () => {
  const world = createDevices();
  try {
    assert.equal(world.first.service.authority().reason, "standalone");
    assert.equal(world.first.service.authority().primary, true);
    // 同期を使わない端末には「指定」は無い（View の既定などを本体の扱いで変えない）。
    assert.equal(world.first.service.designatedPrimaryDeviceId(), "");
  } finally {
    world.close();
  }
});

test("指定が分かった時と変わった時に知らせ、同期フォルダを読めない回は前の判定を持ち越さない", async () => {
  const world = createDevices();
  try {
    let changes = 0;
    const service = new SharedFolderSyncService(world.first.database, () => {}, "", "", {
      onDesignationChanged: () => {
        changes += 1;
      },
    });
    await service.configure(world.shared);
    assert.equal(service.authority().reason, "designated");
    assert.equal(changes, 1, "起動直後の未知から、指定が分かった時に 1 回");
    await service.syncNow();
    assert.equal(changes, 1, "変わらない回では知らせない");
    // 同期フォルダの manifest が読めなくなった（外れた・消えた）回は、指定を読む前に失敗する。
    const manifestPath = path.join(world.shared, "tasken-sync.json");
    const manifest = fs.readFileSync(manifestPath, "utf8");
    fs.rmSync(manifestPath);
    await assert.rejects(service.syncNow());
    assert.equal(service.authority().primary, false);
    assert.equal(service.authority().reason, "unknown");
    assert.equal(changes, 2);
    fs.writeFileSync(manifestPath, manifest);
    await service.syncNow();
    assert.equal(service.authority().reason, "designated");
    assert.equal(changes, 3);
  } finally {
    world.close();
  }
});

test("manifest だけ消えたフォルダに残る前の指定は上書きせず、選び直した先では前の世代を持ち越さない", async () => {
  const world = createDevices();
  try {
    const workspaceId = world.first.database.workspaceId;
    fs.mkdirSync(world.shared, { recursive: true });
    await writePrimaryDesignation(world.shared, {
      workspaceId,
      primaryDeviceId: "device-elsewhere",
      epoch: 3,
      // 前の世代の確定は引き継がない（この試験は連番を見ない・振り直しでよい）。
      handoverSeq: 0,
    });
    await world.first.service.configure(world.shared);
    assert.equal(world.first.service.status().state, "idle");
    assert.equal(world.first.service.authority().reason, "other");
    assert.equal(world.first.service.authority().epoch, 3);
    // 世代 3 を見た後で、世代 1 の別の同期フォルダを選び直しても、そこでは自分が本体になれる。
    const another = path.join(world.root, "another-shared");
    await world.first.service.configure(another);
    assert.equal(world.first.service.authority().reason, "designated");
    assert.equal(world.first.service.authority().epoch, 1);
  } finally {
    world.close();
  }
});
