// git 作業ログ読み取り器の純粋な部分（#834）。git も fs も呼ばない。
//
// 出力の契約は #829「Gemini 相談の結果」のとおり：manifest.json ＋ リポ別 JSONL（1行1コミット）。
// ここは「git log の生出力 → コミット行」「remote URL → 識別子」「本文 → 参照トークン」
// 「ブランチの手がかり」といった規則だけを持つ。I/O は reader.mjs 側。

import { createHash } from "node:crypto";

/** 破壊的な変更（項目の削除・意味の変更）でだけ上げる整数。項目の追加は上げない。 */
export const SCHEMA_VERSION = 1;

/** 本文の保存上限（文字数。コードポイント単位）。参照・revert・cherry-pick は切り詰め前の全文から取る。 */
export const BODY_MAX_CHARS = 4000;

export const DEFAULT_WINDOW_DAYS = 90;

// git log の区切りに使う制御文字。件名・本文・名前には普通現れない。
const RS = "\x1e"; // レコード区切り（コミットの先頭）
const FS = "\x1f"; // フィールド区切り
const MS = "\x1d"; // メッセージの終わり（この後ろが --numstat）

/** `git log --format=` に渡す文字列。parseGitLog と対になる。 */
export const GIT_LOG_FORMAT = ["%x1e%H", "%P", "%aI", "%cI", "%an", "%ae", "%D", "%B%x1d"].join(
  "%x1f",
);

const HASH_RE = /^[0-9a-f]{40,64}$/;

/**
 * `git log --format=GIT_LOG_FORMAT --numstat` の出力（UTF-8 に復号済み）を生レコードの列にする。
 * 先頭が正しいハッシュで始まらないレコードは、メッセージ中に区切り文字が混じったものとして前のレコードへ戻す。
 */
export function parseGitLog(text) {
  const chunks = [];
  for (const piece of text.split(RS).slice(1)) {
    const head = piece.slice(0, piece.indexOf(FS));
    if (HASH_RE.test(head) || chunks.length === 0) chunks.push(piece);
    else chunks[chunks.length - 1] += RS + piece;
  }
  const records = [];
  for (const chunk of chunks) {
    const fields = [];
    let rest = chunk;
    for (let i = 0; i < 7; i += 1) {
      const at = rest.indexOf(FS);
      if (at < 0) break;
      fields.push(rest.slice(0, at));
      rest = rest.slice(at + 1);
    }
    if (fields.length < 7 || !HASH_RE.test(fields[0])) continue;
    const end = rest.indexOf(MS);
    const message = end < 0 ? rest : rest.slice(0, end);
    const numstat = end < 0 ? "" : rest.slice(end + 1);
    records.push({
      hash: fields[0],
      parents: fields[1] === "" ? [] : fields[1].split(" "),
      authorDate: fields[2],
      commitDate: fields[3],
      authorName: fields[4],
      authorEmail: fields[5],
      decorations: fields[6],
      message,
      numstat,
    });
  }
  return records;
}

/** `--numstat` の行から4数値を数える。`-\t-\t` はバイナリ。 */
export function parseNumstat(text) {
  const changes = { files: 0, added: 0, deleted: 0, binary: 0 };
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!match) continue;
    changes.files += 1;
    if (match[1] === "-" || match[2] === "-") changes.binary += 1;
    else {
      changes.added += Number(match[1]);
      changes.deleted += Number(match[2]);
    }
  }
  return changes;
}

/** CRLF（と単独の CR）を LF に揃える。 */
export function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * メッセージ全文を件名（1行目）と本文（2行目以降）に分ける。
 * body は上限で切り詰め、fullBody は参照抽出などのために切り詰め前を返す。
 */
export function splitMessage(message, maxChars = BODY_MAX_CHARS) {
  const lines = normalizeNewlines(message).replace(/\s+$/, "").split("\n");
  const subject = (lines[0] ?? "").trimEnd();
  const fullBody = lines.slice(1).join("\n").replace(/^\n+/, "");
  let body = fullBody;
  let bodyTruncated = false;
  if (body.length > maxChars) {
    const points = Array.from(body);
    if (points.length > maxChars) {
      body = points.slice(0, maxChars).join("");
      bodyTruncated = true;
    }
  }
  return { subject, body, bodyTruncated, fullBody };
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;

/**
 * 参照トークンを出現順に抽出する。種別付けまでで、URL の組み立てはしない。
 *  - `!数字` は MR、`#数字` は番号参照、生の URL は url。
 *  - 単語境界つき：直前が英数字・`_` なら拾わない（`C#12`、`wow!1`）。`&#39;` と URL の断片も拾わない。
 *  - ABC-123 形式のチケット番号は対象外（UTF-8、HTTP-2 などの誤爆を避ける）。
 */
export function extractReferences(text) {
  const found = [];
  const seen = new Set();
  const add = (kind, raw, id, at) => {
    const key = kind + "\0" + raw;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ at, token: { kind, raw, id } });
  };
  const masked = text.replace(URL_RE, (url, at) => {
    const trimmed = url.replace(/[.,;:!?)\]}、。）」』]+$/u, "");
    add("url", trimmed, null, at);
    return " ".repeat(url.length);
  });
  // 第二の枝は GitLab のマージコミット本文の定型 `See merge request group/sub/proj!12`（パス直後の記号）。
  for (const match of masked.matchAll(
    /(?<![\w&!#/])([!#])(\d{1,9})(?!\w)|(?<=[\w.-]\/[\w.-]+)([!#])(\d{1,9})(?!\w)/g,
  )) {
    const mark = match[1] ?? match[3];
    const digits = match[2] ?? match[4];
    add(mark === "!" ? "mr" : "number", mark + digits, Number(digits), match.index);
  }
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.token);
}

/** 件名の定型（`Revert "…"`）か、本文の定型行から打ち消しを判定する。取れればハッシュも返す。 */
export function detectRevert(subject, fullBody) {
  const hash = /^This reverts commit ([0-9a-f]{7,64})\b/im.exec(fullBody)?.[1] ?? null;
  const isRevert =
    /^Revert "/.test(subject) || hash !== null || /^This reverts merge request\b/im.test(fullBody);
  return { isRevert, revertedHash: hash };
}

/** `(cherry picked from commit …)` の行から元のハッシュを取る。複数なら直接の元（最後）。無ければ null。 */
export function detectCherryPick(fullBody) {
  let source = null;
  for (const match of fullBody.matchAll(/^\(cherry picked from commit ([0-9a-f]{7,64})\)\s*$/gim)) {
    source = match[1];
  }
  return source;
}

/** `%D` を名前の配列にする。HEAD は分け、origin/HEAD とスタッシュは落とし、昇順に並べる。 */
export function parseDecorations(text) {
  const names = new Set();
  for (const part of text.split(", ")) {
    const piece = part.trim();
    if (!piece) continue;
    for (const name of piece.split(" -> ")) {
      if (name === "refs/stash" || name.endsWith("/HEAD")) continue;
      names.add(name);
    }
  }
  return [...names].sort();
}

/** 取り込んだマージコミットの件名から、取り込まれたブランチ名を逆算する。取れなければ null。 */
export function branchNameFromMergeSubject(subject) {
  let match = /^Merge branch '([^']+)'/.exec(subject);
  if (match) return match[1];
  match = /^Merge remote-tracking branch '([^']+)'/.exec(subject);
  if (match) return match[1].replace(/^[^/]+\//, "");
  match = /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(subject);
  if (match) return match[1];
  return null;
}

/**
 * ブランチの手がかり（3段ルール）。
 *  1. 既定ブランチの第一親の系譜にあるコミット → 既定ブランチ。
 *  2. 他の各ブランチの固有コミット（既定ブランチにまだ無い）→ そのブランチ名（複数なら全部を配列に）。
 *  3. 上のどちらでもなく、第一親の系譜のマージが取り込んだコミット → マージ件名から逆算した名前。
 * 手がかり（hint）は配列を「ローカル優先→名前昇順」に並べた先頭。取れなければ hint なし。
 *
 * @param {{
 *   defaultBranch: string | null,
 *   lineage: Set<string>,
 *   branches: { name: string, isLocal: boolean, hashes: Set<string> }[],
 *   mergeAttributions: { name: string, hashes: Set<string> }[],
 * }} input
 * @returns {(hash: string) => { hint: string | null, branches: string[], source: string | null }}
 */
export function createBranchHinter({ defaultBranch, lineage, branches, mergeAttributions }) {
  const ordered = [...branches].sort(
    (a, b) => Number(b.isLocal) - Number(a.isLocal) || compareText(a.name, b.name),
  );
  const none = { hint: null, branches: [], source: null };
  return (hash) => {
    if (defaultBranch === null) return none;
    if (lineage.has(hash)) {
      return { hint: defaultBranch, branches: [defaultBranch], source: "default-lineage" };
    }
    const names = ordered.filter((branch) => branch.hashes.has(hash)).map((branch) => branch.name);
    if (names.length > 0) return { hint: names[0], branches: names, source: "unique" };
    const merged = mergeAttributions.find((entry) => entry.hashes.has(hash));
    if (merged) return { hint: merged.name, branches: [merged.name], source: "merge-subject" };
    return none;
  };
}

/**
 * 取得済みの生レコード（対象期間内の全コミットと親）から、ブランチの手がかりの材料を計算する。
 * git を再び呼ばずに済ませるため、系譜・固有コミット・マージの取り込みはここで親子関係をたどる。
 * 対象期間より古い親は records に無いので、そこで探索が止まる。
 *
 * @param {{ records: ReturnType<typeof parseGitLog>, defaultTip: string,
 *   branchTips: { name: string, isLocal: boolean, tip: string }[] }} input
 */
export function computeBranchEvidence({ records, defaultTip, branchTips }) {
  const parentsOf = new Map(records.map((record) => [record.hash, record.parents]));
  const subjectOf = new Map(
    records.map((record) => [record.hash, splitMessage(record.message).subject]),
  );

  const order = [];
  const lineage = new Set();
  for (let hash = defaultTip; hash && parentsOf.has(hash) && !lineage.has(hash);) {
    lineage.add(hash);
    order.push(hash);
    hash = parentsOf.get(hash)[0];
  }

  const ancestors = (tips, stopAt) => {
    const seen = new Set();
    const stack = tips.filter((hash) => parentsOf.has(hash));
    while (stack.length > 0) {
      const hash = stack.pop();
      if (seen.has(hash) || stopAt.has(hash)) continue;
      seen.add(hash);
      for (const parent of parentsOf.get(hash)) if (parentsOf.has(parent)) stack.push(parent);
    }
    return seen;
  };

  const fromDefault = ancestors([defaultTip], new Set());
  const branches = [];
  for (const branch of branchTips) {
    const hashes = ancestors([branch.tip], fromDefault);
    if (hashes.size > 0) branches.push({ name: branch.name, isLocal: branch.isLocal, hashes });
  }

  // 古いマージから順に、そのマージが初めて取り込んだコミットを割り当てる（件名から名前が取れないものも、
  // 後のマージに取られないよう割り当て済みにする）。
  const claimed = new Set();
  const mergeAttributions = [];
  for (const hash of [...order].reverse()) {
    const parents = parentsOf.get(hash);
    if (parents.length < 2) continue;
    const hashes = ancestors(parents.slice(1), new Set([...lineage, ...claimed]));
    for (const taken of hashes) claimed.add(taken);
    const name = branchNameFromMergeSubject(subjectOf.get(hash));
    if (name && hashes.size > 0) mergeAttributions.push({ name, hashes });
  }
  return { lineage, branches, mergeAttributions };
}

/** コードユニット順の比較（ロケールに依存しない）。 */
export function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 生レコード1件をコミット行（キーの順序は契約）にする。
 * changes を渡せばそれを使う（前の出力から引き継いだ numstat の集計）。省けば record.numstat から数える。
 */
export function buildCommitLine(record, { repoId, hint, changes }) {
  const { subject, body, bodyTruncated, fullBody } = splitMessage(record.message);
  const isMerge = record.parents.length >= 2;
  const { isRevert, revertedHash } = detectRevert(subject, fullBody);
  return {
    repo: repoId,
    hash: record.hash,
    parents: record.parents,
    authorDate: record.authorDate,
    commitDate: record.commitDate,
    authorName: record.authorName,
    authorEmail: record.authorEmail,
    branchHint: hint.hint,
    branches: hint.branches,
    hintSource: hint.source,
    decorations: parseDecorations(record.decorations),
    subject,
    body,
    bodyTruncated,
    isMerge,
    isRevert,
    revertedHash,
    cherryPickedFrom: detectCherryPick(fullBody),
    // マージは差分を持たせない（個別コミットと二重計上されて作業量の実感が狂う）。
    changes: isMerge ? null : (changes ?? parseNumstat(record.numstat)),
    refs: extractReferences(subject + "\n" + fullBody),
  };
}

/** 新しい順（作者日時）、同時刻はハッシュ昇順。同じ入力から常に同じ並びになる。 */
export function sortCommitLines(lines) {
  return [...lines].sort(
    (a, b) => Date.parse(b.authorDate) - Date.parse(a.authorDate) || compareText(a.hash, b.hash),
  );
}

export function serializeJsonl(lines) {
  return lines.map((line) => JSON.stringify(line) + "\n").join("");
}

export function serializeManifest(manifest) {
  return JSON.stringify(manifest, null, 2) + "\n";
}

// ---- remote URL・リポ識別子 -------------------------------------------------

const SCP_LIKE = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/;
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * remote の URL を `host/path` に正規化する（ssh 形式・https 形式のどちらも同じになる）。
 * ホストは小文字、ポートと認証情報は捨て、末尾の `.git` と `/` を除く。サブグループはパス全体を保つ。
 * ホストを持たない URL（ローカルパス・file://）は null。
 */
export function normalizeRemoteUrl(url) {
  const text = String(url ?? "").trim();
  if (!text) return null;
  let host;
  let rawPath;
  if (SCHEME_URL.test(text)) {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      return null;
    }
    if (!parsed.hostname || parsed.protocol === "file:") return null;
    host = parsed.hostname;
    rawPath = safeDecode(parsed.pathname);
  } else {
    const match = SCP_LIKE.exec(text);
    // `C:\repo` のような Windows のドライブ表記は scp 形式ではない。
    if (!match || match[1].length < 2) return null;
    host = match[1];
    rawPath = match[2];
  }
  const path = rawPath
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/(\.git\/?)+$/i, "")
    .replace(/\/+$/, "");
  if (!path) return null;
  return `${host.toLowerCase()}/${path}`.toLowerCase();
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** manifest に載せる remote URL。パスワードや token（URL に埋め込まれた認証情報）を落とす。 */
export function sanitizeRemoteUrl(url) {
  const text = String(url ?? "").trim();
  if (!SCHEME_URL.test(text)) return text;
  try {
    const parsed = new URL(text);
    parsed.password = "";
    if (parsed.protocol === "http:" || parsed.protocol === "https:") parsed.username = "";
    return parsed.toString();
  } catch {
    return text.replace(/\/\/[^/@]*@/, "//");
  }
}

/** ホスト種別。設定の指定が最優先、無ければホスト名から推定し、分からなければ unknown。 */
export function inferHostKind(normalized, override) {
  if (override) return override;
  if (!normalized) return "unknown";
  const host = normalized.split("/")[0];
  if (host === "github.com") return "github";
  if (host === "gitlab.com" || host.startsWith("gitlab.")) return "gitlab";
  return "unknown";
}

/** Web の基底 URL。設定の指定が最優先、無ければ種別が分かっているときだけ `https://host/path`。 */
export function inferBaseUrl(normalized, hostKind, override) {
  if (override) return String(override).replace(/\/+$/, "");
  if (!normalized || hostKind === "unknown") return null;
  return `https://${normalized}`;
}

/** remote が取れれば正規化した `host/path`、無ければローカルパスのハッシュ。 */
export function repoIdentifier(normalizedRemote, absolutePath) {
  if (normalizedRemote) return normalizedRemote;
  const key = absolutePath.replaceAll("\\", "/").toLowerCase();
  return "local-" + createHash("sha256").update(key).digest("hex").slice(0, 12);
}

/** 識別子から JSONL のファイル名を作る（Windows でも安全な文字だけ。衝突を避けるためハッシュを足す）。 */
export function jsonlFileName(repoId) {
  const slug = repoId.replace(/[^a-z0-9._-]+/g, "_").slice(0, 60);
  const hash = createHash("sha256").update(repoId).digest("hex").slice(0, 8);
  return `repos/${slug}-${hash}.jsonl`;
}

/** 参照一覧のダイジェスト。一致したリポは再生成を飛ばせる。出力の中身に効く入力をすべて含める。 */
export function computeRefDigest(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
