/**
 * View の片付けの決まり（#850 のレビュー）。View の中にあるファイルを、
 * 残す・名前を付け替える・消す・退避する に分ける。
 *
 * 消すのは、書き手が自分で作った物と、その同期の競合の複製だけ:
 * - 前の回の台帳に載っている物（と、消し損ねて台帳の leftovers に残した物）。
 * - 前の形（#811〜#815）の書き手が作った名前（README.md・now.md・now.docx・
 *   themes/{Theme}.md|docx・themes/{Theme}/notes|documents/…--{ID 8 文字}.md・
 *   archive/{Theme}/{年}.md）。台帳の無い View を初めて作り直すときのため。
 * - 完了の保管の名前（completed/YYYY-MM.md、#852）。窓を出た月は台帳からも消える。
 * - 前の書き手の一時ファイル（{名前}.{pid}.{時刻}.tmp）。
 * - 期待の名前・台帳の名前の、OneDrive などの競合の複製（「name (1).md」
 *   「name-DESKTOP-ABC123.md」）。
 * それ以外の見知らぬファイルは消さずに {root}/Inbox/View から退避/{日付}/ へ移す。
 * 前の版の Settings は「台帳に無いファイル（触りません）」と言っていたので、本人が
 * 置いた物を消さないため（本人の決定、2026-11-29）。
 *
 * OS が置くファイル（desktop.ini・Thumbs.db・.DS_Store）は数えず、動かさない。
 * 名前は NTFS・OneDrive に合わせて大文字小文字を区別せずに比べる。
 */

import path from "node:path";

import { safeFolderSegment } from "../../shared/storageResolver.mjs";
import { TASKEN_VIEW_LEDGER_FILE } from "../../shared/taskenView.mjs";

/** 退避の置き場（{root} からの相対）。 */
export const TASKEN_VIEW_EVACUATION_SEGMENTS = Object.freeze(["Inbox", "View から退避"]);

const OS_FILES = new Set(["DESKTOP.INI", "THUMBS.DB", ".DS_STORE"]);

/** View の中の相対パスを、大文字小文字を区別しない比べ方のために畳む（Windows に合わせる）。 */
export function foldViewPath(relative) {
  return String(relative).toUpperCase();
}

/** OS が置くファイルか（数えず、動かさない）。 */
export function isOsFile(relative) {
  return OS_FILES.has(foldViewPath(String(relative).split("/").pop() || ""));
}

/** View そのものがリンク（symlink・junction）か。無ければ false。 */
export function taskenViewIsLink(viewDirectory, fileSystem) {
  try {
    return fileSystem.lstatSync(viewDirectory).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * View の中のファイルとフォルダを、中身を読まずに列べる。
 * - 降りる前にフォルダを lstat し、リンク（symlink・junction）なら辿らない（View の外を
 *   指しうるため）。dirent で symlink に見えて readlink できる物も同じく辿らず、触らない。
 * - OneDrive のクラウドにしか無いファイル・フォルダは reparse point で、dirent では symlink
 *   に見えることがある。readlink できない物はクラウドの置き場とみなし、stat で種類を見る
 *   （stat は中身を読まないのでダウンロードさせない）。
 * @returns {{ files: string[], directories: string[], links: string[] }}
 */
export function scanTaskenView(viewDirectory, fileSystem) {
  const files = [];
  const directories = [];
  const links = [];
  const isLink = (absolute) => {
    try {
      fileSystem.readlinkSync(absolute);
      return true;
    } catch {
      return false;
    }
  };
  const walk = (directory, prefix) => {
    let entries;
    try {
      entries = fileSystem.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      let kind = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "";
      if (!kind && entry.isSymbolicLink()) {
        if (isLink(absolute)) {
          links.push(relative);
          continue;
        }
        try {
          const stat = fileSystem.statSync(absolute);
          kind = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "";
        } catch {
          kind = "";
        }
      }
      if (kind === "dir") {
        if (taskenViewIsLink(absolute, fileSystem)) {
          links.push(relative);
          continue;
        }
        directories.push(relative);
        walk(absolute, relative);
      } else if (kind === "file") {
        files.push(relative);
      }
    }
  };
  walk(viewDirectory, "");
  return { files: files.sort(), directories: directories.sort(), links: links.sort() };
}

/**
 * 前の形の書き手が作った名前か。Theme の置き場の名前は今ある Theme から作る
 * （消した Theme の物は、前の台帳に載っているので台帳の方で分かる）。
 * @param {Array<Record<string, unknown>>} themes
 */
export function oldLayoutMatcher(themes) {
  const segments = new Set(["INBOX"]);
  for (const theme of themes || []) {
    if (!theme || !theme.id) continue;
    segments.add(foldViewPath(safeFolderSegment(theme.code || theme.id, "theme")));
  }
  return (relative) => {
    const folded = foldViewPath(relative);
    if (["README.MD", "NOW.MD", "NOW.DOCX"].includes(folded)) return true;
    const parts = folded.split("/");
    if (parts[0] === "THEMES" && parts.length === 2) {
      const match = parts[1].match(/^(.+)\.(MD|DOCX)$/);
      return Boolean(match && segments.has(match[1]));
    }
    if (parts[0] === "THEMES" && parts.length === 4 && segments.has(parts[1])) {
      return ["NOTES", "DOCUMENTS"].includes(parts[2]) && /--[^/]{1,8}\.MD$/.test(parts[3]);
    }
    if (parts[0] === "ARCHIVE" && parts.length === 3 && segments.has(parts[1])) {
      return /^\d{4}\.MD$/.test(parts[2]);
    }
    return false;
  };
}

/**
 * 完了の保管（completed/YYYY-MM.md、#852）の名前か。窓を出た月のファイルは書き手の
 * 出力なので、台帳に載っていなくても（台帳を作り直した後など）退避せずに消す。
 */
export function isCompletedArchiveName(relative) {
  return /^COMPLETED\/\d{4}-\d{2}\.MD$/.test(foldViewPath(relative));
}

/** 前の書き手（一時ファイル＋rename）が残しうる一時ファイルか。 */
export function isWriterTemporary(relative) {
  return /\.\d+\.\d+\.tmp$/i.test(String(relative));
}

/** OneDrive などが競合の複製に付ける端末の名前（Windows のコンピューター名の形）。 */
const DEVICE_SUFFIX = /^[A-Z0-9][A-Z0-9-]{1,62}$/;

/**
 * 知っている名前（期待の名前・台帳の名前）の、同期の競合の複製かを見分ける。
 * 同じフォルダで、知っている名前の拡張子の前に「 (数字)」か「-端末名」が付いた物だけ。
 * @param {Iterable<string>} knownNames
 */
export function conflictCopyMatcher(knownNames) {
  const known = new Set([...knownNames].map(foldViewPath));
  const isKnown = (directory, stem, extension) =>
    known.has(foldViewPath(`${directory}${stem}${extension}`));
  return (relative) => {
    const slash = relative.lastIndexOf("/");
    const directory = slash >= 0 ? relative.slice(0, slash + 1) : "";
    const base = relative.slice(slash + 1);
    const dot = base.lastIndexOf(".");
    if (dot <= 0) return false;
    const name = base.slice(0, dot);
    const extension = base.slice(dot);
    const numbered = name.match(/^(.+) \((\d{1,3})\)$/);
    if (numbered && isKnown(directory, numbered[1], extension)) return true;
    for (let index = name.indexOf("-"); index > 0; index = name.indexOf("-", index + 1)) {
      const device = name.slice(index + 1);
      if (DEVICE_SUFFIX.test(device) && isKnown(directory, name.slice(0, index), extension)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * View の中のファイルを分ける。
 * @param {{
 *   files: string[],             // scan の結果（ディスクの上の名前）
 *   expected: Iterable<string>,  // 今回の期待の名前
 *   ledgerNames: Iterable<string>, // 前の台帳の名前と leftovers
 *   isOldLayout: (relative: string) => boolean,
 * }} input
 * @returns {{ present: Map<string, string>, renames: Array<{ from: string, to: string }>, remove: string[], move: string[] }}
 */
export function classifyTaskenViewFiles({ files, expected, ledgerNames, isOldLayout }) {
  const expectedByFold = new Map(
    [...expected].map((relative) => [foldViewPath(relative), relative]),
  );
  const ledgerFolds = new Set([...ledgerNames].map(foldViewPath));
  const isConflictCopy = conflictCopyMatcher([
    ...expectedByFold.values(),
    ...ledgerNames,
    TASKEN_VIEW_LEDGER_FILE,
  ]);
  const present = new Map();
  const renames = [];
  const remove = [];
  const move = [];
  for (const relative of files) {
    if (isOsFile(relative)) continue;
    const folded = foldViewPath(relative);
    if (folded === foldViewPath(TASKEN_VIEW_LEDGER_FILE)) continue;
    const wanted = expectedByFold.get(folded);
    if (wanted) {
      present.set(folded, relative);
      if (wanted !== relative) renames.push({ from: relative, to: wanted });
      continue;
    }
    if (
      ledgerFolds.has(folded) ||
      isCompletedArchiveName(relative) ||
      isOldLayout(relative) ||
      isWriterTemporary(relative) ||
      isConflictCopy(relative)
    ) {
      remove.push(relative);
    } else {
      move.push(relative);
    }
  }
  return { present, renames, remove, move };
}

/**
 * 退避の行き先。同じ名前が既にあれば「 (2)」「 (3)」…を付けて上書きしない。
 * @param {string} evacuationRoot {root}/Inbox/View から退避/{日付}
 * @param {string} relative View の中の相対パス
 * @param {(absolute: string) => boolean} exists
 */
export function evacuationTarget(evacuationRoot, relative, exists) {
  const target = path.join(evacuationRoot, ...relative.split("/"));
  if (!exists(target)) return target;
  const extension = path.extname(target);
  const stem = target.slice(0, target.length - extension.length);
  for (let index = 2; ; index += 1) {
    const candidate = `${stem} (${index})${extension}`;
    if (!exists(candidate)) return candidate;
  }
}
