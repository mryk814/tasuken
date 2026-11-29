import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { SharedFolderSyncService } from "../src/main/services/sharedFolderSync.mjs";
import { writePrimaryDesignation } from "../src/main/services/primaryDesignation.mjs";
import { SYNC_RUNTIMES, syncRuntimeProfile } from "../src/main/services/syncRuntime.mjs";

// 役割の 2 軸（#754 設計の確定 2・#839）の守り。
// 実行形態（Desktop / Headless）と同期権限（本体 / それ以外）は独立で、同期の業務の分岐は
// 権限の軸だけで決める。実行形態の違いは syncRuntime.mjs の性質の表だけに置く。

/** コメントを除いたソース。説明の中の「replica」などは数えない。 */
function codeWithoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

// 同期の業務の決まりを持つファイル。実行形態の名前で分岐してはいけない。
const SYNC_ENGINE_FILES = [
  "src/main/services/sharedFolderSync.mjs",
  "src/main/services/primaryDesignation.mjs",
];
// 外へ出す読み取りの契約の値（MCP の source.node）。分岐ではない。
const ALLOWED_RUNTIME_LITERALS = new Set(['sourceStatus(node = "replica") {']);

test("同期エンジンは実行形態の名前で分岐しない（足すと落ちる。違いは syncRuntime.mjs の性質に置く）", () => {
  const offenders = [];
  for (const file of SYNC_ENGINE_FILES) {
    const lines = codeWithoutComments(fs.readFileSync(file, "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (!/["'`](desktop|headless|replica)["'`]/.test(line)) return;
      if (ALLOWED_RUNTIME_LITERALS.has(line.trim())) return;
      offenders.push(`${file}:${index + 1}: ${line.trim()}`);
    });
    // 実行形態を名前で取り出して比べる書き方（this.runtime.runtime === ...）も分岐になる。
    assert.doesNotMatch(
      codeWithoutComments(fs.readFileSync(file, "utf8")),
      /\.runtime\.runtime\s*[!=]==/,
      file,
    );
  }
  assert.deepEqual(offenders, [], "実行形態で分岐している。性質を syncRuntime.mjs に足して読む");
});

test("Core の業務の層は実行形態（NAS・Headless・replica）を見ない", () => {
  const offenders = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(entryPath);
      else if (/\.(ts|mjs)$/.test(entry.name)) {
        const code = codeWithoutComments(fs.readFileSync(entryPath, "utf8"));
        if (/["'`](headless|replica)["'`]|syncRuntime/.test(code)) offenders.push(entryPath);
      }
    }
  };
  walk("src/main/core");
  assert.deepEqual(offenders, []);
});

test("性質の表は全部の実行形態に同じ項目を持ち、知らない実行形態は例外にする", () => {
  const keys = SYNC_RUNTIMES.map((runtime) => Object.keys(syncRuntimeProfile(runtime)).sort());
  for (const value of keys) assert.deepEqual(value, keys[0]);
  assert.equal(syncRuntimeProfile().runtime, "desktop");
  assert.throws(() => syncRuntimeProfile("replica"), /知らない実行形態/);
});

function createWorld(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-sync-axes-"));
  const devices = [];
  t.after(() => {
    for (const device of devices) if (device.database.db.open) device.database.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const shared = path.join(root, "shared");
  const open = (name, runtime) => {
    const database = new WorkspaceDatabase(path.join(root, name, "research-desk.sqlite"));
    const service = new SharedFolderSyncService(database, () => {}, "", "", { runtime });
    const device = { database, service };
    devices.push(device);
    return device;
  };
  return { root, shared, open };
}

// 本体の権限の処理は、Desktop でも Headless でも同じ試験を通る（実行形態で結果が変わらない）。
// #841・#842 の採番と競合の確定は、この組み合わせの表に試験を足す。
for (const primaryRuntime of SYNC_RUNTIMES) {
  for (const otherRuntime of SYNC_RUNTIMES) {
    test(`権限: 本体 ${primaryRuntime} ×それ以外 ${otherRuntime} を特例なしに表せ、引っ越しで入れ替わる`, async (t) => {
      const world = createWorld(t);
      const primary = world.open("primary", primaryRuntime);
      const other = world.open("other", otherRuntime);
      await primary.service.configure(world.shared);
      await other.service.configure(world.shared);
      assert.equal(primary.service.authority().primary, true);
      assert.equal(primary.service.authority().reason, "designated");
      assert.equal(other.service.authority().primary, false);
      assert.equal(other.service.authority().reason, "other");

      await writePrimaryDesignation(world.shared, {
        workspaceId: primary.database.workspaceId,
        primaryDeviceId: other.database.deviceId,
        epoch: 2,
        // 前の世代の確定は引き継がない（この試験は連番を見ない・振り直しでよい）。
        handoverSeq: 0,
      });
      await primary.service.syncNow();
      await other.service.syncNow();
      assert.equal(primary.service.authority().primary, false);
      assert.equal(other.service.authority().primary, true);

      // 実行形態は status.json の role に出る（権限は出さない。正本は tasken-primary.json）。
      const status = JSON.parse(
        fs.readFileSync(
          path.join(world.shared, "devices", other.database.deviceId, "status.json"),
          "utf8",
        ),
      );
      assert.equal(status.role, otherRuntime);
      assert.equal(Object.hasOwn(status, "primary"), false);
    });
  }
}
