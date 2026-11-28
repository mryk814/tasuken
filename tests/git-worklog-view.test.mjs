import assert from "node:assert/strict";
import test from "node:test";

import {
  EMPTY_WORKLOG_FILTER,
  authorKey,
  buildReferenceUrl,
  buildWorklogTimeline,
  countTimelineCommits,
  createWorklogMatcher,
  daysToRender,
  filterWorklogTimeline,
  groupAuthors,
  isIntegratedHint,
  linkifyWorklogText,
  normalizeRepoPath,
  repoFolderName,
  worklogLocalTime,
} from "../src/renderer/src/features/workspace/lib/gitWorklogView.ts";

// 試験は日本時間で読む（動かす PC の場所に結果を左右させない）。
const JST = { utcOffsetMinutes: 540 };
let serial = 0;

function commit(fields = {}) {
  serial += 1;
  return {
    repo: "github.com/me/app",
    hash: String(serial).padStart(40, "0"),
    parents: [],
    authorDate: "2026-11-27T10:00:00+09:00",
    commitDate: "2026-11-27T10:00:00+09:00",
    authorName: "山田 太郎",
    authorEmail: "taro@example.com",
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
  };
}

const subjects = (block) => block.commits.map((item) => item.subject);

// ---- 日と時刻 ---------------------------------------------------------------------

test("作者日時は、指定した時差の日と時刻で読む", () => {
  const ms = Date.parse("2026-11-26T23:30:00Z");
  assert.deepEqual(worklogLocalTime(ms, JST), { day: "2026-11-27", time: "08:30" });
  assert.deepEqual(worklogLocalTime(ms, { utcOffsetMinutes: 0 }), {
    day: "2026-11-26",
    time: "23:30",
  });
});

// ---- 作業ブロック -------------------------------------------------------------------

test("同じ日・同じリポの中で、ブランチの手がかりと作者でまとめる", () => {
  const days = buildWorklogTimeline(
    [
      commit({ subject: "a", authorDate: "2026-11-27T10:00:00+09:00" }),
      commit({
        subject: "b",
        authorDate: "2026-11-27T10:10:00+09:00",
        branchHint: "feature/x",
        hintSource: "unique",
      }),
      commit({ subject: "c", authorDate: "2026-11-27T10:20:00+09:00" }),
      commit({
        subject: "d",
        authorDate: "2026-11-27T10:30:00+09:00",
        authorName: "佐藤 花子",
        authorEmail: "hanako@example.com",
      }),
    ],
    JST,
  );
  assert.equal(days.length, 1);
  assert.equal(days[0].repos.length, 1);
  const blocks = days[0].repos[0].blocks;
  // 新しい順（ブロックの最後のコミットの時刻）。
  assert.deepEqual(blocks.map(subjects), [["d"], ["c", "a"], ["b"]]);
  assert.deepEqual(
    blocks.map((block) => [block.branchHint, block.authorKey]),
    [
      ["main", "hanako@example.com"],
      ["main", "taro@example.com"],
      ["feature/x", "taro@example.com"],
    ],
  );
});

test("隣り合うコミットが 60 分以上空いたら別の作業ブロックにする（59 分は同じ）", () => {
  const days = buildWorklogTimeline(
    [
      commit({ subject: "朝1", authorDate: "2026-11-27T09:00:00+09:00" }),
      commit({ subject: "朝2", authorDate: "2026-11-27T09:59:00+09:00" }),
      commit({ subject: "昼1", authorDate: "2026-11-27T10:59:00+09:00" }),
      commit({ subject: "昼2", authorDate: "2026-11-27T11:10:00+09:00" }),
    ],
    JST,
  );
  const blocks = days[0].repos[0].blocks;
  assert.deepEqual(blocks.map(subjects), [
    ["昼2", "昼1"],
    ["朝2", "朝1"],
  ]);
  assert.equal(blocks[1].startMs, Date.parse("2026-11-27T09:00:00+09:00"));
  assert.equal(blocks[1].endMs, Date.parse("2026-11-27T09:59:00+09:00"));
});

test("間隔は同じまとまりの中で測る（別の作者のコミットが間にあっても分けない）", () => {
  const days = buildWorklogTimeline(
    [
      commit({ subject: "太郎1", authorDate: "2026-11-27T09:00:00+09:00" }),
      commit({
        subject: "花子",
        authorDate: "2026-11-27T09:20:00+09:00",
        authorEmail: "hanako@example.com",
      }),
      commit({ subject: "太郎2", authorDate: "2026-11-27T09:40:00+09:00" }),
    ],
    JST,
  );
  assert.deepEqual(days[0].repos[0].blocks.map(subjects), [["太郎2", "太郎1"], ["花子"]]);
});

test("束ねは決定的で、入力の順に依らない", () => {
  const commits = [];
  for (let index = 0; index < 40; index += 1) {
    commits.push(
      commit({
        subject: `c${index}`,
        repo: index % 3 === 0 ? "gitlab.example.com/g/p" : "github.com/me/app",
        authorDate: new Date(
          Date.parse("2026-11-20T00:00:00Z") + index * 47 * 60_000,
        ).toISOString(),
        authorEmail: index % 4 === 0 ? "hanako@example.com" : "taro@example.com",
        branchHint: index % 5 === 0 ? null : "main",
        hintSource: index % 5 === 0 ? null : "default-lineage",
      }),
    );
  }
  const expected = buildWorklogTimeline(commits, JST);
  const shuffled = [...commits].sort((a, b) =>
    a.hash.at(-1) + a.hash < b.hash.at(-1) + b.hash ? -1 : 1,
  );
  assert.deepEqual(buildWorklogTimeline(shuffled, JST), expected);
  assert.deepEqual(buildWorklogTimeline([...commits].reverse(), JST), expected);
  assert.equal(countTimelineCommits(expected), 40);
});

test("日は新しい順、リポは manifest の順に並ぶ", () => {
  const days = buildWorklogTimeline(
    [
      commit({ repo: "b", authorDate: "2026-11-26T10:00:00+09:00" }),
      commit({ repo: "a", authorDate: "2026-11-27T10:00:00+09:00" }),
      commit({ repo: "b", authorDate: "2026-11-27T11:00:00+09:00" }),
      commit({ repo: "z-unlisted", authorDate: "2026-11-27T12:00:00+09:00" }),
    ],
    { ...JST, repoOrder: ["b", "a"] },
  );
  assert.deepEqual(
    days.map((day) => [day.day, day.repos.map((group) => group.repoId)]),
    [
      ["2026-11-27", ["b", "a", "z-unlisted"]],
      ["2026-11-26", ["b"]],
    ],
  );
  assert.deepEqual(
    days.map((day) => day.commitCount),
    [3, 1],
  );
});

test("日をまたぐ作業は日ごとに分かれる（日の境目は読む側の時差）", () => {
  const commits = [
    commit({ subject: "前の日", authorDate: "2026-11-26T23:50:00+09:00" }),
    commit({ subject: "次の日", authorDate: "2026-11-27T00:10:00+09:00" }),
  ];
  assert.deepEqual(
    buildWorklogTimeline(commits, JST).map((day) => day.day),
    ["2026-11-27", "2026-11-26"],
  );
  // UTC で読めば同じ日の 1 ブロック。
  const utc = buildWorklogTimeline(commits, { utcOffsetMinutes: 0 });
  assert.equal(utc.length, 1);
  assert.equal(utc[0].repos[0].blocks.length, 1);
});

test("ブロックの変更量はマージを数えない（マージは変更量を持たない）", () => {
  const days = buildWorklogTimeline(
    [
      commit({ authorDate: "2026-11-27T10:00:00+09:00" }),
      commit({ authorDate: "2026-11-27T10:05:00+09:00", isMerge: true, changes: null }),
      commit({
        authorDate: "2026-11-27T10:10:00+09:00",
        changes: { files: 3, added: 5, deleted: 7, binary: 1 },
      }),
    ],
    JST,
  );
  assert.deepEqual(days[0].repos[0].blocks[0].totals, { files: 4, added: 15, deleted: 9 });
});

test("手がかりが無い・マージの件名から逆算した手がかりは、統合済みとして扱う", () => {
  assert.equal(isIntegratedHint(null), true);
  assert.equal(isIntegratedHint("merge-subject"), true);
  assert.equal(isIntegratedHint("default-lineage"), false);
  assert.equal(isIntegratedHint("unique"), false);
  const days = buildWorklogTimeline(
    [
      commit({ branchHint: null, hintSource: null }),
      commit({ branchHint: null, hintSource: null }),
    ],
    JST,
  );
  assert.equal(days[0].repos[0].blocks.length, 1);
  assert.equal(days[0].repos[0].blocks[0].branchHint, null);
});

// ---- 作者の名寄せ -------------------------------------------------------------------

test("作者はメールで名寄せする（大文字小文字・表記ゆれの名前を 1 人にする）", () => {
  const authors = groupAuthors([
    commit({ authorName: "Taro", authorEmail: "Taro@Example.com" }),
    commit({ authorName: "山田 太郎", authorEmail: "taro@example.com" }),
    commit({ authorName: "山田 太郎", authorEmail: " taro@example.com " }),
    commit({ authorName: "佐藤 花子", authorEmail: "hanako@example.com" }),
  ]);
  assert.deepEqual(
    authors.map((author) => [author.key, author.name, author.commitCount]),
    [
      ["taro@example.com", "山田 太郎", 3],
      ["hanako@example.com", "佐藤 花子", 1],
    ],
  );
});

test("メールの無い作者は名前でまとめる", () => {
  assert.equal(authorKey({ authorEmail: "", authorName: "Bot" }), "name:bot");
  assert.equal(authorKey({ authorEmail: "", authorName: "" }), "unknown");
  const authors = groupAuthors([
    commit({ authorEmail: "", authorName: "Bot" }),
    commit({ authorEmail: "", authorName: "bot" }),
  ]);
  assert.equal(authors.length, 1);
  assert.equal(authors[0].commitCount, 2);
});

test("作者の色は件数の順位に依らず、同じ人は同じ色のまま", () => {
  const taro = () => commit({ authorEmail: "taro@example.com" });
  const hanako = () => commit({ authorEmail: "hanako@example.com", authorName: "佐藤 花子" });
  const colors = (commits) =>
    Object.fromEntries(groupAuthors(commits).map((author) => [author.key, author.colorIndex]));
  const before = colors([taro(), taro(), hanako()]);
  const after = colors([taro(), hanako(), hanako(), hanako()]);
  assert.deepEqual(after, before);
  assert.notEqual(before["taro@example.com"], before["hanako@example.com"]);
});

// ---- 絞り込みと検索 -----------------------------------------------------------------

test("リポ・作者・マージの表示・検索で絞り込む", () => {
  const items = [
    commit({ subject: "設定画面を直す", repo: "a" }),
    commit({ subject: "Merge branch 'feature/x'", repo: "a", isMerge: true, changes: null }),
    commit({ subject: "Fix parser", repo: "b", authorEmail: "Hanako@example.com" }),
    commit({ subject: "docs", repo: "b", body: "設定の説明を足す", branchHint: "feature/docs" }),
  ];
  const pick = (filter) =>
    items
      .filter(createWorklogMatcher({ ...EMPTY_WORKLOG_FILTER, ...filter }))
      .map((c) => c.subject);
  assert.equal(pick({}).length, 4);
  assert.deepEqual(pick({ repoIds: ["b"] }), ["Fix parser", "docs"]);
  assert.deepEqual(pick({ authorKeys: ["hanako@example.com"] }), ["Fix parser"]);
  assert.deepEqual(pick({ showMerges: false }).includes("Merge branch 'feature/x'"), false);
  // 件名と本文の両方を見る。大文字小文字は区別しない。
  assert.deepEqual(pick({ query: "設定" }), ["設定画面を直す", "docs"]);
  assert.deepEqual(pick({ query: "FIX" }), ["Fix parser"]);
  // 語は全部を含むもの。ブランチの手がかりとハッシュでも探せる。
  assert.deepEqual(pick({ query: "設定 docs" }), ["docs"]);
  assert.deepEqual(pick({ query: "feature/docs" }), ["docs"]);
  assert.deepEqual(pick({ query: items[2].hash }), ["Fix parser"]);
  assert.deepEqual(pick({ query: "どこにも無い語" }), []);
});

test("絞り込みは作業ブロックの境目を動かさず、空になった日・リポ・ブロックを落とす", () => {
  const days = buildWorklogTimeline(
    [
      commit({ subject: "a1", repo: "a", authorDate: "2026-11-27T09:00:00+09:00" }),
      commit({
        subject: "merge",
        repo: "a",
        authorDate: "2026-11-27T09:30:00+09:00",
        isMerge: true,
        changes: null,
      }),
      commit({ subject: "a2", repo: "a", authorDate: "2026-11-27T10:00:00+09:00" }),
      commit({ subject: "b1", repo: "b", authorDate: "2026-11-27T10:00:00+09:00" }),
      commit({ subject: "old", repo: "b", authorDate: "2026-11-20T10:00:00+09:00" }),
    ],
    JST,
  );
  // 条件が無ければ同じ物を返す（描き直しを起こさない）。
  assert.equal(filterWorklogTimeline(days, EMPTY_WORKLOG_FILTER), days);

  const noMerges = filterWorklogTimeline(days, { ...EMPTY_WORKLOG_FILTER, showMerges: false });
  // マージを抜くと a1 と a2 は 60 分空くが、ブロックは分かれない。
  assert.deepEqual(noMerges[0].repos[0].blocks.map(subjects), [["a2", "a1"]]);
  assert.equal(noMerges[0].repos[0].blocks[0].key, days[0].repos[0].blocks[0].key);
  assert.equal(noMerges[0].commitCount, 3);

  const onlyB = filterWorklogTimeline(days, { ...EMPTY_WORKLOG_FILTER, repoIds: ["b"] });
  assert.deepEqual(
    onlyB.map((day) => [day.day, day.repos.map((group) => group.repoId), day.commitCount]),
    [
      ["2026-11-27", ["b"], 1],
      ["2026-11-20", ["b"], 1],
    ],
  );
  const searched = filterWorklogTimeline(days, { ...EMPTY_WORKLOG_FILTER, query: "old" });
  assert.deepEqual(
    searched.map((day) => day.day),
    ["2026-11-20"],
  );
  assert.deepEqual(filterWorklogTimeline(days, { ...EMPTY_WORKLOG_FILTER, query: "無い" }), []);
});

test("絞り込んだブロックの変更量は、見えているコミットの合計", () => {
  const days = buildWorklogTimeline(
    [
      commit({ subject: "keep", changes: { files: 1, added: 1, deleted: 1, binary: 0 } }),
      commit({ subject: "drop", changes: { files: 9, added: 9, deleted: 9, binary: 0 } }),
    ],
    JST,
  );
  const filtered = filterWorklogTimeline(days, { ...EMPTY_WORKLOG_FILTER, query: "keep" });
  assert.deepEqual(filtered[0].repos[0].blocks[0].totals, { files: 1, added: 1, deleted: 1 });
});

test("描く日数は、件数が足りる所まで（日の途中では切らない）", () => {
  const days = [
    { commitCount: 120 },
    { commitCount: 50 },
    { commitCount: 80 },
    { commitCount: 10 },
  ];
  assert.equal(daysToRender(days, 100), 1);
  assert.equal(daysToRender(days, 121), 2);
  assert.equal(daysToRender(days, 250), 3);
  assert.equal(daysToRender(days, 10_000), 4);
  assert.equal(daysToRender([], 100), 0);
});

// ---- 参照リンク ---------------------------------------------------------------------

const github = { hostKind: "github", baseUrl: "https://github.com/me/app" };
const gitlab = { hostKind: "gitlab", baseUrl: "https://gitlab.example.com/group/sub/proj" };
const unknown = { hostKind: "unknown", baseUrl: null };
const number = (id) => ({ kind: "number", raw: `#${id}`, id });
const mr = (id) => ({ kind: "mr", raw: `!${id}`, id });
const url = (raw) => ({ kind: "url", raw, id: null });

test("GitHub の番号参照は issues の URL にする", () => {
  assert.equal(buildReferenceUrl(number(836), github), "https://github.com/me/app/issues/836");
  // `!N` は GitHub には無いので、リンクにしない。
  assert.equal(buildReferenceUrl(mr(12), github), null);
});

test("GitLab は区切り形式の URL にする（サブグループのパスを保つ）", () => {
  assert.equal(
    buildReferenceUrl(mr(12), gitlab),
    "https://gitlab.example.com/group/sub/proj/-/merge_requests/12",
  );
  assert.equal(
    buildReferenceUrl(number(34), gitlab),
    "https://gitlab.example.com/group/sub/proj/-/issues/34",
  );
  // 契約の別名（merge_request）と、基底 URL の末尾の区切りも受ける。
  assert.equal(
    buildReferenceUrl(
      { kind: "merge_request", raw: "!7", id: 7 },
      { hostKind: "gitlab", baseUrl: "https://gitlab.example.com/g/p/" },
    ),
    "https://gitlab.example.com/g/p/-/merge_requests/7",
  );
});

test("生の URL は、リポのホスト種別に依らずそのまま", () => {
  const raw = "https://example.com/docs?page=2#top";
  assert.equal(buildReferenceUrl(url(raw), unknown), raw);
  assert.equal(buildReferenceUrl(url(raw), github), raw);
  assert.equal(buildReferenceUrl(url(raw), null), raw);
  assert.equal(buildReferenceUrl(url("javascript:alert(1)"), github), null);
});

test("ホスト種別が分からない・基底 URL が無い・番号がおかしい参照はリンクにしない", () => {
  assert.equal(buildReferenceUrl(number(1), unknown), null);
  assert.equal(
    buildReferenceUrl(number(1), { hostKind: "unknown", baseUrl: "https://x.example/a" }),
    null,
  );
  assert.equal(buildReferenceUrl(number(1), { hostKind: "github", baseUrl: null }), null);
  assert.equal(buildReferenceUrl(number(1), { hostKind: "github", baseUrl: "ftp://x/a" }), null);
  assert.equal(buildReferenceUrl(number(1), null), null);
  assert.equal(buildReferenceUrl({ kind: "number", raw: "#0", id: 0 }, github), null);
  assert.equal(buildReferenceUrl({ kind: "number", raw: "#x", id: null }, github), null);
  assert.equal(buildReferenceUrl({ kind: "ticket", raw: "ABC-1", id: 1 }, github), null);
});

test("件名を、参照リンクとそれ以外に分ける", () => {
  assert.deepEqual(linkifyWorklogText("Add parser (#34) と #7", [number(34), number(7)], github), [
    { text: "Add parser (", href: null },
    { text: "#34", href: "https://github.com/me/app/issues/34" },
    { text: ") と ", href: null },
    { text: "#7", href: "https://github.com/me/app/issues/7" },
  ]);
  assert.deepEqual(linkifyWorklogText("See merge request group/sub/proj!12", [mr(12)], gitlab), [
    { text: "See merge request group/sub/proj", href: null },
    { text: "!12", href: "https://gitlab.example.com/group/sub/proj/-/merge_requests/12" },
  ]);
});

test("リンクにできない参照は素の文字のまま残る", () => {
  assert.deepEqual(linkifyWorklogText("直す #34", [number(34)], unknown), [
    { text: "直す #34", href: null },
  ]);
  assert.deepEqual(linkifyWorklogText("", [number(34)], github), [{ text: "", href: null }]);
  assert.deepEqual(linkifyWorklogText("参照なし", [], github), [{ text: "参照なし", href: null }]);
});

test("`#12` は `#123`・`C#12`・URL の中の `#12` に当てない", () => {
  const raw = "https://example.com/a#12";
  assert.deepEqual(
    linkifyWorklogText(`C#12 #123 と #12 と ${raw}`, [number(12), url(raw)], github),
    [
      { text: "C#12 #123 と ", href: null },
      { text: "#12", href: "https://github.com/me/app/issues/12" },
      { text: " と ", href: null },
      { text: raw, href: raw },
    ],
  );
});

// ---- 対象リポの登録 -----------------------------------------------------------------

test("同じ場所の clone は、区切りと大文字小文字が違っても同じとみなす", () => {
  assert.equal(normalizeRepoPath("C:\\Repos\\App\\"), normalizeRepoPath("c:/repos/app"));
  assert.notEqual(normalizeRepoPath("C:\\Repos\\App"), normalizeRepoPath("C:\\Repos\\App2"));
  assert.equal(repoFolderName("C:\\Repos\\App\\"), "App");
  assert.equal(repoFolderName("/home/me/proj"), "proj");
});
