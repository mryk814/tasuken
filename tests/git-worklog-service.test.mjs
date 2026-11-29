import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { nodeExecPath } from "./helpers/childProcessNode.mjs";
import {
  resolveGitWorklogPlacement,
  resolveGitWorklogReader,
} from "../src/main/services/gitWorklogPlacement.ts";
import {
  GIT_WORKLOG_SUPPORTED_SCHEMA,
  GitWorklogService,
  decideGitWorklogFullRegeneration,
  gitWorklogWindowStart,
  readGitWorklogProjection,
  writeGitWorklogConfig,
} from "../src/main/services/gitWorklogService.ts";

const CLI = fileURLToPath(new URL("../tools/git-worklog/cli.mjs", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-git-worklog-service-"));
let serial = 0;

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
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // 消えなくても、試験の実行ごとの一時フォルダーが後で掃除する。
  }
});

function freshProfile() {
  serial += 1;
  const userDataPath = path.join(root, `profile-${serial}`);
  fs.mkdirSync(userDataPath, { recursive: true });
  return { userDataPath, placement: resolveGitWorklogPlacement({ userDataPath }) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs = 20_000) {
  const started = Date.now();
  while (!fs.existsSync(file)) {
    if (Date.now() - started > timeoutMs) throw new Error(`待ちきれません: ${file}`);
    await sleep(20);
  }
}

function writeManifest(outDir, { schemaVersion = 1, windowStart, repos = [], jsonl = {} }) {
  fs.mkdirSync(path.join(outDir, "repos"), { recursive: true });
  for (const [file, lines] of Object.entries(jsonl)) {
    fs.writeFileSync(path.join(outDir, file), lines.map((line) => line + "\n").join(""));
  }
  fs.writeFileSync(
    path.join(outDir, "manifest.json"),
    JSON.stringify({
      schemaVersion,
      generatedAt: "2026-11-01T00:00:00.000Z",
      windowStart,
      repos,
      duplicates: [],
    }),
  );
}

function commitLine(hash, subject, extra = {}) {
  return JSON.stringify({
    repo: "example/repo",
    hash,
    parents: [],
    authorDate: "2026-11-20T10:00:00+09:00",
    commitDate: "2026-11-20T10:00:00+09:00",
    authorName: "山田 太郎",
    authorEmail: "taro@example.com",
    branchHint: "main",
    branches: ["main"],
    hintSource: "default-lineage",
    decorations: [],
    subject,
    body: "",
    bodyTruncated: false,
    isMerge: false,
    isRevert: false,
    revertedHash: null,
    cherryPickedFrom: null,
    changes: { files: 1, added: 2, deleted: 0, binary: 0 },
    refs: [{ kind: "number", raw: "#3", id: 3 }],
    ...extra,
  });
}

const okRepo = (file) => ({
  id: "example/repo",
  name: "repo",
  path: "C:/work/repo",
  remoteUrl: null,
  hostKind: "github",
  baseUrl: "https://github.com/example/repo",
  defaultBranch: "main",
  refDigest: "x",
  status: "ok",
  error: null,
  file,
  commitCount: 1,
});

/**
 * 呼ばれた引数を記録し、release の印が置かれるまで待ってから終わる、偽の読み取り器。
 * 待つ前に、指定があれば出力先を書き換える（更新の最中に書き換わった状態を作る）。
 */
function createFakeReader(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const cliPath = path.join(directory, "fake-cli.mjs");
  fs.writeFileSync(
    cliPath,
    `import fs from "node:fs";
import path from "node:path";
const dir = ${JSON.stringify(directory)};
const args = process.argv.slice(2);
const out = args[args.indexOf("--out") + 1];
const index = fs.readdirSync(dir).filter((name) => name.startsWith("call-")).length;
fs.writeFileSync(path.join(dir, "call-" + index + ".json"), JSON.stringify(args));
const rewrite = path.join(dir, "rewrite.json");
if (fs.existsSync(rewrite)) {
  const plan = JSON.parse(fs.readFileSync(rewrite, "utf8"));
  for (const [file, content] of Object.entries(plan)) {
    fs.mkdirSync(path.dirname(path.join(out, file)), { recursive: true });
    fs.writeFileSync(path.join(out, file), content);
  }
}
fs.writeFileSync(path.join(dir, "started-" + index), "");
while (!fs.existsSync(path.join(dir, "release-" + index)) && !fs.existsSync(path.join(dir, "release-all"))) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
if (!fs.existsSync(path.join(out, "manifest.json")) || fs.existsSync(path.join(dir, "always-write"))) {
  fs.mkdirSync(out, { recursive: true });
  const schemaVersion = Number(process.env.FAKE_SCHEMA || 1);
  const days = Number(args[args.indexOf("--days") + 1]);
  const start = new Date(Date.now() - days * 86400000);
  const windowStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())).toISOString();
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ schemaVersion, generatedAt: new Date().toISOString(), windowStart, repos: [], duplicates: [] }));
}
fs.writeFileSync(path.join(dir, "finished-" + index), "");
process.stdout.write(JSON.stringify({ schemaVersion: 1, repos: 0, ok: 0, failed: 0, generated: 0, skipped: 0, duplicates: 0, commits: 0 }) + "\\n");
`,
  );
  const calls = () =>
    fs
      .readdirSync(directory)
      .filter((name) => /^call-\d+\.json$/.test(name))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
      .map((name) => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")));
  return {
    reader: { execPath: nodeExecPath, cliPath, env: { ELECTRON_RUN_AS_NODE: "1" } },
    calls,
    started: (index) => waitForFile(path.join(directory, `started-${index}`)),
    release: (index) => fs.writeFileSync(path.join(directory, `release-${index}`), ""),
    releaseAll: () => fs.writeFileSync(path.join(directory, "release-all"), ""),
    rewriteDuringRun: (plan) =>
      fs.writeFileSync(path.join(directory, "rewrite.json"), JSON.stringify(plan)),
    isFinished: (index) => fs.existsSync(path.join(directory, `finished-${index}`)),
  };
}

function configure(placement, repos = [{ path: path.join(root, "anywhere") }], windowDays) {
  writeGitWorklogConfig(placement.configPath, {
    repos,
    ...(windowDays ? { windowDays } : {}),
  });
}

// ---- 置き場 ---------------------------------------------------------------------

test("射影はプロファイルの下のキャッシュに置き、設定はその隣（キャッシュの外）に置く", () => {
  const userDataPath = path.join(root, "work-profile");
  const placement = resolveGitWorklogPlacement({ userDataPath });
  assert.equal(placement.configPath, path.join(userDataPath, "git-worklog", "repos.json"));
  assert.equal(placement.viewTarget.outDir, path.join(userDataPath, "git-worklog", "cache"));
  assert.equal(placement.viewTarget.configPath, placement.configPath);
  assert.deepEqual(placement.targets, [placement.viewTarget]);
  // キャッシュを丸ごと消しても、登録（設定）は消えない。
  assert.ok(!placement.configPath.startsWith(placement.viewTarget.outDir + path.sep));
  // 別のプロファイル（プライベート）とは場所を共有しない。
  const other = resolveGitWorklogPlacement({ userDataPath: path.join(root, "private-profile") });
  assert.notEqual(other.viewTarget.outDir, placement.viewTarget.outDir);
  assert.notEqual(other.configPath, placement.configPath);
});

test("読み取り器は配布版では resources の外置き、開発中は tools から、Tasken 自身を node として起こす", () => {
  const packaged = resolveGitWorklogReader({
    isPackaged: true,
    resourcesPath: path.join("C:", "Program Files", "Tasken", "resources"),
    appPath: path.join("C:", "Program Files", "Tasken", "resources", "app.asar"),
    execPath: "Tasken.exe",
  });
  assert.equal(
    packaged.cliPath,
    path.join("C:", "Program Files", "Tasken", "resources", "git-worklog", "cli.mjs"),
  );
  assert.equal(packaged.execPath, "Tasken.exe");
  assert.equal(packaged.env.ELECTRON_RUN_AS_NODE, "1");
  const dev = resolveGitWorklogReader({
    isPackaged: false,
    resourcesPath: "ignored",
    appPath: path.join(root, "repo"),
    execPath: "electron.exe",
  });
  assert.equal(dev.cliPath, path.join(root, "repo", "tools", "git-worklog", "cli.mjs"));
  // 配布物に読み取り器を入れる指定（asar の外へ .mjs だけ）。
  const packageJson = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)));
  const entry = packageJson.build.extraResources.find((item) => item.from === "tools/git-worklog");
  assert.deepEqual(entry, { from: "tools/git-worklog", to: "git-worklog", filter: ["*.mjs"] });
});

// ---- 全部の作り直しの判断 -----------------------------------------------------------

test("全部の作り直しは、強制・版数の不一致・対象期間を広げたときだけ", () => {
  const now = new Date("2026-11-29T12:00:00Z");
  const windowStart = gitWorklogWindowStart(now, 90);
  assert.equal(windowStart.toISOString(), "2026-08-31T00:00:00.000Z");
  const same = {
    schemaVersion: GIT_WORKLOG_SUPPORTED_SCHEMA,
    windowStart: windowStart.toISOString(),
  };
  assert.equal(
    decideGitWorklogFullRegeneration({ manifest: same, windowStart, manual: false }),
    null,
  );
  assert.equal(
    decideGitWorklogFullRegeneration({ manifest: same, windowStart, manual: true }),
    "manual",
  );
  assert.equal(
    decideGitWorklogFullRegeneration({
      manifest: { ...same, schemaVersion: GIT_WORKLOG_SUPPORTED_SCHEMA + 1 },
      windowStart,
      manual: false,
    }),
    "schema",
  );
  // 90 日 → 180 日に広げた。
  assert.equal(
    decideGitWorklogFullRegeneration({
      manifest: same,
      windowStart: gitWorklogWindowStart(now, 180),
      manual: false,
    }),
    "window",
  );
  // 日が進んで開始が後ろへずれた・期間を狭めた、は差分の更新で足りる。
  assert.equal(
    decideGitWorklogFullRegeneration({
      manifest: same,
      windowStart: gitWorklogWindowStart(new Date("2026-11-30T12:00:00Z"), 90),
      manual: false,
    }),
    null,
  );
  assert.equal(
    decideGitWorklogFullRegeneration({
      manifest: same,
      windowStart: gitWorklogWindowStart(now, 30),
      manual: false,
    }),
    null,
  );
  // 前の射影が無ければ、読み取り器がどのみち全部作る。
  assert.equal(
    decideGitWorklogFullRegeneration({ manifest: null, windowStart, manual: false }),
    null,
  );
});

// ---- 射影の読み取り -----------------------------------------------------------------

test("射影の読み取りは、知らない項目を捨て、壊れた行を飛ばし、知らない版は読まない", () => {
  const { placement } = freshProfile();
  const outDir = placement.viewTarget.outDir;
  assert.equal(readGitWorklogProjection(outDir).state, "empty");
  writeManifest(outDir, {
    windowStart: "2026-08-31T00:00:00.000Z",
    repos: [
      { ...okRepo("repos/a.jsonl"), futureField: 1 },
      { ...okRepo("repos/missing.jsonl"), id: "example/gone", name: "gone" },
      { ...okRepo(null), id: "example/broken", status: "error", error: "git を実行できません" },
      { ...okRepo("../outside.jsonl"), id: "example/escape" },
    ],
    jsonl: {
      "repos/a.jsonl": [
        commitLine("a1", "古い", { authorDate: "2026-11-01T10:00:00+09:00", futureField: "x" }),
        "{壊れた行",
        commitLine("a2", "新しい"),
        JSON.stringify({ subject: "識別できない行" }),
      ],
    },
  });
  const projection = readGitWorklogProjection(outDir);
  assert.equal(projection.state, "ready");
  assert.equal(projection.skippedLines, 2);
  assert.deepEqual(
    projection.commits.map((commit) => commit.hash),
    ["a2", "a1"],
  );
  assert.equal("futureField" in projection.commits[1], false);
  assert.equal("futureField" in projection.manifest.repos[0], false);
  assert.equal("file" in projection.manifest.repos[0], false);
  const byId = Object.fromEntries(projection.manifest.repos.map((repo) => [repo.id, repo]));
  assert.equal(byId["example/gone"].status, "error");
  assert.equal(byId["example/broken"].error, "git を実行できません");
  assert.equal(byId["example/escape"].status, "error");

  writeManifest(outDir, { schemaVersion: 99, windowStart: "2026-08-31T00:00:00.000Z" });
  assert.equal(readGitWorklogProjection(outDir).state, "unsupported-schema");
  fs.writeFileSync(path.join(outDir, "manifest.json"), "{");
  assert.equal(readGitWorklogProjection(outDir).state, "invalid");
});

test("設定の書き込みは本体の制約を確かめ、知らない上位の項目を残す", () => {
  const { placement } = freshProfile();
  fs.mkdirSync(path.dirname(placement.configPath), { recursive: true });
  fs.writeFileSync(placement.configPath, JSON.stringify({ repos: [], scanRoots: ["C:/src"] }));
  const repoPath = path.join(root, "some-repo");
  const state = writeGitWorklogConfig(placement.configPath, {
    windowDays: 120,
    repos: [
      { path: repoPath, name: "  ", hostKind: "gitlab", baseUrl: "https://git.example.jp/a" },
    ],
  });
  assert.deepEqual(state.config.repos, [
    {
      path: repoPath,
      name: null,
      hostKind: "gitlab",
      baseUrl: "https://git.example.jp/a",
      syncExport: false,
    },
  ]);
  const written = JSON.parse(fs.readFileSync(placement.configPath, "utf8"));
  assert.deepEqual(written.scanRoots, ["C:/src"]);
  assert.equal(written.windowDays, 120);
  // 同期フォルダへの書き出し（#854）は、入れたリポにだけ書く。
  assert.equal("syncExport" in written.repos[0], false);
  const exported = writeGitWorklogConfig(placement.configPath, {
    windowDays: 120,
    repos: [{ path: repoPath, syncExport: true }],
  });
  assert.equal(exported.config.repos[0].syncExport, true);
  assert.equal(JSON.parse(fs.readFileSync(placement.configPath, "utf8")).repos[0].syncExport, true);
  assert.throws(
    () => writeGitWorklogConfig(placement.configPath, { repos: [{ path: "relative/repo" }] }),
    /絶対パス/,
  );
  assert.throws(
    () =>
      writeGitWorklogConfig(placement.configPath, {
        repos: [{ path: repoPath, hostKind: "bitbucket" }],
      }),
    /ホスト種別/,
  );
  assert.throws(() => writeGitWorklogConfig(placement.configPath, { repos: [], windowDays: 0 }));
  // 断った書き込みは前の設定を壊さない。
  assert.equal(JSON.parse(fs.readFileSync(placement.configPath, "utf8")).windowDays, 120);
});

// ---- 更新の段取り -----------------------------------------------------------------

test("更新の終わりに、作り直した射影と今の設定で書き出し（#854）を呼び、結果を状態に出す", async () => {
  const { placement } = freshProfile();
  const repoPath = path.join(root, `exported-${serial}`);
  configure(placement, [{ path: repoPath, syncExport: true }]);
  const fake = createFakeReader(path.join(root, `fake-${serial}`));
  fake.releaseAll();
  const calls = [];
  const service = new GitWorklogService({
    resolvePlacement: () => placement,
    reader: fake.reader,
    exporter: {
      describe: () => ({ directory: "T:/sync/Logs/git", writer: true }),
      async run(projection, config) {
        calls.push({ state: projection.state, repos: config.repos });
        return {
          state: "ok",
          directory: "T:/sync/Logs/git",
          written: 3,
          repos: 1,
          error: null,
          finishedAt: "2026-11-29T00:00:00.000Z",
        };
      },
    },
  });
  assert.deepEqual(service.status().exportTarget, { directory: "T:/sync/Logs/git", writer: true });
  const status = await service.update();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].state, "ready");
  assert.equal(calls[0].repos[0].syncExport, true);
  assert.equal(status.lastRun.export.state, "ok");
  assert.equal(status.lastRun.export.written, 3);
  // 書き出しを持たない組み立てでは null。
  const plain = new GitWorklogService({ resolvePlacement: () => placement, reader: fake.reader });
  assert.equal(plain.status().exportTarget, null);
  assert.equal((await plain.update()).lastRun.export, null);
});

test("設定が無ければ読み取り器を起こさず、状態に出す", async () => {
  const { placement } = freshProfile();
  const fake = createFakeReader(path.join(root, `fake-${serial}`));
  const service = new GitWorklogService({ resolvePlacement: () => placement, reader: fake.reader });
  const status = await service.update();
  assert.equal(status.configured, false);
  assert.equal(status.running, false);
  assert.equal(status.lastRun.targets[0].outcome, "skipped");
  assert.equal(status.lastRun.targets[0].errorCode, "not-configured");
  assert.equal(fake.calls().length, 0);
});

test("更新は同時に 1 本だけ。最中の依頼は相乗りし、強制は終わってから 1 本にまとめて走る", async () => {
  const { placement } = freshProfile();
  configure(placement);
  const fake = createFakeReader(path.join(root, `fake-${serial}`));
  const events = [];
  const service = new GitWorklogService({ resolvePlacement: () => placement, reader: fake.reader });
  service.subscribe((status) => events.push(status.running));
  try {
    const first = service.update({ reason: "startup" });
    await fake.started(0);
    assert.equal(service.status().running, true);
    const joined = service.update({ reason: "view" });
    const forcedA = service.update({ force: true });
    const forcedB = service.update({ force: true });
    await sleep(200);
    // 1 本目が終わるまで 2 本目は始まらない。
    assert.equal(fake.calls().length, 1);
    fake.release(0);
    const firstStatus = await first;
    assert.equal((await joined).lastRun.reason, "startup");
    assert.equal(firstStatus.lastRun.targets[0].outcome, "ok");
    assert.equal(fake.calls()[0].includes("--force"), false);
    await fake.started(1);
    assert.ok(fake.isFinished(0));
    fake.release(1);
    const forced = await forcedA;
    assert.equal(await forcedB, forced);
    assert.equal(fake.calls().length, 2);
    assert.ok(fake.calls()[1].includes("--force"));
    assert.equal(forced.lastRun.targets[0].fullRegeneration, "manual");
    assert.equal(forced.running, false);
    // 始まりと終わりを知らせる（2 本分）。
    assert.deepEqual(events, [true, false, true, false]);
  } finally {
    fake.releaseAll();
    service.stop();
  }
});

test("版数が違う射影や、対象期間を広げたときは全部を作り直す（--force）", async () => {
  const { placement } = freshProfile();
  const outDir = placement.viewTarget.outDir;
  const fake = createFakeReader(path.join(root, `fake-${serial}`));
  fake.releaseAll();
  const service = new GitWorklogService({ resolvePlacement: () => placement, reader: fake.reader });

  configure(placement, undefined, 90);
  const current = gitWorklogWindowStart(new Date(), 90).toISOString();
  writeManifest(outDir, { schemaVersion: 0, windowStart: current });
  const schema = await service.update();
  assert.equal(schema.lastRun.targets[0].fullRegeneration, "schema");
  assert.deepEqual(fake.calls()[0].slice(-3), ["--days", "90", "--force"]);

  writeManifest(outDir, { windowStart: current });
  const same = await service.update();
  assert.equal(same.lastRun.targets[0].fullRegeneration, null);
  assert.equal(fake.calls()[1].includes("--force"), false);

  configure(placement, undefined, 180);
  const widened = await service.update();
  assert.equal(widened.lastRun.targets[0].fullRegeneration, "window");
  assert.deepEqual(fake.calls()[2].slice(-3), ["--days", "180", "--force"]);
  service.stop();
});

test("更新の最中に読むと更新の前の射影が返り、終わると新しい射影が読める", async () => {
  const { placement } = freshProfile();
  configure(placement);
  const outDir = placement.viewTarget.outDir;
  const windowStart = gitWorklogWindowStart(new Date(), 90).toISOString();
  writeManifest(outDir, {
    windowStart,
    repos: [okRepo("repos/a.jsonl")],
    jsonl: { "repos/a.jsonl": [commitLine("old1", "前の射影")] },
  });
  const fake = createFakeReader(path.join(root, `fake-${serial}`));
  // 偽の読み取り器は、待つ前にリポのファイルを書き換える（manifest はそのまま）。
  fake.rewriteDuringRun({ "repos/a.jsonl": commitLine("new1", "新しい射影") + "\n" });
  const service = new GitWorklogService({ resolvePlacement: () => placement, reader: fake.reader });
  try {
    const before = service.read();
    assert.equal(before.updating, false);
    assert.deepEqual(
      before.commits.map((commit) => commit.hash),
      ["old1"],
    );
    const running = service.update();
    await fake.started(0);
    const during = service.read();
    assert.equal(during.updating, true);
    assert.deepEqual(
      during.commits.map((commit) => commit.hash),
      ["old1"],
    );
    fake.release(0);
    await running;
    const afterUpdate = service.read();
    assert.equal(afterUpdate.updating, false);
    assert.deepEqual(
      afterUpdate.commits.map((commit) => commit.hash),
      ["new1"],
    );
  } finally {
    fake.releaseAll();
    service.stop();
  }
});

test("読み取り器を起こせない・本体の知らない版を書いた、は例外にせず状態に出す", async () => {
  const { placement } = freshProfile();
  configure(placement);
  const unavailable = new GitWorklogService({
    resolvePlacement: () => placement,
    reader: { execPath: path.join(root, "no-such-node.exe"), cliPath: CLI, env: {} },
  });
  const status = await unavailable.update();
  assert.equal(status.lastRun.targets[0].outcome, "failed");
  assert.equal(status.lastRun.targets[0].errorCode, "reader-unavailable");

  const fake = createFakeReader(path.join(root, `fake-${serial}-schema`));
  fake.releaseAll();
  fs.writeFileSync(path.join(root, `fake-${serial}-schema`, "always-write"), "");
  const newer = new GitWorklogService({
    resolvePlacement: () => placement,
    reader: fake.reader,
    env: { ...process.env, FAKE_SCHEMA: String(GIT_WORKLOG_SUPPORTED_SCHEMA + 1) },
  });
  const schemaStatus = await newer.update();
  assert.equal(schemaStatus.lastRun.targets[0].errorCode, "schema-unsupported");
  assert.equal(newer.read().state, "unsupported-schema");
});

// ---- 本物の読み取り器 -----------------------------------------------------------------

function git(cwd, args, { date } = {}) {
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
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function commitFile(cwd, file, content, message, date) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-q", "-m", message], { date });
}

test("本物の読み取り器で作り、サービス経由で読め、壊れたリポと git の不在は状態に出る", async () => {
  const { placement } = freshProfile();
  const repoPath = path.join(root, `real-repo-${serial}`);
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ["init", "-q", "-b", "main"]);
  git(repoPath, ["config", "commit.gpgsign", "false"]);
  git(repoPath, ["remote", "add", "origin", "https://github.com/example/worklog.git"]);
  const day = (offset) =>
    new Date(Date.now() - offset * 86400000).toISOString().replace(/\.\d{3}Z$/, "+00:00");
  commitFile(repoPath, "a.txt", "a\n", "最初の作業 (#1)", day(3));
  commitFile(repoPath, "a.txt", "a\nb\n", "続きの作業", day(1));

  const reader = { execPath: nodeExecPath, cliPath: CLI, env: { ELECTRON_RUN_AS_NODE: "1" } };
  const service = new GitWorklogService({ resolvePlacement: () => placement, reader });
  service.writeConfig({
    repos: [{ path: repoPath }, { path: path.join(root, "missing-repo"), name: "gone" }],
  });
  // 設定を書くと裏で更新が始まる。ここで頼んだ更新はそれに相乗りする。
  assert.equal(service.status().running, true);
  const first = await service.update();
  const run = first.lastRun.targets[0];
  assert.equal(run.outcome, "ok", run.error ?? "");
  assert.equal(first.lastRun.reason, "config");
  assert.deepEqual(
    { repos: run.summary.repos, ok: run.summary.ok, failed: run.summary.failed },
    { repos: 2, ok: 1, failed: 1 },
  );

  const projection = service.read();
  assert.equal(projection.state, "ready");
  assert.deepEqual(
    projection.commits.map((commit) => commit.subject),
    ["続きの作業", "最初の作業 (#1)"],
  );
  assert.deepEqual(projection.commits[1].refs, [{ kind: "number", raw: "#1", id: 1 }]);
  const byName = Object.fromEntries(projection.manifest.repos.map((repo) => [repo.name, repo]));
  assert.equal(byName.worklog.hostKind, "github");
  assert.equal(byName.worklog.baseUrl, "https://github.com/example/worklog");
  assert.equal(byName.gone.status, "error");
  assert.equal(byName.gone.error, "パスが存在しません");

  // 変わっていないリポは飛ばす（参照ダイジェスト）。
  const second = await service.update();
  assert.equal(second.lastRun.targets[0].summary.skipped, 1);
  assert.equal(second.lastRun.targets[0].summary.generated, 0);

  // キャッシュを丸ごと消しても、次の更新で作り直す。設定は残る。
  fs.rmSync(placement.viewTarget.outDir, { recursive: true, force: true });
  assert.equal(service.read().state, "empty");
  const rebuilt = await service.update();
  assert.equal(rebuilt.lastRun.targets[0].summary.generated, 1);
  assert.equal(service.read().commits.length, 2);
  assert.equal(service.readConfig().config.repos.length, 2);

  // git が PATH に無い端末でも落ちず、リポごとの状態に出る。
  const emptyBin = path.join(root, `empty-bin-${serial}`);
  fs.mkdirSync(emptyBin, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
  env.PATH = emptyBin;
  const noGit = new GitWorklogService({ resolvePlacement: () => placement, reader, env });
  const noGitStatus = await noGit.update();
  assert.equal(noGitStatus.lastRun.targets[0].outcome, "ok");
  const noGitRepos = noGit.read().manifest.repos;
  assert.ok(noGitRepos.every((repo) => repo.status === "error"));
  assert.ok(noGitRepos.some((repo) => repo.error === "git を実行できません"));
});
