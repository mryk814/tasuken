/**
 * git 作業ログからの最小の git 操作（#885: fetch と安全なブランチ切り替え）。
 *
 * - 範囲は fetch（リモート情報の取得）とブランチ切り替え（checkout / switch）だけ。
 *   commit・merge・pull・push・force checkout は一切行わない。
 * - 作業ツリーに未コミットの変更や進行中の merge / rebase / cherry-pick 等があるときは、
 *   git switch を呼ばず理由を返して止める。
 * - 子プロセスの git は対話プロンプトを無効化（GIT_TERMINAL_PROMPT=0 / GCM_INTERACTIVE=never）し、
 *   認証待ちでハングしないように時間上限を付ける。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type {
  GitWorklogBranchEntry,
  GitWorklogCheckoutErrorCode,
  GitWorklogCheckoutRequest,
  GitWorklogFetchItemResult,
  GitWorklogRepoBranches,
  GitWorklogWorktreeState,
} from "../../shared/ipc/contracts.ts";

const DEFAULT_LOCAL_TIMEOUT_MS = 15_000;
const DEFAULT_FETCH_TIMEOUT_MS = 25_000;

const GIT_BASE_ARGS = [
  "--no-pager",
  "-c",
  "core.quotepath=off",
  "-c",
  "color.ui=false",
];

const IN_PROGRESS_MARKERS: ReadonlyArray<{ marker: string; operation: string; label: string }> = [
  { marker: "MERGE_HEAD", operation: "merge", label: "マージ" },
  { marker: "REBASE_HEAD", operation: "rebase", label: "リベース" },
  { marker: "rebase-merge", operation: "rebase", label: "リベース" },
  { marker: "rebase-apply", operation: "rebase", label: "リベース" },
  { marker: "CHERRY_PICK_HEAD", operation: "cherry-pick", label: "チェリーピック" },
  { marker: "REVERT_HEAD", operation: "revert", label: "リバート" },
  { marker: "BISECT_LOG", operation: "bisect", label: "バイセクト" },
];

export interface GitCommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError: Error | null;
  timedOut: boolean;
}

export interface GitRepoOpsOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function buildGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // 親の git フック等が別リポを指す環境変数を引き継がない。
    if (!key.startsWith("GIT_")) sanitized[key] = value;
  }
  return {
    ...sanitized,
    LC_ALL: "C",
    LANG: "C",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
}

export function runGitCommand(
  cwd: string,
  args: string[],
  { env = process.env, timeoutMs = DEFAULT_LOCAL_TIMEOUT_MS }: GitRepoOpsOptions = {},
): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    const finish = (code: number | null, spawnError: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const decoder = new TextDecoder("utf-8", { fatal: false });
      resolve({
        ok: !spawnError && !timedOut && code === 0,
        code,
        stdout: decoder.decode(Buffer.concat(stdout)),
        stderr: decoder.decode(Buffer.concat(stderr)),
        spawnError,
        timedOut,
      });
    };

    let child;
    try {
      child = spawn("git", [...GIT_BASE_ARGS, ...args], {
        cwd,
        env: buildGitEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        ok: false,
        code: null,
        stdout: "",
        stderr: "",
        spawnError: error instanceof Error ? error : new Error(String(error)),
        timedOut: false,
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => finish(code, null));
  });
}

function summarizeGitError(result: GitCommandResult, fallback: string): string {
  if (result.spawnError) return "git を実行できません。";
  if (result.timedOut) return "git の実行が時間内に終わりませんでした。";
  const lines = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const picked =
    lines.find((line) => /^fatal:|^error:/i.test(line)) ?? lines[lines.length - 1] ?? "";
  if (!picked) return fallback;
  return picked.length > 220 ? `${picked.slice(0, 217)}...` : picked;
}

/** ブランチ名として危険・不正な文字を弾く（オプション誤認の `-` 始まり等）。 */
export function isSafeBranchName(name: string): boolean {
  if (!name || name !== name.trim()) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) {
    return false;
  }
  if (name.includes("..") || name.includes("@{") || name.includes("//") || name.endsWith(".lock")) {
    return false;
  }
  // 制御文字・空白・git ref 禁止文字（~ ^ : ? * [ \）を拒否する。
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return !/[~^:?*[\\]/.test(name);
}

/** `git status --porcelain=v1 -z` の出力から tracked 変更件数と未追跡件数を数える。 */
export function parsePorcelainStatusZ(output: string): {
  dirtyCount: number;
  untrackedCount: number;
} {
  let dirtyCount = 0;
  let untrackedCount = 0;
  const tokens = output.split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 3) continue;
    const x = token[0];
    const y = token[1];
    if (x === "?" && y === "?") {
      untrackedCount += 1;
      continue;
    }
    if (x === "!" && y === "!") continue;
    dirtyCount += 1;
    // rename / copy は次の NUL 区切りに元のパスが続くので 1 つ飛ばす。
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      index += 1;
    }
  }
  return { dirtyCount, untrackedCount };
}

/** リポの作業ツリー状態を調べ、安全にブランチを切り替えられるかを返す。 */
export async function inspectRepoWorktree(
  repoPath: string,
  options: GitRepoOpsOptions = {},
): Promise<GitWorklogWorktreeState> {
  if (!fs.existsSync(repoPath)) {
    throw new Error("リポのフォルダーが見つかりません。");
  }
  const gitDirRes = await runGitCommand(repoPath, ["rev-parse", "--git-dir"], options);
  if (!gitDirRes.ok) {
    throw new Error(summarizeGitError(gitDirRes, "git リポジトリではありません。"));
  }
  const gitDir = path.resolve(repoPath, gitDirRes.stdout.trim());

  let inProgressOperation: string | null = null;
  let inProgressLabel: string | null = null;
  for (const item of IN_PROGRESS_MARKERS) {
    if (fs.existsSync(path.join(gitDir, item.marker))) {
      inProgressOperation = item.operation;
      inProgressLabel = item.label;
      break;
    }
  }

  const statusRes = await runGitCommand(
    repoPath,
    ["status", "--porcelain=v1", "-z"],
    options,
  );
  if (!statusRes.ok) {
    throw new Error(summarizeGitError(statusRes, "作業ツリーの状態を取得できませんでした。"));
  }
  const { dirtyCount, untrackedCount } = parsePorcelainStatusZ(statusRes.stdout);

  if (inProgressOperation && inProgressLabel) {
    return {
      canCheckout: false,
      dirtyCount,
      untrackedCount,
      inProgressOperation,
      blockedReason: `${inProgressLabel}が進行中のため、ブランチを切り替えられません。操作を完了または中止してからやり直してください。`,
    };
  }
  if (dirtyCount > 0) {
    return {
      canCheckout: false,
      dirtyCount,
      untrackedCount,
      inProgressOperation: null,
      blockedReason: `未コミットの変更が ${dirtyCount} 件あるため、ブランチを切り替えられません。コミットまたは退避してからやり直してください。`,
    };
  }
  return {
    canCheckout: true,
    dirtyCount: 0,
    untrackedCount,
    inProgressOperation: null,
    blockedReason: null,
  };
}

/** ローカル・リモート追跡ブランチ一覧と作業ツリー安全状態を返す。 */
export async function listRepoBranches(
  repoPath: string,
  options: GitRepoOpsOptions = {},
): Promise<GitWorklogRepoBranches> {
  const worktree = await inspectRepoWorktree(repoPath, options);
  const [symRes, headRes, refsRes] = await Promise.all([
    runGitCommand(repoPath, ["symbolic-ref", "--short", "-q", "HEAD"], options),
    runGitCommand(repoPath, ["rev-parse", "--short", "-q", "HEAD"], options),
    runGitCommand(
      repoPath,
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)%09%(refname:short)%09%(objectname:short)%09%(committerdate:iso-strict)%09%(symref)%09%(upstream:short)%09%(contents:subject)",
        "refs/heads",
        "refs/remotes",
      ],
      options,
    ),
  ]);
  if (!refsRes.ok) {
    throw new Error(summarizeGitError(refsRes, "ブランチ一覧を取得できませんでした。"));
  }

  const currentBranch = symRes.ok && symRes.stdout.trim() ? symRes.stdout.trim() : null;
  const headHash = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null;
  const detached = currentBranch === null && headHash !== null;

  const local: GitWorklogBranchEntry[] = [];
  const remote: GitWorklogBranchEntry[] = [];

  for (const rawLine of refsRes.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 7) continue;
    const [refname, , objectShort, committerDate, symref, upstreamShort] = parts;
    const subject = parts.slice(6).join("\t").trim();

    if (refname.startsWith("refs/heads/")) {
      const name = refname.slice("refs/heads/".length);
      local.push({
        name,
        kind: "local",
        current: !detached && currentBranch === name,
        remote: null,
        shortName: name,
        headHash: objectShort,
        committerDate,
        subject,
        upstream: upstreamShort || null,
      });
    } else if (refname.startsWith("refs/remotes/")) {
      // origin/HEAD のようなシンボリック参照は一覧から外す。
      if (symref || refname.endsWith("/HEAD")) continue;
      const full = refname.slice("refs/remotes/".length);
      const slash = full.indexOf("/");
      if (slash <= 0 || slash === full.length - 1) continue;
      const remoteName = full.slice(0, slash);
      const shortName = full.slice(slash + 1);
      remote.push({
        name: full,
        kind: "remote",
        current: false,
        remote: remoteName,
        shortName,
        headHash: objectShort,
        committerDate,
        subject,
        upstream: null,
      });
    }
  }

  // 今のブランチを先頭に置き、残りは最終コミット日時（新しい順）を保つ。
  local.sort((a, b) => (a.current === b.current ? 0 : a.current ? -1 : 1));

  return {
    repoPath,
    currentBranch,
    detached,
    headHash,
    worktree,
    local,
    remote,
  };
}

/** 1 リポのリモート情報を取得（git fetch --all --prune）する。リモート未設定は skipped。 */
export async function fetchRepo(
  repoPath: string,
  options: GitRepoOpsOptions = {},
): Promise<GitWorklogFetchItemResult> {
  if (!fs.existsSync(repoPath)) {
    return { repoPath, ok: false, skipped: false, error: "リポのフォルダーが見つかりません。" };
  }
  const remotesRes = await runGitCommand(repoPath, ["remote"], {
    env: options.env,
    timeoutMs: DEFAULT_LOCAL_TIMEOUT_MS,
  });
  if (!remotesRes.ok) {
    return {
      repoPath,
      ok: false,
      skipped: false,
      error: summarizeGitError(remotesRes, "リモートを確認できませんでした。"),
    };
  }
  if (!remotesRes.stdout.trim()) {
    return { repoPath, ok: true, skipped: true, error: null };
  }
  const fetchRes = await runGitCommand(repoPath, ["fetch", "--all", "--prune"], {
    env: options.env,
    timeoutMs: options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
  });
  if (fetchRes.timedOut) {
    return {
      repoPath,
      ok: false,
      skipped: false,
      error: "リモートからの取得が時間内に終わりませんでした。",
    };
  }
  if (!fetchRes.ok) {
    return {
      repoPath,
      ok: false,
      skipped: false,
      error: summarizeGitError(fetchRes, "リモートから取得できませんでした。"),
    };
  }
  return { repoPath, ok: true, skipped: false, error: null };
}

export interface CheckoutRepoOutcome {
  ok: boolean;
  repoPath: string;
  branch: string | null;
  errorCode: GitWorklogCheckoutErrorCode | null;
  error: string | null;
}

/** 安全確認を行ったうえで、ローカルまたはリモート追跡ブランチへ切り替える。 */
export async function checkoutRepoBranch(
  request: GitWorklogCheckoutRequest,
  options: GitRepoOpsOptions = {},
): Promise<CheckoutRepoOutcome> {
  const { repoPath, branch, kind } = request;
  const fail = (
    errorCode: GitWorklogCheckoutErrorCode,
    error: string,
    current: string | null = null,
  ): CheckoutRepoOutcome => ({
    ok: false,
    repoPath,
    branch: current,
    errorCode,
    error,
  });

  if ((kind !== "local" && kind !== "remote") || !isSafeBranchName(branch)) {
    return fail("invalid_branch", "ブランチ名が正しくありません。");
  }

  let worktree: GitWorklogWorktreeState;
  try {
    worktree = await inspectRepoWorktree(repoPath, options);
  } catch (error) {
    return fail("git_error", error instanceof Error ? error.message : String(error));
  }

  if (!worktree.canCheckout) {
    return fail(
      worktree.inProgressOperation ? "in_progress_operation" : "dirty_worktree",
      worktree.blockedReason ?? "作業ツリーが安全な状態ではないため、切り替えを中止しました。",
    );
  }

  const symRes = await runGitCommand(repoPath, ["symbolic-ref", "--short", "-q", "HEAD"], options);
  const currentBranch = symRes.ok && symRes.stdout.trim() ? symRes.stdout.trim() : null;

  let targetLocalBranch: string;
  let switchArgs: string[];

  if (kind === "local") {
    if (currentBranch === branch) {
      return fail("already_on_branch", `すでに「${branch}」にいます。`, branch);
    }
    const existsRes = await runGitCommand(
      repoPath,
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      options,
    );
    if (!existsRes.ok) {
      return fail("not_found", `ローカルブランチ「${branch}」が見つかりません。`);
    }
    targetLocalBranch = branch;
    switchArgs = ["switch", branch];
  } else {
    const slash = branch.indexOf("/");
    if (slash <= 0 || slash === branch.length - 1) {
      return fail("invalid_branch", "リモートブランチ名が正しくありません。");
    }
    const shortName = branch.slice(slash + 1);
    if (!isSafeBranchName(shortName)) {
      return fail("invalid_branch", "リモートブランチ名が正しくありません。");
    }
    const remoteExists = await runGitCommand(
      repoPath,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${branch}`],
      options,
    );
    if (!remoteExists.ok) {
      return fail(
        "not_found",
        `リモートブランチ「${branch}」が見つかりません。先に更新（fetch）してください。`,
      );
    }
    const localExists = await runGitCommand(
      repoPath,
      ["show-ref", "--verify", "--quiet", `refs/heads/${shortName}`],
      options,
    );
    if (localExists.ok) {
      return fail(
        "branch_exists",
        `ローカルブランチ「${shortName}」がすでにあります。ローカル側を選んで切り替えてください。`,
      );
    }
    targetLocalBranch = shortName;
    switchArgs = ["switch", "--track", "-c", shortName, `refs/remotes/${branch}`];
  }

  const switchRes = await runGitCommand(repoPath, switchArgs, options);
  if (!switchRes.ok) {
    const stderrLower = switchRes.stderr.toLowerCase();
    if (stderrLower.includes("untracked working tree files would be overwritten")) {
      return fail(
        "untracked_conflict",
        "未追跡のファイルが切り替え先のブランチと重なるため、切り替えを中止しました。",
      );
    }
    if (stderrLower.includes("local changes to the following files would be overwritten")) {
      return fail(
        "dirty_worktree",
        "未コミットの変更が切り替え先のブランチと重なるため、切り替えを中止しました。",
      );
    }
    return fail("git_error", summarizeGitError(switchRes, "ブランチを切り替えられませんでした。"));
  }

  return {
    ok: true,
    repoPath,
    branch: targetLocalBranch,
    errorCode: null,
    error: null,
  };
}
