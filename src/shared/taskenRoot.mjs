/**
 * Tasken ルート（#803 段 1・#809）の、ファイルに触らない決まり。
 *
 * ルートは設定 `artifactDirectory`（meta の `artifact_directory`）そのもので、見せる名前だけを
 * 「Tasken ルート」にした。配下の決まりとパスの形は taskenRootLayout.mjs が持つ。ここでは、
 * ルートの目印の形、場所の性質（cloud / nas / local）の判定、ルートの外にある場所（例外）の
 * 一覧を決める。どれも端末ごとの値で、同期される記録には入れない。
 *
 * node:fs・node:path に依存しない。
 */

import {
  TASKEN_ROOT_FOLDERS,
  activitySegments,
  comparablePath,
  isPathInside,
  joinUnderRoot,
  parentDirectory,
  resolveSyncDirectory,
} from "./taskenRootLayout.mjs";

// 前からここを読んでいる呼び出しと試験のために残す。正本は taskenRootLayout.mjs。
export { comparablePath, isPathInside, joinUnderRoot, parentDirectory };

export const TASKEN_ROOT_MARKER = ".tasken-root.json";
export const TASKEN_ROOT_MARKER_SCHEMA = "tasken-root/v1";

/** 端末ごとの設定の値。auto は自動判定に従う。 */
export const TASKEN_ROOT_KIND_PREFERENCES = ["auto", "cloud", "nas", "local"];

/** 同期を新しく始めるときの、ルートの下の置き場。既存の同期フォルダは動かさない。 */
export const TASKEN_ROOT_SYNC_FOLDER = TASKEN_ROOT_FOLDERS.sync;

// Google Drive for desktop が作るフォルダの名前。ドライブ文字は端末ごとに違うので、名前で見る。
const GOOGLE_DRIVE_SEGMENTS = ["my drive", "マイドライブ", "google drive", "googledrive"];
const ONEDRIVE_ENV_KEYS = ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"];

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isUncPath(value) {
  return /^(\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/.test(value);
}

/**
 * 場所の性質を判定する。空なら null。
 * - cloud: 環境変数 OneDrive・OneDriveCommercial・OneDriveConsumer の配下、または Google Drive の形
 * - nas: UNC パス（\\server\share・//server/share）
 * - local: それ以外
 * ネットワークドライブ（Z: など）は、ファイルに触らずには見分けられないので local になる。直すのは Settings。
 * @param {string} root
 * @param {Record<string, string | undefined>} [env]
 * @returns {"cloud" | "nas" | "local" | null}
 */
export function detectTaskenRootKind(root, env = {}) {
  const value = text(root);
  if (!value) return null;
  for (const key of ONEDRIVE_ENV_KEYS) {
    const base = text(env?.[key]);
    if (base && isPathInside(value, base)) return "cloud";
  }
  const segments = value
    .split(/[\\/]+/)
    .map((segment) => segment.trim().toLowerCase())
    .filter(Boolean);
  if (segments.some((segment) => GOOGLE_DRIVE_SEGMENTS.includes(segment))) return "cloud";
  if (isUncPath(value)) return "nas";
  return "local";
}

export function normalizeTaskenRootKindPreference(value) {
  return TASKEN_ROOT_KIND_PREFERENCES.includes(value) ? value : "auto";
}

/** 本人が直した値があればそれ、無ければ判定した値。 */
export function effectiveTaskenRootKind(preference, detected) {
  const normalized = normalizeTaskenRootKindPreference(preference);
  return normalized === "auto" ? detected : normalized;
}

export function buildTaskenRootMarker({ workspaceId, createdAt }) {
  return {
    schema: TASKEN_ROOT_MARKER_SCHEMA,
    workspaceId: String(workspaceId || ""),
    createdAt: String(createdAt || ""),
  };
}

export function isTaskenRootMarker(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    value.schema === TASKEN_ROOT_MARKER_SCHEMA &&
    typeof value.workspaceId === "string" &&
    value.workspaceId,
  );
}

/**
 * 目印の workspaceId をこの端末と照らす。止めることはしない。
 * 同期に参加していない端末は、Workspace がまだ決まっていない（参加すると変わる）ので照らさない。
 * @returns {"ok" | "missing" | "invalid" | "mismatch" | "unchecked"}
 */
export function compareTaskenRootMarker({ marker, workspaceId, workspaceSettled }) {
  if (marker === null || marker === undefined) return "missing";
  if (!isTaskenRootMarker(marker)) return "invalid";
  if (marker.workspaceId === workspaceId) return "ok";
  return workspaceSettled ? "mismatch" : "unchecked";
}

/**
 * ルートの外にある場所（例外）の一覧。並びは 同期フォルダ → Theme → 日誌 → 控え。
 * 控えは同期やクラウドの事故と一緒に壊れないよう、いつもルートの外に置く前提なので常に載せる。
 * ルートがクラウドで、控えがその配下にあるときだけ注意を付ける。
 *
 * @param {{
 *   root?: string,
 *   rootKind?: "cloud" | "nas" | "local" | null,
 *   syncDirectory?: string,
 *   themes?: Array<{ id?: unknown, name?: unknown, code?: unknown, storage_root?: unknown, deleted_at?: unknown }>,
 *   activityLogDirectory?: string,
 *   backupDirectory?: string,
 * }} input
 * @returns {Array<{ kind: "sync" | "theme" | "activity" | "backup", path: string, themeId?: string, themeName?: string, warning?: "backup_in_cloud_root" }>}
 */
export function listTaskenRootExceptions({
  root = "",
  rootKind = null,
  syncDirectory = "",
  themes = [],
  activityLogDirectory = "",
  backupDirectory = "",
} = {}) {
  const rootPath = text(root);
  const result = [];
  const sync = text(syncDirectory);
  if (sync && !(rootPath && isPathInside(sync, rootPath))) {
    result.push({ kind: "sync", path: sync });
  }
  const themeRows = (Array.isArray(themes) ? themes : [])
    .filter((theme) => theme && !theme.deleted_at && text(theme.storage_root))
    .map((theme) => ({
      kind: /** @type {const} */ ("theme"),
      path: text(theme.storage_root),
      themeId: String(theme.id || ""),
      themeName: text(theme.name) || text(theme.code) || String(theme.id || ""),
    }))
    .sort(
      (a, b) => a.themeName.localeCompare(b.themeName, "ja") || a.themeId.localeCompare(b.themeId),
    );
  result.push(...themeRows);
  const activity = text(activityLogDirectory);
  if (
    activity &&
    !(
      rootPath &&
      comparablePath(activity) === comparablePath(joinUnderRoot(rootPath, ...activitySegments()))
    )
  ) {
    result.push({ kind: "activity", path: activity });
  }
  const backup = text(backupDirectory);
  if (backup) {
    const insideCloudRoot = rootKind === "cloud" && rootPath && isPathInside(backup, rootPath);
    result.push(
      insideCloudRoot
        ? { kind: "backup", path: backup, warning: "backup_in_cloud_root" }
        : { kind: "backup", path: backup },
    );
  }
  return result;
}

/**
 * ルートが空で同期フォルダだけある端末に出す候補（同期フォルダの親）。自動では決めない。
 * 親がドライブの頭（C:\ や /）になるときは出さない。ワンクリックでドライブ直下に
 * Themes/ や Inbox/ を作らせないため。共有の頭（\\nas\share）は NAS をルートにする意図がありうるので出す。
 */
export function taskenRootCandidate({ root = "", syncDirectory = "" } = {}) {
  if (text(root)) return null;
  const parent = parentDirectory(syncDirectory);
  if (!parent || /^[a-zA-Z]:[\\/]?$/.test(parent) || parent === "/") return null;
  return parent;
}

/** 同期フォルダを選ぶダイアログの初期位置。ルートが無ければ null（OS の既定）。 */
export function syncFolderDefaultPath(root) {
  const resolved = resolveSyncDirectory({ root });
  return resolved.status === "ok" ? resolved.path : null;
}
