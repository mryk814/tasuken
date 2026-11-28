import assert from "node:assert/strict";
import test from "node:test";

import {
  BODY_MAX_CHARS,
  branchNameFromMergeSubject,
  computeBranchEvidence,
  createBranchHinter,
  detectCherryPick,
  detectRevert,
  extractReferences,
  inferBaseUrl,
  inferHostKind,
  jsonlFileName,
  normalizeRemoteUrl,
  parseDecorations,
  parseGitLog,
  parseNumstat,
  repoIdentifier,
  sanitizeRemoteUrl,
  splitMessage,
} from "../tools/git-worklog/projection.mjs";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);

test("remote URL は ssh 形式も https 形式も同じ host/path に正規化し、サブグループを保つ", () => {
  const expected = "gitlab.example.com/group/sub/proj";
  for (const url of [
    "git@gitlab.example.com:group/sub/proj.git",
    "ssh://git@gitlab.example.com:2222/group/sub/proj.git",
    "https://gitlab.example.com/group/sub/proj.git",
    "https://user:secret@GitLab.Example.com:8443/group/sub/proj/",
  ]) {
    assert.equal(normalizeRemoteUrl(url), expected, url);
  }
  assert.equal(normalizeRemoteUrl("C:\\work\\repo"), null);
  assert.equal(normalizeRemoteUrl("/srv/git/repo.git"), null);
  assert.equal(normalizeRemoteUrl("file:///srv/git/repo.git"), null);
  assert.equal(normalizeRemoteUrl(""), null);
});

test("manifest に載せる remote URL から認証情報を落とす", () => {
  assert.equal(
    sanitizeRemoteUrl("https://user:secret@gitlab.example.com/g/p.git"),
    "https://gitlab.example.com/g/p.git",
  );
  assert.equal(
    sanitizeRemoteUrl("git@gitlab.example.com:g/p.git"),
    "git@gitlab.example.com:g/p.git",
  );
});

test("ホスト種別は設定が最優先、無ければ推定、分からなければ unknown でリンクの基底も出さない", () => {
  assert.equal(inferHostKind("github.com/o/r", null), "github");
  assert.equal(inferHostKind("gitlab.example.com/g/p", null), "gitlab");
  assert.equal(inferHostKind("git.corp.example/g/p", null), "unknown");
  assert.equal(inferHostKind("git.corp.example/g/p", "gitlab"), "gitlab");
  assert.equal(inferBaseUrl("github.com/o/r", "github", null), "https://github.com/o/r");
  assert.equal(inferBaseUrl("git.corp.example/g/p", "unknown", null), null);
  assert.equal(
    inferBaseUrl("git.corp.example/g/p", "gitlab", "https://x.example/y/"),
    "https://x.example/y",
  );
});

test("リポ識別子は remote 由来、無ければローカルパスのハッシュ", () => {
  assert.equal(repoIdentifier("gitlab.example.com/g/p", "/a"), "gitlab.example.com/g/p");
  const local = repoIdentifier(null, "C:\\Work\\Repo");
  assert.match(local, /^local-[0-9a-f]{12}$/);
  assert.equal(local, repoIdentifier(null, "c:/work/repo"));
  assert.match(
    jsonlFileName("gitlab.example.com/g/p"),
    /^repos\/gitlab\.example\.com_g_p-[0-9a-f]{8}\.jsonl$/,
  );
});

test("参照は !N=MR、#N=番号、URL を出現順に取り、チケット番号や語の一部は拾わない", () => {
  const refs = extractReferences(
    "Fix (#34) and !12, see https://gitlab.example.com/g/p/-/issues/5#note_1. UTF-8 HTTP-2 C#12 wow!7 &#39; 修正#35です !12",
  );
  assert.deepEqual(refs, [
    { kind: "number", raw: "#34", id: 34 },
    { kind: "mr", raw: "!12", id: 12 },
    { kind: "url", raw: "https://gitlab.example.com/g/p/-/issues/5#note_1", id: null },
    { kind: "number", raw: "#35", id: 35 },
  ]);
});

test("GitLab のマージコミット本文の定型（パス直後の !N）から MR を取る", () => {
  assert.deepEqual(extractReferences("See merge request group/sub/proj!12"), [
    { kind: "mr", raw: "!12", id: 12 },
  ]);
});

test("件名と本文を分け、CRLF を LF にし、本文は上限で切って全文は別に返す", () => {
  const split = splitMessage("件名\r\n\r\n一行目\r\n二行目\r\n");
  assert.deepEqual(
    { subject: split.subject, body: split.body, truncated: split.bodyTruncated },
    { subject: "件名", body: "一行目\n二行目", truncated: false },
  );
  const long = splitMessage("s\n\n" + "あ".repeat(BODY_MAX_CHARS) + "\nCloses #99");
  assert.equal(long.bodyTruncated, true);
  assert.equal(Array.from(long.body).length, BODY_MAX_CHARS);
  assert.ok(long.fullBody.includes("#99") && !long.body.includes("#99"));
  assert.deepEqual(splitMessage("だけ件名"), {
    subject: "だけ件名",
    body: "",
    bodyTruncated: false,
    fullBody: "",
  });
});

test("打ち消しは件名または本文の定型から、cherry-pick 元は定型行から取る", () => {
  assert.deepEqual(detectRevert('Revert "Add x"', `This reverts commit ${H1}.`), {
    isRevert: true,
    revertedHash: H1,
  });
  assert.deepEqual(detectRevert('Revert "Add x"', "").revertedHash, null);
  assert.equal(detectRevert("Revert to old behavior", "").isRevert, false);
  assert.equal(detectRevert("x", "This reverts merge request !12").isRevert, true);
  assert.equal(
    detectCherryPick(`a\n\n(cherry picked from commit ${H1})\n(cherry picked from commit ${H2})`),
    H2,
  );
  assert.equal(detectCherryPick("なし"), null);
});

test("git log の生出力を読み、メッセージ中の区切り文字が混じっても前のレコードに戻す", () => {
  const record = (hash, message, numstat = "") =>
    `\x1e${hash}\x1f${H2}\x1f2026-11-01T10:00:00+09:00\x1f2026-11-01T10:00:00+09:00\x1fN\x1fn@example.com\x1fHEAD -> main, tag: v1\x1f${message}\x1d\n${numstat}`;
  const text =
    record(H1, "subject\n\nbody\n", "\n3\t1\ta.txt\n-\t-\tb.bin\n") + record(H2, "x", "") + "";
  const records = parseGitLog(text);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].parents, [H2]);
  assert.deepEqual(parseNumstat(records[0].numstat), { files: 2, added: 3, deleted: 1, binary: 1 });
  const broken = parseGitLog(record(H1, "a\x1eb\x1fc") + record(H2, "z"));
  assert.equal(broken.length, 2);
  assert.ok(broken[0].message.includes("a\x1eb"));
});

test("装飾は HEAD を分け、origin/HEAD とスタッシュを落として昇順にする", () => {
  assert.deepEqual(
    parseDecorations("HEAD -> main, tag: v1, origin/main, origin/HEAD, refs/stash"),
    ["HEAD", "main", "origin/main", "tag: v1"],
  );
});

test("マージ件名から取り込まれたブランチ名を逆算する", () => {
  assert.equal(branchNameFromMergeSubject("Merge branch 'feature/a' into 'main'"), "feature/a");
  assert.equal(branchNameFromMergeSubject("Merge remote-tracking branch 'origin/fix/b'"), "fix/b");
  assert.equal(
    branchNameFromMergeSubject("Merge pull request #7 from octo/feature/c"),
    "feature/c",
  );
  assert.equal(branchNameFromMergeSubject("普通の件名"), null);
});

test("系譜・固有コミット・マージの取り込みを、親子関係だけから計算する", () => {
  const commit = (hash, parents, message = hash) => ({ hash, parents, message });
  // main: m1 - m2 - M(f2 を統合) - m3。feature は m1 から分岐した f1 - f2 で、M で統合済み。
  // wip は m3 から伸びた未統合のブランチ。
  const records = [
    commit("m1", []),
    commit("f1", ["m1"]),
    commit("f2", ["f1"]),
    commit("m2", ["m1"]),
    commit("M", ["m2", "f2"], "Merge branch 'feature/x' into 'main'"),
    commit("m3", ["M"]),
    commit("w1", ["m3"]),
  ];
  const evidence = computeBranchEvidence({
    records,
    defaultTip: "m3",
    branchTips: [{ name: "wip", isLocal: true, tip: "w1" }],
  });
  assert.deepEqual([...evidence.lineage].sort(), ["M", "m1", "m2", "m3"]);
  assert.deepEqual(
    evidence.branches.map((b) => [b.name, [...b.hashes]]),
    [["wip", ["w1"]]],
  );
  assert.deepEqual(
    evidence.mergeAttributions.map((m) => [m.name, [...m.hashes].sort()]),
    [["feature/x", ["f1", "f2"]]],
  );
  const hint = createBranchHinter({ defaultBranch: "main", ...evidence });
  assert.equal(hint("f1").hint, "feature/x");
  assert.equal(hint("w1").hint, "wip");
  assert.equal(hint("M").hint, "main");
});

test("ブランチの手がかりは系譜→固有コミット→マージ件名の順で、複数ならローカル優先→名前昇順", () => {
  const hinter = createBranchHinter({
    defaultBranch: "main",
    lineage: new Set(["L"]),
    branches: [
      { name: "b-remote", isLocal: false, hashes: new Set(["U", "V"]) },
      { name: "z-local", isLocal: true, hashes: new Set(["U"]) },
      { name: "a-local", isLocal: true, hashes: new Set(["U"]) },
    ],
    mergeAttributions: [{ name: "gone", hashes: new Set(["M"]) }],
  });
  assert.deepEqual(hinter("L"), { hint: "main", branches: ["main"], source: "default-lineage" });
  assert.deepEqual(hinter("U"), {
    hint: "a-local",
    branches: ["a-local", "z-local", "b-remote"],
    source: "unique",
  });
  assert.deepEqual(hinter("V"), { hint: "b-remote", branches: ["b-remote"], source: "unique" });
  assert.deepEqual(hinter("M"), { hint: "gone", branches: ["gone"], source: "merge-subject" });
  assert.deepEqual(hinter("?"), { hint: null, branches: [], source: null });
  const noDefault = createBranchHinter({
    defaultBranch: null,
    lineage: new Set(),
    branches: [],
    mergeAttributions: [],
  });
  assert.deepEqual(noDefault("L"), { hint: null, branches: [], source: null });
});
