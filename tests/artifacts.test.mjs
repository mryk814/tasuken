import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  artifactFileTypeOf,
  artifactMimeTypeOf,
  artifactMonthSegments,
  resolveManagedArtifactDirectoryParts,
  resolveThemeContentDirectoryParts,
  resolveUniqueArtifactFileName,
  safeArtifactFileName,
  safeThemeFolderSegment,
  splitArtifactFileName,
} from "../src/main/services/artifactStorage.mjs";
import {
  artifactCanPromoteToManaged,
  artifactCanShowInFolder,
  artifactOpenTarget,
  displayNameFromTarget,
  extractHttpUrls,
  extractUrlsFromDataTransfer,
  inferArtifactLinkType,
  resolveArtifactStorageMode,
} from "../src/shared/artifactLinks.mjs";
import {
  artifactSourceEntityTypes,
  normalizeEntity,
  validateEntity,
  workspaceEntityTypes,
} from "../src/main/repositories/domain.mjs";
import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";

const routesSource = readFileSync("src/renderer/src/pages/routes.ts", "utf8");
const workspacePageRouterSource = readFileSync(
  "src/renderer/src/features/workspace/components/WorkspacePageRouter.tsx",
  "utf8",
);
const artifactsComponentSource = readFileSync(
  "src/renderer/src/features/workspace/components/artifacts.tsx",
  "utf8",
);
const artifactEntitiesSource = readFileSync(
  "src/renderer/src/features/workspace/lib/artifactEntities.ts",
  "utf8",
);
const noteExportArtifactsSource = readFileSync(
  "src/renderer/src/features/workspace/lib/noteExportArtifacts.ts",
  "utf8",
);
const chatRefArtifactDialogSource = readFileSync(
  "src/renderer/src/features/workspace/components/ChatRefArtifactLinkDialog.tsx",
  "utf8",
);
const notesPageSource = readFileSync(
  "src/renderer/src/features/workspace/pages/NotesPage.tsx",
  "utf8",
);
const artifactsPageSource = readFileSync(
  "src/renderer/src/features/workspace/pages/ArtifactsPage.tsx",
  "utf8",
);
const themePageSource = readFileSync(
  "src/renderer/src/features/workspace/pages/ThemePage.tsx",
  "utf8",
);
const drawerSource = readFileSync(
  "src/renderer/src/features/workspace/components/drawer.tsx",
  "utf8",
);
const contractsSource = readFileSync("src/shared/ipc/contracts.ts", "utf8");

function artifact(overrides = {}) {
  return {
    id: "artifact-1",
    title: "実験結果",
    filename: "result.xlsx",
    file_type: "xlsx",
    mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    file_size: 1024,
    stored_path: "C:/artifacts/2026/07/result.xlsx",
    original_path: "C:/downloads/result.xlsx",
    source_type: "task",
    source_id: "task-1",
    ...overrides,
  };
}

test("artifactはworkspaceエンティティとして登録されている", () => {
  assert.equal(workspaceEntityTypes.includes("artifact"), true);
  assert.deepEqual(artifactSourceEntityTypes, {
    chat_ref: "resource",
    task: "task",
    note: "note",
    report: "note",
    theme: "theme",
    capture_entry: "capture_entry",
    ai_proposal: "ai_proposal",
    feed_post: "feed_post",
  });
});

test("artifactのvalidateEntityが必須項目とenumを検証する", () => {
  const valid = artifact();
  assert.equal(validateEntity("artifact", valid), valid);
  assert.throws(
    () => validateEntity("artifact", artifact({ source_type: "unknown" })),
    /source_type/,
  );
  assert.throws(() => validateEntity("artifact", artifact({ filename: "" })), /filename/);
  assert.throws(
    () => validateEntity("artifact", artifact({ generated_by: "copliot" })),
    /generated_by/,
  );
  assert.throws(() => validateEntity("artifact", artifact({ file_size: -1 })), /file_size/);
  validateEntity("artifact", artifact({ generated_by: "claude" }));
  validateEntity("artifact", artifact({ generated_by: null }));
  validateEntity("artifact", artifact({ origin_note_id: "note-1", export_format: "markdown" }));
  assert.throws(
    () => validateEntity("artifact", artifact({ origin_note_id: 1 })),
    /origin_note_id/,
  );
  assert.throws(
    () => validateEntity("artifact", artifact({ export_format: "docx" })),
    /export_format/,
  );
});

test("managed / linked の validation と normalize", () => {
  assert.throws(
    () => validateEntity("artifact", artifact({ storage_mode: "managed", stored_path: "" })),
    /stored_path/,
  );
  assert.throws(
    () =>
      validateEntity(
        "artifact",
        artifact({
          storage_mode: "linked",
          stored_path: "",
          target: "https://example.com/a.pdf",
          link_type: "weird",
        }),
      ),
    /link_type/,
  );
  assert.throws(
    () =>
      validateEntity(
        "artifact",
        artifact({
          storage_mode: "linked",
          stored_path: "",
          target: "",
          link_type: "url",
        }),
      ),
    /target/,
  );

  const linked = validateEntity(
    "artifact",
    artifact({
      storage_mode: "linked",
      stored_path: "",
      target: "https://example.com/a.pdf",
      link_type: "url",
      link_status: "unknown",
    }),
  );
  assert.equal(linked.storage_mode, "linked");

  const normalized = normalizeEntity("artifact", artifact({ stored_path: "C:/a.xlsx" }));
  assert.equal(normalized.storage_mode, "managed");

  const normalizedLinked = normalizeEntity(
    "artifact",
    artifact({
      storage_mode: "linked",
      stored_path: "",
      target: "C:/docs/report.xlsx",
    }),
  );
  assert.equal(normalizedLinked.link_type, "local_path");
});

test("artifactLinks の open target / link type / promote 可否", () => {
  assert.equal(resolveArtifactStorageMode(undefined), "managed");
  assert.equal(resolveArtifactStorageMode("linked"), "linked");
  assert.equal(inferArtifactLinkType("https://contoso.sharepoint.com/sites/x"), "sharepoint");
  assert.equal(inferArtifactLinkType("https://teams.microsoft.com/l/message/x"), "teams");
  assert.equal(inferArtifactLinkType("https://1drv.ms/x/s!abc"), "onedrive");
  assert.equal(inferArtifactLinkType("https://example.com/a.pdf"), "url");
  assert.equal(inferArtifactLinkType("\\\\server\\share\\a.xlsx"), "shared_path");
  assert.equal(inferArtifactLinkType("C:\\Users\\a\\b.xlsx"), "local_path");
  assert.equal(displayNameFromTarget("https://example.com/docs/report.pdf"), "report.pdf");

  const managed = artifact({ storage_mode: "managed" });
  assert.equal(artifactOpenTarget(managed), managed.stored_path);
  assert.equal(artifactCanShowInFolder(managed), true);
  assert.equal(artifactCanPromoteToManaged(managed), false);

  const linkedUrl = artifact({
    storage_mode: "linked",
    stored_path: "",
    target: "https://example.com/a.pdf",
    link_type: "url",
  });
  assert.equal(artifactOpenTarget(linkedUrl), "https://example.com/a.pdf");
  assert.equal(artifactCanShowInFolder(linkedUrl), false);
  assert.equal(artifactCanPromoteToManaged(linkedUrl), false);

  const linkedPath = artifact({
    storage_mode: "linked",
    stored_path: "",
    target: "C:/docs/a.xlsx",
    link_type: "local_path",
  });
  assert.equal(artifactCanShowInFolder(linkedPath), true);
  assert.equal(artifactCanPromoteToManaged(linkedPath), true);
});

test("ファイル名の分割と種別・MIME判定", () => {
  assert.deepEqual(splitArtifactFileName("report.final.xlsx"), {
    base: "report.final",
    extension: ".xlsx",
  });
  assert.deepEqual(splitArtifactFileName("README"), { base: "README", extension: "" });
  assert.equal(artifactFileTypeOf("data.CSV"), "csv");
  assert.equal(artifactFileTypeOf("no-extension"), "file");
  assert.equal(artifactMimeTypeOf("chart.png"), "image/png");
  assert.equal(
    artifactMimeTypeOf("slides.pptx"),
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  );
  assert.equal(artifactMimeTypeOf("unknown.xyz"), "application/octet-stream");
});

test("安全なファイル名へ変換する", () => {
  assert.equal(safeArtifactFileName('a/b\\c:d*e?"f<g>h|i.md'), "a-b-c-d-e-f-g-h-i.md");
  assert.equal(safeArtifactFileName("  spaced   name .pdf"), "spaced name.pdf");
  assert.equal(safeArtifactFileName(""), "artifact");
});

test("同名ファイルは上書きせず連番でリネームする", () => {
  const existing = new Set(["result.xlsx", "result (2).xlsx"]);
  const exists = (name) => existing.has(name);
  assert.equal(resolveUniqueArtifactFileName("other.xlsx", exists), "other.xlsx");
  assert.equal(resolveUniqueArtifactFileName("result.xlsx", exists), "result (3).xlsx");
  existing.add("result (3).xlsx");
  assert.equal(resolveUniqueArtifactFileName("result.xlsx", exists), "result (4).xlsx");
});

test("保存先サブフォルダはローカル日付のYYYY/MM", () => {
  // 互換のため関数は残す。#146 の新規 managed 保存では月次ではなく Theme/Inbox ルールを使う。
  assert.deepEqual(artifactMonthSegments(new Date(2026, 6, 9)), ["2026", "07"]);
  assert.deepEqual(artifactMonthSegments(new Date(2025, 11, 31)), ["2025", "12"]);
});

test("managed Artifact 保存先は Theme あり/なし/storage_root で分岐する", () => {
  assert.deepEqual(resolveManagedArtifactDirectoryParts({ artifactDirectory: "" }), {
    kind: "needs_directory",
  });
  assert.deepEqual(
    resolveManagedArtifactDirectoryParts({
      artifactDirectory: "C:/tasken",
      themeId: null,
    }),
    { kind: "ok", root: "C:/tasken", segments: ["Inbox", "Artifacts"], source: "app_default" },
  );
  assert.deepEqual(
    resolveManagedArtifactDirectoryParts({
      artifactDirectory: "C:/tasken",
      themeId: "theme-1",
      themeCode: "MAT-A",
    }),
    {
      kind: "ok",
      root: "C:/tasken",
      segments: ["Themes", "MAT-A", "Artifacts"],
      source: "app_default",
    },
  );
  // code がなければ id。名前変更で追従しない。
  assert.deepEqual(
    resolveManagedArtifactDirectoryParts({
      artifactDirectory: "C:/tasken",
      themeId: "theme-uuid",
      themeCode: "",
    }),
    {
      kind: "ok",
      root: "C:/tasken",
      segments: ["Themes", "theme-uuid", "Artifacts"],
      source: "app_default",
    },
  );
  // Theme の storage_root は新しい書き込みに使わない（#810）。ルートが無ければ保留する。
  assert.deepEqual(
    resolveManagedArtifactDirectoryParts({
      artifactDirectory: "",
      themeId: "theme-1",
      themeCode: "MAT-A",
      themeStorageRoot: "D:/themes/mat-a",
    }),
    { kind: "needs_directory" },
  );
  assert.equal(safeThemeFolderSegment('a/b:c*?"'), "a-b-c-");
});

test("Note Markdown / PDF 既定も Theme 配下の Notes・Exports に乗る", () => {
  assert.deepEqual(
    resolveThemeContentDirectoryParts({
      artifactDirectory: "C:/tasken",
      themeId: "theme-1",
      themeCode: "MAT-A",
      contentKind: "notes",
    }),
    {
      kind: "ok",
      root: "C:/tasken",
      segments: ["Themes", "MAT-A", "Notes"],
      source: "app_default",
    },
  );
  assert.deepEqual(
    resolveThemeContentDirectoryParts({
      artifactDirectory: "C:/tasken",
      themeId: "theme-1",
      themeCode: "MAT-A",
      contentKind: "exports",
    }),
    {
      kind: "ok",
      root: "C:/tasken",
      segments: ["Themes", "MAT-A", "Exports"],
      source: "app_default",
    },
  );
  assert.deepEqual(
    resolveThemeContentDirectoryParts({
      artifactDirectory: "C:/tasken",
      contentKind: "notes",
    }),
    { kind: "ok", root: "C:/tasken", segments: ["Inbox", "Notes"], source: "app_default" },
  );
  // Theme の storage_root があっても、新しい Note は Tasken ルートの Themes/{code}/Notes（#810）。
  assert.deepEqual(
    resolveThemeContentDirectoryParts({
      artifactDirectory: "C:/tasken",
      themeId: "theme-1",
      themeCode: "MAT-A",
      themeStorageRoot: "D:/themes/mat-a",
      contentKind: "notes",
    }),
    {
      kind: "ok",
      root: "C:/tasken",
      segments: ["Themes", "MAT-A", "Notes"],
      source: "app_default",
    },
  );

  const notesSource = readFileSync(
    "src/renderer/src/features/workspace/pages/NotesPage.tsx",
    "utf8",
  );
  const drawerSource = readFileSync(
    "src/renderer/src/features/workspace/components/drawer.tsx",
    "utf8",
  );
  // Markdown copy is built from the latest entity after the owner queue flush,
  // so Theme routing must not read the detached/stale selected snapshot.
  assert.match(notesSource, /const persisted = await workspaceApi\.get\("note", selected\.id\);/);
  assert.match(
    notesSource,
    /const exportNote: Combined = \{[\s\S]*?\.\.\.selected,[\s\S]*?\.\.\.\(persisted \|\| \{\}\),[\s\S]*?recordType: "note" as const,[\s\S]*?\};/,
  );
  assert.match(
    notesSource,
    /const exportThemeId = str\(exportNote\.project_id \|\| exportNote\.theme_id\);/,
  );
  assert.match(notesSource, /themeId: exportThemeId \|\| null/);
  assert.match(drawerSource, /const themeId = noteProjectId\(note\);/);
});

test("Artifact は親 Entity の Theme を引き継ぐ", () => {
  assert.match(artifactEntitiesSource, /export function resolveArtifactThemeId/);
  assert.match(artifactEntitiesSource, /return noteProjectId\(note\);/);
  assert.match(artifactsComponentSource, /effectiveThemeId/);
  assert.match(artifactsComponentSource, /parentThemeId/);
  assert.match(artifactEntitiesSource, /buildArtifactThemeSyncOperations/);
});

test("Theme 編集に storage_root があり import に themeId を渡す", () => {
  const drawerSource = readFileSync(
    "src/renderer/src/features/workspace/components/drawer.tsx",
    "utf8",
  );
  const drawerPickersSource = readFileSync(
    "src/renderer/src/features/workspace/components/drawerPickers.tsx",
    "utf8",
  );
  const workspaceAppSource = readFileSync(
    "src/renderer/src/features/workspace/WorkspaceApp.tsx",
    "utf8",
  );
  const settingsSource = readFileSync(
    "src/renderer/src/features/workspace/pages/SettingsPage.tsx",
    "utf8",
  );
  assert.match(drawerSource, /ThemeStorageRootField|storage_root/);
  assert.match(drawerPickersSource, /Artifact保存ルート/);
  assert.match(workspaceAppSource, /storage_root:\s*formText\(values,\s*"storage_root"\)/);
  assert.match(artifactsComponentSource, /themeId:\s*parentThemeId/);
  assert.match(artifactsComponentSource, /themeId:\s*artifact\.theme_id/);
  // #306で「同期ストレージ」表記へ集約。標準フォルダの説明は残す。
  assert.match(settingsSource, /Themes\/識別子\//);
  assert.match(settingsSource, /Notes\|Artifacts\|Exports\//);
  assert.match(settingsSource, /Inbox\//);
});

function fakeDeletePolicyRepository(artifacts) {
  const removed = [];
  const nullified = [];
  const repo = Object.create(WorkspaceDatabase.prototype);
  repo.list = (type) => (type === "artifact" ? artifacts : []);
  repo.markRemoved = (type, id, cascade) => removed.push({ type, id, cascade });
  repo.nullifyReferences = (_parentType, targets) =>
    nullified.push(...targets.map(([entityType, field]) => `${entityType}.${field}`));
  return { repo, removed, nullified };
}

test("親タスク削除でartifactがcascade論理削除される", () => {
  const { repo, removed } = fakeDeletePolicyRepository([
    artifact({ id: "a1", source_type: "task", source_id: "task-1" }),
    artifact({ id: "a2", source_type: "task", source_id: "task-2" }),
    artifact({ id: "a3", source_type: "note", source_id: "task-1" }),
  ]);
  repo.applyDeletePolicy("task", "task-1");
  assert.deepEqual(removed, [
    { type: "artifact", id: "a1", cascade: { parentType: "task", parentId: "task-1" } },
  ]);
});

test("メモ削除でnote/report由来のartifactがcascadeされる", () => {
  const { repo, removed } = fakeDeletePolicyRepository([
    artifact({ id: "a1", source_type: "note", source_id: "note-1" }),
    artifact({ id: "a2", source_type: "report", source_id: "note-1" }),
    artifact({ id: "a3", source_type: "task", source_id: "note-1" }),
  ]);
  repo.applyDeletePolicy("note", "note-1");
  assert.deepEqual(
    removed.map((entry) => entry.id),
    ["a1", "a2"],
  );
  assert.deepEqual(removed[0].cascade, { parentType: "note", parentId: "note-1" });
});

test("チャット由来の書き出しArtifactは元Note削除時に残して参照だけnullifyする", () => {
  const { repo, removed, nullified } = fakeDeletePolicyRepository([
    artifact({ id: "a1", source_type: "chat_ref", source_id: "res-1", origin_note_id: "note-1" }),
  ]);
  repo.applyDeletePolicy("note", "note-1");
  assert.deepEqual(removed, []);
  assert.equal(nullified.includes("artifact.origin_note_id"), true);
});

test("Chat参照（resource）削除でchat_ref由来のartifactがcascadeされる", () => {
  const { repo, removed } = fakeDeletePolicyRepository([
    artifact({ id: "a1", source_type: "chat_ref", source_id: "res-1" }),
    artifact({ id: "a2", source_type: "chat_ref", source_id: "res-2" }),
  ]);
  repo.applyDeletePolicy("resource", "res-1");
  assert.deepEqual(
    removed.map((entry) => entry.id),
    ["a1"],
  );
});

test("Inbox Capture削除で未整理ファイルArtifactがcascadeされる", () => {
  const { repo, removed } = fakeDeletePolicyRepository([
    artifact({ id: "a1", source_type: "capture_entry", source_id: "capture-1" }),
    artifact({ id: "a2", source_type: "capture_entry", source_id: "capture-2" }),
  ]);
  repo.applyDeletePolicy("capture_entry", "capture-1");
  assert.deepEqual(
    removed.map((entry) => entry.id),
    ["a1"],
  );
});

test("Theme削除でtheme由来のartifactがcascadeされる", () => {
  const cascaded = [];
  const nullified = [];
  const repo = Object.create(WorkspaceDatabase.prototype);
  repo.list = (type) =>
    type === "artifact"
      ? [artifact({ id: "a1", source_type: "theme", source_id: "theme-1", theme_id: "theme-1" })]
      : [];
  repo.markRemoved = (type, id, cascade) => cascaded.push({ type, id, cascade });
  repo.nullifyReferences = (_parentType, targets) =>
    nullified.push(...targets.map(([entityType, field]) => `${entityType}.${field}`));
  repo.applyDeletePolicy("theme", "theme-1");
  assert.deepEqual(
    cascaded.filter((entry) => entry.type === "artifact").map((entry) => entry.id),
    ["a1"],
  );
  assert.equal(nullified.includes("artifact.theme_id"), true);
});

test("Artifacts 一覧が知識整理ナビとルートに接続されている", () => {
  assert.equal(existsSync("src/renderer/src/features/workspace/pages/ArtifactsPage.tsx"), true);
  assert.match(routesSource, /id: "artifacts",\s*label: "添付"/);
  assert.match(routesSource, /id: "artifacts"[\s\S]*group: "knowledge"/);
  // 知識整理の群の親だった棚卸しの画面は外した（#755 束8）。群と並び順だけを持つ。
  assert.match(routesSource, /navigation: \{\s*group: "knowledge",\s*order: 6,?\s*\}/);
  assert.match(workspacePageRouterSource, /ArtifactsPage/);
  assert.match(workspacePageRouterSource, /case "artifacts":/);
});

test("Artifact の追加入口と元Entity往復がUIにある", () => {
  assert.match(artifactsComponentSource, /aria-label="Artifactを追加"/);
  assert.match(artifactsComponentSource, /aria-label="URLをリンク"/);
  assert.match(artifactsComponentSource, /chooseFiles/);
  assert.match(artifactsComponentSource, /openArtifactSource/);
  assert.match(artifactsComponentSource, /artifactOpenLabel/);
  assert.match(artifactsComponentSource, /function ArtifactCard/);
  assert.match(artifactsComponentSource, /フォルダを開く/);
  assert.match(artifactsComponentSource, /パスをコピー/);
  assert.match(artifactsComponentSource, /元の場所へ/);
  assert.match(artifactsComponentSource, /Tasken管理/);
  assert.match(artifactsPageSource, /ArtifactCard/);
  assert.match(artifactsPageSource, /showSource/);
  assert.match(artifactsPageSource, /ノート/);
  assert.match(artifactsPageSource, /会話録/);
  assert.match(artifactsPageSource, /添付/);
  assert.match(artifactsPageSource, /PageHeader route="artifacts"/);
  assert.match(themePageSource, /ArtifactSection/);
  assert.match(themePageSource, /sourceType="theme"/);
  assert.match(drawerSource, /sourceType="chat_ref"/);
  assert.match(drawerSource, /sourceType="task"/);
  assert.match(drawerSource, /sourceType=\{isReport \? "report" : "note"\}/);
  assert.match(contractsSource, /dialogChooseFiles/);
});

test("Note書き出しをChat Ref Artifactへ双方向に接続する", () => {
  assert.match(notesPageSource, /Chat Refへ紐づける/);
  assert.match(notesPageSource, /withNoteDocumentExport/);
  assert.match(artifactsComponentSource, /NoteからArtifactを追加/);
  assert.match(artifactsComponentSource, /originNoteId/);
  assert.match(artifactsComponentSource, /元Noteへ/);
  assert.match(
    drawerSource,
    /themeId=\{artifactSource\.themeId\}[\s\S]{0,240}openDrawer=\{\(next\) => close\(next\)\}/,
  );
  assert.match(chatRefArtifactDialogSource, /Artifactとして紐づける/);
  assert.match(noteExportArtifactsSource, /origin_note_id: exported\.noteId/);
  assert.match(noteExportArtifactsSource, /artifact\.origin_note_id === exported\.noteId/);
  assert.match(noteExportArtifactsSource, /rankChatRefsForNote/);
});

test("Artifactカードは前面操作を主操作1つ＋メニューに整理する", () => {
  // 前面: 名前・種別バッジ・保存方式・主操作。詳細はメニュー。
  assert.match(artifactsComponentSource, /artifact-card-title/);
  assert.match(artifactsComponentSource, /artifact-badge-type/);
  assert.match(artifactsComponentSource, /artifact-badge-storage/);
  assert.match(artifactsComponentSource, /artifact-card-open/);
  assert.match(artifactsComponentSource, /その他の操作/);
  assert.match(artifactsComponentSource, /IconDotsVertical/);
  // 種別ラベル分岐（画像/MDはプレビュー、表計算等は外部）
  assert.match(artifactsComponentSource, /return "プレビュー"/);
  assert.match(artifactsComponentSource, /return "外部で開く"/);
  // Drawer/Page は同一 ArtifactCard
  assert.match(artifactsComponentSource, /<ArtifactCard/);
  assert.match(artifactsPageSource, /<ArtifactCard/);
  // 密集した直置き操作ボタン列は廃止
  assert.doesNotMatch(artifactsComponentSource, /artifact-row-actions/);
  assert.doesNotMatch(artifactsPageSource, /artifact-row-actions/);
});

test("managed / linked 添付UIと操作が接続されている", () => {
  // モードタブは持たず、操作そのもので方式を分ける。
  assert.doesNotMatch(artifactsComponentSource, /コピーして管理/);
  assert.doesNotMatch(artifactsComponentSource, /場所だけリンク/);
  assert.doesNotMatch(artifactsComponentSource, /artifact-attach-mode/);
  assert.match(artifactsComponentSource, /aria-label="URLをリンク"/);
  assert.match(artifactsComponentSource, /aria-label="Artifactを追加"/);
  assert.match(artifactsComponentSource, /IconLink size=\{14\} \/>\s*URL/);
  assert.match(artifactsComponentSource, /IconPlus size=\{14\} \/>\s*Artifact/);
  assert.match(artifactsComponentSource, /参照のみ/);
  assert.match(artifactsComponentSource, /storage_mode: "managed"/);
  assert.match(artifactEntitiesSource, /storage_mode: "managed"/);
  assert.match(artifactEntitiesSource, /storage_mode: "linked"/);
  assert.match(artifactsComponentSource, /promoteArtifactToManaged/);
  assert.match(artifactsComponentSource, /checkArtifactLink/);
  assert.match(artifactsComponentSource, /retargetLinkedArtifact/);
  assert.match(artifactsComponentSource, /Tasken管理へコピー/);
  assert.match(artifactsComponentSource, /リンクを確認/);
  assert.match(artifactsComponentSource, /参照先を変更/);
  assert.match(artifactsPageSource, /saveEntities/);
  assert.match(contractsSource, /filePathExists/);
});

test("URLリンクは OSプロンプトではなくインライン入力とドロップで行う", () => {
  // Electron では prompt ダイアログが使えない（ChatRefs と同じ制約）。
  assert.doesNotMatch(artifactsComponentSource, /window\.prompt\s*\(/);
  assert.match(artifactsComponentSource, /artifact-url-form/);
  assert.match(artifactsComponentSource, /extractUrlsFromDataTransfer/);
  assert.match(artifactsComponentSource, /linkUrls/);
  assert.match(artifactsComponentSource, /placeholder="https:\/\/\.\.\."/);
});

test("extractHttpUrls / DataTransfer からURLを拾える", () => {
  assert.deepEqual(
    extractHttpUrls("見る: https://example.com/a.pdf と https://contoso.sharepoint.com/b"),
    ["https://example.com/a.pdf", "https://contoso.sharepoint.com/b"],
  );
  assert.deepEqual(extractHttpUrls("https://example.com/x,"), ["https://example.com/x"]);

  const fakeTransfer = {
    getData(type) {
      if (type === "text/uri-list") return "https://example.com/from-uri\n#comment";
      if (type === "text/plain") return "メモ https://example.com/from-plain";
      if (type === "text/html") return '<a href="https://example.com/from-html">x</a>';
      return "";
    },
  };
  assert.deepEqual(extractUrlsFromDataTransfer(fakeTransfer), [
    "https://example.com/from-uri",
    "https://example.com/from-plain",
    "https://example.com/from-html",
  ]);
});

test("常用のeditドロワー（Chat参照・タスク・メモ）に Artifact セクションがある", () => {
  // Chat/Taskは行クリックがedit直行なので、EditDrawer側に Artifact がないと添付ルートが死ぬ。
  // 下部固定（drawer-edit-footer）に置き、上の編集フォームだけスクロールさせる。
  assert.match(drawerSource, /drawer-edit-footer/);
  assert.match(drawerSource, /type === "resource" && isChatReferenceEntity\(entity\)/);
  assert.match(drawerSource, /sourceType: "chat_ref"/);
  assert.match(drawerSource, /sourceType: "task"/);
  assert.match(drawerSource, /sourceType: \(isReport \? "report" : "note"\)/);
});
