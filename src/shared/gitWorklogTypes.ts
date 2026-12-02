/**
 * git 作業ログの射影の形（#834〜#836）。読み取り器（tools/git-worklog）が書く manifest.json と
 * リポ別 JSONL のうち、本体が知っている項目だけ。IPC の契約（ipc/contracts.ts）はここを再び export する。
 */

/** manifest のリポ 1 件。status=error のリポはコミットを持たず、error に理由がある（git が無い、パスが無い等）。 */
export interface GitWorklogManifestRepo {
  id: string;
  name: string;
  path: string;
  remoteUrl: string | null;
  hostKind: string;
  baseUrl: string | null;
  defaultBranch: string | null;
  status: "ok" | "error";
  error: string | null;
  commitCount: number;
}

export interface GitWorklogManifest {
  schemaVersion: number;
  generatedAt: string;
  windowStart: string;
  repos: GitWorklogManifestRepo[];
  /** 同じリポを別の場所に clone して登録したもの。代表 1 つに畳んだ残り。 */
  duplicates: Array<{ id: string; path: string; duplicateOf: string }>;
}

export interface GitWorklogReference {
  /** number: #12、mr: !12、url: 生の URL。 */
  kind: string;
  raw: string;
  id: number | string | null;
}

/** コミット 1 件。読み取り器の行（1 行 1 コミット）のうち、本体が知っている項目だけ（未知の項目は捨てる）。 */
export interface GitWorklogCommit {
  repo: string;
  hash: string;
  parents: string[];
  authorDate: string;
  commitDate: string;
  authorName: string;
  authorEmail: string;
  branchHint: string | null;
  branches: string[];
  hintSource: string | null;
  decorations: string[];
  subject: string;
  body: string;
  bodyTruncated: boolean;
  isMerge: boolean;
  isRevert: boolean;
  revertedHash: string | null;
  cherryPickedFrom: string | null;
  /** マージは null（個別コミットと二重に数えない）。 */
  changes: { files: number; added: number; deleted: number; binary: number } | null;
  refs: GitWorklogReference[];
}

/** ブランチ一覧の 1 件（#885）。ローカルとリモート追跡の両方を同じ形で返す。 */
export interface GitWorklogBranchEntry {
  /** ローカルは "main"、リモート追跡は "origin/main"。 */
  name: string;
  kind: "local" | "remote";
  /** 今の HEAD が指すローカルブランチだけ true。 */
  current: boolean;
  /** リモート追跡ブランチのときの remote 名（例: "origin"）。ローカルは null。 */
  remote: string | null;
  /** リモート追跡ブランチから remote/ を外した短い名前。ローカルは name と同じ。 */
  shortName: string;
  /** コミットの短縮ハッシュ。 */
  headHash: string;
  /** 最終コミット日時（ISO 8601）。 */
  committerDate: string;
  /** 最終コミットの件名（1 行）。 */
  subject: string;
  /** ローカルブランチの上流（例: "origin/main"）。無ければ null。 */
  upstream: string | null;
}

/** ブランチ切り替え前の作業ツリー安全状態（#885）。 */
export interface GitWorklogWorktreeState {
  /** checkout を安全に実行できるか（未コミット変更も進行中操作も無い）。 */
  canCheckout: boolean;
  /** 未コミット変更（staged / unstaged / unmerged）がある tracked ファイル数。 */
  dirtyCount: number;
  /** 未追跡（untracked）ファイル数。 */
  untrackedCount: number;
  /** 進行中の操作（"merge" | "rebase" | "cherry-pick" | "revert" | "bisect" 等）。無ければ null。 */
  inProgressOperation: string | null;
  /** canCheckout が false のときの理由（本人向けの日本語）。 */
  blockedReason: string | null;
}

/** リポ 1 件のブランチ一覧と作業ツリー状態（#885）。 */
export interface GitWorklogRepoBranches {
  repoPath: string;
  /** 今のブランチ名。detached HEAD のときは null。 */
  currentBranch: string | null;
  detached: boolean;
  headHash: string | null;
  worktree: GitWorklogWorktreeState;
  local: GitWorklogBranchEntry[];
  remote: GitWorklogBranchEntry[];
}

/** fetch 1 リポ分の結果（#885）。失敗しても他リポは止めずここに並べる。 */
export interface GitWorklogFetchItemResult {
  repoPath: string;
  ok: boolean;
  /** リモート未設定で fetch を省いたか。 */
  skipped: boolean;
  error: string | null;
}

export interface GitWorklogCheckoutRequest {
  repoPath: string;
  /** 切り替え先。local のときは "main"、remote のときは "origin/feat"。 */
  branch: string;
  kind: "local" | "remote";
}

export type GitWorklogCheckoutErrorCode =
  | "not_configured"
  | "invalid_branch"
  | "dirty_worktree"
  | "in_progress_operation"
  | "already_on_branch"
  | "branch_exists"
  | "untracked_conflict"
  | "not_found"
  | "git_error";
