import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { nodeExecPath } from "./helpers/childProcessNode.mjs";
import { resolveGitWorklogPlacement } from "../src/main/services/gitWorklogPlacement.ts";
import {
  checkoutRepoBranch,
  fetchRepo,
  inspectRepoWorktree,
  isSafeBranchName,
  parsePorcelainStatusZ,
} from "../src/main/services/gitWorklogRepoOps.ts";
import { GitWorklogService, writeGitWorklogConfig } from "../src/main/services/gitWorklogService.ts";

const CLI = fileURLToPath(new URL("../tools/git-worklog/cli.mjs", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-git-worklog-repo-ops-"));
let serial = 0;

after(() => {
  const unlock = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) unlock(full);
      else fs.chmodSync(full, 0o666);
    }
  };
  try {
    unlock(root);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows の読み取り専用オブジェクト解除漏れがあっても一時領域の掃除に委ねる。
  }
});

function gitEnv() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "Test User",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test User",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: gitEnv(),
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function makeTempDir(prefix) {
  serial += 1;
  const dir = path.join(root, `${prefix}-${serial}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function createServiceForRepos(repos) {
  const userDataPath = makeTempDir("profile");
  const placement = resolveGitWorklogPlacement({ userDataPath });
  writeGitWorklogConfig(placement.configPath, {
    windowDays: 30,
    repos: repos.map((repoPath) => ({
      path: repoPath,
      name: null,
      hostKind: null,
      baseUrl: null,
      syncExport: false,
    })),
  });
  return new GitWorklogService({
    resolvePlacement: () => placement,
    reader: { execPath: nodeExecPath, cliPath: CLI, env: {} },
  });
}

function setupRemoteAndClones() {
  const bareDir = makeTempDir("remote.git");
  git(bareDir, ["init", "--bare", "--initial-branch=main"]);

  const pusherDir = makeTempDir("pusher");
  git(pusherDir, ["clone", bareDir, "."]);
  git(pusherDir, ["checkout", "-B", "main"]);
  fs.writeFileSync(path.join(pusherDir, "README.md"), "initial\n", "utf8");
  git(pusherDir, ["add", "README.md"]);
  git(pusherDir, ["commit", "-m", "initial commit"]);
  git(pusherDir, ["push", "-u", "origin", "main"]);

  const localDir = makeTempDir("local");
  git(localDir, ["clone", bareDir, "."]);

  return { bareDir, pusherDir, localDir };
}

test("isSafeBranchName と parsePorcelainStatusZ の基本判定", () => {
  assert.equal(isSafeBranchName("main"), true);
  assert.equal(isSafeBranchName("feat/885-fetch"), true);
  assert.equal(isSafeBranchName("origin/release-1.2"), true);
  assert.equal(isSafeBranchName("-f"), false);
  assert.equal(isSafeBranchName("--force"), false);
  assert.equal(isSafeBranchName("a..b"), false);
  assert.equal(isSafeBranchName("feat name"), false);
  assert.equal(isSafeBranchName(""), false);

  const parsed = parsePorcelainStatusZ(
    " M src/a.ts\0A  src/b.ts\0R  src/new.ts\0src/old.ts\0?? untracked.txt\0!! ignored.log\0",
  );
  assert.deepEqual(parsed, { dirtyCount: 3, untrackedCount: 1 });
});

test("fetch → 射影更新 → リモートブランチ切替 → 同一コミット別ブランチ切替の一連の動作", async () => {
  const { pusherDir, localDir } = setupRemoteAndClones();
  const service = createServiceForRepos([localDir]);

  // 初期状態を読む
  await service.update({ reason: "initial" });
  const initialProjection = service.read();
  assert.equal(initialProjection.commits.length, 1);
  assert.equal(initialProjection.commits[0].subject, "initial commit");

  // 別クローンからリモートへ新ブランチと新コミットを push
  git(pusherDir, ["checkout", "-b", "feat/remote-branch"]);
  fs.writeFileSync(path.join(pusherDir, "feature.txt"), "from remote\n", "utf8");
  git(pusherDir, ["add", "feature.txt"]);
  git(pusherDir, ["commit", "-m", "remote feature commit"]);
  git(pusherDir, ["push", "-u", "origin", "feat/remote-branch"]);

  // service.fetch() でリモート取得＋射影更新
  const fetchRes = await service.fetch();
  assert.equal(fetchRes.results.length, 1);
  assert.equal(fetchRes.results[0].ok, true);
  assert.equal(fetchRes.results[0].skipped, false);

  const afterFetch = service.read();
  assert.ok(
    afterFetch.commits.some((commit) => commit.subject === "remote feature commit"),
    "fetch 後の射影にリモートの新コミットが現れること",
  );

  // listBranches でローカルとリモート追跡ブランチが取れること（origin/HEAD は除く）
  const branches = await service.listBranches(localDir);
  assert.equal(branches.currentBranch, "main");
  assert.equal(branches.detached, false);
  assert.equal(branches.worktree.canCheckout, true);
  assert.ok(branches.local.some((entry) => entry.name === "main" && entry.current));
  assert.ok(
    branches.remote.some(
      (entry) =>
        entry.name === "origin/feat/remote-branch" &&
        entry.remote === "origin" &&
        entry.shortName === "feat/remote-branch",
    ),
  );
  assert.equal(
    branches.remote.some((entry) => entry.name.endsWith("/HEAD")),
    false,
    "origin/HEAD シンボリック参照は一覧に出さない",
  );

  // リモート追跡ブランチへ切り替え（ローカル追跡ブランチ作成＋射影更新）
  const checkoutRemote = await service.checkout({
    repoPath: localDir,
    branch: "origin/feat/remote-branch",
    kind: "remote",
  });
  assert.equal(checkoutRemote.ok, true);
  assert.equal(checkoutRemote.branch, "feat/remote-branch");
  assert.equal(git(localDir, ["symbolic-ref", "--short", "HEAD"]), "feat/remote-branch");
  assert.ok(
    service
      .read()
      .commits.some(
        (commit) =>
          commit.subject === "remote feature commit" &&
          commit.decorations.includes("HEAD") &&
          commit.decorations.includes("feat/remote-branch"),
      ),
    "切り替え後の射影で新ブランチの先端コミットに HEAD とブランチ名が反映されること",
  );

  // 既にローカルにあるブランチを remote 種別で再作成しようとしたら明確に止める
  const duplicateRemote = await service.checkout({
    repoPath: localDir,
    branch: "origin/feat/remote-branch",
    kind: "remote",
  });
  assert.equal(duplicateRemote.ok, false);
  assert.equal(duplicateRemote.errorCode, "branch_exists");

  // ローカル main へ戻すと HEAD が initial commit 側へ移ること
  const backToMain = await service.checkout({
    repoPath: localDir,
    branch: "main",
    kind: "local",
  });
  assert.equal(backToMain.ok, true);
  assert.equal(git(localDir, ["symbolic-ref", "--short", "HEAD"]), "main");
  assert.ok(
    service
      .read()
      .commits.some(
        (commit) =>
          commit.subject === "initial commit" &&
          commit.decorations.includes("HEAD") &&
          commit.decorations.includes("main"),
      ),
    "main へ戻した後の射影で initial commit に HEAD が反映されること",
  );
});

test("未コミット変更・merge 中・rebase 中・未追跡ファイル衝突では無言で切り替えず理由を返して止める", async () => {
  const { localDir } = setupRemoteAndClones();
  git(localDir, ["checkout", "-b", "other"]);
  fs.writeFileSync(path.join(localDir, "other-only.txt"), "from other\n", "utf8");
  fs.writeFileSync(path.join(localDir, "README.md"), "other branch edit\n", "utf8");
  git(localDir, ["add", "."]);
  git(localDir, ["commit", "-m", "other commit"]);
  git(localDir, ["checkout", "main"]);

  // 1. tracked ファイルの未コミット変更（unstaged）
  fs.writeFileSync(path.join(localDir, "README.md"), "dirty edit\n", "utf8");
  const dirtyState = await inspectRepoWorktree(localDir);
  assert.equal(dirtyState.canCheckout, false);
  assert.equal(dirtyState.dirtyCount, 1);
  assert.match(dirtyState.blockedReason ?? "", /未コミットの変更/);

  const dirtyCheckout = await checkoutRepoBranch({
    repoPath: localDir,
    branch: "other",
    kind: "local",
  });
  assert.equal(dirtyCheckout.ok, false);
  assert.equal(dirtyCheckout.errorCode, "dirty_worktree");
  assert.equal(git(localDir, ["symbolic-ref", "--short", "HEAD"]), "main");
  assert.equal(fs.readFileSync(path.join(localDir, "README.md"), "utf8"), "dirty edit\n");

  // 2. staged 変更でも止まる
  git(localDir, ["add", "README.md"]);
  const stagedCheckout = await checkoutRepoBranch({
    repoPath: localDir,
    branch: "other",
    kind: "local",
  });
  assert.equal(stagedCheckout.ok, false);
  assert.equal(stagedCheckout.errorCode, "dirty_worktree");
  assert.equal(git(localDir, ["symbolic-ref", "--short", "HEAD"]), "main");

  // 元に戻す
  git(localDir, ["reset", "--hard", "HEAD"]);

  // 3. 未追跡ファイルが切り替え先と同名衝突する場合は止める（ファイルも壊さない）
  fs.writeFileSync(path.join(localDir, "other-only.txt"), "my untracked draft\n", "utf8");
  const untrackedConflict = await checkoutRepoBranch({
    repoPath: localDir,
    branch: "other",
    kind: "local",
  });
  assert.equal(untrackedConflict.ok, false);
  assert.equal(untrackedConflict.errorCode, "untracked_conflict");
  assert.equal(git(localDir, ["symbolic-ref", "--short", "HEAD"]), "main");
  assert.equal(
    fs.readFileSync(path.join(localDir, "other-only.txt"), "utf8"),
    "my untracked draft\n",
  );
  fs.unlinkSync(path.join(localDir, "other-only.txt"));

  // 4. マージ競合で進行中（MERGE_HEAD）のとき止める
  fs.writeFileSync(path.join(localDir, "README.md"), "main conflicting edit\n", "utf8");
  git(localDir, ["add", "README.md"]);
  git(localDir, ["commit", "-m", "main conflict commit"]);
  // グローバルの user.name / user.email が無い CI 環境でも競合で止まり MERGE_HEAD を作るよう env を渡す。
  const mergeAttempt = spawnSync("git", ["merge", "--no-ff", "other"], {
    cwd: localDir,
    windowsHide: true,
    env: gitEnv(),
  });
  assert.notEqual(mergeAttempt.status, 0, "競合でマージが止まる前提");
  assert.equal(
    fs.existsSync(path.join(localDir, ".git", "MERGE_HEAD")),
    true,
    "競合停止で MERGE_HEAD が作られていること",
  );

  const mergingState = await inspectRepoWorktree(localDir);
  assert.equal(mergingState.canCheckout, false);
  assert.equal(mergingState.inProgressOperation, "merge");
  assert.match(mergingState.blockedReason ?? "", /マージが進行中/);

  const mergingCheckout = await checkoutRepoBranch({
    repoPath: localDir,
    branch: "other",
    kind: "local",
  });
  assert.equal(mergingCheckout.ok, false);
  assert.equal(mergingCheckout.errorCode, "in_progress_operation");
  assert.equal(git(localDir, ["symbolic-ref", "--short", "HEAD"]), "main");

  git(localDir, ["merge", "--abort"]);

  // 5. rebase-merge ディレクトリが存在するリベース進行中も止める
  const rebaseDir = path.join(localDir, ".git", "rebase-merge");
  fs.mkdirSync(rebaseDir, { recursive: true });
  try {
    const rebaseCheckout = await checkoutRepoBranch({
      repoPath: localDir,
      branch: "other",
      kind: "local",
    });
    assert.equal(rebaseCheckout.ok, false);
    assert.equal(rebaseCheckout.errorCode, "in_progress_operation");
    assert.match(rebaseCheckout.error ?? "", /リベースが進行中/);
  } finally {
    fs.rmSync(rebaseDir, { recursive: true, force: true });
  }
});

test("リモート未設定のローカルリポは skipped で正常終了し、未登録リポへの操作は拒否する", async () => {
  const localOnly = makeTempDir("local-only");
  git(localOnly, ["init", "--initial-branch=main"]);
  fs.writeFileSync(path.join(localOnly, "a.txt"), "hello\n", "utf8");
  git(localOnly, ["add", "a.txt"]);
  git(localOnly, ["commit", "-m", "local init"]);

  const fetchOnly = await fetchRepo(localOnly);
  assert.deepEqual(fetchOnly, { repoPath: localOnly, ok: true, skipped: true, error: null });

  const unconfigured = makeTempDir("unconfigured");
  git(unconfigured, ["init", "--initial-branch=main"]);

  const service = createServiceForRepos([localOnly]);
  await assert.rejects(() => service.fetch({ repoPath: unconfigured }), /登録されていない/);
  await assert.rejects(() => service.listBranches(unconfigured), /登録されていない/);
  const deniedCheckout = await service.checkout({
    repoPath: unconfigured,
    branch: "main",
    kind: "local",
  });
  assert.equal(deniedCheckout.ok, false);
  assert.equal(deniedCheckout.errorCode, "not_configured");
});
