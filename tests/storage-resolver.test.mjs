import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  STORAGE_SOURCE_LABELS,
  THEME_FOLDER_MANIFEST,
  buildThemeFolderManifest,
  resolveStorageLocation,
  safeFolderSegment,
  themeFolderManifestMatches,
} from "../src/shared/storageResolver.mjs";

test("保存先は決まった優先順位で解決し、根拠も返す（#306）", () => {
  // 1. 既存canonical pathが最優先。すでに正本の場所が決まったファイルは動かさない。
  assert.deepEqual(
    resolveStorageLocation({
      canonicalPath: "D:/onedrive/Tasken/Themes/A/Notes/note.md",
      explicitExportRoot: "D:/tmp",
      themeStorageRoot: "D:/theme",
      syncRoot: "D:/sync",
    }),
    {
      status: "ok",
      root: "D:/onedrive/Tasken/Themes/A/Notes/note.md",
      segments: [],
      source: "canonical",
    },
  );

  // 2. 明示的なExport先。PDF等は提出先が用途ごとに違うので都度選ばせる。
  assert.deepEqual(
    resolveStorageLocation({
      explicitExportRoot: "D:/tmp",
      themeStorageRoot: "D:/theme",
      syncRoot: "D:/sync",
    }),
    { status: "ok", root: "D:/tmp", segments: [], source: "explicit_export" },
  );

  // 3. Theme の storage_root は新しい書き込みに使わない（#810）。渡されても Tasken ルートの下。
  assert.deepEqual(
    resolveStorageLocation({
      purpose: "notes",
      themeId: "t1",
      themeCode: "MAT-A",
      themeStorageRoot: "D:/theme",
      syncRoot: "D:/sync",
    }),
    {
      status: "ok",
      root: "D:/sync",
      segments: ["Themes", "MAT-A", "Notes"],
      source: "app_default",
    },
  );

  // 4. アプリ共通sync root。
  assert.deepEqual(
    resolveStorageLocation({
      purpose: "artifacts",
      themeId: "t1",
      themeCode: "MAT-A",
      syncRoot: "D:/sync",
    }),
    {
      status: "ok",
      root: "D:/sync",
      segments: ["Themes", "MAT-A", "Artifacts"],
      source: "app_default",
    },
  );

  // 5. 未設定は保存を保留する。内部データは失わせない。
  assert.deepEqual(resolveStorageLocation({ syncRoot: "" }), { status: "needs_root" });
});

test("Themeなしと既定Themeは案件フォルダを増やさずInboxへまとめる（#282 / #306）", () => {
  assert.deepEqual(
    resolveStorageLocation({ purpose: "artifacts", themeId: null, syncRoot: "D:/sync" }),
    // #845 から Inbox の Artifact も決まりどおり Inbox/Artifacts/（前の版は Inbox/ の直下）。
    { status: "ok", root: "D:/sync", segments: ["Inbox", "Artifacts"], source: "app_default" },
  );
  assert.deepEqual(
    resolveStorageLocation({ purpose: "notes", themeId: null, syncRoot: "D:/sync" }),
    { status: "ok", root: "D:/sync", segments: ["Inbox", "Notes"], source: "app_default" },
  );
  // 既定Theme「個人業務」もThemesフォルダを作らない。
  assert.deepEqual(
    resolveStorageLocation({
      purpose: "notes",
      themeId: "theme-personal-default",
      isPersonalDefaultTheme: true,
      syncRoot: "D:/sync",
    }),
    { status: "ok", root: "D:/sync", segments: ["Inbox", "Notes"], source: "app_default" },
  );
});

test("用途別の保存先設定を増やさず標準サブフォルダで振り分ける（#306）", () => {
  const base = { themeId: "t1", themeCode: "A", syncRoot: "D:/sync" };
  const segmentsFor = (purpose) => resolveStorageLocation({ ...base, purpose }).segments.at(-1);
  assert.equal(segmentsFor("notes"), "Notes");
  assert.equal(segmentsFor("artifacts"), "Artifacts");
  assert.equal(segmentsFor("exports"), "Exports");
  assert.equal(segmentsFor("activity"), "Activity");
  // 未知の用途でも保存先を失わない。
  assert.equal(segmentsFor("unknown"), "Artifacts");
});

test("Theme名を変えてもフォルダとの対応を見失わない（#306）", () => {
  const manifest = buildThemeFolderManifest({ themeId: "theme_xxx", displayName: "Client A" });
  assert.deepEqual(manifest, {
    schema: "tasken-theme-folder/v1",
    themeId: "theme_xxx",
    displayName: "Client A",
  });
  // 対応の判定は表示名ではなくID。
  assert.equal(themeFolderManifestMatches(manifest, "theme_xxx"), true);
  assert.equal(themeFolderManifestMatches(manifest, "other"), false);
  assert.equal(
    themeFolderManifestMatches({ schema: "other/v1", themeId: "theme_xxx" }, "theme_xxx"),
    false,
  );
  assert.equal(themeFolderManifestMatches(null, "theme_xxx"), false);

  const serviceSource = readFileSync("src/main/services/workspaceService.ts", "utf8");
  assert.match(serviceSource, /private writeThemeFolderManifest\(/);
  // 既にあれば書き換えない（idempotent）。書けなくても保存自体は止めない。
  assert.match(serviceSource, /if \(fs\.existsSync\(manifestPath\)\) return;/);
  assert.match(
    serviceSource,
    /markerは対応を辿るための補助情報。書けなくても保存自体は成立させる。/,
  );
  assert.equal(THEME_FOLDER_MANIFEST, ".tasken-theme.json");
});

test("フォルダ名に使えない文字を落とし、空にならない（#306）", () => {
  assert.equal(safeFolderSegment("Client/A:B*?"), "Client_A_B__");
  assert.equal(safeFolderSegment("   "), "theme");
  assert.equal(safeFolderSegment("", "inbox"), "inbox");
});

test("解決の根拠を画面へ出すラベルがある（#306）", () => {
  for (const source of ["canonical", "explicit_export", "app_default"]) {
    assert.equal(typeof STORAGE_SOURCE_LABELS[source], "string");
  }
  // Theme 専用ルートは #810 で新しい書き込みの根拠から外した。
  assert.equal(STORAGE_SOURCE_LABELS.theme_override, undefined);
});

test("保存先解決の実装を一箇所に集約する（#306）", () => {
  const artifactStorage = readFileSync("src/main/services/artifactStorage.mjs", "utf8");
  // 既存の呼び出し口は薄い層に留め、pathの組み立てを重複させない。
  assert.match(
    artifactStorage,
    /import \{ resolveStorageLocation \} from "\.\.\/\.\.\/shared\/storageResolver\.mjs";/,
  );
  assert.match(artifactStorage, /解決の正本は shared\/storageResolver\.mjs/);

  const settingsSource = readFileSync(
    "src/renderer/src/features/workspace/pages/SettingsPage.tsx",
    "utf8",
  );
  // 用途別の保存先入力を並べず、Tasken ルート一つに集約していることを文言でも示す（#809 で呼び名を変えた）。
  assert.match(settingsSource, /<h2>保存先<\/h2>/);
  assert.match(settingsSource, /<strong>Tasken ルート<\/strong>/);
  assert.match(settingsSource, /<h3>ルートの外<\/h3>/);
});
