import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { build } from "esbuild";

import {
  WorkspaceDatabase,
  inspectWorkspaceBackup,
} from "../src/main/repositories/workspaceRepository.mjs";
import { cleanupRetiredOutputs } from "../src/main/services/retiredOutputCleanup.mjs";
import { SharedFolderSyncService } from "../src/main/services/sharedFolderSync.mjs";
import { TaskenViewService } from "../src/main/services/taskenView.mjs";

// #846（#803 決定 1）: 控えは Tasken ルートの Backups/{deviceId}/ に置き、クラウドの同期は
// オフサイトの写しとして受け入れる。その代わり、Tasken の同期の処理（差分の搬送・添付・中継・
// 同期フォルダの引っ越し・View の生成・前の版の出力の片付け）は Backups/ を読まず、書かず、消さない。
// 最悪の形として、旧同期フォルダがルートそのもの（Backups/ が同期フォルダの中に入る）を再現する。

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

const IMAGE_NAME = "123e4567-e89b-42d3-a456-426614174000.png";

function device(base, name, root) {
  const home = path.join(base, name);
  const repository = new WorkspaceDatabase(path.join(home, "research-desk.sqlite"));
  repository.setPreference("artifactDirectory", root);
  const markdownImages = path.join(home, "attachments", "markdown-images");
  const sync = new SharedFolderSyncService(
    repository,
    () => {},
    markdownImages,
    path.join(home, "attachments", "capture-images"),
  );
  const backup = new AutomaticSnapshotBackupService({
    database: {
      entityCount: () => repository.entityCount(),
      userEntityCount: () => repository.userEntityCount(),
      workspaceId: () => repository.workspaceId,
      backupTo: (filePath, shouldAbort) => repository.backupTo(filePath, shouldAbort),
      inspectBackup: (filePath) => inspectWorkspaceBackup(filePath),
    },
    defaultDirectory: path.join(home, "userData", "Backups"),
    taskenRoot: () => ({
      root: String(repository.getPreference("artifactDirectory") || ""),
      deviceId: repository.deviceId,
    }),
    attachmentDirectory: path.join(home, "attachments"),
    directory: "",
    enabled: true,
    generations: 1,
  });
  return { repository, sync, backup, markdownImages };
}

/** Backups/ の下の全ファイルの中身と更新時刻。読まれていないこと・変わっていないことを比べる。 */
function snapshot(directory) {
  const result = {};
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        result[`${entryRelative}/`] = "dir";
        walk(entryPath, entryRelative);
      } else {
        const stat = fs.statSync(entryPath);
        result[entryRelative] =
          `${createHash("sha256").update(fs.readFileSync(entryPath)).digest("hex")}:${stat.mtimeMs}`;
      }
    }
  };
  walk(directory, "");
  return result;
}

test("同期の処理は、ルートの中の Backups/ を読まず書かず消さない。控えの世代は端末ごとに独立（#846）", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-backups-outside-sync-"));
  const root = path.join(base, "OneDrive", "Tasken");
  fs.mkdirSync(root, { recursive: true });
  const first = device(base, "first", root);
  const second = device(base, "second", root);
  t.after(() => {
    for (const entry of [first, second]) if (entry.repository.db.open) entry.repository.db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  // 同期の対象になる記録と画像。
  fs.mkdirSync(first.markdownImages, { recursive: true });
  fs.writeFileSync(path.join(first.markdownImages, IMAGE_NAME), "tasken-image");
  first.repository.save("note", {
    id: "note-with-image",
    title: "画像のメモ",
    body_markdown: `![diagram](tasken-attachment://local/${IMAGE_NAME}/diagram)`,
  });
  // 一台目の控え（添付の写しも端末のフォルダの中に入る）。
  const firstBackup = await first.backup.run("manual");
  assert.equal(firstBackup.lastError, "");
  const backupsRoot = path.join(root, "Backups");
  const firstFolder = path.join(backupsRoot, first.repository.deviceId);
  assert.equal(path.dirname(firstBackup.latestFilePath), firstFolder);
  assert.ok(fs.existsSync(path.join(firstFolder, "attachments", "markdown-images", IMAGE_NAME)));
  // 同期の差分や status.json と同じ名前の物を Backups/ に置いても、同期は拾わない。
  const decoy = path.join(backupsRoot, "devices", "decoy-device");
  fs.mkdirSync(decoy, { recursive: true });
  fs.writeFileSync(path.join(decoy, "status.json"), "{}");
  fs.writeFileSync(path.join(backupsRoot, "tasken-sync.json"), "{}");
  const firstOnly = snapshot(backupsRoot);

  // 旧同期フォルダがルートそのもの: Backups/ は同期フォルダの中にある。
  // 二台目は空のまま参加し、参加した後に記録を作って控える。
  await first.sync.configure(root);
  await second.sync.configure(root);
  assert.deepEqual(snapshot(backupsRoot), firstOnly, "参加と最初の同期で Backups/ は変わらない");
  second.repository.save("note", { id: "note-b", title: "二台目", body_markdown: "本文" });
  const secondBackup = await second.backup.run("manual");
  assert.equal(secondBackup.lastError, "");
  assert.equal(
    path.dirname(secondBackup.latestFilePath),
    path.join(backupsRoot, second.repository.deviceId),
  );
  const before = snapshot(backupsRoot);

  await second.sync.syncNow();
  await first.sync.syncNow();
  assert.equal(second.repository.get("note", "note-with-image").title, "画像のメモ");
  assert.equal(first.repository.get("note", "note-b").title, "二台目");
  assert.equal(
    fs.readFileSync(path.join(second.markdownImages, IMAGE_NAME), "utf8"),
    "tasken-image",
  );

  // 同期フォルダをルートの Sync/ へ引っ越す（devices/ だけを写す）。相手も道しるべに従う。
  await first.sync.relocateSyncFolder();
  await second.sync.syncNow();
  assert.equal(second.repository.getPreference("sharedSyncDirectory"), path.join(root, "Sync"));
  assert.equal(fs.existsSync(path.join(root, "Sync", "Backups")), false);

  // View の生成と、前の版の出力の片付けもルートの下を見るが、Backups/ には触れない。
  first.repository.setPreference("taskenViewWriter", true);
  const view = new TaskenViewService({ repository: first.repository, env: {} });
  const generated = await view.generateNow("test");
  assert.equal(generated.status, "written", JSON.stringify(view.lastRun));
  assert.equal(
    generated.written.some((file) => String(file).includes("Backups")),
    false,
  );
  const trashed = [];
  await cleanupRetiredOutputs({
    workspaceId: first.repository.workspaceId,
    artifactDirectory: root,
    themes: [],
    dailyContextRoots: [root, backupsRoot],
    trash: async (filePath) => {
      trashed.push(filePath);
    },
  });
  assert.deepEqual(trashed, []);

  assert.deepEqual(snapshot(backupsRoot), before, "同期の処理の後も Backups/ はそのまま");

  // 世代の入れ替えは端末ごと。1 世代の設定で何度作っても、相手の端末の控えは消えない。
  await first.backup.run("manual");
  const rotated = await first.backup.run("manual");
  assert.equal(rotated.backupCount, 1);
  assert.ok(fs.existsSync(secondBackup.latestFilePath), "相手の端末の最新の控えは残る");
  assert.equal(second.backup.status().backupCount, 1);
});
