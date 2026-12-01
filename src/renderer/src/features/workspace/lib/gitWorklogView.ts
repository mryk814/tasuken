/**
 * git 作業ログの View の計算（#836 段3）。どれも純粋関数で、射影（#835）を読むだけ。
 *
 * - 並べ方は「日（縦）× リポ（横の列）」。列の中は Git Graph のような枝の図つきの行で、図は射影に焼かず
 *   表示のたびに同じ入力から同じ結果を作る（絞り込みで隠れたコミットは、見えている祖先へ線をつなぐ）。
 * - 書いた AI は本文末尾の `Co-Authored-By:` trailer から読む（作者はどのリポでも本人なので）。
 * - 参照リンクは、読み取り器が拾ったトークンと manifest の基底 URL から、ホスト種別ごとの決まりで組む。
 *   種別が分からないリポはリンクにしない（壊れたリンクを出さない）。
 * - 解釈（要約・自動分類）は入れない。ここで作るのは並べ方と束ね方だけ。
 */

import { COMMIT_SECTIONS } from "../../../../../shared/gitWorklogBody.ts";
import type { GitWorklogCommit } from "../../../../../shared/ipc/contracts";

export {
  buildCrossRepoUrl,
  buildReferenceUrl,
  commitAgents,
  displayBody,
  linkifyWorklogText,
  parseAgent,
  type WorklogAgent,
  type WorklogLinkTarget,
  type WorklogTextSegment,
} from "../../../../../shared/gitWorklogMessage.ts";
export {
  COMMIT_SECTIONS,
  parseWorklogBody,
  type WorklogBodyBlock,
  type WorklogBodyItem,
  type WorklogBodyList,
  type WorklogBodySection,
  type WorklogSectionKind,
} from "../../../../../shared/gitWorklogBody.ts";

const MINUTE_MS = 60_000;
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface WorklogClock {
  /**
   * 日と時刻を読む時差（分）。省くと、見ている PC の時刻で読む。
   * 試験は固定の時差を渡して、動かす PC の場所に結果を左右させない。
   */
  utcOffsetMinutes?: number;
}

export interface WorklogLocalTime {
  /** YYYY-MM-DD */
  day: string;
  /** HH:mm */
  time: string;
}

const pad2 = (value: number): string => String(value).padStart(2, "0");

/**
 * 並べる・日に分ける時刻。コミット日時（無ければ作者日時）。
 * 作者日時は rebase しても残るので、前の日に書いて今日の main に載せたコミットが親より古い日に入り、
 * 一本道の履歴が並行した枝に見える（Git Graph も既定はコミット日時で並べる）。読み取り器の対象期間
 * （--max-age）もコミット日時で切る。
 */
export function commitTimeMs(commit: Pick<GitWorklogCommit, "authorDate" | "commitDate">): number {
  const committed = Date.parse(commit.commitDate);
  if (!Number.isNaN(committed)) return committed;
  const authored = Date.parse(commit.authorDate);
  return Number.isNaN(authored) ? 0 : authored;
}

/** 時刻（ミリ秒）を、日（YYYY-MM-DD）と時刻（HH:mm）にする。 */
export function worklogLocalTime(ms: number, clock: WorklogClock = {}): WorklogLocalTime {
  if (clock.utcOffsetMinutes === undefined) {
    const date = new Date(ms);
    return {
      day: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
      time: `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
    };
  }
  const shifted = new Date(ms + clock.utcOffsetMinutes * MINUTE_MS);
  return {
    day: `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`,
    time: `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`,
  };
}

// ---- コミットメッセージの書き方（画面の「書き方をコピー」） ----------------------------------

/** 書き方の見本。試験でこの見本を読み、全部の見出しが節になることを確かめる。 */
export const COMMIT_MESSAGE_EXAMPLE = `一覧の絞り込みをリポだけにする (#12)

なぜ：
- 作者と AI のチップは使われず、よく使うリポの選択が埋もれていた。

判断：
- 検索とマージの表示は残した。保存する絞り込みの形から作者と AI を外した。
- 採らなかった案：作者のチップを折りたたむ（使わない物が残るだけになる）。

技術メモ：
- 課題：1 文字打つごとに全件を数え直して重い → やり方：打ち終わりを 220ms 待ってから絞る。

確かめたこと：
- \`npm test -- tests/view.test.mjs\` が通った。
- 画面でリポを 2 つ選び、列が 2 本になるのを見た。

確かめていないこと：
- 1,000 件を超えるリポでの速さ。

Co-Authored-By: Claude <モデル名> <noreply@anthropic.com>`;

/**
 * 他のエージェントへ渡すコミットメッセージの書き方。ここに書いた形を、この画面が読む
 * （見出しと箇条書きは parseWorklogBody、書いた AI は parseAgent、別リポの参照は CROSS_REPO_REF）。
 * 特定の持ち主やリポの名前は入れない（どのリポのエージェントにも渡すので）。
 */
export const COMMIT_MESSAGE_RULE = `# コミットメッセージの書き方

Tasken の git 作業ログは、この形のメッセージを、見出しごとに色を分けた枠と箇条書きで表示する。

## 1 行目
- 何を変えたかを 1 文で。issue・PR があれば末尾に (#123)。
- 2 行目は空ける。

## 本文
- 下の見出しのうち、書けるものだけをこの順に使う。中身の無い見出しは書かない。
${COMMIT_SECTIONS.map((section) => `  - ${section.label}：${section.hint}`).join("\n")}
- 見出しは、語と全角のコロンだけの 1 行（例「なぜ：」）。行の頭に # を付けない（エディタで書くと git がコメントとして消す）。
- 見出しの下は「- 」の箇条書き。1 項目は 1 行で書き、補足は 2 字下げた「- 」で 1 段だけ入れ子にする。
- コード・コマンド・ファイル名は \`バッククォート\` で囲む。
- 小さな直しは、見出しを付けずに 1〜2 行でよい。

## 参照
- 同じリポの issue・PR は #123。別のリポは持ち主付きで <持ち主>/<リポ名>#123。URL はそのまま書いてよい。

## 書いた AI（必須）
- 最後に空行を 1 つ置き、書いた AI を trailer で 1 行残す（道具とモデルの名前、メール）。
  Co-Authored-By: Claude <モデル名> <noreply@anthropic.com>
  Co-Authored-By: Codex <モデル名> <noreply@openai.com>
  Co-Authored-By: OpenCode <モデル名> <noreply@opencode.ai>
  Co-Authored-By: Antigravity <モデル名> <noreply@google.com>

## 例
${COMMIT_MESSAGE_EXAMPLE}
`;

// ---- 枝の図（Git Graph の形） -------------------------------------------------------------

/** 枝の色（カテゴリ色 chart-1〜6）の数。 */
export const GRAPH_COLOR_COUNT = 6;
/**
 * 1 行に描く列の上限（広げた列・同じ幅の列・細い列）。超えた列は右端に寄せて描く
 * （worktree のブランチが多いリポでも件名の幅を残す）。
 */
export const GRAPH_MAX_COLUMNS = { focused: 6, even: 3, narrow: 3 } as const;

/** 列 from から列 to への線。上半分は行の上端から点まで、下半分は点から行の下端まで。 */
export interface GraphSegment {
  from: number;
  to: number;
  color: number;
}

export interface GraphRow {
  /** 点を置く列。 */
  column: number;
  color: number;
  top: GraphSegment[];
  bottom: GraphSegment[];
  /** この行の下へ続く列（行が開いて高くなっても、下端まで線を延ばす）。 */
  through: GraphSegment[];
  /** この行で使う列の数（描く幅）。 */
  width: number;
}

interface GraphState {
  /** 列ごとに、次に来るのを待っているコミット。 */
  columns: Array<string | null>;
  colors: number[];
  nextColor: number;
  placed: Set<string>;
}

function newGraphState(): GraphState {
  return { columns: [], colors: [], nextColor: 0, placed: new Set() };
}

function freeColumn(state: GraphState, avoid: number): number {
  const index = state.columns.findIndex((hash, at) => hash === null && at !== avoid);
  return index >= 0 ? index : state.columns.length;
}

function openColumn(state: GraphState, index: number, hash: string): void {
  state.columns[index] = hash;
  state.colors[index] = state.nextColor;
  state.nextColor = (state.nextColor + 1) % GRAPH_COLOR_COUNT;
}

/**
 * 1 行ぶん枝の図を進める（git log --graph と同じ考え方）。列は詰め直さない（線が横へ跳ねない）。
 * parents は見えている親（絞り込みで隠れた親は、見えている祖先に付け替え済み）。
 */
function advanceGraph(state: GraphState, hash: string, parents: readonly string[]): GraphRow {
  const { columns, colors } = state;
  let column = columns.indexOf(hash);
  // どの列も待っていない＝枝の先端。新しい列を開き、上からの線は引かない。
  const isTip = column < 0;
  if (isTip) {
    column = freeColumn(state, -1);
    openColumn(state, column, hash);
  }
  const color = colors[column];
  const top: GraphSegment[] = [];
  for (let index = 0; index < columns.length; index += 1) {
    if (columns[index] === null) continue;
    if (columns[index] === hash) {
      if (!(isTip && index === column)) top.push({ from: index, to: column, color: colors[index] });
      if (index !== column) columns[index] = null;
    } else {
      top.push({ from: index, to: index, color: colors[index] });
    }
  }
  // 点の列は、最初の親を待つ列になる。親がもう上に出ている（日付の逆転）・窓の外なら閉じる。
  const bottom: GraphSegment[] = [];
  const opened = new Set<number>();
  const [first, ...rest] = parents.filter((parent) => !state.placed.has(parent));
  columns[column] = null;
  if (first !== undefined) {
    const waiting = columns.indexOf(first);
    if (waiting >= 0 && waiting < column) {
      // 親を左の列がもう待っている（ブランチが本線へ戻る）。この列はここで閉じて左へ合流する。
      bottom.push({ from: column, to: waiting, color });
    } else if (waiting > column) {
      // 親を右の列が待っている。左の列（この行）を本線として残し、右の列を寄せて閉じる。
      columns[column] = first;
      columns[waiting] = null;
      bottom.push({ from: column, to: column, color });
      bottom.push({ from: waiting, to: column, color: colors[waiting] });
    } else {
      columns[column] = first;
      bottom.push({ from: column, to: column, color });
    }
  }
  for (const parent of rest) {
    let target = columns.indexOf(parent);
    if (target < 0) {
      target = freeColumn(state, column);
      openColumn(state, target, parent);
      opened.add(target);
    }
    bottom.push({ from: column, to: target, color: colors[target] });
  }
  const through: GraphSegment[] = [];
  for (let index = 0; index < columns.length; index += 1) {
    if (columns[index] === null) continue;
    through.push({ from: index, to: index, color: colors[index] });
    if (index !== column && !opened.has(index) && top.some((segment) => segment.from === index)) {
      bottom.push({ from: index, to: index, color: colors[index] });
    }
  }
  while (columns.length > 0 && columns[columns.length - 1] === null) {
    columns.pop();
    colors.pop();
  }
  state.placed.add(hash);
  const used = [column, ...top.flatMap((s) => [s.from, s.to]), ...bottom.map((s) => s.to)];
  return { column, color, top, bottom, through, width: Math.max(...used) + 1 };
}

// ---- タイムライン（日 → リポの列 → 枝の図つきのコミット） ----------------------------------

/** 同じリポの中で、前の行からこれ以上さかのぼったら、間を空けて作業の切れ目を見せる。 */
export const WORK_GAP_MINUTES = 60;

export interface WorklogChangeTotals {
  files: number;
  added: number;
  deleted: number;
}

export interface WorklogLaneRow {
  commit: GitWorklogCommit;
  graph: GraphRow;
  /** 前の行（同じ日・同じリポ）から WORK_GAP_MINUTES 以上さかのぼる。 */
  gapBefore: boolean;
}

export interface WorklogLaneDay {
  repoId: string;
  /** 上から下へ描く順（子を親より上に、その中で新しい順）。 */
  rows: WorklogLaneRow[];
  totals: WorklogChangeTotals;
}

export interface WorklogDay {
  day: string;
  /** コミットのあるリポだけ。 */
  lanes: WorklogLaneDay[];
  commitCount: number;
}

export interface WorklogTimeline {
  days: WorklogDay[];
  /** 列に並べるリポ（どれかの日にコミットがあるものだけ）。 */
  repoIds: string[];
}

function sumChanges(commits: readonly GitWorklogCommit[]): WorklogChangeTotals {
  const totals = { files: 0, added: 0, deleted: 0 };
  for (const commit of commits) {
    if (!commit.changes) continue;
    totals.files += commit.changes.files;
    totals.added += commit.changes.added;
    totals.deleted += commit.changes.deleted;
  }
  return totals;
}

const newestFirst = (a: GitWorklogCommit, b: GitWorklogCommit): number =>
  commitTimeMs(b) - commitTimeMs(a) || compareText(a.hash, b.hash);

/**
 * 1 日・1 リポのコミットを、子が親より上に来る順に並べる（git log --author-date-order と同じ）。
 * rebase したブランチは作者日時が親より古いことがあり、日時だけで並べると線が上へ戻る。
 */
function orderForGraph(
  commits: readonly GitWorklogCommit[],
  parentsOf: (commit: GitWorklogCommit) => readonly string[],
): GitWorklogCommit[] {
  const sorted = [...commits].sort(newestFirst);
  const inDay = new Set(sorted.map((commit) => commit.hash));
  const waitingChildren = new Map<string, number>();
  for (const commit of sorted) {
    for (const parent of parentsOf(commit)) {
      if (inDay.has(parent)) waitingChildren.set(parent, (waitingChildren.get(parent) ?? 0) + 1);
    }
  }
  const ordered: GitWorklogCommit[] = [];
  const done = new Set<string>();
  while (ordered.length < sorted.length) {
    const next =
      sorted.find((commit) => !done.has(commit.hash) && !waitingChildren.get(commit.hash)) ??
      sorted.find((commit) => !done.has(commit.hash));
    if (!next) break;
    done.add(next.hash);
    ordered.push(next);
    for (const parent of parentsOf(next)) {
      const count = waitingChildren.get(parent);
      if (count) waitingChildren.set(parent, count - 1);
    }
  }
  return ordered;
}

export interface BuildTimelineOptions extends WorklogClock {
  /** リポを並べる順（manifest の順）。ここに無いリポは後ろに、識別子の昇順で並ぶ。 */
  repoOrder?: readonly string[];
  /**
   * 絞り込む前の全コミット。隠れたコミットを親に持つ行の線を、見えている祖先へつなぐのに使う。
   * 省くと commits だけで線を引く。
   */
  allCommits?: readonly GitWorklogCommit[];
  gapMinutes?: number;
}

/** 隠れた親を、見えている祖先（最初の親をたどる）に付け替える。窓の外まで行けば落とす。 */
function createParentResolver(
  visible: ReadonlySet<string>,
  all: ReadonlyMap<string, GitWorklogCommit>,
): (commit: GitWorklogCommit) => string[] {
  const cache = new WeakMap<GitWorklogCommit, string[]>();
  const resolve = (hash: string): string | null => {
    let current: string | undefined = hash;
    for (let steps = 0; current !== undefined && steps < 10_000; steps += 1) {
      if (visible.has(current)) return current;
      current = all.get(current)?.parents[0];
    }
    return null;
  };
  return (commit) => {
    let parents = cache.get(commit);
    if (!parents) {
      parents = [];
      for (const parent of commit.parents) {
        const resolved = resolve(parent);
        if (resolved !== null && !parents.includes(resolved)) parents.push(resolved);
      }
      cache.set(commit, parents);
    }
    return parents;
  };
}

/**
 * 見えているコミットを、日（新しい順）→ リポの列 → 枝の図つきの行にする。入力の順には依らない。
 * 枝の図はリポごとに日をまたいで続けて引く（列の割り当ては前の日から持ち越す）。
 */
export function buildWorklogTimeline(
  commits: readonly GitWorklogCommit[],
  options: BuildTimelineOptions = {},
): WorklogTimeline {
  const gapMs = (options.gapMinutes ?? WORK_GAP_MINUTES) * MINUTE_MS;
  const repoRank = new Map((options.repoOrder ?? []).map((id, index) => [id, index]));
  const byRepoRank = (a: string, b: string): number =>
    (repoRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (repoRank.get(b) ?? Number.MAX_SAFE_INTEGER) ||
    compareText(a, b);
  const visible = new Set(commits.map((commit) => `${commit.repo}\u0000${commit.hash}`));
  const resolvers = new Map<string, (commit: GitWorklogCommit) => string[]>();
  const resolverFor = (repoId: string) => {
    let resolver = resolvers.get(repoId);
    if (!resolver) {
      const pool = (options.allCommits ?? commits).filter((commit) => commit.repo === repoId);
      resolver = createParentResolver(
        new Set(
          pool
            .filter((commit) => visible.has(`${repoId}\u0000${commit.hash}`))
            .map((commit) => commit.hash),
        ),
        new Map(pool.map((commit) => [commit.hash, commit])),
      );
      resolvers.set(repoId, resolver);
    }
    return resolver;
  };

  const byDay = new Map<string, Map<string, GitWorklogCommit[]>>();
  for (const commit of commits) {
    const { day } = worklogLocalTime(commitTimeMs(commit), options);
    let repos = byDay.get(day);
    if (!repos) {
      repos = new Map();
      byDay.set(day, repos);
    }
    const list = repos.get(commit.repo);
    if (list) list.push(commit);
    else repos.set(commit.repo, [commit]);
  }

  const states = new Map<string, GraphState>();
  const days = [...byDay.entries()]
    .sort((a, b) => compareText(b[0], a[0]))
    .map(([day, repos]): WorklogDay => {
      const lanes = [...repos.entries()]
        .sort((a, b) => byRepoRank(a[0], b[0]))
        .map(([repoId, list]): WorklogLaneDay => {
          const parentsOf = resolverFor(repoId);
          let state = states.get(repoId);
          if (!state) {
            state = newGraphState();
            states.set(repoId, state);
          }
          const graphState = state;
          let previousMs: number | null = null;
          const rows = orderForGraph(list, parentsOf).map((commit): WorklogLaneRow => {
            const ms = commitTimeMs(commit);
            const gapBefore = previousMs !== null && previousMs - ms >= gapMs;
            previousMs = ms;
            return {
              commit,
              graph: advanceGraph(graphState, commit.hash, parentsOf(commit)),
              gapBefore,
            };
          });
          return { repoId, rows, totals: sumChanges(list) };
        });
      return {
        day,
        lanes,
        commitCount: lanes.reduce((sum, lane) => sum + lane.rows.length, 0),
      };
    });
  return {
    days,
    repoIds: [...new Set(commits.map((commit) => commit.repo))].sort(byRepoRank),
  };
}

/** リポの今いる場所（HEAD の付いたコミットと、そこにあるローカルのブランチ）。窓の中に無ければ null。 */
export interface WorklogHead {
  hash: string;
  /** HEAD と同じコミットにあるローカルのブランチ（1 つに決まるときだけ）。detached なら null。 */
  branch: string | null;
}

/** 枝の名札（%D の名前）を、Git Graph のようにローカル・リモート・タグに分ける。 */
export interface WorklogRefLabel {
  kind: "head" | "branch" | "remote" | "tag";
  name: string;
  /** ローカルのブランチと同じコミットにあるリモート（`origin` など）。 */
  remotes: string[];
}

const REMOTE_PREFIX = /^(origin|upstream)\//;

export function refLabels(decorations: readonly string[]): WorklogRefLabel[] {
  const tags = decorations
    .filter((name) => name.startsWith("tag: "))
    .map((name): WorklogRefLabel => ({ kind: "tag", name: name.slice(5), remotes: [] }));
  const names = decorations.filter((name) => !name.startsWith("tag: ") && name !== "HEAD");
  const remotes = names.filter((name) => REMOTE_PREFIX.test(name));
  const locals = names.filter((name) => !REMOTE_PREFIX.test(name));
  const head = decorations.includes("HEAD");
  const currentBranch = head && locals.length === 1 ? locals[0] : null;
  const labels: WorklogRefLabel[] = [];
  if (head && currentBranch === null) labels.push({ kind: "head", name: "HEAD", remotes: [] });
  const paired = new Set<string>();
  for (const local of locals) {
    const matching = remotes.filter((remote) => remote.replace(REMOTE_PREFIX, "") === local);
    matching.forEach((remote) => paired.add(remote));
    labels.push({
      kind: local === currentBranch ? "head" : "branch",
      name: local,
      remotes: matching.map((remote) => remote.split("/")[0]),
    });
  }
  for (const remote of remotes) {
    if (!paired.has(remote)) labels.push({ kind: "remote", name: remote, remotes: [] });
  }
  return [...labels, ...tags];
}

/** 窓の中で HEAD の付いたコミットを探す（読み取った時点の作業場所）。 */
export function findWorklogHead(commits: readonly GitWorklogCommit[]): WorklogHead | null {
  const commit = commits.find((item) => item.decorations.includes("HEAD"));
  if (!commit) return null;
  const head = refLabels(commit.decorations).find((label) => label.kind === "head");
  return { hash: commit.hash, branch: head && head.name !== "HEAD" ? head.name : null };
}

/** リポの列の幅（CSS の grid-template-columns）。注目した列を広く、ほかを細くする。 */
export const LANE_WIDTH = { even: 340, focused: 640, narrow: 200 } as const;

export function laneTemplate(
  repoIds: readonly string[],
  focusedRepoId: string | null,
): { columns: string; minWidth: number } {
  const focus = focusedRepoId !== null && repoIds.includes(focusedRepoId) ? focusedRepoId : null;
  const tracks = repoIds.map((id) =>
    focus === null
      ? { css: `minmax(${LANE_WIDTH.even}px, 1fr)`, min: LANE_WIDTH.even }
      : id === focus
        ? { css: `minmax(${LANE_WIDTH.focused}px, 1fr)`, min: LANE_WIDTH.focused }
        : { css: `${LANE_WIDTH.narrow}px`, min: LANE_WIDTH.narrow },
  );
  return {
    columns: tracks.map((track) => track.css).join(" "),
    minWidth: tracks.reduce((sum, track) => sum + track.min, 0),
  };
}

// ---- 絞り込みと検索 -----------------------------------------------------------------

export interface WorklogFilter {
  /** 空なら全リポ。 */
  repoIds: readonly string[];
  showMerges: boolean;
  query: string;
}

export const EMPTY_WORKLOG_FILTER: WorklogFilter = {
  repoIds: [],
  showMerges: true,
  query: "",
};

export function isWorklogFilterActive(filter: WorklogFilter): boolean {
  return filter.repoIds.length > 0 || !filter.showMerges || filter.query.trim() !== "";
}

const searchTextCache = new WeakMap<GitWorklogCommit, string>();

function searchText(commit: GitWorklogCommit): string {
  let text = searchTextCache.get(commit);
  if (text === undefined) {
    text = [
      commit.subject,
      commit.body,
      commit.hash,
      commit.authorName,
      commit.authorEmail,
      commit.branchHint ?? "",
      ...commit.branches,
      ...commit.decorations,
    ]
      .join("\n")
      .toLowerCase();
    searchTextCache.set(commit, text);
  }
  return text;
}

/**
 * コミット 1 件が条件に合うかを返す関数を作る。
 * 検索は空白で区切った語の全部を含むもの（大文字小文字は区別しない）。
 * 件名・本文・ハッシュ・作者・ブランチ・装飾を見る。
 */
export function createWorklogMatcher(filter: WorklogFilter): (commit: GitWorklogCommit) => boolean {
  const repoIds = new Set(filter.repoIds);
  const terms = filter.query.toLowerCase().split(/\s+/u).filter(Boolean);
  return (commit) => {
    if (!filter.showMerges && commit.isMerge) return false;
    if (repoIds.size > 0 && !repoIds.has(commit.repo)) return false;
    if (terms.length === 0) return true;
    const text = searchText(commit);
    return terms.every((term) => text.includes(term));
  };
}

export function countTimelineCommits(days: readonly WorklogDay[]): number {
  return days.reduce((sum, day) => sum + day.commitCount, 0);
}

/**
 * 先頭から、コミットが minCommits 件以上になるところまでの日数を返す（日の途中では切らない）。
 * 画面は日を単位に少しずつ描く（90 日で約 6,500 件を一度に DOM にしない）。
 */
export function daysToRender(days: readonly WorklogDay[], minCommits: number): number {
  let commits = 0;
  for (let index = 0; index < days.length; index += 1) {
    commits += days[index].commitCount;
    if (commits >= minCommits) return index + 1;
  }
  return days.length;
}

// ---- 対象リポの登録 -----------------------------------------------------------------

/** 場所（パス）が同じ clone かを比べる形。Windows の区切りと大文字小文字、末尾の区切りの違いを吸う。 */
export function normalizeRepoPath(repoPath: string): string {
  return repoPath.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

/** フォルダー名（表示の名前を付けていないリポの呼び名）。 */
export function repoFolderName(repoPath: string): string {
  const parts = repoPath.trim().replaceAll("\\", "/").replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || repoPath.trim();
}

/** テーマにつないだリポ（RepositoryContext）を、作業ログの対象の候補にした 1 件。 */
export interface ThemeRepoCandidate {
  /** 束ねた RepositoryContext の最初の id（行の key）。 */
  key: string;
  label: string;
  /** この PC の clone の場所。RepositoryContext に local_path が無ければ null（追加できない）。 */
  path: string | null;
  themes: Array<{ id: string; name: string }>;
}

interface CandidateTheme {
  id: string;
  name: string;
  deleted_at?: string | null;
  repository_context_ids?: readonly string[] | null;
  primary_repository_context_id?: string | null;
}

interface CandidateContext {
  id: string;
  label?: string | null;
  repository_slug?: string | null;
  local_path?: string | null;
  deleted_at?: string | null;
  active?: boolean;
}

/**
 * テーマにつないだリポを、作業ログの対象の候補に並べる。
 *
 * - 対象（repos.json）は読み取り器の入力のまま本人が選ぶ。テーマのつなぎを自動で追わないのは、
 *   つなぎを外しただけで作業ログからリポが消えないようにするため（テーマに無いリポも対象にできる）。
 * - 同じ場所を指す RepositoryContext は 1 件に束ね、つないだテーマを全部並べる。
 * - 消した・使わなくした RepositoryContext と、消したテーマは候補にしない。
 * - `added` は対象に入っている場所、`addable` はまだ入っていない場所、`missingPath` は
 *   この PC の場所が無い（追加できない）もの。
 */
export function themeRepoCandidates({
  themes,
  contexts,
  configuredPaths,
}: {
  themes: readonly CandidateTheme[];
  contexts: readonly CandidateContext[];
  configuredPaths: readonly string[];
}): {
  addable: ThemeRepoCandidate[];
  missingPath: ThemeRepoCandidate[];
  /** 対象に入っている場所（normalizeRepoPath）ごとの、つないだテーマの名前。 */
  themesByPath: Map<string, string[]>;
} {
  const contextById = new Map(contexts.map((context) => [String(context.id), context]));
  const byKey = new Map<string, ThemeRepoCandidate>();
  for (const theme of themes) {
    if (theme.deleted_at) continue;
    const ids = new Set([
      ...(theme.repository_context_ids ?? []).map(String),
      ...(theme.primary_repository_context_id ? [String(theme.primary_repository_context_id)] : []),
    ]);
    for (const id of ids) {
      const context = contextById.get(id);
      if (!context || context.deleted_at || context.active === false) continue;
      const repoPath = context.local_path?.trim() || null;
      const key = repoPath ? `path:${normalizeRepoPath(repoPath)}` : `id:${id}`;
      let candidate = byKey.get(key);
      if (!candidate) {
        candidate = {
          key: id,
          label:
            context.label ||
            context.repository_slug ||
            (repoPath ? repoFolderName(repoPath) : "Repository"),
          path: repoPath,
          themes: [],
        };
        byKey.set(key, candidate);
      }
      if (!candidate.themes.some((entry) => entry.id === theme.id)) {
        candidate.themes.push({ id: theme.id, name: theme.name });
      }
    }
  }
  const configured = new Set(configuredPaths.map(normalizeRepoPath));
  const addable: ThemeRepoCandidate[] = [];
  const missingPath: ThemeRepoCandidate[] = [];
  const themesByPath = new Map<string, string[]>();
  for (const candidate of byKey.values()) {
    if (!candidate.path) missingPath.push(candidate);
    else if (configured.has(normalizeRepoPath(candidate.path))) {
      themesByPath.set(
        normalizeRepoPath(candidate.path),
        candidate.themes.map((entry) => entry.name),
      );
    } else addable.push(candidate);
  }
  return { addable, missingPath, themesByPath };
}
