import assert from "node:assert/strict";
import test from "node:test";

import {
  backupSegments,
  deriveTaskenRootLayout,
  joinUnderRoot,
  resolveSyncDirectory,
  rootRelativePathOf,
  themeContentSegments,
} from "../src/shared/taskenRootLayout.mjs";
import { resolveRootRelativePath, rootRelativePathRef } from "../src/shared/rootRelativePath.mjs";
import { resolveStorageLocation } from "../src/shared/storageResolver.mjs";

const WINDOWS_ROOT = "C:\\Users\\me\\OneDrive\\Tasken";
const NAS_ROOT = "/volume1/tasken";

test("ルート 1 つから配下がすべて決まり、Windows と NAS で同じ相対の場所になる（#844）", () => {
  const windows = deriveTaskenRootLayout({ root: WINDOWS_ROOT, deviceId: "dev-a" });
  const nas = deriveTaskenRootLayout({ root: `${NAS_ROOT}/`, deviceId: "dev-a" });
  assert.equal(windows.status, "ok");
  assert.equal(nas.status, "ok");
  assert.deepEqual(windows.relative, {
    sync: "Sync",
    themes: "Themes",
    view: "View",
    activity: "Activity",
    inboxArtifacts: "Inbox/Artifacts",
    inboxNotes: "Inbox/Notes",
    inboxExports: "Inbox/Exports",
    backups: "Backups/dev-a",
  });
  assert.deepEqual(nas.relative, windows.relative, "端末のルートが違っても相対の決まりは同じ");
  assert.equal(windows.paths.sync, `${WINDOWS_ROOT}\\Sync`);
  assert.equal(windows.paths.backups, `${WINDOWS_ROOT}\\Backups\\dev-a`);
  assert.equal(nas.paths.view, "/volume1/tasken/View");
  assert.equal(nas.paths.inboxNotes, "/volume1/tasken/Inbox/Notes");
});

test("ルートが無ければ needs_root、端末 ID が無ければ控えの場所だけ決めない", () => {
  assert.deepEqual(deriveTaskenRootLayout({ root: "  " }), { status: "needs_root" });
  const layout = deriveTaskenRootLayout({ root: NAS_ROOT });
  assert.equal(layout.status, "ok");
  assert.equal(layout.paths.backups, "");
  assert.equal(backupSegments(""), null);
  // 端末 ID も 1 段のフォルダ名として安全な形にする。
  assert.deepEqual(backupSegments("a/b:c"), ["Backups", "a_b_c"]);
});

test("Theme の置き場は Theme code を安全な 1 段にして、storageResolver と同じ場所を指す", () => {
  assert.deepEqual(themeContentSegments("Client/A:B", "notes"), ["Themes", "Client_A_B", "Notes"]);
  assert.deepEqual(themeContentSegments("..", "exports"), ["Themes", "theme", "Exports"]);
  const location = resolveStorageLocation({
    purpose: "notes",
    themeId: "theme-1",
    themeCode: "Client/A:B",
    syncRoot: WINDOWS_ROOT,
  });
  assert.deepEqual(location.segments, themeContentSegments("Client/A:B", "notes"));
});

test("ルートの頭だけ・/ 区切りの Windows のパスでも、区切りを重ねず混ぜない", () => {
  assert.equal(joinUnderRoot("/", "Activity"), "/Activity");
  assert.equal(joinUnderRoot("C:\\", "Sync"), "C:\\Sync");
  assert.equal(joinUnderRoot("C:/Tasken/", "Sync"), "C:/Tasken/Sync");
  assert.equal(joinUnderRoot("\\\\nas\\share\\Tasken", "View"), "\\\\nas\\share\\Tasken\\View");
  assert.equal(joinUnderRoot("C:\\Tasken\\"), "C:\\Tasken");
  assert.equal(joinUnderRoot(""), "");
});

test("Windows で決まりどおり置いたファイルを、NAS のルートで引き直せる", () => {
  const segments = themeContentSegments("ABC", "artifacts");
  const windowsFile = joinUnderRoot(WINDOWS_ROOT, ...segments, "report.html");
  const ref = rootRelativePathRef(windowsFile, WINDOWS_ROOT);
  assert.deepEqual(ref, {
    storage_root_id: "sync",
    relative_path: `${rootRelativePathOf(segments)}/report.html`,
  });
  assert.equal(
    resolveRootRelativePath(ref, { sync: NAS_ROOT }),
    "/volume1/tasken/Themes/ABC/Artifacts/report.html",
  );
});

test("同期の場所: 設定済みの同期フォルダを先に読み、ルートの Sync/ と違えば旧同期フォルダ", () => {
  // 既存の端末: ルートの外の同期フォルダは、移すまでそのまま使う。
  assert.deepEqual(
    resolveSyncDirectory({ root: WINDOWS_ROOT, configuredDirectory: "D:\\OneDrive\\TaskenSync" }),
    { status: "ok", path: "D:\\OneDrive\\TaskenSync", source: "legacy" },
  );
  // ルートの中でも Sync/ でなければ旧同期フォルダ。
  assert.equal(
    resolveSyncDirectory({ root: WINDOWS_ROOT, configuredDirectory: `${WINDOWS_ROOT}\\old-sync` })
      .source,
    "legacy",
  );
  // 移した後（大文字小文字・区切りの違いは同じ場所として扱う）。
  assert.deepEqual(
    resolveSyncDirectory({
      root: WINDOWS_ROOT,
      configuredDirectory: "c:/users/me/onedrive/tasken/sync/",
    }),
    { status: "ok", path: "c:/users/me/onedrive/tasken/sync/", source: "root" },
  );
  // ルートが無い端末の同期フォルダも、そのまま使い続ける。
  assert.equal(
    resolveSyncDirectory({ root: "", configuredDirectory: "/srv/sync" }).source,
    "legacy",
  );
  // 新しい端末: ルートだけなら Sync/ を導く。
  assert.deepEqual(resolveSyncDirectory({ root: NAS_ROOT }), {
    status: "ok",
    path: "/volume1/tasken/Sync",
    source: "root_default",
  });
  assert.deepEqual(resolveSyncDirectory({}), { status: "needs_root" });
});
