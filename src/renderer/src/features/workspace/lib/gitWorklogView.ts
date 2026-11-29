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

import type {
  GitWorklogCommit,
  GitWorklogManifestRepo,
  GitWorklogReference,
} from "../../../../../shared/ipc/contracts";

/** 作者の色（カテゴリ色 chart-1〜6）の数。 */
export const AUTHOR_COLOR_COUNT = 6;

const MINUTE_MS = 60_000;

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

// ---- 作者の名寄せ ------------------------------------------------------------------

export interface WorklogAuthor {
  /** 名寄せの鍵。メール（小文字）。メールが無い作者は名前。 */
  key: string;
  /** 表示する名前。同じメールで名前が複数あれば、いちばん多く使われた名前。 */
  name: string;
  email: string;
  commitCount: number;
  /** カテゴリ色の番号（0〜AUTHOR_COLOR_COUNT-1）。 */
  colorIndex: number;
}

/** 作者をまとめる鍵。メールの大文字小文字と前後の空白の違いは同じ人として扱う。 */
export function authorKey(commit: Pick<GitWorklogCommit, "authorEmail" | "authorName">): string {
  const email = commit.authorEmail.trim().toLowerCase();
  if (email) return email;
  const name = commit.authorName.trim();
  return name ? `name:${name.toLowerCase()}` : "unknown";
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 作者をメールで名寄せする。並びはコミットの多い順（同数は鍵の昇順）。
 * 色は鍵の昇順で割り当てる。件数の順位で割り当てると、日々の件数の入れ替わりで同じ人の色が変わる。
 */
export function groupAuthors(commits: readonly GitWorklogCommit[]): WorklogAuthor[] {
  const byKey = new Map<
    string,
    { email: string; count: number; names: Map<string, { count: number; latest: number }> }
  >();
  for (const commit of commits) {
    const key = authorKey(commit);
    let entry = byKey.get(key);
    if (!entry) {
      entry = { email: commit.authorEmail.trim(), count: 0, names: new Map() };
      byKey.set(key, entry);
    }
    entry.count += 1;
    const name = commit.authorName.trim();
    if (!name) continue;
    const used = entry.names.get(name) ?? { count: 0, latest: 0 };
    used.count += 1;
    used.latest = Math.max(used.latest, commitTimeMs(commit));
    entry.names.set(name, used);
  }
  const colorOf = new Map(
    [...byKey.keys()].sort(compareText).map((key, index) => [key, index % AUTHOR_COLOR_COUNT]),
  );
  return [...byKey.entries()]
    .map(([key, entry]): WorklogAuthor => {
      const name = [...entry.names.entries()].sort(
        (a, b) => b[1].count - a[1].count || b[1].latest - a[1].latest || compareText(a[0], b[0]),
      )[0]?.[0];
      return {
        key,
        name: name || entry.email || "不明",
        email: entry.email,
        commitCount: entry.count,
        colorIndex: colorOf.get(key) ?? 0,
      };
    })
    .sort((a, b) => b.commitCount - a.commitCount || compareText(a.key, b.key));
}

// ---- 書いた AI（Co-Authored-By の trailer） ------------------------------------------------

/**
 * コミットを書いた AI。作者（git の author）はどのリポでも本人なので、誰が書いたかは
 * メッセージ末尾の `Co-Authored-By:` trailer にしか残らない（Claude Code・Cursor が付ける）。
 */
export interface WorklogAgent {
  /** 絞り込みと色の鍵。家族とモデルの小文字（例 `claude:opus 5.5`）。 */
  key: string;
  family: "claude" | "codex" | "opencode" | "cursor" | "gemini" | "copilot";
  /** 画面に出す短い名前（例 `Opus 5.5`・`Codex`）。 */
  label: string;
  /** trailer に書かれた名前のまま（例 `Claude Opus 5.5`）。 */
  name: string;
  /** 色（カテゴリ色 chart-1〜6 の番号）。 */
  colorIndex: number;
}

/**
 * 他のエージェントへ渡すコミットメッセージの書き方（画面の「書き方をコピー」）。
 * ここに書いた形を、この画面が読む（parseAgent・CROSS_REPO_REF・読み取り器の参照抽出）。
 */
export const COMMIT_MESSAGE_RULE = `コミットメッセージの書き方（Tasken の git 作業ログが、参照と書いた AI を読み取れる形）
- 1 行目: 何を変えたかを日本語の 1 文で。issue・PR があれば末尾に (#123)。
- 2 行目は空ける。本文には、なぜ変えたか・判断・確かめたことを書く。
- 別のリポの issue は、持ち主付きで mryk814/awai#125 と書く（同じリポなら #123 だけ）。
- 最後に空行を 1 つ置き、書いた AI を trailer で 1 行残す（必須。道具とモデルの名前、メール）:
  Co-Authored-By: Claude <モデル名> <noreply@anthropic.com>
  Co-Authored-By: Codex <モデル名> <noreply@openai.com>
  Co-Authored-By: OpenCode <モデル名> <noreply@opencode.ai>
`;

/** trailer が無いコミットの鍵（Codex・OpenCode は今のところ何も残さない）。 */
export const NO_AGENT_KEY = "none";

const CO_AUTHOR_LINE = /^co-authored-by:[ \t]*(.+?)[ \t]*<([^>\n]*)>[ \t]*$/gim;

/**
 * 名前の頭か、道具が使う決まったメールで AI と読む。メールは会社のドメイン全体（@google.com など）では
 * なく、道具の noreply の宛先だけにする（その会社の人が共著者に入っても AI にしない）。
 */
const AGENT_FAMILIES: Array<{
  family: WorklogAgent["family"];
  prefix: RegExp;
  email: RegExp | null;
  fallback: string;
}> = [
  {
    family: "claude",
    prefix: /^claude\b\s*/i,
    email: /^noreply@anthropic\.com$/i,
    fallback: "Claude",
  },
  { family: "codex", prefix: /^codex\b\s*/i, email: /^noreply@openai\.com$/i, fallback: "Codex" },
  {
    family: "opencode",
    prefix: /^opencode\b\s*/i,
    email: /^noreply@opencode\.ai$/i,
    fallback: "OpenCode",
  },
  {
    family: "cursor",
    prefix: /^cursor(?: agent)?\b\s*/i,
    email: /^cursoragent@cursor\.com$/i,
    fallback: "Cursor",
  },
  { family: "gemini", prefix: /^gemini\b\s*/i, email: null, fallback: "Gemini" },
  { family: "copilot", prefix: /^copilot\b\s*/i, email: null, fallback: "Copilot" },
];

/**
 * AI の色（カテゴリ色 chart-1〜6 の番号）。細い列では点だけで見分けるので、よく出る組み合わせ
 * （Claude のモデルどうし、Claude と Codex）が同じ色にならないよう決めておき、知らない物は名前から決める。
 */
function agentColorIndex(family: WorklogAgent["family"], label: string): number {
  const lower = label.toLowerCase();
  if (family === "claude") {
    if (lower.startsWith("opus")) return 3;
    if (lower.startsWith("fable")) return 4;
    if (lower.startsWith("sonnet")) return 1;
    if (lower.startsWith("haiku")) return 2;
  }
  if (family === "codex") return 2;
  if (family === "opencode") return 0;
  if (family === "cursor" || family === "copilot") return 5;
  let hash = 0;
  for (const char of lower) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 6;
}

/** trailer の名前とメール 1 組を AI として読む。人の共著者は null。 */
export function parseAgent(name: string, email: string): WorklogAgent | null {
  const trimmed = name.trim();
  for (const entry of AGENT_FAMILIES) {
    const byName = entry.prefix.test(trimmed);
    if (!byName && !entry.email?.test(email.trim())) continue;
    // Claude は家族名を外したモデル名（Opus 5.5）、ほかはモデルが無ければ家族名だけ。
    const model = byName ? trimmed.replace(entry.prefix, "").trim() : trimmed;
    const label =
      entry.family === "claude"
        ? model || entry.fallback
        : model && model.toLowerCase() !== entry.fallback.toLowerCase()
          ? `${entry.fallback} ${model}`
          : entry.fallback;
    return {
      key: `${entry.family}:${label.toLowerCase()}`,
      family: entry.family,
      label,
      name: trimmed,
      colorIndex: agentColorIndex(entry.family, label),
    };
  }
  return null;
}

const agentCache = new WeakMap<GitWorklogCommit, WorklogAgent[]>();

/** コミットの本文の trailer から、書いた AI を出現順に返す（同じ AI は 1 回）。 */
export function commitAgents(commit: Pick<GitWorklogCommit, "body">): WorklogAgent[] {
  const cached = agentCache.get(commit as GitWorklogCommit);
  if (cached) return cached;
  const agents: WorklogAgent[] = [];
  for (const match of commit.body.matchAll(CO_AUTHOR_LINE)) {
    const agent = parseAgent(match[1], match[2]);
    if (agent && !agents.some((known) => known.key === agent.key)) agents.push(agent);
  }
  agentCache.set(commit as GitWorklogCommit, agents);
  return agents;
}

/** 絞り込みに使う鍵。AI の trailer が無いコミットは NO_AGENT_KEY。 */
export function commitAgentKeys(commit: Pick<GitWorklogCommit, "body">): string[] {
  const agents = commitAgents(commit);
  return agents.length > 0 ? agents.map((agent) => agent.key) : [NO_AGENT_KEY];
}

/**
 * 画面に出す本文。AI の `Co-Authored-By:` 行は印で出すので本文から外す（人の共著者と他の trailer は残す）。
 */
export function displayBody(body: string): string {
  return body
    .replace(CO_AUTHOR_LINE, (line, name: string, email: string) =>
      parseAgent(name, email) ? "\u0000" : line,
    )
    .split("\n")
    .filter((line) => line !== "\u0000")
    .join("\n")
    .replace(/\s+$/, "");
}

export interface WorklogAgentSummary extends WorklogAgent {
  commitCount: number;
}

/** 出てくる AI を件数の多い順に並べる。trailer の無いコミットは最後に NO_AGENT_KEY でまとめる。 */
export function groupAgents(commits: readonly GitWorklogCommit[]): WorklogAgentSummary[] {
  const byKey = new Map<string, WorklogAgentSummary>();
  let none = 0;
  for (const commit of commits) {
    const agents = commitAgents(commit);
    if (agents.length === 0) none += 1;
    for (const agent of agents) {
      const entry = byKey.get(agent.key);
      if (entry) entry.commitCount += 1;
      else byKey.set(agent.key, { ...agent, commitCount: 1 });
    }
  }
  const list = [...byKey.values()].sort(
    (a, b) => b.commitCount - a.commitCount || compareText(a.key, b.key),
  );
  if (none > 0 && list.length > 0) {
    list.push({
      key: NO_AGENT_KEY,
      family: "claude",
      label: "記録なし",
      name: "",
      colorIndex: -1,
      commitCount: none,
    });
  }
  return list;
}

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
  /** 空なら全作者（名寄せの鍵）。 */
  authorKeys: readonly string[];
  /** 空なら全部。書いた AI の鍵（NO_AGENT_KEY は trailer の無いコミット）。 */
  agentKeys: readonly string[];
  showMerges: boolean;
  query: string;
}

export const EMPTY_WORKLOG_FILTER: WorklogFilter = {
  repoIds: [],
  authorKeys: [],
  agentKeys: [],
  showMerges: true,
  query: "",
};

export function isWorklogFilterActive(filter: WorklogFilter): boolean {
  return (
    filter.repoIds.length > 0 ||
    filter.authorKeys.length > 0 ||
    filter.agentKeys.length > 0 ||
    !filter.showMerges ||
    filter.query.trim() !== ""
  );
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
  const authorKeys = new Set(filter.authorKeys);
  const agentKeys = new Set(filter.agentKeys ?? []);
  const terms = filter.query.toLowerCase().split(/\s+/u).filter(Boolean);
  return (commit) => {
    if (!filter.showMerges && commit.isMerge) return false;
    if (repoIds.size > 0 && !repoIds.has(commit.repo)) return false;
    if (authorKeys.size > 0 && !authorKeys.has(authorKey(commit))) return false;
    if (agentKeys.size > 0 && !commitAgentKeys(commit).some((key) => agentKeys.has(key))) {
      return false;
    }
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

// ---- 参照リンク ---------------------------------------------------------------------

export type WorklogLinkTarget = Pick<GitWorklogManifestRepo, "hostKind" | "baseUrl"> & {
  /** 登録したリポの名前（小文字）。持ち主を省いた別リポの参照（`awai#125`）は、これに当たるときだけつなぐ。 */
  knownRepos?: ReadonlySet<string>;
};

const isHttpUrl = (value: string): boolean => /^https?:\/\/[^\s/]+/i.test(value);

/**
 * 参照トークン 1 件の行き先。リンクにできないものは null（素の文字のまま出す）。
 *  - GitHub `#N` → `{base}/issues/N`（PR の番号でも GitHub が振り替える）
 *  - GitLab `!N` → `{base}/-/merge_requests/N`、`#N` → `{base}/-/issues/N`
 *  - 生の URL はそのまま（リポのホスト種別に依らない）
 *  - ホスト種別が分からない・基底 URL が無い → null
 */
export function buildReferenceUrl(
  reference: GitWorklogReference,
  repo: WorklogLinkTarget | null | undefined,
): string | null {
  if (reference.kind === "url") return isHttpUrl(reference.raw) ? reference.raw : null;
  if (!repo || !repo.baseUrl || !isHttpUrl(repo.baseUrl)) return null;
  const id = typeof reference.id === "number" ? reference.id : Number(reference.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const base = repo.baseUrl.replace(/\/+$/, "");
  const isMergeRequest = reference.kind === "mr" || reference.kind === "merge_request";
  if (repo.hostKind === "github") {
    return reference.kind === "number" ? `${base}/issues/${id}` : null;
  }
  if (repo.hostKind === "gitlab") {
    if (isMergeRequest) return `${base}/-/merge_requests/${id}`;
    return reference.kind === "number" ? `${base}/-/issues/${id}` : null;
  }
  return null;
}

export interface WorklogTextSegment {
  text: string;
  /** リンクにする部分だけ行き先が入る。 */
  href: string | null;
}

/**
 * `#12`・`!12` を当ててよい位置か。読み取り器の抽出（tools/git-worklog/projection.mjs の
 * extractReferences）と同じ境目：後ろに英数字が続かず、前は英数字・`&`・`!`・`#`・`/` でない。
 * ただし GitLab の定型 `group/proj!12` のように、パスの直後は当てる。
 */
function isTokenBoundary(text: string, start: number, end: number): boolean {
  if (/^\w/.test(text.slice(end, end + 1))) return false;
  const before = text.slice(0, start);
  return !/[\w&!#/]$/.test(before) || /[\w.-]\/[\w.-]+$/.test(before);
}

/**
 * 別リポの番号参照（`awai#125`・`mryk814/awai#125`）。読み取り器は拾わない（前が英数字なので）。
 */
const CROSS_REPO_REF = /(?<![\w./#-])(?:([A-Za-z0-9][\w.-]*)\/)?([A-Za-z][\w.-]*)#(\d{1,9})(?!\w)/g;
/** GitHub の持ち主（ユーザー・組織）の名前の形。`foo.example/page#12` のドメインを持ち主にしない。 */
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * 別リポの番号参照の行き先。GitHub は同じホストの `{持ち主}/{名前}/issues/N`、GitLab は同じ名前空間の
 * `{名前空間}/{名前}/-/issues/N`。持ち主を省いたら、いま見ているリポと同じ持ち主（名前空間）とみなす。
 * 持ち主を省いた形は、登録したリポの名前（knownRepos）に当たるときだけつなぐ。`fix#3`・`issue#12`・
 * `C#12` のような、ただの語に `#` が続いた物を別リポにしない。
 */
export function buildCrossRepoUrl(
  owner: string | null,
  name: string,
  id: number,
  repo: WorklogLinkTarget | null | undefined,
): string | null {
  if (!repo?.baseUrl || !isHttpUrl(repo.baseUrl) || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }
  if (owner === null && !repo.knownRepos?.has(name.toLowerCase())) return null;
  if (owner !== null && repo.hostKind === "github" && !GITHUB_OWNER.test(owner)) return null;
  let base: URL;
  try {
    base = new URL(repo.baseUrl);
  } catch {
    return null;
  }
  const segments = base.pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const namespace = owner ?? segments.slice(0, -1).join("/");
  if (repo.hostKind === "github") return `${base.origin}/${namespace}/${name}/issues/${id}`;
  if (repo.hostKind === "gitlab") return `${base.origin}/${namespace}/${name}/-/issues/${id}`;
  return null;
}

/** 文（件名や本文）を、参照リンクとそれ以外に分ける。リンクにできない参照は素の文字に残す。 */
export function linkifyWorklogText(
  text: string,
  references: readonly GitWorklogReference[],
  repo: WorklogLinkTarget | null | undefined,
): WorklogTextSegment[] {
  const targets = references
    .map((reference) => ({ reference, href: buildReferenceUrl(reference, repo) }))
    .filter(
      (entry): entry is { reference: GitWorklogReference; href: string } =>
        entry.href !== null && entry.reference.raw !== "",
    )
    // 長い原文から当てる（URL の中の `#12` を番号参照として切らない）。
    .sort((a, b) => b.reference.raw.length - a.reference.raw.length);
  if (text === "") return [{ text, href: null }];

  const hits: Array<{ start: number; end: number; href: string }> = [];
  const overlaps = (start: number, end: number) =>
    hits.some((hit) => start < hit.end && end > hit.start);
  // URL → 別リポの参照 → 同じリポの番号の順に当てる（`mryk814/awai#23` の `#23` を今のリポの 23 にしない）。
  const urls = targets.filter((target) => target.reference.kind === "url");
  const others = targets.filter((target) => target.reference.kind !== "url");
  const place = (list: typeof targets) => {
    for (const { reference, href } of list) {
      let from = 0;
      while (from <= text.length) {
        const start = text.indexOf(reference.raw, from);
        if (start < 0) break;
        const end = start + reference.raw.length;
        from = end;
        if (overlaps(start, end)) continue;
        if (reference.kind !== "url" && !isTokenBoundary(text, start, end)) continue;
        hits.push({ start, end, href });
      }
    }
  };
  place(urls);
  for (const match of text.matchAll(CROSS_REPO_REF)) {
    const start = match.index;
    const end = start + match[0].length;
    const href = buildCrossRepoUrl(match[1] ?? null, match[2], Number(match[3]), repo);
    if (href && !overlaps(start, end)) hits.push({ start, end, href });
  }
  place(others);
  if (hits.length === 0) return [{ text, href: null }];
  hits.sort((a, b) => a.start - b.start);
  const segments: WorklogTextSegment[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start > cursor) segments.push({ text: text.slice(cursor, hit.start), href: null });
    segments.push({ text: text.slice(hit.start, hit.end), href: hit.href });
    cursor = hit.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), href: null });
  return segments;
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
