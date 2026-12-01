import assert from "node:assert/strict";
import test from "node:test";

import {
  COMMIT_MESSAGE_EXAMPLE,
  COMMIT_MESSAGE_RULE,
  COMMIT_SECTIONS,
  EMPTY_WORKLOG_FILTER,
  buildCrossRepoUrl,
  buildReferenceUrl,
  buildWorklogTimeline,
  commitAgents,
  createWorklogMatcher,
  daysToRender,
  themeRepoCandidates,
  displayBody,
  findWorklogHead,
  laneTemplate,
  linkifyWorklogText,
  normalizeRepoPath,
  parseWorklogBody,
  refLabels,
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
    // コミット日時は、試験が決めなければ作者日時と同じ（rebase していないコミット）。
    commitDate: fields.commitDate ?? fields.authorDate ?? "2026-11-27T10:00:00+09:00",
  };
}
// ---- 日と時刻 ---------------------------------------------------------------------

test("作者日時は、指定した時差の日と時刻で読む", () => {
  const ms = Date.parse("2026-11-26T23:30:00Z");
  assert.deepEqual(worklogLocalTime(ms, JST), { day: "2026-11-27", time: "08:30" });
  assert.deepEqual(worklogLocalTime(ms, { utcOffsetMinutes: 0 }), {
    day: "2026-11-26",
    time: "23:30",
  });
});

// ---- 日 × リポの列と、枝の図 -----------------------------------------------------------

const h = (n) => String(n).padStart(40, "0");
/** 番号 n のコミット。親は番号で渡す。 */
function node(n, parents, time, fields = {}) {
  return commit({
    hash: h(n),
    parents: parents.map(h),
    authorDate: `2026-11-27T${time}:00+09:00`,
    ...fields,
  });
}
const numbers = (laneDay) => laneDay.rows.map((row) => Number(row.commit.hash));
const columnsOf = (laneDay) => laneDay.rows.map((row) => row.graph.column);
const seg = (from, to) => ({ from, to });
const shapeOf = (segments) => segments.map(({ from, to }) => seg(from, to));

test("一本道の履歴は 1 列。先端は上から線を引かず、根は下へ線を引かない", () => {
  const timeline = buildWorklogTimeline(
    [node(1, [], "10:00"), node(3, [2], "12:00"), node(2, [1], "11:00")],
    JST,
  );
  const lane = timeline.days[0].lanes[0];
  assert.deepEqual(numbers(lane), [3, 2, 1]);
  assert.deepEqual(columnsOf(lane), [0, 0, 0]);
  assert.deepEqual(shapeOf(lane.rows[0].graph.top), []);
  assert.deepEqual(shapeOf(lane.rows[0].graph.bottom), [seg(0, 0)]);
  assert.deepEqual(shapeOf(lane.rows[1].graph.top), [seg(0, 0)]);
  assert.deepEqual(shapeOf(lane.rows[2].graph.bottom), []);
  assert.deepEqual(
    lane.rows.map((row) => row.graph.width),
    [1, 1, 1],
  );
});

test("分かれたブランチは右の列に出て、マージで本線へ戻る（本線は左の列のまま）", () => {
  const timeline = buildWorklogTimeline(
    [
      node(1, [], "09:00"),
      node(2, [1], "10:00"),
      node(3, [1], "10:30"),
      node(4, [2, 3], "11:00", { isMerge: true, changes: null }),
    ],
    JST,
  );
  const lane = timeline.days[0].lanes[0];
  assert.deepEqual(numbers(lane), [4, 3, 2, 1]);
  assert.deepEqual(columnsOf(lane), [0, 1, 0, 0]);
  // マージは本線（最初の親）へまっすぐ、取り込んだ親へ右へ曲がる。
  assert.deepEqual(shapeOf(lane.rows[0].graph.bottom), [seg(0, 0), seg(0, 1)]);
  // 本線の 2 は、根 1 を待つ右の列を左へ寄せて閉じる。
  assert.deepEqual(shapeOf(lane.rows[2].graph.bottom), [seg(0, 0), seg(1, 0)]);
  assert.deepEqual(shapeOf(lane.rows[3].graph.top), [seg(0, 0)]);
  // 枝の色は列を開いたときに決まり、線の途中で変わらない。
  assert.notEqual(lane.rows[1].graph.color, lane.rows[0].graph.color);
  assert.equal(lane.rows[2].graph.color, lane.rows[0].graph.color);
});

test("子は親より上に並ぶ（rebase で作者日時が親より古くても線が上へ戻らない）", () => {
  const timeline = buildWorklogTimeline(
    [node(1, [], "14:00"), node(2, [1], "09:00"), node(3, [2], "09:30")],
    JST,
  );
  const lane = timeline.days[0].lanes[0];
  assert.deepEqual(numbers(lane), [3, 2, 1]);
  assert.deepEqual(columnsOf(lane), [0, 0, 0]);
  // 時刻が先へ進む行には切れ目を入れない。
  assert.deepEqual(
    lane.rows.map((row) => row.gapBefore),
    [false, false, false],
  );
});

test("rebase で前の日の作者日時が残っても、コミット日時で並べるので一本道は 1 列のまま", () => {
  // 3 は 11/27 23:00 に書き、翌日 11:00 に 2 の上へ rebase した。作者日時で日に分けると、
  // 3 が親の 2 より古い日に入り、2 が上から線を受けない偽の枝に見えていた（#879 のレビュー）。
  const timeline = buildWorklogTimeline(
    [
      node(1, [], "09:00", { authorDate: "2026-11-27T09:00:00+09:00" }),
      node(2, [1], "10:00", { authorDate: "2026-11-28T10:00:00+09:00" }),
      node(3, [2], "23:00", {
        authorDate: "2026-11-27T23:00:00+09:00",
        commitDate: "2026-11-28T11:00:00+09:00",
      }),
      node(4, [3], "12:00", { authorDate: "2026-11-28T12:00:00+09:00" }),
    ],
    JST,
  );
  assert.deepEqual(
    timeline.days.map((day) => [day.day, numbers(day.lanes[0]), columnsOf(day.lanes[0])]),
    [
      ["2026-11-28", [4, 3, 2], [0, 0, 0]],
      ["2026-11-27", [1], [0]],
    ],
  );
  assert.deepEqual(shapeOf(timeline.days[0].lanes[0].rows[2].graph.top), [seg(0, 0)]);
});

test("同じリポで 60 分以上さかのぼる行の前に、作業の切れ目を入れる（59 分は入れない）", () => {
  const timeline = buildWorklogTimeline(
    [node(1, [], "09:00"), node(2, [1], "10:00"), node(3, [2], "10:59")],
    JST,
  );
  assert.deepEqual(
    timeline.days[0].lanes[0].rows.map((row) => row.gapBefore),
    [false, false, true],
  );
});

test("枝の図は日をまたいで続く（前の日の行は上から線を受ける）", () => {
  const timeline = buildWorklogTimeline(
    [node(1, [], "10:00", { authorDate: "2026-11-26T10:00:00+09:00" }), node(2, [1], "10:00")],
    JST,
  );
  assert.deepEqual(
    timeline.days.map((day) => day.day),
    ["2026-11-27", "2026-11-26"],
  );
  assert.deepEqual(shapeOf(timeline.days[0].lanes[0].rows[0].graph.bottom), [seg(0, 0)]);
  assert.deepEqual(shapeOf(timeline.days[1].lanes[0].rows[0].graph.top), [seg(0, 0)]);
});

test("絞り込みで隠れたコミットを親に持つ行は、見えている祖先へ線をつなぐ", () => {
  const all = [node(1, [], "09:00"), node(2, [1], "10:00"), node(3, [2], "11:00")];
  const visible = [all[0], all[2]];
  const joined = buildWorklogTimeline(visible, { ...JST, allCommits: all }).days[0].lanes[0];
  assert.deepEqual(numbers(joined), [3, 1]);
  assert.deepEqual(shapeOf(joined.rows[0].graph.bottom), [seg(0, 0)]);
  assert.deepEqual(shapeOf(joined.rows[1].graph.top), [seg(0, 0)]);
  // 全部のコミットを渡さなければ、親の見えない線はそこで終わる。
  const cut = buildWorklogTimeline(visible, JST).days[0].lanes[0];
  assert.deepEqual(shapeOf(cut.rows[0].graph.bottom), []);
  assert.deepEqual(shapeOf(cut.rows[1].graph.top), []);
});

test("並びと図は決定的で、入力の順に依らない", () => {
  const commits = [
    node(1, [], "09:00"),
    node(2, [1], "10:00"),
    node(3, [1], "10:00"),
    node(4, [2, 3], "11:00", { isMerge: true }),
    node(5, [], "11:00", { repo: "other" }),
  ];
  const expected = buildWorklogTimeline(commits, JST);
  assert.deepEqual(buildWorklogTimeline([...commits].reverse(), JST), expected);
  assert.deepEqual(
    buildWorklogTimeline([commits[2], commits[4], commits[0], commits[3], commits[1]], JST),
    expected,
  );
});

test("日は新しい順、リポの列は manifest の順（コミットのあるリポだけ）", () => {
  const timeline = buildWorklogTimeline(
    [
      commit({ repo: "b", authorDate: "2026-11-26T10:00:00+09:00" }),
      commit({ repo: "a", authorDate: "2026-11-27T10:00:00+09:00" }),
      commit({ repo: "b", authorDate: "2026-11-27T11:00:00+09:00" }),
      commit({ repo: "z-unlisted", authorDate: "2026-11-27T12:00:00+09:00" }),
    ],
    { ...JST, repoOrder: ["b", "c-empty", "a"] },
  );
  assert.deepEqual(timeline.repoIds, ["b", "a", "z-unlisted"]);
  assert.deepEqual(
    timeline.days.map((day) => [day.day, day.lanes.map((lane) => lane.repoId), day.commitCount]),
    [
      ["2026-11-27", ["b", "a", "z-unlisted"], 3],
      ["2026-11-26", ["b"], 1],
    ],
  );
});

test("日をまたぐ作業は日ごとに分かれる（日の境目は読む側の時差）", () => {
  const commits = [
    commit({ subject: "前の日", authorDate: "2026-11-26T23:50:00+09:00" }),
    commit({ subject: "次の日", authorDate: "2026-11-27T00:10:00+09:00" }),
  ];
  assert.deepEqual(
    buildWorklogTimeline(commits, JST).days.map((day) => day.day),
    ["2026-11-27", "2026-11-26"],
  );
  const utc = buildWorklogTimeline(commits, { utcOffsetMinutes: 0 });
  assert.equal(utc.days.length, 1);
  assert.equal(utc.days[0].lanes[0].rows.length, 2);
});

test("列の 1 日の変更量はマージを数えない（マージは変更量を持たない）", () => {
  const timeline = buildWorklogTimeline(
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
  assert.deepEqual(timeline.days[0].lanes[0].totals, { files: 4, added: 15, deleted: 9 });
});

test("列の幅：注目が無ければ同じ幅、注目した列だけ広く、ほかは細く", () => {
  const even = laneTemplate(["a", "b", "c"], null);
  assert.equal(even.columns, "minmax(340px, 1fr) minmax(340px, 1fr) minmax(340px, 1fr)");
  assert.equal(even.minWidth, 1020);
  const focused = laneTemplate(["a", "b", "c"], "b");
  assert.equal(focused.columns, "200px minmax(640px, 1fr) 200px");
  assert.equal(focused.minWidth, 1040);
  // 見えていない列に注目していたら、同じ幅に戻す。
  assert.deepEqual(laneTemplate(["a", "b"], "gone"), laneTemplate(["a", "b"], null));
});

test("枝の名札：HEAD の付いたブランチ・同じ位置のリモート・リモートだけ・タグに分ける", () => {
  assert.deepEqual(refLabels(["HEAD", "main", "origin/main", "tag: v0.1.98"]), [
    { kind: "head", name: "main", remotes: ["origin"] },
    { kind: "tag", name: "v0.1.98", remotes: [] },
  ]);
  // ローカルのブランチが 2 つあれば、HEAD がどちらかは決められないので HEAD を別に出す。
  assert.deepEqual(
    refLabels(["HEAD", "claude/x", "main"]).map((label) => [label.kind, label.name]),
    [
      ["head", "HEAD"],
      ["branch", "claude/x"],
      ["branch", "main"],
    ],
  );
  assert.deepEqual(refLabels(["origin/feature"]), [
    { kind: "remote", name: "origin/feature", remotes: [] },
  ]);
  assert.deepEqual(refLabels([]), []);
  const head = node(9, [], "12:00", { decorations: ["HEAD", "main", "origin/main"] });
  assert.deepEqual(findWorklogHead([node(8, [], "13:00"), head]), { hash: h(9), branch: "main" });
  assert.equal(findWorklogHead([node(8, [], "13:00")]), null);
});

// ---- 書いた AI ---------------------------------------------------------------------

test("書いた AI は Co-Authored-By の trailer から読む（人の共著者は数えない）", () => {
  const body = [
    "本文",
    "",
    "Co-authored-by: Hanako <hanako@example.com>",
    "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
    "co-authored-by: Cursor <cursoragent@cursor.com>",
  ].join("\n");
  assert.deepEqual(
    commitAgents(commit({ body })).map((agent) => [agent.family, agent.label, agent.key]),
    [
      ["claude", "Opus 5.5", "claude:opus 5.5"],
      ["cursor", "Cursor", "cursor:cursor"],
    ],
  );
  assert.deepEqual(
    commitAgents(commit({ body: "Co-Authored-By: Codex gpt-5.5 <noreply@openai.com>" })).map(
      (agent) => agent.label,
    ),
    ["Codex gpt-5.5"],
  );
  assert.deepEqual(
    commitAgents(commit({ body: "Co-Authored-By: OpenCode <noreply@opencode.ai>" })).map(
      (agent) => agent.label,
    ),
    ["OpenCode"],
  );
  assert.deepEqual(
    commitAgents(
      commit({
        body: [
          "Co-Authored-By: Antigravity Gemini <noreply@google.com>",
          "Co-Authored-By: Antigravity Claude <noreply@google.com>",
        ].join("\n"),
      }),
    ).map((agent) => [agent.family, agent.label, agent.key, agent.colorIndex]),
    [
      ["antigravity", "Antigravity Gemini", "antigravity:antigravity gemini", 1],
      ["antigravity", "Antigravity Claude", "antigravity:antigravity claude", 1],
    ],
  );
  assert.equal(
    displayBody("本文\n\nCo-Authored-By: Antigravity Gemini <noreply@google.com>"),
    "本文",
  );
  assert.deepEqual(commitAgents(commit({ body: "trailer なし" })), []);
  // 会社のドメインのメールだけでは AI にしない（その会社の人の共著者）。
  assert.deepEqual(
    commitAgents(
      commit({
        body: "Co-authored-by: Jane Doe <jane@google.com>\nCo-authored-by: Sam <sam@openai.com>",
      }),
    ),
    [],
  );
  assert.equal(
    displayBody("本文\n\nCo-authored-by: Jane Doe <jane@google.com>"),
    "本文\n\nCo-authored-by: Jane Doe <jane@google.com>",
  );
});

test("本文の表示から AI の trailer だけを外す（人の共著者と他の trailer は残す）", () => {
  const body = [
    "なぜ変えたか",
    "",
    "Signed-off-by: me <me@example.com>",
    "Co-authored-by: Hanako <hanako@example.com>",
    "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>",
  ].join("\n");
  assert.equal(
    displayBody(body),
    "なぜ変えたか\n\nSigned-off-by: me <me@example.com>\nCo-authored-by: Hanako <hanako@example.com>",
  );
  assert.equal(displayBody("Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"), "");
});

test("コピーする書き方の見本は、この画面が読める形になっている", () => {
  // trailer の見本（4 つの道具と、例の 1 行）は、どれも書いた AI として読める。
  const lines = COMMIT_MESSAGE_RULE.split("\n").filter((line) =>
    /co-authored-by:/i.test(line.trim()),
  );
  assert.equal(lines.length, 5);
  for (const line of lines) {
    const filled = line.trim().replace("<モデル名>", "Model 1");
    assert.equal(commitAgents(commit({ body: filled })).length, 1, filled);
  }
  // 例の本文は、書き方に挙げた見出しが全部、その順で節になる。
  const body = displayBody(COMMIT_MESSAGE_EXAMPLE.split("\n").slice(2).join("\n"));
  const sections = parseWorklogBody(body);
  assert.deepEqual(
    sections.map((section) => section.kind),
    COMMIT_SECTIONS.map((section) => section.kind),
  );
  for (const section of sections) {
    assert.equal(section.blocks.length, 1, section.label);
    assert.equal(section.blocks[0].type, "list", section.label);
  }
  assert.match(COMMIT_MESSAGE_RULE, /<持ち主>\/<リポ名>#123/);
});

// ---- 絞り込みと検索 -----------------------------------------------------------------

test("リポ・マージの表示・検索で絞り込む", () => {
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

test("別リポの番号参照（awai#125・持ち主付き）は、同じホストのそのリポへつなぐ", () => {
  const known = { ...github, knownRepos: new Set(["awai", "teqtek"]) };
  const links = (text, refs = []) =>
    linkifyWorklogText(text, refs, known)
      .filter((segment) => segment.href)
      .map((segment) => [segment.text, segment.href]);
  assert.deepEqual(links("引き継ぎ試験（awai#125）の残件"), [
    ["awai#125", "https://github.com/me/awai/issues/125"],
  ]);
  // 読み取り器が `#23` を番号参照として拾っていても、今のリポの 23 にはしない。
  assert.deepEqual(links("mryk814/teqtek#6 に追記", [number(6)]), [
    ["mryk814/teqtek#6", "https://github.com/mryk814/teqtek/issues/6"],
  ]);
  // 持ち主を省いた形は、登録したリポの名前のときだけ。ただの語・言語名・版番号には当てない。
  assert.deepEqual(
    links("C#12 と PKCS#7 と UTF-8#1 と fix#3 と issue#12 と v0.1.98#2 と obj.method#1"),
    [],
  );
  // ドメイン風の文字は GitHub の持ち主にしない。
  assert.deepEqual(links("see foo.example/page#12"), []);
  assert.equal(
    buildCrossRepoUrl(null, "proj2", 5, { ...gitlab, knownRepos: new Set(["proj2"]) }),
    "https://gitlab.example.com/group/sub/proj2/-/issues/5",
  );
  assert.equal(buildCrossRepoUrl(null, "proj2", 5, gitlab), null);
  assert.equal(
    buildCrossRepoUrl(null, "awai", 1, { ...unknown, knownRepos: known.knownRepos }),
    null,
  );
  assert.equal(buildCrossRepoUrl(null, "awai", 0, known), null);
});

test("テーマにつないだリポを、同じ場所で束ねて対象の候補に並べる", () => {
  const contexts = [
    { id: "rc-a", label: "mryk814/tasken", local_path: "C:\\Users\\me\\projects\\tasuken" },
    // 別の RepositoryContext でも、同じ場所（区切りと大文字小文字の違い）は 1 件に束ねる。
    { id: "rc-a2", label: "tasken (fork)", local_path: "c:/users/me/projects/tasuken/" },
    { id: "rc-b", label: "awai", local_path: "C:\\Users\\me\\projects\\awai" },
    { id: "rc-remote", label: "mryk814/kotoba", local_path: null },
    { id: "rc-off", label: "old", local_path: "C:\\old", active: false },
    { id: "rc-gone", label: "gone", local_path: "C:\\gone", deleted_at: "2026-11-01" },
  ];
  const themes = [
    {
      id: "t1",
      name: "Tasken",
      repository_context_ids: ["rc-a", "rc-off", "rc-gone", "rc-missing"],
    },
    {
      id: "t2",
      name: "個人基盤",
      repository_context_ids: ["rc-a2", "rc-remote"],
      primary_repository_context_id: "rc-b",
    },
    {
      id: "t3",
      name: "消したテーマ",
      deleted_at: "2026-11-02",
      repository_context_ids: ["rc-b"],
    },
  ];

  const none = themeRepoCandidates({ themes, contexts, configuredPaths: [] });
  assert.deepEqual(
    none.addable.map((candidate) => [
      candidate.label,
      candidate.path,
      candidate.themes.map((theme) => theme.name),
    ]),
    [
      ["mryk814/tasken", "C:\\Users\\me\\projects\\tasuken", ["Tasken", "個人基盤"]],
      ["awai", "C:\\Users\\me\\projects\\awai", ["個人基盤"]],
    ],
  );
  assert.deepEqual(
    none.missingPath.map((candidate) => [candidate.label, candidate.path]),
    [["mryk814/kotoba", null]],
  );

  // 対象に入っている場所は候補から外し、行に出すテーマの名前だけを返す。
  const added = themeRepoCandidates({
    themes,
    contexts,
    configuredPaths: ["C:/Users/ME/projects/tasuken"],
  });
  assert.deepEqual(
    added.addable.map((candidate) => candidate.label),
    ["awai"],
  );
  assert.deepEqual(
    [...added.themesByPath],
    [["c:/users/me/projects/tasuken", ["Tasken", "個人基盤"]]],
  );
});
