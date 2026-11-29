import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  gitLogFolders,
  renderGitLogIndex,
  renderGitLogMonths,
} from "../src/shared/gitWorklogExport.ts";
import {
  GIT_LOG_LEDGER_FILE,
  createGitLogExporter,
  gitLogDirectory,
  writeGitLogExport,
} from "../src/main/services/gitWorklogExport.ts";

// 試験は日本時間で読む（動かす PC の場所に結果を左右させない）。
const JST = { utcOffsetMinutes: 540 };
const OPUS = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
let serial = 0;

function commit(fields = {}) {
  serial += 1;
  return {
    repo: "github.com/me/app",
    hash: String(serial).padStart(40, "a"),
    parents: [],
    authorDate: "2026-11-27T10:00:00+09:00",
    authorName: "me",
    authorEmail: "me@example.com",
    branchHint: "main",
    branches: ["main"],
    hintSource: "default-lineage",
    decorations: [],
    subject: "件名",
    body: "",
    bodyTruncated: false,
    isMerge: false,
    isRevert: false,
    revertedHash: null,
    cherryPickedFrom: null,
    changes: { files: 1, added: 10, deleted: 2, binary: 0 },
    refs: [],
    ...fields,
    // コミット日時は、試験が決めなければ作者日時と同じ（rebase していないコミット）。
    commitDate: fields.commitDate ?? fields.authorDate ?? "2026-11-27T10:00:00+09:00",
  };
}

function repo(fields = {}) {
  return {
    id: "github.com/me/app",
    name: "app",
    path: "C:/src/app",
    remoteUrl: "https://github.com/me/app.git",
    hostKind: "github",
    baseUrl: "https://github.com/me/app",
    defaultBranch: "main",
    status: "ok",
    error: null,
    commitCount: 0,
    ...fields,
  };
}

// ---- 中身 ---------------------------------------------------------------------------

test("リポ×月のファイルにし、日を見出し・コミットを小見出しにして古い順に並べる", () => {
  const files = renderGitLogMonths({
    ...JST,
    repos: [repo()],
    windowStart: "2026-09-01T00:00:00.000Z",
    commits: [
      commit({ subject: "新しい", authorDate: "2026-11-28T09:30:00+09:00" }),
      commit({ subject: "古い", authorDate: "2026-11-27T08:00:00+09:00" }),
      commit({ subject: "先月", authorDate: "2026-10-31T23:59:00+09:00" }),
      commit({ subject: "出さないリポ", repo: "github.com/me/other" }),
    ],
  });
  assert.deepEqual(
    files.map((file) => [file.relative, file.partial]),
    [
      ["app/2026-10.md", false],
      ["app/2026-11.md", false],
    ],
  );
  const november = files[1].markdown;
  assert.ok(november.indexOf("## 2026-11-27（金）") < november.indexOf("## 2026-11-28（土）"));
  assert.match(november, /^### 08:00 古い$/m);
  assert.match(november, /^commit_count: 2$/m);
  // docx の日時の材料（最も新しいコミット）。生成の時刻は入れない。
  assert.match(november, /^content_updated_at: "2026-11-28T09:30:00\+09:00"$/m);
  assert.doesNotMatch(november, /出さないリポ/);
});

test("1 件に書いた AI・変更量・ブランチ・コミットと参照の URL・本文を載せ、AI の trailer の行は本文から外す", () => {
  const [file] = renderGitLogMonths({
    ...JST,
    repos: [repo()],
    // 出さないが登録してあるリポ（awai）への参照も URL にする。
    knownRepoNames: ["app", "awai"],
    windowStart: "2026-09-01T00:00:00.000Z",
    commits: [
      commit({
        hash: "b".repeat(40),
        subject: "画面を直す (#879)",
        body: `なぜ直すか（awai#125 の続き）\n# Conflicts:\n- 箇条\n\n${OPUS}`,
        refs: [{ kind: "number", raw: "#879", id: 879 }],
        changes: { files: 3, added: 5, deleted: 7, binary: 1 },
      }),
    ],
  });
  const md = file.markdown;
  assert.match(md, /^- 書いた AI: Claude Opus 5\.5$/m);
  assert.match(md, /^- 変更: 3 ファイル（\+5 −7、バイナリ 1）$/m);
  assert.match(md, /^- ブランチ: main$/m);
  assert.match(
    md,
    new RegExp(`^- コミット: bbbbbbbb（https://github.com/me/app/commit/${"b".repeat(40)}）$`, "m"),
  );
  assert.match(
    md,
    /^- 参照: https:\/\/github\.com\/me\/app\/issues\/879 https:\/\/github\.com\/me\/awai\/issues\/125$/m,
  );
  // 本文の行頭の # は見出しに読まれないよう全角にする。箇条書きは残す。
  assert.match(md, /^＃ Conflicts:$/m);
  assert.match(md, /^- 箇条$/m);
  assert.doesNotMatch(md, /Co-Authored-By/);
  // trailer が無ければ「記録なし」。
  const [plain] = renderGitLogMonths({
    ...JST,
    repos: [repo()],
    windowStart: "2026-09-01T00:00:00.000Z",
    commits: [commit({})],
  });
  assert.match(plain.markdown, /^- 書いた AI: 記録なし$/m);
});

test("対象期間の始まりを含む月は欠けた月の印を付ける（月の頭から始まれば付けない）", () => {
  const input = {
    ...JST,
    repos: [repo()],
    commits: [commit({ authorDate: "2026-09-20T10:00:00+09:00" })],
  };
  const [partial] = renderGitLogMonths({ ...input, windowStart: "2026-09-10T00:00:00.000Z" });
  assert.equal(partial.partial, true);
  assert.match(partial.markdown, /^partial_since: "2026-09-10T00:00:00.000Z"$/m);
  const [whole] = renderGitLogMonths({ ...input, windowStart: "2026-08-31T15:00:00.000Z" });
  assert.equal(whole.partial, false);
  // 読み取り器の期間は UTC の日の頭から。日本時間の 9/1 9:00 からなら、9/1 0:00〜8:59 が欠けている。
  const [utcStart] = renderGitLogMonths({ ...input, windowStart: "2026-09-01T00:00:00.000Z" });
  assert.equal(utcStart.partial, true);
  // 貯めた物がもっと前から始まっていれば（coverFrom）、欠けていない。
  const [covered] = renderGitLogMonths({
    ...input,
    windowStart: "2026-09-10T00:00:00.000Z",
    coverFrom: new Map([["github.com/me/app\u0000" + "2026-09", "2026-08-01T00:00:00.000Z"]]),
  });
  assert.equal(covered.partial, false);
});

test("中身は決定的で、入力の順に依らない。同じ名前のリポはフォルダ名を分ける", () => {
  const commits = [
    commit({ authorDate: "2026-11-01T10:00:00+09:00" }),
    commit({ authorDate: "2026-11-01T10:00:00+09:00" }),
    commit({ authorDate: "2026-11-03T10:00:00+09:00", repo: "gitlab.example.com/x/app" }),
  ];
  const repos = [repo(), repo({ id: "gitlab.example.com/x/app", name: "app" })];
  const once = renderGitLogMonths({ ...JST, repos, commits, windowStart: "2026-10-01" });
  const again = renderGitLogMonths({
    ...JST,
    repos: [...repos].reverse(),
    commits: [...commits].reverse(),
    windowStart: "2026-10-01",
  });
  assert.deepEqual(again, once);
  assert.deepEqual([...gitLogFolders(repos).values()], ["app", "app-2"]);
  assert.equal(gitLogFolders([{ id: "x", name: 'a/b:c*"' }]).get("x"), "a_b_c__");
  // 頭の `.` は外す（隠しフォルダにしない）。
  assert.equal(gitLogFolders([{ id: "x", name: ".github" }]).get("x"), "github");
  // 前に決めた割り当ては、後から同じ名前のリポ（識別子が前に来る）を足しても変えない。
  const kept = gitLogFolders(
    [repo({ id: "github.com/a/app" }), repo({ id: "github.com/b/app" })],
    new Map([["github.com/b/app", "app"]]),
  );
  assert.deepEqual(Object.fromEntries(kept), {
    "github.com/b/app": "app",
    "github.com/a/app": "app-2",
  });
});

test("索引はフォルダにある月を、リポごとに新しい順で並べる", () => {
  const index = renderGitLogIndex(
    [
      { folder: "tasuken", months: ["2026-10", "2026-11"] },
      { folder: "awai", months: ["2026-11"] },
      { folder: "empty", months: [] },
    ],
    "2026-11-29T10:00:00+09:00",
  );
  assert.ok(index.indexOf("## awai") < index.indexOf("## tasuken"));
  assert.ok(
    index.indexOf("- 2026-11（tasuken/2026-11.md）") <
      index.indexOf("- 2026-10（tasuken/2026-10.md）"),
  );
  assert.doesNotMatch(index, /## empty/);
});

// ---- 書き出し -------------------------------------------------------------------------

function tempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tasken-gitlog-"));
}

/** 書き出し先（同期フォルダの Logs/git）と、端末の貯めの置き場を 1 組作る。 */
function places() {
  const base = tempDirectory();
  return {
    directory: path.join(base, "root", "Logs", "git"),
    stateDirectory: path.join(base, "userData", "git-worklog", "export-state"),
  };
}

function projection(
  commits,
  windowStart = "2026-10-01T00:00:00.000Z",
  repos = [repo()],
  // 射影を作った時点。既定は、期間の始まりから 90 日後（期間いっぱいを読めている）。
  generatedAt = new Date(Date.parse(windowStart) + 90 * 86_400_000).toISOString(),
) {
  return {
    state: "ready",
    updating: false,
    manifest: { schemaVersion: 1, generatedAt, windowStart, repos, duplicates: [] },
    commits,
    skippedLines: 0,
  };
}

const chosen = (syncExport = true) => ({
  windowDays: null,
  repos: [{ path: "c:\\src\\app\\", name: null, hostKind: null, baseUrl: null, syncExport }],
});

test("入れたリポだけを、.md と同じ名前の .docx・索引・台帳にして書き、変わらなければ何も書かない", async () => {
  const { directory, stateDirectory } = places();
  const input = {
    ...JST,
    directory,
    stateDirectory,
    projection: projection([commit({ authorDate: "2026-11-02T10:00:00+09:00", body: OPUS })]),
    config: chosen(),
  };
  const first = await writeGitLogExport(input);
  assert.deepEqual(first, { written: 4, repos: 1 });
  for (const name of [
    "app/2026-11.md",
    "app/2026-11.docx",
    "index.md",
    "index.docx",
    GIT_LOG_LEDGER_FILE,
  ]) {
    assert.ok(fs.existsSync(path.join(directory, name)), name);
  }
  // docx は zip（PK）。
  assert.equal(
    fs.readFileSync(path.join(directory, "app/2026-11.docx")).subarray(0, 2).toString(),
    "PK",
  );
  const mtime = fs.statSync(path.join(directory, "app/2026-11.md")).mtimeMs;
  assert.deepEqual(await writeGitLogExport(input), { written: 0, repos: 1 });
  assert.equal(fs.statSync(path.join(directory, "app/2026-11.md")).mtimeMs, mtime);

  // 時刻だけ動いた（OneDrive・exFAT）ときは、読んで同じなら書かない。
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(directory, "app/2026-11.md"), later, later);
  assert.equal((await writeGitLogExport(input)).written, 0);

  // 入れていなければ何も作らない（フォルダも）。
  const untouched = places().directory;
  assert.deepEqual(
    await writeGitLogExport({ ...input, directory: untouched, config: chosen(false) }),
    {
      written: 0,
      repos: 0,
    },
  );
  assert.equal(fs.existsSync(untouched), false);
});

test("履歴は消さない：期間から外れた月は残して索引に並べ、狭まった期間でも前に書いたコミットを落とさない", async () => {
  const { directory, stateDirectory } = places();
  const write = (commits, windowStart) =>
    writeGitLogExport({
      ...JST,
      directory,
      stateDirectory,
      config: chosen(),
      projection: projection(commits, windowStart),
    });
  const early = commit({ subject: "9 月の初め", authorDate: "2026-09-02T10:00:00+09:00" });
  const late = commit({ subject: "9 月の終わり", authorDate: "2026-09-25T10:00:00+09:00" });
  const october = commit({ subject: "10 月", authorDate: "2026-10-05T10:00:00+09:00" });
  // 9 月の頭から読めていた回で、9 月と 10 月を書く。
  await write([early, late, october], "2026-08-31T15:00:00.000Z");
  const september = fs.readFileSync(path.join(directory, "app/2026-09.md"), "utf8");
  assert.match(september, /9 月の初め/);
  assert.doesNotMatch(september, /partial_since/);
  // 期間が 9 月の途中からに狭まった回：貯めと合わせるので 9 月は変わらない。8 月は射影に無いが消さない。
  fs.writeFileSync(path.join(directory, "app/2026-08.md"), "前に書いた 8 月\n");
  const result = await write([late, october], "2026-09-20T00:00:00.000Z");
  assert.equal(fs.readFileSync(path.join(directory, "app/2026-09.md"), "utf8"), september);
  assert.equal(
    fs.readFileSync(path.join(directory, "app/2026-08.md"), "utf8"),
    "前に書いた 8 月\n",
  );
  const index = fs.readFileSync(path.join(directory, "index.md"), "utf8");
  assert.match(index, /- 2026-08（app\/2026-08\.md）/);
  // 8 月を足したので索引（.md と .docx）だけが変わる。
  assert.equal(result.written, 2);
});

test("期間が短くて今月が欠けた月のままでも、新しいコミットは毎回足される", async () => {
  // 以前は「欠けた月はファイルが無いときだけ書く」ので、windowDays を 7 にすると月の初めの後は止まった。
  const { directory, stateDirectory } = places();
  const write = (commits, windowStart) =>
    writeGitLogExport({
      ...JST,
      directory,
      stateDirectory,
      config: chosen(),
      projection: projection(commits, windowStart),
    });
  const first = commit({ subject: "11/10", authorDate: "2026-11-10T10:00:00+09:00" });
  const second = commit({ subject: "11/20", authorDate: "2026-11-20T10:00:00+09:00" });
  await write([first], "2026-11-05T00:00:00.000Z");
  await write([second], "2026-11-15T00:00:00.000Z");
  const november = fs.readFileSync(path.join(directory, "app/2026-11.md"), "utf8");
  assert.match(november, /11\/10/);
  assert.match(november, /11\/20/);
  // どこから貯めているかは最初の期間の始まりのまま。
  assert.match(november, /^partial_since: "2026-11-05T00:00:00.000Z"$/m);
});

test("貯めが無いのに欠けた月のファイルがあれば（台帳を失った・別の端末が書いた）、中身を減らさない", async () => {
  const { directory, stateDirectory } = places();
  fs.mkdirSync(path.join(directory, "app"), { recursive: true });
  fs.writeFileSync(path.join(directory, "app/2026-09.md"), "前に書いた完全な 9 月\n");
  await writeGitLogExport({
    ...JST,
    directory,
    stateDirectory,
    config: chosen(),
    projection: projection(
      [commit({ authorDate: "2026-09-25T10:00:00+09:00" })],
      "2026-09-20T00:00:00.000Z",
    ),
  });
  assert.equal(
    fs.readFileSync(path.join(directory, "app/2026-09.md"), "utf8"),
    "前に書いた完全な 9 月\n",
  );
});

test("同じ名前のリポを後から足しても、前のリポのフォルダは変わらない", async () => {
  const { directory, stateDirectory } = places();
  const a = repo({ id: "github.com/a/app", path: "C:/src/a" });
  const b = repo({ id: "github.com/b/app", path: "C:/src/b" });
  const config = (paths) => ({
    windowDays: null,
    repos: paths.map((p) => ({
      path: p,
      name: null,
      hostKind: null,
      baseUrl: null,
      syncExport: true,
    })),
  });
  const fromB = commit({
    repo: b.id,
    subject: "b の仕事",
    authorDate: "2026-11-02T10:00:00+09:00",
  });
  const fromA = commit({
    repo: a.id,
    subject: "a の仕事",
    authorDate: "2026-11-03T10:00:00+09:00",
  });
  await writeGitLogExport({
    ...JST,
    directory,
    stateDirectory,
    config: config(["C:/src/b"]),
    projection: projection([fromB], undefined, [b]),
  });
  await writeGitLogExport({
    ...JST,
    directory,
    stateDirectory,
    config: config(["C:/src/b", "C:/src/a"]),
    projection: projection([fromA, fromB], undefined, [a, b]),
  });
  assert.match(fs.readFileSync(path.join(directory, "app/2026-11.md"), "utf8"), /b の仕事/);
  assert.match(fs.readFileSync(path.join(directory, "app-2/2026-11.md"), "utf8"), /a の仕事/);
});

test("書き出しは、ルートが無い・View の書き手でない・入れたリポが無いときは書かずに理由を返す", async () => {
  const root = tempDirectory();
  const run = (target, config = chosen()) =>
    createGitLogExporter({
      target: () => target,
      stateDirectory: path.join(root, "state"),
    }).run(projection([commit({})]), config);
  assert.equal((await run({ root: "", writer: true })).state, "no-root");
  assert.equal((await run({ root, writer: false })).state, "not-writer");
  assert.equal((await run({ root, writer: true }, chosen(false))).state, "off");
  assert.equal(fs.existsSync(path.join(root, "Logs")), false);
  const ok = await run({ root, writer: true });
  assert.equal(ok.state, "ok");
  assert.equal(ok.directory, gitLogDirectory(root));
  assert.equal(ok.directory, path.join(root, "Logs", "git"));
  assert.ok(ok.written > 0);
});

// ---- 再レビューの指摘（#880） -------------------------------------------------------------

/** 1 つの書き手（同じ貯め・同じ書き出し先）で、射影を変えて何回か書く。 */
function writer(directory, stateDirectory) {
  return (commits, windowStart, generatedAt) =>
    writeGitLogExport({
      ...JST,
      directory,
      stateDirectory,
      config: chosen(),
      projection: projection(commits, windowStart, undefined, generatedAt),
    });
}

test("守った欠けた月は、2 回目の更新でも中身を減らさない（貯めも書かない）", async () => {
  const { directory, stateDirectory } = places();
  fs.mkdirSync(path.join(directory, "app"), { recursive: true });
  const complete = "別の端末が書いた完全な 9 月（9/3 を含む）\n";
  fs.writeFileSync(path.join(directory, "app/2026-09.md"), complete);
  // 貯めの無い新しい書き手が、9/10 から始まる射影で 2 回動く。
  const write = writer(directory, stateDirectory);
  const late = commit({ authorDate: "2026-09-25T10:00:00+09:00" });
  await write([late], "2026-09-10T00:00:00.000Z");
  await write([late], "2026-09-10T00:00:00.000Z");
  assert.equal(fs.readFileSync(path.join(directory, "app/2026-09.md"), "utf8"), complete);
});

test("期間の中は今の射影が正：rebase・amend で消えたコミットは書き出しからも消える", async () => {
  const { directory, stateDirectory } = places();
  const write = writer(directory, stateDirectory);
  const before = commit({ subject: "画面を直す", authorDate: "2026-11-10T10:00:00+09:00" });
  const after = { ...before, hash: "c".repeat(40) };
  await write([before], "2026-10-01T00:00:00.000Z");
  await write([after], "2026-10-01T00:00:00.000Z");
  const november = fs.readFileSync(path.join(directory, "app/2026-11.md"), "utf8");
  assert.match(november, /^commit_count: 1$/m);
  assert.doesNotMatch(november, new RegExp(before.hash.slice(0, 8)));
});

test("台帳を失っても、端末の貯めか月のファイルの前置きからフォルダの割り当てを引き継ぐ", async () => {
  const a = repo({ id: "github.com/a/app", path: "C:/src/a" });
  const b = repo({ id: "github.com/b/app", path: "C:/src/b" });
  const entry = (p) => ({ path: p, name: null, hostKind: null, baseUrl: null, syncExport: true });
  const both = { windowDays: null, repos: [entry("C:/src/a"), entry("C:/src/b")] };
  const onlyB = { windowDays: null, repos: [entry("C:/src/b")] };
  const fromB = commit({
    repo: b.id,
    subject: "b の仕事",
    authorDate: "2026-11-02T10:00:00+09:00",
  });
  const fromA = commit({
    repo: a.id,
    subject: "a の仕事",
    authorDate: "2026-11-03T10:00:00+09:00",
  });
  const { directory, stateDirectory } = places();
  const run = (state, commits, repos, config) =>
    writeGitLogExport({
      ...JST,
      directory,
      stateDirectory: state,
      config,
      projection: projection(commits, undefined, repos),
    });
  // b だけを出していた頃に b が app/ を取る。
  await run(stateDirectory, [fromB], [b], onlyB);
  // 台帳を失い、a も足した：端末の貯めの割り当てで、b は app/ のまま。
  fs.rmSync(path.join(directory, GIT_LOG_LEDGER_FILE));
  await run(stateDirectory, [fromA, fromB], [a, b], both);
  assert.match(fs.readFileSync(path.join(directory, "app/2026-11.md"), "utf8"), /b の仕事/);
  // 台帳も貯めも無い端末（書き手を替えた）でも、月のファイルの前置き（repo_id）から立て直す。
  fs.rmSync(path.join(directory, GIT_LOG_LEDGER_FILE));
  await run(places().stateDirectory, [fromA, fromB], [a, b], both);
  assert.match(fs.readFileSync(path.join(directory, "app/2026-11.md"), "utf8"), /b の仕事/);
  assert.match(fs.readFileSync(path.join(directory, "app-2/2026-11.md"), "utf8"), /a の仕事/);
});

test("書き手が期間より長く止まった間は、月のファイルに抜けとして書く", async () => {
  const { directory, stateDirectory } = places();
  const write = writer(directory, stateDirectory);
  // 9/5 に作った射影まで貯め、次は 9/20 から始まる射影（9/5〜9/20 を読めていない）。
  await write(
    [commit({ authorDate: "2026-09-02T10:00:00+09:00" })],
    "2026-08-31T15:00:00.000Z",
    "2026-09-05T00:00:00.000Z",
  );
  await write(
    [commit({ authorDate: "2026-09-25T10:00:00+09:00" })],
    "2026-09-20T00:00:00.000Z",
    "2026-11-29T00:00:00.000Z",
  );
  assert.match(
    fs.readFileSync(path.join(directory, "app/2026-09.md"), "utf8"),
    /2026-09-05 から 2026-09-20 までは書き出しが止まっていた/,
  );
});
