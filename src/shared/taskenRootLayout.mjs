/**
 * Tasken ルートの配下の置き場を、決まりで導く層（#803 Phase 1・#844）。
 *
 * Settings で指定するのは Tasken ルート（設定 `artifactDirectory`）1 つで、配下はここで決める。
 *
 * ```text
 * {root}/
 *   Sync/                                  端末間同期（既存の端末は移すまで旧同期フォルダのまま）
 *   Themes/{theme_code}/Artifacts|Notes|Exports/
 *   Inbox/Artifacts|Notes|Exports/
 *   View/                                  現在形の射影（#802）
 *   Activity/                              日誌
 *   Logs/git/{リポ}/{YYYY-MM}.md|.docx      git 作業ログの書き出し（#854。View の書き手の端末だけが書く）
 *   Backups/{deviceId}/                    自動の控え（#846。同期の処理の対象外）
 * ```
 *
 * 置き場はまずルート相対の段（`["Themes", "ABC", "Notes"]`）で決め、絶対パスへは端末ごとの
 * ルートを足して引き直す。Windows のドライブ文字のルートと NAS の POSIX のルートで、同じ決まりが
 * 同じ相対の場所を指す。同期される記録へ入れるのは相対の形（rootRelativePath.mjs）。
 *
 * ファイル I/O をしない（node:fs・node:path に依存しない）。Desktop・NAS・Renderer が同じ決まりを使う。
 * ファイルに触る側（mkdir・realpath）は、ここで得た段を node:path で足す。
 */

/** ルートの直下の置き場の名前。 */
export const TASKEN_ROOT_FOLDERS = Object.freeze({
  sync: "Sync",
  themes: "Themes",
  inbox: "Inbox",
  view: "View",
  activity: "Activity",
  logs: "Logs",
  backups: "Backups",
});

/** Theme と Inbox の下の、用途ごとの置き場。利用者へ細かい設定を出さず、ここで固定する。 */
export const TASKEN_CONTENT_FOLDERS = Object.freeze({
  artifacts: "Artifacts",
  notes: "Notes",
  exports: "Exports",
});

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** フォルダ名 1 段として安全な形にする。Theme code・端末 ID に使う。 */
export function safeFolderSegment(value, fallback = "theme") {
  const cleaned = String(value || "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  // `.` と `..` は段として意味を持つので、そのまま使わない。
  if (cleaned === "." || cleaned === "..") return fallback;
  return cleaned || fallback;
}

function contentFolder(contentKind) {
  return TASKEN_CONTENT_FOLDERS[contentKind] || TASKEN_CONTENT_FOLDERS.artifacts;
}

// ---- ルート相対の段（区切りを持たない配列） ----

export function syncSegments() {
  return [TASKEN_ROOT_FOLDERS.sync];
}

export function viewSegments() {
  return [TASKEN_ROOT_FOLDERS.view];
}

export function activitySegments() {
  return [TASKEN_ROOT_FOLDERS.activity];
}

/** git 作業ログの書き出し（#854）。View（今の形）とは性質が違う履歴なので、Logs の下に分ける。 */
export function gitLogSegments() {
  return [TASKEN_ROOT_FOLDERS.logs, "git"];
}

export function themesSegments() {
  return [TASKEN_ROOT_FOLDERS.themes];
}

/** Theme 1 つのフォルダ。名前は Theme code（無ければ ID）。 */
export function themeFolderSegments(themeCodeOrId) {
  return [TASKEN_ROOT_FOLDERS.themes, safeFolderSegment(themeCodeOrId)];
}

/** Theme の下の用途ごとの置き場。 */
export function themeContentSegments(themeCodeOrId, contentKind = "artifacts") {
  return [...themeFolderSegments(themeCodeOrId), contentFolder(contentKind)];
}

/** Theme なし（個人業務を含む）の用途ごとの置き場。 */
export function inboxContentSegments(contentKind = "artifacts") {
  return [TASKEN_ROOT_FOLDERS.inbox, contentFolder(contentKind)];
}

/**
 * 端末ごとの控えの置き場。同じルートを複数の端末が見る（クラウド）ので、端末 ID で分けて
 * 競合ファイルを作らない。端末 ID が無ければ null。
 */
export function backupSegments(deviceId) {
  const id = text(deviceId);
  return id ? [TASKEN_ROOT_FOLDERS.backups, safeFolderSegment(id, "device")] : null;
}

/** 段を、同期される記録に入れる形（`/` 区切り）にする。 */
export function rootRelativePathOf(segments) {
  return Array.isArray(segments) ? segments.join("/") : "";
}

// ---- パスの形（Windows と POSIX を同じ関数で扱う） ----

/** ドライブ文字か UNC で始まるなら Windows のパスとして扱う（大文字小文字を区別しない）。 */
function isWindowsPath(value) {
  return /^[a-zA-Z]:([\\/]|$)/.test(value) || /^\\\\/.test(value);
}

function isUncPath(value) {
  return /^(\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/.test(value);
}

/**
 * 足すときの区切り。Windows のパスは `\`。ただし `C:/Tasken` のように `/` だけで書かれた
 * Windows のパスは `/` で足し、1 つのパスに区切りを混ぜない。
 */
function separatorOf(value) {
  if (!(isWindowsPath(value) || isUncPath(value))) return "/";
  return value.includes("\\") ? "\\" : "/";
}

/**
 * 比べるための形にする。区切りを揃え、`.` と `..` を畳み、末尾の区切りを落とす。
 * Windows のパスは小文字にする。返すのは比べる専用の文字列で、表示や書き込みには使わない。
 */
export function comparablePath(value) {
  const raw = text(value);
  if (!raw) return "";
  const windows = isWindowsPath(raw) || isUncPath(raw);
  const unified = windows ? raw.replace(/\//g, "\\") : raw;
  const separator = windows ? "\\" : "/";
  let prefix = "";
  let rest = unified;
  if (windows && /^\\\\/.test(unified)) {
    prefix = "\\\\";
    rest = unified.slice(2);
  } else if (windows) {
    prefix = `${unified.slice(0, 2)}\\`;
    rest = unified.slice(2);
  } else if (unified.startsWith("/")) {
    prefix = "/";
    rest = unified.slice(1);
  }
  const segments = [];
  for (const segment of rest.split(separator)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const joined = prefix + segments.join(separator);
  return windows ? joined.toLowerCase() : joined;
}

/** child が parent と同じか、その下にあるか。 */
export function isPathInside(child, parent) {
  const a = comparablePath(child);
  const b = comparablePath(parent);
  if (!a || !b) return false;
  if (a === b) return true;
  const separator = b.includes("\\") || /^[a-z]:/.test(b) ? "\\" : "/";
  const base = b.endsWith(separator) ? b : `${b}${separator}`;
  return a.startsWith(base);
}

/**
 * ルートの下の子の場所（絶対パス）。区切りはルートの形に合わせ、元の大文字小文字を残す。
 * 表示・既定の場所・比べる元に使う。ルートが空なら空文字。
 */
export function joinUnderRoot(root, ...segments) {
  const base = text(root);
  if (!base) return "";
  const separator = separatorOf(base);
  // `/` や `C:\` のようにルートが区切りで終わる頭だけのときも、区切りを重ねない。
  const head = base.replace(/[\\/]+$/, "");
  if (!segments.length) return head || base;
  return [head, ...segments].join(separator);
}

/** 親のフォルダ。ドライブや共有の頭（C:\ や \\server\share）より上には上がらない。 */
export function parentDirectory(value) {
  const raw = text(value).replace(/[\\/]+$/, "");
  if (!raw) return "";
  const unc = raw.match(/^(\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/);
  const index = Math.max(raw.lastIndexOf("\\"), raw.lastIndexOf("/"));
  if (index < 0) return "";
  if (unc && raw.length <= unc[0].length) return "";
  const parent = raw.slice(0, index);
  if (unc && parent.length < unc[0].length) return "";
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`;
  if (parent === "") return "/";
  return parent;
}

// ---- 導出と、旧指定の互換読み ----

/**
 * ルート 1 つから配下の置き場をすべて導く。ルートが無ければ needs_root。
 * relative は同期される記録や端末をまたぐ比較に使う形、paths はこの端末の絶対パス。
 * 端末 ID が無ければ backups は空（控えは端末ごとに分けるので、ID 無しでは決めない）。
 *
 * @param {{ root?: unknown, deviceId?: unknown }} input
 */
export function deriveTaskenRootLayout({ root = "", deviceId = "" } = {}) {
  const base = text(root);
  if (!base) return /** @type {const} */ ({ status: "needs_root" });
  const backup = backupSegments(text(deviceId));
  const segments = {
    sync: syncSegments(),
    themes: themesSegments(),
    view: viewSegments(),
    activity: activitySegments(),
    inboxArtifacts: inboxContentSegments("artifacts"),
    inboxNotes: inboxContentSegments("notes"),
    inboxExports: inboxContentSegments("exports"),
    backups: backup,
  };
  /** @type {Record<keyof typeof segments, string>} */
  const relative = /** @type {any} */ ({});
  /** @type {Record<keyof typeof segments, string>} */
  const paths = /** @type {any} */ ({});
  for (const [key, value] of Object.entries(segments)) {
    relative[key] = value ? rootRelativePathOf(value) : "";
    paths[key] = value ? joinUnderRoot(base, ...value) : "";
  }
  return /** @type {const} */ ({ status: "ok", root: base, relative, paths });
}

/**
 * 自動の控えの場所（#846・#803 決定 1）。ルートの下の Backups/{deviceId}/ に置き、クラウドの同期は
 * オフサイトの写しとして受け入れる。控えの世代と戻すことは端末ごとに独立で、同期の処理は Backups/ に
 * 触れない（同期フォルダは Sync/ か旧同期フォルダで、Backups/ を読む決まりを持たない）。
 *
 * - 本人が選んだ場所（configuredDirectory）があれば、その場所のまま（explicit）。ただし前の版の
 *   Settings は、表示した既定の場所（アプリのデータ内の Backups）をそのまま保存し直していたので、
 *   その値は選んだ場所と見なさない。ルートの Backups/{deviceId} と同じ値も、決まりの場所（root）。
 * - ルートと端末 ID があり、ルートのフォルダがこの端末から見えれば {root}/Backups/{deviceId}（root）。
 * - それ以外はアプリのデータ内（app_data。前の既定）。外れたドライブや消えたルートを作り直さない。
 *
 * @param {{
 *   root?: unknown,
 *   deviceId?: unknown,
 *   rootAvailable?: boolean,
 *   configuredDirectory?: unknown,
 *   appDataDirectory?: unknown,
 * }} input
 * @returns {{ path: string, source: "explicit" | "root" | "app_data" }}
 */
export function resolveBackupDirectory({
  root = "",
  deviceId = "",
  rootAvailable = true,
  configuredDirectory = "",
  appDataDirectory = "",
} = {}) {
  const base = text(root);
  const configured = text(configuredDirectory);
  const appData = text(appDataDirectory);
  const segments = backupSegments(text(deviceId));
  const rootBackups = base && segments ? joinUnderRoot(base, ...segments) : "";
  if (configured) {
    if (rootBackups && comparablePath(configured) === comparablePath(rootBackups))
      return { path: configured, source: "root" };
    if (!appData || comparablePath(configured) !== comparablePath(appData))
      return { path: configured, source: "explicit" };
  }
  if (rootBackups && rootAvailable) return { path: rootBackups, source: "root" };
  return { path: appData, source: "app_data" };
}

/**
 * 端末間同期で使う場所（syncRoot）。旧指定を先に読む（#803 決定 2 の 2 段階移行の前半）。
 * - 同期フォルダが設定済み → その場所のまま。{root}/Sync と同じなら root、違えば legacy（旧同期フォルダ）。
 *   旧同期フォルダは、全端末が揃ってから本人の操作で {root}/Sync へ移すまで動かさない。
 * - 未設定でルートがある → {root}/Sync（root_default。新しく同期を始めるときの場所）。
 * - どちらも無い → needs_root。
 * 比べるのは場所の形だけで、同期を始めるかどうかは決めない（始めるのは本人の操作）。
 *
 * @returns {{ status: "ok", path: string, source: "root" | "legacy" | "root_default" } | { status: "needs_root" }}
 */
export function resolveSyncDirectory({ root = "", configuredDirectory = "" } = {}) {
  const base = text(root);
  const configured = text(configuredDirectory);
  const rootSync = base ? joinUnderRoot(base, ...syncSegments()) : "";
  if (configured) {
    const source = rootSync && comparablePath(configured) === comparablePath(rootSync);
    return { status: "ok", path: configured, source: source ? "root" : "legacy" };
  }
  if (rootSync) return { status: "ok", path: rootSync, source: "root_default" };
  return { status: "needs_root" };
}
