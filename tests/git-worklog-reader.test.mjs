import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { nodeExecPath } from "./helpers/childProcessNode.mjs";
import { BODY_MAX_CHARS } from "../tools/git-worklog/projection.mjs";
import { runWorklog } from "../tools/git-worklog/reader.mjs";

const SAMPLE_DIR = fileURLToPath(new URL("../tools/git-worklog/sample/", import.meta.url));
const CLI = fileURLToPath(new URL("../tools/git-worklog/cli.mjs", import.meta.url));
const NOW = new Date("2026-11-29T00:00:00Z");
const PATH_PLACEHOLDER = "<REPO_PATH>";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-git-worklog-"));
// git のオブジェクトは Windows では読み取り専用なので、書き込めるようにしてから消す。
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
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // 消えなくても、試験の実行ごとの一時フォルダーが後で掃除する。
  }
});

function git(cwd, args, { date, input } = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  Object.assign(env, {
    GIT_AUTHOR_NAME: "山田 太郎",
    GIT_AUTHOR_EMAIL: "taro@example.com",
    GIT_COMMITTER_NAME: "山田 太郎",
    GIT_COMMITTER_EMAIL: "taro@example.com",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  if (date) Object.assign(env, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  const result = spawnSync("git", args, { cwd, env, input, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function commitFile(cwd, file, content, message, date, extra = []) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-q", ...extra, "-m", message], { date });
  return git(cwd, ["rev-parse", "HEAD"]);
}

const lines = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}${i}\n`).join("");

/** GitLab 形式（サブグループの remote）のダミーリポ。日時を固定してあり、同じ手順なら同じハッシュになる。 */
function buildGitlabDummy(directory) {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "core.autocrlf", "false"]);
  git(directory, ["config", "commit.gpgsign", "false"]);
  git(directory, ["remote", "add", "origin", "git@gitlab.example.com:group/sub/proj.git"]);
  const shas = {};
  // 対象期間（90日）より前。出力に出ないこと。
  commitFile(directory, "README.md", "# proj\n", "古い初期コミット", "2026-07-01T10:00:00+09:00");
  fs.writeFileSync(path.join(directory, "logo.bin"), Buffer.from([0, 1, 2, 255, 0, 7]));
  fs.writeFileSync(path.join(directory, "parser.txt"), lines(5, "p"));
  git(directory, ["add", "."]);
  git(directory, ["commit", "-q", "-m", "Add parser (#34)"], { date: "2026-11-02T10:00:00+09:00" });
  shas.parser = git(directory, ["rev-parse", "HEAD"]);

  git(directory, ["switch", "-q", "-c", "release/1.0"]);
  shas.backport = commitFile(
    directory,
    "backport.txt",
    lines(2, "b"),
    "Backport fix",
    "2026-11-03T09:00:00+09:00",
  );
  git(directory, ["switch", "-q", "main"]);

  git(directory, ["switch", "-q", "-c", "feature/login"]);
  commitFile(
    directory,
    "login.txt",
    lines(10, "l"),
    "Add login form !12",
    "2026-11-03T10:00:00+09:00",
  );
  shas.loginFix = commitFile(
    directory,
    "login.txt",
    lines(10, "l") + "extra\n",
    "Fix login validation",
    "2026-11-04T10:00:00+09:00",
  );
  git(directory, ["switch", "-q", "main"]);

  shas.japanese = commitFile(
    directory,
    "memo.txt",
    "メモ\n",
    "ちょっと直した",
    "2026-11-04T15:00:00+09:00",
  );
  git(
    directory,
    [
      "merge",
      "--no-ff",
      "-q",
      "-m",
      "Merge branch 'feature/login' into 'main'",
      "-m",
      "See merge request group/sub/proj!12",
      "feature/login",
    ],
    { date: "2026-11-05T10:00:00+09:00" },
  );
  shas.merge = git(directory, ["rev-parse", "HEAD"]);
  git(directory, ["branch", "-q", "-d", "feature/login"]);

  fs.writeFileSync(path.join(directory, "docs.txt"), "docs\n");
  git(directory, ["add", "docs.txt"]);
  const crlfMessage = "Update docs\r\n\r\nline one\r\nline two (#35)\r\n";
  git(directory, ["commit", "-q", "--cleanup=verbatim", "-F", "-"], {
    date: "2026-11-06T10:00:00+09:00",
    input: crlfMessage,
  });
  shas.crlf = git(directory, ["rev-parse", "HEAD"]);

  const filler = Array.from({ length: 700 }, (_, i) => `詳細${i}`).join(" ");
  assert.ok(filler.length > BODY_MAX_CHARS);
  shas.long = commitFile(
    directory,
    "long.txt",
    "x\n",
    `Long body\n\n${filler}\n\nCloses #99 and !77`,
    "2026-11-07T10:00:00+09:00",
  );
  git(directory, ["revert", "--no-edit", shas.parser], { date: "2026-11-08T10:00:00+09:00" });
  shas.revert = git(directory, ["rev-parse", "HEAD"]);

  git(directory, ["switch", "-q", "release/1.0"]);
  git(directory, ["cherry-pick", "-x", shas.japanese], { date: "2026-11-09T10:00:00+09:00" });
  shas.cherry = git(directory, ["rev-parse", "HEAD"]);
  git(directory, ["switch", "-q", "main"]);

  git(directory, ["switch", "-q", "-c", "feature/wip"]);
  shas.wip = commitFile(
    directory,
    "wip.txt",
    "wip\n",
    "WIP: 設計メモ",
    "2026-11-10T10:00:00+09:00",
  );
  git(directory, ["switch", "-q", "main"]);

  // origin/HEAD から既定ブランチを引けるようにする。
  git(directory, ["update-ref", "refs/remotes/origin/main", "main"]);
  git(directory, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  // スタッシュは出力に出ないこと。
  fs.writeFileSync(path.join(directory, "README.md"), "# proj\nstashed\n");
  git(directory, ["stash", "push", "-q", "-m", "wip stash"]);
  return shas;
}

function writeConfig(file, repos, extra = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ repos, ...extra }, null, 2));
}

function readLines(outDir, manifestRepo) {
  const text = fs.readFileSync(path.join(outDir, manifestRepo.file), "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function readTree(outDir) {
  const files = {};
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[path.relative(outDir, full).replaceAll("\\", "/")] = fs.readFileSync(full, "utf8");
    }
  };
  walk(outDir);
  return files;
}

const dummyPath = path.join(root, "dummy", "proj");
const shas = buildGitlabDummy(dummyPath);
const configPath = path.join(root, "profile", "config.json");
writeConfig(configPath, [{ path: dummyPath }]);

function run(outDir, options = {}) {
  return runWorklog({ configPath, outDir, now: NOW, ...options });
}

test("GitLab 形式のダミーリポの各項目が契約どおりに出る", () => {
  const out = path.join(root, "out-a");
  const { manifest } = run(out);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.windowStart, "2026-08-31T00:00:00.000Z");
  assert.equal(manifest.repos.length, 1);
  const repo = manifest.repos[0];
  assert.equal(repo.id, "gitlab.example.com/group/sub/proj");
  assert.equal(repo.name, "proj");
  assert.equal(repo.hostKind, "gitlab");
  assert.equal(repo.baseUrl, "https://gitlab.example.com/group/sub/proj");
  assert.equal(repo.remoteUrl, "git@gitlab.example.com:group/sub/proj.git");
  assert.equal(repo.defaultBranch, "main");
  assert.equal(repo.status, "ok");
  assert.match(repo.refDigest, /^[0-9a-f]{64}$/);

  const commits = readLines(out, repo);
  assert.equal(repo.commitCount, commits.length);
  const bySubject = (subject) => {
    const found = commits.filter((commit) => commit.subject === subject);
    assert.equal(found.length, 1, subject);
    return found[0];
  };
  assert.equal(new Set(commits.map((commit) => commit.hash)).size, commits.length);
  assert.ok(!commits.some((commit) => commit.subject === "古い初期コミット"), "期間外は出ない");
  assert.ok(!commits.some((commit) => /stash/i.test(commit.subject)), "スタッシュは出ない");
  // 新しい順。
  const times = commits.map((commit) => Date.parse(commit.authorDate));
  assert.deepEqual(
    times,
    [...times].sort((a, b) => b - a),
  );

  const parser = bySubject("Add parser (#34)");
  assert.equal(parser.hash, shas.parser);
  assert.equal(parser.repo, repo.id);
  assert.equal(parser.authorName, "山田 太郎");
  assert.equal(parser.authorEmail, "taro@example.com");
  assert.equal(parser.authorDate, "2026-11-02T10:00:00+09:00");
  assert.deepEqual(parser.changes, { files: 2, added: 5, deleted: 0, binary: 1 });
  assert.deepEqual(parser.refs, [{ kind: "number", raw: "#34", id: 34 }]);
  assert.equal(parser.branchHint, "main");
  assert.equal(parser.hintSource, "default-lineage");
  assert.ok(parser.decorations.length === 0 || Array.isArray(parser.decorations));

  const merge = bySubject("Merge branch 'feature/login' into 'main'");
  assert.equal(merge.isMerge, true);
  assert.equal(merge.parents.length, 2);
  assert.equal(merge.changes, null);
  assert.deepEqual(merge.refs, [{ kind: "mr", raw: "!12", id: 12 }]);
  assert.equal(merge.branchHint, "main");

  // 削除済みブランチのコミットは、取り込んだマージの件名から逆算する。
  const login = bySubject("Add login form !12");
  assert.equal(login.branchHint, "feature/login");
  assert.equal(login.hintSource, "merge-subject");
  assert.deepEqual(login.refs, [{ kind: "mr", raw: "!12", id: 12 }]);
  assert.equal(login.isMerge, false);
  assert.deepEqual(login.changes, { files: 1, added: 10, deleted: 0, binary: 0 });
  assert.equal(bySubject("Fix login validation").branchHint, "feature/login");

  const revert = bySubject('Revert "Add parser (#34)"');
  assert.equal(revert.isRevert, true);
  assert.equal(revert.revertedHash, shas.parser);
  assert.equal(parser.isRevert, false);

  const cherry = commits.find((commit) => commit.cherryPickedFrom !== null);
  assert.equal(cherry.cherryPickedFrom, shas.japanese);
  assert.equal(cherry.hash, shas.cherry);
  assert.equal(cherry.branchHint, "release/1.0");
  assert.equal(cherry.hintSource, "unique");

  const wip = bySubject("WIP: 設計メモ");
  assert.equal(wip.branchHint, "feature/wip");
  assert.deepEqual(wip.branches, ["feature/wip"]);
  assert.deepEqual(wip.refs, []);

  const japanese = commits.find((commit) => commit.hash === shas.japanese);
  assert.equal(japanese.body, "");
  assert.deepEqual(japanese.refs, []);
  assert.equal(japanese.branchHint, "main");

  const crlf = bySubject("Update docs");
  assert.ok(!crlf.body.includes("\r"));
  assert.equal(crlf.body, "line one\nline two (#35)");
  assert.deepEqual(crlf.refs, [{ kind: "number", raw: "#35", id: 35 }]);

  const long = bySubject("Long body");
  assert.equal(long.bodyTruncated, true);
  assert.equal(Array.from(long.body).length, BODY_MAX_CHARS);
  assert.ok(!long.body.includes("#99"), "上限より後ろにある参照");
  assert.deepEqual(long.refs, [
    { kind: "number", raw: "#99", id: 99 },
    { kind: "mr", raw: "!77", id: 77 },
  ]);

  // キーの順序は契約。
  assert.deepEqual(Object.keys(parser), [
    "repo",
    "hash",
    "parents",
    "authorDate",
    "commitDate",
    "authorName",
    "authorEmail",
    "branchHint",
    "branches",
    "hintSource",
    "decorations",
    "subject",
    "body",
    "bodyTruncated",
    "isMerge",
    "isRevert",
    "revertedHash",
    "cherryPickedFrom",
    "changes",
    "refs",
  ]);
});

test("同じ入力からは生成時刻を除いて常に同じバイト列が出て、2回目は参照ダイジェストで飛ばす", () => {
  const first = path.join(root, "out-det-1");
  const second = path.join(root, "out-det-2");
  run(first);
  run(second);
  assert.deepEqual(readTree(first), readTree(second));

  const again = run(first);
  assert.deepEqual(again.summary.skipped, ["gitlab.example.com/group/sub/proj"]);
  assert.deepEqual(readTree(first), readTree(second));
  const forced = run(first, { force: true });
  assert.deepEqual(forced.summary.generated, ["gitlab.example.com/group/sub/proj"]);
  assert.deepEqual(readTree(first), readTree(second));

  // 参照が動いたら再生成し、動かない別のリポは飛ばす。
  commitFileAfter(dummyPath, "later.txt", "later\n");
  const changed = run(first);
  assert.deepEqual(changed.summary.generated, ["gitlab.example.com/group/sub/proj"]);
  assert.equal(
    changed.manifest.repos[0].commitCount,
    readLines(second, again.manifest.repos[0]).length + 1,
  );
});

test("numstat は前の出力からハッシュで引き継ぎ、新しいコミットの分だけ計算する。強制では取り直す", () => {
  const base = path.join(root, "reuse");
  const repo = path.join(base, "proj");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  const first = commitFile(repo, "a.txt", lines(3, "a"), "最初", "2026-11-01T10:00:00+09:00");
  const config = path.join(base, "config.json");
  writeConfig(config, [{ path: repo }]);
  const out = path.join(base, "out");
  const runReuse = (options = {}) =>
    runWorklog({ configPath: config, outDir: out, now: NOW, ...options });
  const repoEntry = runReuse().manifest.repos[0];
  const changesOf = () =>
    new Map(readLines(out, repoEntry).map((line) => [line.hash, line.changes]));

  // 前の出力の集計を書き換えておくと、git から取り直したか引き継いだかを見分けられる。
  const marked = { files: 9, added: 99, deleted: 9, binary: 0 };
  fs.writeFileSync(
    path.join(out, repoEntry.file),
    readLines(out, repoEntry)
      .map((line) => JSON.stringify({ ...line, changes: marked }) + "\n")
      .join(""),
  );
  const second = commitFile(repo, "b.txt", lines(2, "b"), "次", "2026-11-02T10:00:00+09:00");
  assert.deepEqual(runReuse().summary.generated, [repoEntry.id]);
  assert.deepEqual(changesOf().get(first), marked);
  assert.deepEqual(changesOf().get(second), { files: 1, added: 2, deleted: 0, binary: 0 });

  runReuse({ force: true });
  assert.deepEqual(changesOf().get(first), { files: 1, added: 3, deleted: 0, binary: 0 });
});

function commitFileAfter(directory, file, content) {
  commitFile(directory, file, content, "後から足した", "2026-11-11T10:00:00+09:00");
}

test("1つのリポのパスが消えていても他を完遂し、manifest にエラーを記録する（CLI 経由）", () => {
  const goodPath = path.join(root, "good", "solo");
  fs.mkdirSync(goodPath, { recursive: true });
  git(goodPath, ["init", "-q", "-b", "main"]);
  git(goodPath, ["config", "commit.gpgsign", "false"]);
  commitFile(goodPath, "a.txt", "a\n", "最初", "2026-11-01T10:00:00+09:00");
  const notRepo = path.join(root, "plain-folder");
  fs.mkdirSync(notRepo, { recursive: true });
  const config = path.join(root, "broken", "config.json");
  writeConfig(config, [
    { path: path.join(root, "missing", "gone"), name: "gone" },
    { path: notRepo },
    { path: goodPath, name: "solo" },
  ]);
  const out = path.join(root, "out-broken");
  const result = spawnSync(
    nodeExecPath,
    [CLI, "--config", config, "--out", out, "--now", NOW.toISOString()],
    { encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.repos, 3);
  assert.equal(summary.ok, 1);
  assert.equal(summary.failed, 2);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  const byName = Object.fromEntries(manifest.repos.map((repo) => [repo.name, repo]));
  assert.equal(byName.gone.status, "error");
  assert.equal(byName.gone.error, "パスが存在しません");
  assert.equal(byName.gone.file, null);
  assert.equal(byName["plain-folder"].status, "error");
  assert.equal(byName.solo.status, "ok");
  assert.match(byName.solo.id, /^local-[0-9a-f]{12}$/);
  assert.equal(byName.solo.commitCount, 1);
  assert.equal(readLines(out, byName.solo)[0].branchHint, "main");
});

test("同じリポを複数の場所に clone して登録しても、代表1つに畳み込む", () => {
  const cloneA = path.join(root, "clones", "a");
  const cloneB = path.join(root, "clones", "b");
  for (const clone of [cloneA, cloneB]) {
    fs.mkdirSync(clone, { recursive: true });
    git(clone, ["init", "-q", "-b", "main"]);
    git(clone, ["config", "commit.gpgsign", "false"]);
    git(clone, ["remote", "add", "origin", "https://token:secret@github.com/octo/Repo.git"]);
    commitFile(clone, "a.txt", "a\n", "同じ", "2026-11-01T10:00:00+09:00");
  }
  const config = path.join(root, "dup", "config.json");
  writeConfig(config, [{ path: cloneA }, { path: cloneB }]);
  const out = path.join(root, "out-dup");
  const { manifest } = runWorklog({ configPath: config, outDir: out, now: NOW });
  assert.equal(manifest.repos.length, 1);
  assert.equal(manifest.repos[0].id, "github.com/octo/repo");
  assert.equal(manifest.repos[0].hostKind, "github");
  assert.equal(manifest.repos[0].remoteUrl, "https://github.com/octo/Repo.git");
  assert.deepEqual(manifest.duplicates, [
    { id: "github.com/octo/repo", path: cloneB, duplicateOf: cloneA },
  ]);
  assert.ok(!fs.readFileSync(path.join(out, "manifest.json"), "utf8").includes("secret"));
});

test("出力見本（tools/git-worklog/sample）が今の出力と一致する", () => {
  // 見本は「後から足した」コミットが入る前のダミーの出力。別の試験が足す前の状態を作り直して比べる。
  const pristine = path.join(root, "pristine", "proj");
  buildGitlabDummy(pristine);
  const pristineConfig = path.join(root, "pristine-config", "config.json");
  writeConfig(pristineConfig, [{ path: pristine }]);
  const pristineOut = path.join(root, "out-pristine");
  runWorklog({ configPath: pristineConfig, outDir: pristineOut, now: NOW });
  const expected = readTree(pristineOut);
  for (const [name, text] of Object.entries(expected)) {
    expected[name] = text.replaceAll(JSON.stringify(pristine).slice(1, -1), PATH_PLACEHOLDER);
  }
  if (process.env.UPDATE_GIT_WORKLOG_SAMPLE === "1") {
    fs.rmSync(SAMPLE_DIR, { recursive: true, force: true });
    for (const [name, text] of Object.entries(expected)) {
      const target = path.join(SAMPLE_DIR, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
  }
  const committed = readTree(SAMPLE_DIR);
  assert.deepEqual(committed, expected);
});
