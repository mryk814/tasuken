/**
 * git 作業ログを、同期フォルダの {root}/Logs/git/ へ書き出す中身（#854）。純粋関数だけで、ファイルに触らない。
 *
 * - 1 ファイル＝1 リポ×1 か月（`{リポ}/2026-11.md`）。日を見出し、コミットを小見出しにし、日記のように
 *   古い順に並べる。1 日 1 ファイルだと 90 日×十数リポで千を超え、同期とドライブ側の検索が重くなる。
 * - 本文まで載せる（「なぜ」がそこにある）。書いた AI の trailer の行は外して「書いた AI」の項目にする。
 * - 参照とコミットは URL で書く。ドライブを読む AI はリポの外から読むので、`#879` だけでは行き先が分からない。
 * - 同じ入力からは同じバイト列になる（生成の時刻を中身に入れない）。書き手は変わったファイルだけを書く。
 * - Markdown が正で、M365 が意味で引けるよう同じ名前の docx を添えるのは書き手（taskenView の docx を使う）。
 * - 書き手は、前に書き出したコミットを端末に貯め、今の射影と合わせて月を書く（中身は増えるだけ）。
 *   どこから貯めているか（coverFrom）が月の頭より後なら「欠けた月」として印を付ける。
 */

import {
  commitAgents,
  displayBody,
  linkifyWorklogText,
  type WorklogLinkTarget,
} from "./gitWorklogMessage.ts";
import type { GitWorklogCommit, GitWorklogManifestRepo } from "./gitWorklogTypes.ts";

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const MINUTE_MS = 60_000;

const pad2 = (value: number): string => String(value).padStart(2, "0");
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface GitWorklogExportClock {
  /** 日と時刻を読む時差（分）。省くと、書き出す PC の時刻で読む（画面と同じ）。 */
  utcOffsetMinutes?: number;
}

interface LocalParts {
  year: number;
  month: number;
  date: number;
  weekday: number;
  hours: number;
  minutes: number;
}

function localParts(ms: number, clock: GitWorklogExportClock): LocalParts {
  if (clock.utcOffsetMinutes === undefined) {
    const value = new Date(ms);
    return {
      year: value.getFullYear(),
      month: value.getMonth() + 1,
      date: value.getDate(),
      weekday: value.getDay(),
      hours: value.getHours(),
      minutes: value.getMinutes(),
    };
  }
  const value = new Date(ms + clock.utcOffsetMinutes * MINUTE_MS);
  return {
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    date: value.getUTCDate(),
    weekday: value.getUTCDay(),
    hours: value.getUTCHours(),
    minutes: value.getUTCMinutes(),
  };
}

const monthKeyOf = (parts: LocalParts): string => `${parts.year}-${pad2(parts.month)}`;

/** その月の頭（読む側の時差で 1 日 0:00）の時点。 */
function monthStartMs(month: string, clock: GitWorklogExportClock): number {
  const [year, monthNumber] = month.split("-").map(Number);
  if (clock.utcOffsetMinutes === undefined) return new Date(year, monthNumber - 1, 1).getTime();
  return Date.UTC(year, monthNumber - 1, 1) - clock.utcOffsetMinutes * MINUTE_MS;
}
const dayKeyOf = (parts: LocalParts): string => `${monthKeyOf(parts)}-${pad2(parts.date)}`;

/** フォルダ名 1 段として安全な形（taskenRootLayout の safeFolderSegment と同じ決まり）。 */
export function gitLogFolderName(value: string): string {
  const cleaned = String(value || "")
    .replace(/[\\/:*?"<>|]/g, "_")
    // 頭の `.` は外す（`.github` のフォルダは隠しフォルダになり、索引にも載らない）。
    .replace(/^\.+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") return "repo";
  return cleaned;
}

/**
 * リポごとのフォルダ名。前に決めた割り当て（existing。書き手の台帳に残す）は変えない。後から同じ名前の
 * リポを足しても、前のリポのフォルダを取り上げない（取り上げると別のリポの月を上書きする）。
 * 新しいリポは、使われていない名前を識別子の昇順で取り、重なれば `-2`・`-3` を付ける。
 */
export function gitLogFolders(
  repos: ReadonlyArray<Pick<GitWorklogManifestRepo, "id" | "name">>,
  existing: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const folders = new Map<string, string>();
  const used = new Set([...existing.values()].map((name) => name.toLowerCase()));
  for (const repo of repos) {
    const kept = existing.get(repo.id);
    if (kept) folders.set(repo.id, kept);
  }
  for (const repo of [...repos].sort((a, b) => compareText(a.id, b.id))) {
    if (folders.has(repo.id)) continue;
    const base = gitLogFolderName(repo.name || repo.id);
    let name = base;
    for (let index = 2; used.has(name.toLowerCase()); index += 1) name = `${base}-${index}`;
    used.add(name.toLowerCase());
    folders.set(repo.id, name);
  }
  return folders;
}

function yamlText(value: string): string {
  return JSON.stringify(value);
}

function commitUrl(repo: GitWorklogManifestRepo, hash: string): string | null {
  const base = repo.baseUrl?.replace(/\/+$/, "");
  if (!base || !/^https?:\/\//i.test(base)) return null;
  if (repo.hostKind === "github") return `${base}/commit/${hash}`;
  if (repo.hostKind === "gitlab") return `${base}/-/commit/${hash}`;
  return null;
}

/** 本文の行頭の `#` は見出しに読まれるので、全角に替える（Markdown と docx の両方で読めるまま）。 */
function bodyLines(body: string): string[] {
  return body
    .split("\n")
    .map((line) => line.replace(/\s+$/, "").replace(/^(\s*)#/, "$1＃"))
    .filter((line, index, all) => line !== "" || (index > 0 && all[index - 1] !== ""));
}

/** 並べる・月と日に分ける時刻（画面と同じくコミット日時。読み取り器の対象期間もこれで切る）。 */
export function commitMs(commit: Pick<GitWorklogCommit, "commitDate" | "authorDate">): number {
  const committed = Date.parse(commit.commitDate);
  return Number.isNaN(committed) ? Date.parse(commit.authorDate) : committed;
}

function referenceUrls(commit: GitWorklogCommit, repo: WorklogLinkTarget): string[] {
  const urls = new Set<string>();
  for (const text of [commit.subject, commit.body]) {
    for (const segment of linkifyWorklogText(text, commit.refs, repo)) {
      if (segment.href) urls.add(segment.href);
    }
  }
  return [...urls];
}

function renderCommit(
  commit: GitWorklogCommit,
  repo: GitWorklogManifestRepo,
  target: WorklogLinkTarget,
  parts: LocalParts,
  clock: GitWorklogExportClock,
): string[] {
  const lines = [
    `### ${pad2(parts.hours)}:${pad2(parts.minutes)} ${commit.subject || "（件名なし）"}`,
  ];
  const facts: string[] = [];
  const agents = commitAgents(commit);
  facts.push(
    `- 書いた AI: ${agents.length > 0 ? agents.map((agent) => agent.name).join("、") : "記録なし"}`,
  );
  if (commit.isMerge) facts.push("- 種類: マージ");
  if (commit.isRevert) {
    facts.push(
      `- 種類: 打ち消し${commit.revertedHash ? `（${commit.revertedHash.slice(0, 8)}）` : ""}`,
    );
  }
  if (commit.changes) {
    const { files, added, deleted, binary } = commit.changes;
    facts.push(
      `- 変更: ${files} ファイル（+${added} −${deleted}${binary > 0 ? `、バイナリ ${binary}` : ""}）`,
    );
  }
  if (commit.branchHint) facts.push(`- ブランチ: ${commit.branchHint}`);
  // 見出しの時刻はコミット日時。rebase などで書いた時刻と違えば、書いた時刻も残す。
  const authoredMs = Date.parse(commit.authorDate);
  if (!Number.isNaN(authoredMs) && Math.abs(authoredMs - commitMs(commit)) >= MINUTE_MS) {
    const authored = localParts(authoredMs, clock);
    facts.push(
      `- 書いた時刻: ${dayKeyOf(authored)} ${pad2(authored.hours)}:${pad2(authored.minutes)}`,
    );
  }
  const url = commitUrl(repo, commit.hash);
  facts.push(`- コミット: ${commit.hash.slice(0, 8)}${url ? `（${url}）` : ""}`);
  const references = referenceUrls(commit, target);
  if (references.length > 0) facts.push(`- 参照: ${references.join(" ")}`);
  lines.push("", ...facts);
  const body = bodyLines(displayBody(commit.body));
  if (body.length > 0) {
    lines.push("", ...body);
    if (commit.bodyTruncated) lines.push("（以下省略）");
  }
  return lines;
}

/** コミットが入る月（YYYY-MM。読む側の時差で）。書き手が貯める単位と同じ。 */
export function gitLogMonthOf(
  commit: Pick<GitWorklogCommit, "commitDate" | "authorDate">,
  clock: GitWorklogExportClock = {},
): string | null {
  const ms = commitMs(commit);
  return Number.isNaN(ms) ? null : monthKeyOf(localParts(ms, clock));
}

/** 書き手が期間より長く止まって、読めなかった間（from〜to のコミットは載っていないかもしれない）。 */
export interface GitLogGap {
  from: string;
  to: string;
}

export interface GitLogMonthFile {
  /** `{リポのフォルダ}/{YYYY-MM}.md` */
  relative: string;
  repoId: string;
  folder: string;
  month: string;
  markdown: string;
  /** 対象期間の始まりを含み、それより前のコミットが無い月。 */
  partial: boolean;
}

export interface RenderGitLogInput extends GitWorklogExportClock {
  commits: readonly GitWorklogCommit[];
  /** 書き出すリポ（本人が「同期フォルダにも出す」を入れたもの）。 */
  repos: readonly GitWorklogManifestRepo[];
  /** 射影の対象期間の始まり（manifest の windowStart）。coverFrom に無い月は、ここから貯めたとみなす。 */
  windowStart: string;
  /** 月ごとに、どこから貯めているか（`{リポの識別子}\u0000{YYYY-MM}` → 時点）。書き手が端末に持つ。 */
  coverFrom?: ReadonlyMap<string, string>;
  /** 月ごとの、書き手が期間より長く止まって読めなかった間（書き手が端末に持つ）。 */
  gaps?: ReadonlyMap<string, readonly GitLogGap[]>;
  /** 前に決めたフォルダの割り当て（gitLogFolders の existing）。 */
  folders?: ReadonlyMap<string, string>;
  /** 登録したリポの名前。持ち主を省いた別リポの参照（awai#125）は、これに当たるときだけ URL にする。 */
  knownRepoNames?: Iterable<string>;
}

/** 書き出すリポのコミットを、リポ×月の Markdown にする。入力の順には依らない。 */
export function renderGitLogMonths(input: RenderGitLogInput): GitLogMonthFile[] {
  const clock: GitWorklogExportClock = { utcOffsetMinutes: input.utcOffsetMinutes };
  const repoById = new Map(input.repos.map((repo) => [repo.id, repo]));
  const knownRepos = new Set(
    [...(input.knownRepoNames ?? input.repos.map((repo) => repo.name))].map((name) =>
      name.toLowerCase(),
    ),
  );
  const folders = gitLogFolders(input.repos, input.folders);

  const groups = new Map<
    string,
    {
      repo: GitWorklogManifestRepo;
      month: string;
      items: Array<{ commit: GitWorklogCommit; ms: number; parts: LocalParts }>;
    }
  >();
  for (const commit of input.commits) {
    const repo = repoById.get(commit.repo);
    if (!repo) continue;
    const ms = commitMs(commit);
    if (Number.isNaN(ms)) continue;
    const parts = localParts(ms, clock);
    const month = monthKeyOf(parts);
    const key = `${repo.id}\u0000${month}`;
    let group = groups.get(key);
    if (!group) {
      group = { repo, month, items: [] };
      groups.set(key, group);
    }
    group.items.push({ commit, ms, parts });
  }

  const files: GitLogMonthFile[] = [];
  for (const { repo, month, items } of groups.values()) {
    items.sort((a, b) => a.ms - b.ms || compareText(a.commit.hash, b.commit.hash));
    const folder = folders.get(repo.id) as string;
    const [year, monthNumber] = month.split("-").map(Number);
    // 日付（1 日かどうか）ではなく時点で比べる。読み取り器の期間は UTC の日の頭から始まるので、
    // 日本時間では 1 日の 9:00 から。日付で比べると 1 日 0:00〜8:59 の欠けを見落とす。
    const coverFrom = input.coverFrom?.get(`${repo.id}\u0000${month}`) ?? input.windowStart;
    const coverFromMs = Date.parse(coverFrom);
    const partial = !Number.isNaN(coverFromMs) && coverFromMs > monthStartMs(month, clock);
    const last = items[items.length - 1].commit;
    const newest = Number.isNaN(Date.parse(last.commitDate)) ? last.authorDate : last.commitDate;
    const target: WorklogLinkTarget = { ...repo, knownRepos };
    const lines = [
      "---",
      `repo: ${yamlText(repo.name || repo.id)}`,
      // 割り当てを失ったときに、フォルダとリポの対応を立て直す手がかり（書き手が読む）。
      `repo_id: ${yamlText(repo.id)}`,
      `month: ${yamlText(month)}`,
      ...(repo.remoteUrl ? [`remote: ${yamlText(repo.remoteUrl)}`] : []),
      `commit_count: ${items.length}`,
      `content_updated_at: ${yamlText(newest)}`,
      ...(partial ? [`partial_since: ${yamlText(coverFrom)}`] : []),
      "---",
      "",
      `# ${repo.name || repo.id} の作業ログ（${year}年${monthNumber}月）`,
      "",
      `git のコミットを、Tasken が書かれたまま月ごとに書き出したもの（要約・分類はしない）。${items.length} 件。`,
    ];
    if (partial) {
      lines.push(
        "",
        `この月は、書き出しを始めた時点の対象期間（${coverFrom.slice(0, 10)} 以降）のコミットだけを含む。`,
      );
    }
    const monthGaps = input.gaps?.get(`${repo.id}\u0000${month}`) ?? [];
    for (const gap of monthGaps) {
      lines.push(
        "",
        `${gap.from.slice(0, 10)} から ${gap.to.slice(0, 10)} までは書き出しが止まっていたので、この間のコミットが抜けているかもしれない。`,
      );
    }
    let currentDay = "";
    for (const { commit, parts } of items) {
      const day = dayKeyOf(parts);
      if (day !== currentDay) {
        currentDay = day;
        lines.push("", `## ${day}（${WEEKDAYS[parts.weekday]}）`);
      }
      lines.push("", ...renderCommit(commit, repo, target, parts, clock));
    }
    files.push({
      relative: `${folder}/${month}.md`,
      repoId: repo.id,
      folder,
      month,
      markdown: lines.join("\n") + "\n",
      partial,
    });
  }
  return files.sort((a, b) => compareText(a.relative, b.relative));
}

export interface GitLogIndexEntry {
  folder: string;
  /** その folder にある月（YYYY-MM）。 */
  months: readonly string[];
}

/**
 * 索引（index.md）。フォルダにある月を全部並べる（対象期間より前に書いた月も残っていれば並べる）。
 * updatedAt は並べた月のうち最も新しいコミットの時刻（docx の日時の材料。書いた時刻は入れない）。
 */
export function renderGitLogIndex(entries: readonly GitLogIndexEntry[], updatedAt: string): string {
  const lines = [
    "---",
    ...(updatedAt ? [`content_updated_at: ${yamlText(updatedAt)}`] : []),
    "---",
    "",
    "# git 作業ログ",
    "",
    "Tasken が、登録したリポのうち本人が選んだものの git のコミットを、リポ×月のファイルに書き出したもの。",
    "各ファイルは日ごと・コミットごとに、件名・書いた AI・変更量・参照・本文を書かれたまま載せる。",
  ];
  for (const entry of [...entries].sort((a, b) => compareText(a.folder, b.folder))) {
    if (entry.months.length === 0) continue;
    lines.push("", `## ${entry.folder}`, "");
    for (const month of [...entry.months].sort().reverse()) {
      lines.push(`- ${month}（${entry.folder}/${month}.md）`);
    }
  }
  return lines.join("\n") + "\n";
}
