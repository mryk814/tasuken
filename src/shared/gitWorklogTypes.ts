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
