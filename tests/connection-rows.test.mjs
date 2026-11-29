import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { SharedFolderSyncService } from "../src/main/services/sharedFolderSync.mjs";
import { buildConnectionRows } from "../src/shared/connectionRows.mjs";
import { connectionFreshness, relativeTimeJa } from "../src/shared/connectionFreshness.mjs";

// つなぎ先の 1 枚（#840）。架空の端末・Workspace だけで確かめる。

const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const ago = (ms) => new Date(NOW - ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

test("鮮度: 本体だけは止まると異常、眠るスマホや滅多に呼ばない出力先は警告にならない", () => {
  const device = (primary, elapsed) =>
    connectionFreshness({ kind: "device", primary, lastSeenAt: ago(elapsed), now: NOW }).tone;
  assert.equal(device(true, 10 * MINUTE), "ok");
  assert.equal(device(true, 31 * MINUTE), "warning");
  assert.equal(device(true, 25 * HOUR), "error");
  assert.equal(
    connectionFreshness({ kind: "device", primary: true, lastSeenAt: null, now: NOW }).tone,
    "error",
    "一度も来ていない本体も止まっているのと区別できない",
  );
  // スマホ・サブ PC は丸 1 日眠っていても中立。7 日を超えて初めて注意。
  assert.equal(device(false, 2 * DAY), "neutral");
  assert.equal(device(false, 8 * DAY), "warning");
  assert.notEqual(device(false, 60 * DAY), "error");
  // AI・出力先は時間を見ない。半年前でも直近が成功なら正常。
  const output = (lastResult, elapsed = 180 * DAY) =>
    connectionFreshness({ kind: "output", lastSeenAt: ago(elapsed), lastResult, now: NOW });
  assert.deepEqual(
    { state: output("success").state, tone: output("success").tone },
    { state: "waiting", tone: "ok" },
  );
  assert.equal(output("error", MINUTE).tone, "error");
  assert.equal(output(null).tone, "neutral");
  assert.equal(relativeTimeJa(3 * MINUTE), "3分前");
  assert.equal(relativeTimeJa(5 * HOUR), "5時間前");
  assert.equal(relativeTimeJa(2 * DAY), "2日前");
  assert.equal(relativeTimeJa(10_000), "たった今");
});

function baseInput(overrides = {}) {
  return {
    now: NOW,
    sync: {
      enabled: true,
      deviceId: "self-device-0000",
      pendingCount: 2,
      authority: { primary: false, reason: "other", primaryDeviceId: "nas-device-0000" },
    },
    peers: [
      {
        deviceId: "self-device-0000",
        self: true,
        runtime: "desktop",
        publishedThrough: 40,
        at: ago(MINUTE),
        receivedThrough: null,
      },
      {
        deviceId: "nas-device-0000",
        self: false,
        runtime: "headless",
        publishedThrough: 12,
        at: ago(40 * MINUTE),
        receivedThrough: 9,
      },
    ],
    mobileDevices: [
      {
        id: "phone-1",
        label: "架空のスマホ",
        scopes: ["mobile:read", "mobile:task-write"],
        lastSeenAt: ago(3 * DAY),
        revokedAt: "",
      },
      {
        id: "phone-old",
        label: "失効した端末",
        scopes: ["mobile:read"],
        lastSeenAt: ago(DAY),
        revokedAt: ago(DAY),
      },
    ],
    aiWriters: [
      {
        clientKind: "claude_code",
        writtenBy: "claude_code",
        clientLabel: null,
        lastAt: ago(90 * DAY),
        count: 4,
      },
    ],
    aiDirectWriteEnabled: true,
    view: {
      writerEnabled: true,
      lastRun: { at: ago(HOUR), status: "written", written: 3, deleted: 0 },
    },
    backup: { enabled: false, lastAttemptAt: "", lastSuccessAt: "", lastError: "" },
    gitWorklog: {
      configured: true,
      lastRun: { finishedAt: ago(HOUR), targets: [{ outcome: "ok" }, { outcome: "failed" }] },
    },
    activityExport: { time: "18:00", lastDate: "2026-11-28" },
    ...overrides,
  };
}

test("行: 端末・AI・出力先を同じ列で並べ、本体の行は止められない", () => {
  const rows = buildConnectionRows(baseInput());
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["device", "device", "device", "ai", "output", "output", "output", "output"],
  );

  const nas = byId["device:nas-device-0000"];
  assert.equal(nas.primary, true);
  assert.equal(nas.can, "採番・確定");
  assert.equal(nas.freshness.state, "unresponsive", "本体の 40 分は応答なし（注意）");
  assert.equal(nas.backlog, 3, "公開 12・取り込み 9 → 未取り込み 3");
  assert.equal(nas.stop.disabled, true);
  assert.match(nas.stop.reason, /引っ越し/);

  const self = byId["device:self-device-0000"];
  assert.equal(self.name, "この端末");
  assert.equal(self.backlog, 2);
  assert.equal(self.backlogLabel, "未送信");
  assert.equal(self.stop.action, "sync-disable");

  // 3 日眠っているスマホは中立。失効した端末は出さない。
  assert.equal(byId["mobile:phone-1"].freshness.tone, "neutral");
  assert.equal(byId["mobile:phone-old"], undefined);
  assert.equal(byId["mobile:phone-1"].stop.action, "mobile-revoke");

  // 90 日前でも、直近に書けた AI は正常（待機中）。滞留数は出さない。
  const ai = byId["ai:claude_code:claude_code"];
  assert.equal(ai.name, "Claude Code");
  assert.equal(ai.freshness.state, "waiting");
  assert.equal(ai.backlog, null);

  assert.equal(byId["output:view"].freshness.tone, "ok");
  assert.equal(byId["output:view"].stop.action, "view-writer-off");
  // 止めている出力先は中立で、止める操作も出さない。
  assert.equal(byId["output:backup"].freshness.state, "off");
  assert.equal(byId["output:backup"].stop, null);
  assert.equal(byId["output:git-worklog"].freshness.tone, "error", "直近に失敗したリポがある");
  assert.equal(byId["output:activity-export"].detail, "最後 2026-11-28");
});

test("行: 自分が本体なら自分の行も止められず、同期を切っていれば端末の行は出ない", () => {
  const primarySelf = buildConnectionRows(
    baseInput({
      sync: {
        enabled: true,
        deviceId: "self-device-0000",
        pendingCount: 0,
        authority: { primary: true, reason: "designated", primaryDeviceId: "self-device-0000" },
      },
    }),
  ).find((row) => row.id === "device:self-device-0000");
  assert.equal(primarySelf.primary, true);
  assert.equal(primarySelf.stop.disabled, true);

  const off = buildConnectionRows(
    baseInput({
      sync: {
        enabled: false,
        deviceId: "x",
        pendingCount: 0,
        authority: { primary: true, reason: "standalone", primaryDeviceId: "" },
      },
    }),
  );
  assert.equal(
    off.some((row) => row.id.startsWith("device:")),
    false,
  );
});

test("同期フォルダの端末の一覧は、自分を先頭に、実行形態と取り込みの位置を持つ", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-connections-"));
  const shared = path.join(root, "shared");
  const desktop = new WorkspaceDatabase(path.join(root, "desktop", "research-desk.sqlite"));
  const nas = new WorkspaceDatabase(path.join(root, "nas", "research-desk.sqlite"));
  t.after(() => {
    for (const database of [desktop, nas]) if (database.db.open) database.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const desktopSync = new SharedFolderSyncService(desktop, () => {}, "", "");
  const nasSync = new SharedFolderSyncService(nas, () => {}, "", "", { runtime: "headless" });
  assert.deepEqual(await desktopSync.peerDevices(), [], "同期を使っていなければ空");
  desktop.save("task", { id: "task-a", title: "架空", state: "todo", priority: "normal" });
  await desktopSync.configure(shared);
  await nasSync.configure(shared);
  nas.save("task", { id: "task-n", title: "NAS で書いた", state: "todo", priority: "normal" });
  await nasSync.syncNow();

  const peers = await desktopSync.peerDevices();
  assert.equal(peers[0].self, true);
  assert.equal(peers[0].deviceId, desktop.deviceId);
  const nasRow = peers.find((peer) => peer.deviceId === nas.deviceId);
  assert.equal(nasRow.runtime, "headless");
  assert.ok(nasRow.publishedThrough > nasRow.receivedThrough, "まだ取り込んでいない差分がある");
  await desktopSync.syncNow();
  const after = (await desktopSync.peerDevices()).find((peer) => peer.deviceId === nas.deviceId);
  assert.equal(after.receivedThrough, after.publishedThrough);
});

test("AI の作業の書き手ごとに、最後に書いた時刻と件数をまとめる", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-connections-ai-"));
  const database = new WorkspaceDatabase(path.join(root, "research-desk.sqlite"));
  t.after(() => {
    database.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(database.summarizeAgentWorkWriters(), []);
  const record = (id, writtenBy, endedAt) => ({
    id,
    started_at: null,
    ended_at: endedAt,
    client_kind: "claude_code",
    client_label: null,
    model_label: null,
    source_session_id: null,
    theme_ids: [],
    task_ids: [],
    repository_context_ids: [],
    intent: null,
    summary: "架空の作業",
    changed: [],
    changed_more: 0,
    verified: [],
    remaining: [],
    status: "done",
    notice: null,
    basis: "ai_report",
    written_by: writtenBy,
    request_fingerprint: null,
  });
  database.save("agent_work_record", record("r1", "claude-code", "2026-11-01T00:00:00.000Z"));
  database.save("agent_work_record", record("r2", "claude-code", "2026-11-02T00:00:00.000Z"));
  database.save("agent_work_record", record("r3", "nas-muse", "2026-11-03T00:00:00.000Z"));
  // 本人が消した記録も、その AI が来た事実として数える。
  database.remove("agent_work_record", "r2");
  const summary = database.summarizeAgentWorkWriters();
  assert.deepEqual(
    summary
      .map(({ writtenBy, count }) => ({ writtenBy, count }))
      .sort((a, b) => a.writtenBy.localeCompare(b.writtenBy)),
    [
      { writtenBy: "claude-code", count: 2 },
      { writtenBy: "nas-muse", count: 1 },
    ],
  );
  assert.ok(summary.every((row) => row.lastAt));
});

test("行: 自分のフォルダがまだ無くても「この端末」を出し、古い世代の本体には印を付けない", () => {
  const rows = buildConnectionRows(
    baseInput({ peers: baseInput().peers.filter((peer) => !peer.self) }),
  );
  assert.equal(rows[0].name, "この端末");
  assert.equal(rows[0].backlog, 2);
  // superseded（古い写しに戻された指定）の authority は、本体の端末を空で返す。
  const superseded = buildConnectionRows(
    baseInput({
      sync: {
        ...baseInput().sync,
        authority: { primary: false, reason: "superseded", primaryDeviceId: "" },
      },
    }),
  );
  assert.equal(
    superseded.some((row) => row.primary),
    false,
  );
});

test("端末の一覧: status.json が一度読めなくても、最後に読めた時刻で出す", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-connections-known-"));
  const shared = path.join(root, "shared");
  const desktop = new WorkspaceDatabase(path.join(root, "desktop", "research-desk.sqlite"));
  const nas = new WorkspaceDatabase(path.join(root, "nas", "research-desk.sqlite"));
  t.after(() => {
    for (const database of [desktop, nas]) if (database.db.open) database.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const desktopSync = new SharedFolderSyncService(desktop, () => {}, "", "");
  const nasSync = new SharedFolderSyncService(nas, () => {}, "", "", { runtime: "headless" });
  await desktopSync.configure(shared);
  await nasSync.configure(shared);
  const before = (await desktopSync.peerDevices()).find((peer) => peer.deviceId === nas.deviceId);
  assert.ok(before.at);
  // 置き直しの最中を再現する（status.json が一瞬無い）。
  fs.rmSync(path.join(shared, "devices", nas.deviceId, "status.json"));
  const during = (await desktopSync.peerDevices()).find((peer) => peer.deviceId === nas.deviceId);
  assert.equal(during.at, before.at);
});
