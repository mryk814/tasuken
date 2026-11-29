/**
 * git 作業ログの置き場（#835 段2）。
 *
 * 射影は git から何度でも作り直せる派生物なので、Tasken の本データ（SQLite・添付・バックアップの対象）とは
 * 分け、プロファイル（userData。仕事とプライベートで別）の下に置く:
 *
 *   <userData>/git-worklog/repos.json          対象リポの設定（本人が登録する。消すと登録が消える）
 *   <userData>/git-worklog/cache/manifest.json 射影（丸ごと消しても次の更新で作り直す）
 *   <userData>/git-worklog/cache/repos/*.jsonl
 *   <userData>/git-worklog/export-state/       同期フォルダへ書き出したコミットの貯め（#854。キャッシュではない）
 *
 * 読み取り器は「設定ファイル」と「出力先」を引数で受け取るだけで、置き場を知らない。どこへ書くかは
 * ここの「置き場（target）」だけが決める。View は viewTarget だけを読む。別の出力先（#854 の同期フォルダー等）は
 * targets に 1 件足せば、読み取り器と View を変えずに同じ更新で書かれる。
 */

import path from "node:path";

/** 読み取り器の 1 回の呼び出しが読む設定と、書く場所。 */
export interface GitWorklogTarget {
  /** 置き場の名前（状態と記録に出す）。 */
  id: string;
  /** 対象リポの設定ファイル（読み取り器の --config）。 */
  configPath: string;
  /** manifest.json と repos/*.jsonl を書く場所（読み取り器の --out）。 */
  outDir: string;
}

export interface GitWorklogPlacement {
  /** 本人が登録する対象リポの設定。プロファイルに 1 つ。 */
  configPath: string;
  /** View が読む置き場。 */
  viewTarget: GitWorklogTarget;
  /** 更新のたびに読み取り器を走らせる置き場の全部（viewTarget を含む。1 つずつ順に走らせる）。 */
  targets: GitWorklogTarget[];
}

export const GIT_WORKLOG_DIRECTORY = "git-worklog";
export const GIT_WORKLOG_PROFILE_CACHE_TARGET = "profile-cache";

export function resolveGitWorklogPlacement({
  userDataPath,
}: {
  userDataPath: string;
}): GitWorklogPlacement {
  const root = path.join(userDataPath, GIT_WORKLOG_DIRECTORY);
  const configPath = path.join(root, "repos.json");
  const viewTarget: GitWorklogTarget = {
    id: GIT_WORKLOG_PROFILE_CACHE_TARGET,
    configPath,
    outDir: path.join(root, "cache"),
  };
  return { configPath, viewTarget, targets: [viewTarget] };
}

/** 読み取り器を子プロセスで起こすための実行ファイル・CLI・環境変数。 */
export interface GitWorklogReaderCommand {
  execPath: string;
  cliPath: string;
  env: Record<string, string>;
}

/**
 * 読み取り器の呼び方。本体とはコマンドラインの境界だけでつなぐ（ライブラリとして import しない）。
 *
 * node は同梱しないので、Tasken 自身（electron.exe / Tasken.exe）を ELECTRON_RUN_AS_NODE で node として使う
 * （配布版は fuse を変えていないので使える）。CLI は配布版では asar の外（extraResources の
 * resources/git-worklog/）に置く。開発中はリポジトリの tools/git-worklog/ をそのまま使う。
 */
export function resolveGitWorklogReader({
  isPackaged,
  resourcesPath,
  appPath,
  execPath,
}: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  execPath: string;
}): GitWorklogReaderCommand {
  return {
    execPath,
    cliPath: isPackaged
      ? path.join(resourcesPath, "git-worklog", "cli.mjs")
      : path.join(appPath, "tools", "git-worklog", "cli.mjs"),
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}
