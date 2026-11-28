/**
 * git 作業ログの View の計算（#836 段3）。どれも純粋関数で、射影（#835）を読むだけ。
 *
 * - 作業ブロックの束ねは射影に焼かない。閾値を変えても読み取り器を流し直さずに済むよう、表示のたびに
 *   同じ入力から同じ結果を作る（#829 の決定）。
 * - 参照リンクは、読み取り器が拾ったトークンと manifest の基底 URL から、ホスト種別ごとの決まりで組む。
 *   種別が分からないリポはリンクにしない（壊れたリンクを出さない）。
 * - 解釈（要約・自動分類）は入れない。ここで作るのは並べ方と束ね方だけ。
 */

import type {
  GitWorklogCommit,
  GitWorklogManifestRepo,
  GitWorklogReference,
} from "../../../../../shared/ipc/contracts";

/** 同じまとまりの中で、隣り合うコミットがこれ以上空いたら別の作業ブロックにする。 */
export const WORK_BLOCK_GAP_MINUTES = 60;
/** 作業ブロックがこの件数を超えたときだけ、折り畳みを出す。 */
export const WORK_BLOCK_COLLAPSE_THRESHOLD = 8;
/** 折り畳んだブロックが見せる件数（新しい方から）。 */
export const WORK_BLOCK_COLLAPSED_VISIBLE = 5;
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

export function commitTimeMs(commit: Pick<GitWorklogCommit, "authorDate">): number {
  const parsed = Date.parse(commit.authorDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** 作者日時を、日（YYYY-MM-DD）と時刻（HH:mm）にする。 */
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

// ---- タイムライン（日 → リポ → 作業ブロック → コミット） ----------------------------------

export interface WorklogChangeTotals {
  files: number;
  added: number;
  deleted: number;
}

export interface WorklogBlock {
  /** 画面の鍵。日・リポ・まとまり・最初のコミットで決まり、絞り込みで変わらない。 */
  key: string;
  branchHint: string | null;
  /** 手がかりの出どころ。merge-subject と null は、もう無いブランチ（統合済み）。 */
  hintSource: string | null;
  authorKey: string;
  /** 新しい順。 */
  commits: GitWorklogCommit[];
  startMs: number;
  endMs: number;
  totals: WorklogChangeTotals;
}

export interface WorklogRepoGroup {
  repoId: string;
  /** 新しい順。 */
  blocks: WorklogBlock[];
  commitCount: number;
}

export interface WorklogDay {
  day: string;
  repos: WorklogRepoGroup[];
  commitCount: number;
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

/** ブランチの手がかりが、もう無いブランチ（マージの件名からの逆算か、手がかり無し）か。 */
export function isIntegratedHint(hintSource: string | null): boolean {
  return hintSource === null || hintSource === "merge-subject";
}

/**
 * 1 日・1 リポのコミットを作業ブロックに束ねる。
 * （ブランチの手がかり、作者）でまとめ、その中で隣り合うコミットの作者日時が
 * gapMinutes 以上空いたら分ける。
 */
function buildBlocks(
  day: string,
  repoId: string,
  commits: readonly GitWorklogCommit[],
  gapMinutes: number,
): WorklogBlock[] {
  const groups = new Map<string, GitWorklogCommit[]>();
  for (const commit of commits) {
    const key = `${commit.branchHint ?? ""}\u0000${authorKey(commit)}`;
    const list = groups.get(key);
    if (list) list.push(commit);
    else groups.set(key, [commit]);
  }
  const blocks: WorklogBlock[] = [];
  for (const [groupKey, list] of groups) {
    const ascending = [...list].sort(
      (a, b) => commitTimeMs(a) - commitTimeMs(b) || compareText(a.hash, b.hash),
    );
    let run: GitWorklogCommit[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const first = run[0];
      blocks.push({
        key: `${day}\u0000${repoId}\u0000${groupKey}\u0000${first.hash}`,
        branchHint: first.branchHint,
        hintSource: first.branchHint === null ? null : first.hintSource,
        authorKey: authorKey(first),
        commits: [...run].reverse(),
        startMs: commitTimeMs(first),
        endMs: commitTimeMs(run[run.length - 1]),
        totals: sumChanges(run),
      });
      run = [];
    };
    for (const commit of ascending) {
      const previous = run[run.length - 1];
      if (previous && commitTimeMs(commit) - commitTimeMs(previous) >= gapMinutes * MINUTE_MS) {
        flush();
      }
      run.push(commit);
    }
    flush();
  }
  return blocks.sort(
    (a, b) => b.endMs - a.endMs || b.startMs - a.startMs || compareText(a.key, b.key),
  );
}

export interface BuildTimelineOptions extends WorklogClock {
  /** リポを並べる順（manifest の順）。ここに無いリポは後ろに、識別子の昇順で並ぶ。 */
  repoOrder?: readonly string[];
  gapMinutes?: number;
}

/** 全コミットを、日（新しい順）→ リポ → 作業ブロック → コミットの形にする。入力の順には依らない。 */
export function buildWorklogTimeline(
  commits: readonly GitWorklogCommit[],
  options: BuildTimelineOptions = {},
): WorklogDay[] {
  const gapMinutes = options.gapMinutes ?? WORK_BLOCK_GAP_MINUTES;
  const repoRank = new Map((options.repoOrder ?? []).map((id, index) => [id, index]));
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
  return [...byDay.entries()]
    .sort((a, b) => compareText(b[0], a[0]))
    .map(([day, repos]): WorklogDay => {
      const groups = [...repos.entries()]
        .sort(
          (a, b) =>
            (repoRank.get(a[0]) ?? Number.MAX_SAFE_INTEGER) -
              (repoRank.get(b[0]) ?? Number.MAX_SAFE_INTEGER) || compareText(a[0], b[0]),
        )
        .map(([repoId, list]): WorklogRepoGroup => ({
          repoId,
          blocks: buildBlocks(day, repoId, list, gapMinutes),
          commitCount: list.length,
        }));
      return {
        day,
        repos: groups,
        commitCount: groups.reduce((sum, group) => sum + group.commitCount, 0),
      };
    });
}

// ---- 絞り込みと検索 -----------------------------------------------------------------

export interface WorklogFilter {
  /** 空なら全リポ。 */
  repoIds: readonly string[];
  /** 空なら全作者（名寄せの鍵）。 */
  authorKeys: readonly string[];
  showMerges: boolean;
  query: string;
}

export const EMPTY_WORKLOG_FILTER: WorklogFilter = {
  repoIds: [],
  authorKeys: [],
  showMerges: true,
  query: "",
};

export function isWorklogFilterActive(filter: WorklogFilter): boolean {
  return (
    filter.repoIds.length > 0 ||
    filter.authorKeys.length > 0 ||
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
  const terms = filter.query.toLowerCase().split(/\s+/u).filter(Boolean);
  return (commit) => {
    if (!filter.showMerges && commit.isMerge) return false;
    if (repoIds.size > 0 && !repoIds.has(commit.repo)) return false;
    if (authorKeys.size > 0 && !authorKeys.has(authorKey(commit))) return false;
    if (terms.length === 0) return true;
    const text = searchText(commit);
    return terms.every((term) => text.includes(term));
  };
}

/**
 * 束ね終えたタイムラインを絞り込む。作業ブロックの分け方は変えず、合わないコミットを抜き、
 * 空になったブロック・リポ・日を落とす（絞り込みでブロックの境目が動かない）。
 */
export function filterWorklogTimeline(
  days: readonly WorklogDay[],
  filter: WorklogFilter,
): WorklogDay[] {
  if (!isWorklogFilterActive(filter)) return days as WorklogDay[];
  const matches = createWorklogMatcher(filter);
  const result: WorklogDay[] = [];
  for (const day of days) {
    const repos: WorklogRepoGroup[] = [];
    for (const group of day.repos) {
      const blocks: WorklogBlock[] = [];
      for (const block of group.blocks) {
        const commits = block.commits.filter(matches);
        if (commits.length === 0) continue;
        blocks.push(
          commits.length === block.commits.length
            ? block
            : { ...block, commits, totals: sumChanges(commits) },
        );
      }
      if (blocks.length === 0) continue;
      repos.push({
        repoId: group.repoId,
        blocks,
        commitCount: blocks.reduce((sum, block) => sum + block.commits.length, 0),
      });
    }
    if (repos.length === 0) continue;
    result.push({
      day: day.day,
      repos,
      commitCount: repos.reduce((sum, group) => sum + group.commitCount, 0),
    });
  }
  return result;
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

export type WorklogLinkTarget = Pick<GitWorklogManifestRepo, "hostKind" | "baseUrl">;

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
  if (targets.length === 0 || text === "") return [{ text, href: null }];

  const hits: Array<{ start: number; end: number; href: string }> = [];
  for (const { reference, href } of targets) {
    let from = 0;
    while (from <= text.length) {
      const start = text.indexOf(reference.raw, from);
      if (start < 0) break;
      const end = start + reference.raw.length;
      from = end;
      if (hits.some((hit) => start < hit.end && end > hit.start)) continue;
      if (reference.kind !== "url" && !isTokenBoundary(text, start, end)) continue;
      hits.push({ start, end, href });
    }
  }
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
