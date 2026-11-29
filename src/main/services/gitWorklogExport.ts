/**
 * git 作業ログを、同期フォルダの {root}/Logs/git/ へ書き出す（#854）。中身の決まりは
 * shared/gitWorklogExport.ts、ここは「誰が・何を・どう書くか」を持つ。
 *
 * - 書くのは View の書き手の端末だけ（#851。設定「この端末で View を書く」が入り、View の台帳の書き手が
 *   空か自分のとき）。端末ごとのフォルダを作らず、ドライブを読む AI が読む木を 1 本に保つ。読み取り器の
 *   出力先は端末のキャッシュのままなので、#835 のレビューの「2 台が同じ出力先を消し合う」は起きない。
 * - 書くのは、本人が「同期フォルダにも出す」を入れたリポだけ（既定は出さない。仕事の事情を含む）。
 * - 履歴なので、中身は増えるだけにする。射影は対象期間（既定 90 日）の分しか持たないので、書き出した
 *   コミットを端末（プロファイルの下の git-worklog/export-state）に月ごとに貯め、今の射影と合わせて月を
 *   書く。期間から外れた月・出すのをやめたリポのファイルは消さない（本人が消せる）。貯めた物が無いのに
 *   ファイルがある欠けた月（台帳を失った・別の端末が書いた）は、前の中身を減らさないよう上書きしない。
 * - リポのフォルダの割り当ては台帳に残し、変えない（後から同じ名前のリポを足しても、前のリポの月を
 *   上書きしない）。
 * - 変わったファイルだけを、その場で上書きする（一時ファイル＋rename を使わない。OneDrive が一時ファイルを
 *   掴んで落ちるため。View #850 と同じ）。比べるときは台帳 .tasken-gitlog.json のハッシュと stat を見て、
 *   クラウドにしか無いファイルを読まない。大きさが同じで時刻だけ違うときは読んで比べる。
 * - Markdown が正。M365 は docx を意味で引き、.md は語の一致でしか引かないので、同じ名前の docx を添える
 *   （View #833 の書き出しを使う。中身が同じなら同じバイト列）。
 */

import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import path from "node:path";

import {
  commitMs,
  gitLogFolders,
  gitLogMonthOf,
  renderGitLogIndex,
  renderGitLogMonths,
  type GitLogGap,
  type GitWorklogExportClock,
} from "../../shared/gitWorklogExport.ts";
import type {
  GitWorklogCommit,
  GitWorklogConfig,
  GitWorklogExportRun,
  GitWorklogProjection,
} from "../../shared/ipc/contracts.ts";
import { taskenViewDocxFromMarkdown, taskenViewDocxTwinOf } from "../../shared/taskenView.mjs";
import { gitLogSegments } from "../../shared/taskenRootLayout.mjs";

export const GIT_LOG_LEDGER_FILE = ".tasken-gitlog.json";
const GIT_LOG_LEDGER_SCHEMA = "tasken-gitlog/v1";
const STATE_SCHEMA = "tasken-gitlog-state/v1";
const INDEX_FILE = "index.md";
const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const TRANSIENT_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);
const RETRY_DELAYS_MS = [100, 300, 1000];

interface LedgerEntry {
  sha256: string;
  size: number;
  mtimeMs: number;
}

interface Ledger {
  files: Record<string, LedgerEntry>;
  /** リポの識別子 → フォルダ名。一度決めたら変えない。 */
  folders: Record<string, string>;
}

/** 端末に貯める、1 リポ×1 か月の書き出したコミット。 */
interface MonthState {
  schema: string;
  repoId: string;
  month: string;
  /** どこから貯めているか（最初に見た対象期間の始まり）。 */
  coverFrom: string;
  /** 最後に見た射影の時点（manifest の generatedAt）。次の回の期間の始まりがこれより後なら、間が抜けている。 */
  coveredUntil: string;
  /** 書き手が期間より長く止まって、読めなかった間。 */
  gaps: GitLogGap[];
  commits: GitWorklogCommit[];
}

const FOLDERS_STATE_FILE = "folders.json";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 場所（パス）が同じ clone かを比べる形（画面の normalizeRepoPath と同じ）。 */
function normalizeRepoPath(repoPath: string): string {
  return repoPath.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

/** 書き出しの置き場（{root}/Logs/git）。ルートが無ければ空文字。 */
export function gitLogDirectory(root: string): string {
  return root.trim() ? path.join(root.trim(), ...gitLogSegments()) : "";
}

function readLedger(directory: string, fs: typeof nodeFs): Ledger {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, GIT_LOG_LEDGER_FILE), "utf8"),
    );
    if (isRecord(parsed) && parsed.schema === GIT_LOG_LEDGER_SCHEMA) {
      const files = isRecord(parsed.files) ? (parsed.files as Ledger["files"]) : {};
      const folders = isRecord(parsed.folders)
        ? Object.fromEntries(
            Object.entries(parsed.folders).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : {};
      return { files: { ...files }, folders };
    }
  } catch {
    // 無い・壊れた台帳は空から始める（中身を比べて、同じなら書かない）。
  }
  return { files: {}, folders: {} };
}

function statePath(stateDirectory: string, repoId: string, month: string): string {
  // 識別子（github.com/me/app）はパスにしない。ハッシュの頭で 1 リポ 1 フォルダ。
  return path.join(stateDirectory, sha256(repoId).slice(0, 16), `${month}.json`);
}

function readMonthState(
  stateDirectory: string,
  repoId: string,
  month: string,
  fs: typeof nodeFs,
): MonthState | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(statePath(stateDirectory, repoId, month), "utf8"),
    );
    if (
      isRecord(parsed) &&
      parsed.schema === STATE_SCHEMA &&
      parsed.repoId === repoId &&
      parsed.month === month &&
      typeof parsed.coverFrom === "string" &&
      Array.isArray(parsed.commits)
    ) {
      return {
        ...(parsed as unknown as MonthState),
        coveredUntil: typeof parsed.coveredUntil === "string" ? parsed.coveredUntil : "",
        gaps: Array.isArray(parsed.gaps) ? (parsed.gaps as GitLogGap[]) : [],
      };
    }
  } catch {
    // 無い・壊れた貯めは、無いものとして扱う（欠けた月はファイルを減らさない決まりが守る）。
  }
  return null;
}

function readFoldersState(stateDirectory: string, fs: typeof nodeFs): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(stateDirectory, FOLDERS_STATE_FILE), "utf8"),
    );
    if (isRecord(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    }
  } catch {
    // 無ければ空。
  }
  return {};
}

/**
 * 台帳も端末の貯めも失ったときに、フォルダにある月のファイルの前置き（repo_id）から割り当てを立て直す。
 * 割り当てを空から作り直すと、同じ名前のリポで前のリポのフォルダを取り上げて上書きするため。
 * 読むのは、割り当ての無いリポがあって、割り当ての無いフォルダがあるときだけ（ふだんはクラウドの
 * ファイルを読まない）。
 */
function recoverFolders(
  directory: string,
  repoIds: ReadonlySet<string>,
  known: Map<string, string>,
  fs: typeof nodeFs,
): void {
  const missing = [...repoIds].filter((id) => !known.has(id));
  if (missing.length === 0) return;
  const taken = new Set([...known.values()].map((name) => name.toLowerCase()));
  let folders: string[];
  try {
    folders = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .filter((name) => !taken.has(name.toLowerCase()));
  } catch {
    return;
  }
  for (const folder of folders) {
    try {
      const newest = fs
        .readdirSync(path.join(directory, folder))
        .filter((name) => MONTH_FILE.test(name))
        .sort()
        .pop();
      if (!newest) continue;
      const head = fs.readFileSync(path.join(directory, folder, newest), "utf8").slice(0, 800);
      const repoId = /^repo_id: "([^"]+)"$/m.exec(head)?.[1];
      if (repoId && missing.includes(repoId) && !known.has(repoId)) known.set(repoId, folder);
    } catch {
      // 読めないフォルダは飛ばす。
    }
  }
}

/** ファイル 1 つをその場で書く。プロファイルの下（同期フォルダの外）なので一時ファイル＋rename を使う。 */
function writeLocalAtomic(filePath: string, content: string, fs: typeof nodeFs): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, content, "utf8");
    fs.renameSync(temporary, filePath);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

async function withRetry<T>(operation: () => T, sleep: (ms: number) => Promise<void>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      if (!TRANSIENT_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw error;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
}

const earlier = (a: string, b: string): string => {
  const left = Date.parse(a);
  const right = Date.parse(b);
  if (Number.isNaN(left)) return b;
  if (Number.isNaN(right)) return a;
  return right < left ? b : a;
};

export interface WriteGitLogOptions extends GitWorklogExportClock {
  directory: string;
  /** 書き出したコミットを貯める場所（プロファイルの下。同期フォルダには置かない）。 */
  stateDirectory: string;
  projection: GitWorklogProjection;
  config: GitWorklogConfig;
  fs?: typeof nodeFs;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 書き出す。書くべきリポが 1 つも無ければ何も作らない（フォルダも作らない）。
 * 返すのは、書いたファイルの数と、書き出したリポの数。
 */
export async function writeGitLogExport({
  directory,
  stateDirectory,
  projection,
  config,
  fs = nodeFs,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  utcOffsetMinutes,
}: WriteGitLogOptions): Promise<{ written: number; repos: number }> {
  const manifest = projection.manifest;
  if (projection.state !== "ready" || !manifest) return { written: 0, repos: 0 };
  const clock: GitWorklogExportClock = { utcOffsetMinutes };
  const chosen = new Set(
    config.repos.filter((entry) => entry.syncExport).map((entry) => normalizeRepoPath(entry.path)),
  );
  const repos = manifest.repos.filter(
    (repo) => repo.status === "ok" && chosen.has(normalizeRepoPath(repo.path)),
  );
  if (repos.length === 0) return { written: 0, repos: 0 };
  fs.mkdirSync(directory, { recursive: true });

  const ledger = readLedger(directory, fs);
  const before = JSON.stringify(ledger);
  // フォルダの割り当ては、端末の貯め → 同期フォルダの台帳 → 月のファイルの前置き、の順で引き継ぐ。
  // どれか 1 つが残っていれば、同じ名前のリポで前のリポのフォルダを取り上げない。
  const localFolders = readFoldersState(stateDirectory, fs);
  const knownFolders = new Map(Object.entries({ ...ledger.folders, ...localFolders }));
  recoverFolders(directory, new Set(repos.map((repo) => repo.id)), knownFolders, fs);
  const folders = gitLogFolders(repos, knownFolders);
  for (const [repoId, folder] of folders) ledger.folders[repoId] = folder;
  const nextLocalFolders = { ...localFolders, ...Object.fromEntries(folders) };
  if (JSON.stringify(nextLocalFolders) !== JSON.stringify(localFolders)) {
    writeLocalAtomic(
      path.join(stateDirectory, FOLDERS_STATE_FILE),
      JSON.stringify(nextLocalFolders, null, 2) + "\n",
      fs,
    );
  }

  // 今の射影を、リポ×月に分ける。
  const repoIds = new Set(repos.map((repo) => repo.id));
  const current = new Map<string, { repoId: string; month: string; commits: GitWorklogCommit[] }>();
  for (const commit of projection.commits) {
    if (!repoIds.has(commit.repo)) continue;
    const month = gitLogMonthOf(commit, clock);
    if (!month) continue;
    const key = `${commit.repo}\u0000${month}`;
    let group = current.get(key);
    if (!group) {
      group = { repoId: commit.repo, month, commits: [] };
      current.set(key, group);
    }
    group.commits.push(commit);
  }

  // 貯めた物と合わせる。期間の中は今の射影が正（rebase・amend で git から消えたコミットは書き出しからも
  // 消す）。貯めからは、期間より前のコミット（射影から外れた履歴）だけを足す。
  const windowMs = Date.parse(manifest.windowStart);
  // 射影を作った時点。読めなければ空（抜けを判じない）。
  const coveredUntil = Number.isNaN(Date.parse(manifest.generatedAt)) ? "" : manifest.generatedAt;
  const merged: GitWorklogCommit[] = [];
  const coverFrom = new Map<string, string>();
  const gaps = new Map<string, GitLogGap[]>();
  const knownBefore = new Set<string>();
  const pendingStates = new Map<string, MonthState>();
  for (const [key, group] of current) {
    const stored = readMonthState(stateDirectory, group.repoId, group.month, fs);
    if (stored) knownBefore.add(key);
    const byHash = new Map(
      (stored?.commits ?? [])
        .filter((commit) => !(commitMs(commit) >= windowMs))
        .map((commit) => [commit.hash, commit]),
    );
    for (const commit of group.commits) byHash.set(commit.hash, commit);
    const commits = [...byHash.values()].sort(
      (a, b) => commitMs(a) - commitMs(b) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0),
    );
    const from = stored ? earlier(stored.coverFrom, manifest.windowStart) : manifest.windowStart;
    // 前に見た時点より後から期間が始まる＝書き手が期間より長く止まっていて、その間を読めなかった。
    const monthGaps = [...(stored?.gaps ?? [])];
    const lastSeenMs = Date.parse(stored?.coveredUntil ?? "");
    if (stored && !Number.isNaN(lastSeenMs) && lastSeenMs < windowMs) {
      monthGaps.push({ from: stored.coveredUntil, to: manifest.windowStart });
    }
    coverFrom.set(key, from);
    gaps.set(key, monthGaps);
    merged.push(...commits);
    pendingStates.set(key, {
      schema: STATE_SCHEMA,
      repoId: group.repoId,
      month: group.month,
      coverFrom: from,
      coveredUntil,
      gaps: monthGaps,
      commits,
    });
  }

  const months = renderGitLogMonths({
    commits: merged,
    repos,
    windowStart: manifest.windowStart,
    coverFrom,
    gaps,
    folders,
    knownRepoNames: manifest.repos.map((repo) => repo.name),
    utcOffsetMinutes,
  });
  let written = 0;

  const writeIfChanged = async (relative: string, bytes: Uint8Array): Promise<void> => {
    const target = path.join(directory, ...relative.split("/"));
    const hash = sha256(bytes);
    const known = ledger.files[relative];
    // 無い（初めて書く）ときは null。statSync の throwIfNoEntry: false で例外にしない。
    const stat = fs.statSync(target, { throwIfNoEntry: false }) ?? null;
    if (stat && stat.size === bytes.byteLength) {
      if (known && known.sha256 === hash && known.mtimeMs === stat.mtimeMs) return;
      // 時刻だけ違う（OneDrive・exFAT が動かす）・台帳が無い：読んで比べ、同じなら台帳だけ直す。
      try {
        if (sha256(fs.readFileSync(target)) === hash) {
          ledger.files[relative] = { sha256: hash, size: stat.size, mtimeMs: stat.mtimeMs };
          return;
        }
      } catch {
        // 読めなければ書き直す。
      }
    }
    await withRetry(() => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
    }, sleep);
    const after = fs.statSync(target);
    ledger.files[relative] = { sha256: hash, size: after.size, mtimeMs: after.mtimeMs };
    written += 1;
  };

  const encoder = new TextEncoder();
  for (const month of months) {
    // 貯めた物が無いのにファイルがある欠けた月は、前の中身（台帳を失う前・別の端末が書いた完全な月）を
    // 減らさないよう上書きしない。貯めも書かない（書くと次の回に「貯めがある」として上書きしてしまう）。
    const key = `${month.repoId}\u0000${month.month}`;
    if (
      month.partial &&
      !knownBefore.has(key) &&
      fs.existsSync(path.join(directory, ...month.relative.split("/")))
    ) {
      continue;
    }
    // 貯めを先に書く（同期フォルダの書き込みが落ちても、次の回に貯めから書き直せる）。
    const state = pendingStates.get(key);
    if (state) {
      const stored = readMonthState(stateDirectory, state.repoId, state.month, fs);
      const content = JSON.stringify(state) + "\n";
      if (!stored || JSON.stringify(stored) + "\n" !== content) {
        writeLocalAtomic(statePath(stateDirectory, state.repoId, state.month), content, fs);
      }
    }
    await writeIfChanged(month.relative, encoder.encode(month.markdown));
    const twin = taskenViewDocxTwinOf(month.relative);
    if (twin) await writeIfChanged(twin, taskenViewDocxFromMarkdown(month.markdown));
  }

  // 索引はフォルダにある月を全部並べる（対象期間から外れた月も残っていれば並べる）。
  const entries = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => ({
      folder: entry.name,
      months: fs
        .readdirSync(path.join(directory, entry.name))
        .filter((name) => MONTH_FILE.test(name))
        .map((name) => name.slice(0, 7)),
    }));
  const updatedAt = months.reduce((latest, month) => {
    const match = /^content_updated_at: "([^"]+)"$/m.exec(month.markdown);
    const value = match?.[1] ?? "";
    return Date.parse(value) > Date.parse(latest || "0") ? value : latest;
  }, "");
  const index = renderGitLogIndex(entries, updatedAt);
  await writeIfChanged(INDEX_FILE, encoder.encode(index));
  await writeIfChanged(
    taskenViewDocxTwinOf(INDEX_FILE) as string,
    taskenViewDocxFromMarkdown(index),
  );

  if (JSON.stringify(ledger) !== before) {
    // 台帳だけは一時ファイル＋rename（小さく、壊れると比べ直しが全部読みになる）。失敗したら一時ファイルを
    // 残さない（名前に pid が入るので、残すと起動のたびに同期フォルダに増える）。
    const ledgerPath = path.join(directory, GIT_LOG_LEDGER_FILE);
    const temporary = `${ledgerPath}.${process.pid}.tmp`;
    const sortKeys = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    try {
      await withRetry(() => {
        fs.writeFileSync(
          temporary,
          JSON.stringify(
            {
              schema: GIT_LOG_LEDGER_SCHEMA,
              folders: sortKeys(ledger.folders),
              files: sortKeys(ledger.files),
            },
            null,
            2,
          ) + "\n",
        );
        fs.renameSync(temporary, ledgerPath);
      }, sleep);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }
  return { written, repos: repos.length };
}

export interface GitLogExportTarget {
  /** Tasken ルート（設定 artifactDirectory）。空ならルートが無い。 */
  root: string;
  /** この端末が今の View の書き手か（#851）。 */
  writer: boolean;
}

/** git 作業ログの更新の終わりに呼ぶ書き出し。失敗は投げずに結果で返す。 */
export function createGitLogExporter({
  target,
  stateDirectory,
  now = () => new Date(),
  log = () => {},
}: {
  target: () => GitLogExportTarget;
  stateDirectory: string;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}): {
  describe(): { directory: string | null; writer: boolean };
  run(projection: GitWorklogProjection, config: GitWorklogConfig): Promise<GitWorklogExportRun>;
} {
  const describe = () => {
    const { root, writer } = target();
    return { directory: gitLogDirectory(root) || null, writer };
  };
  return {
    describe,
    async run(projection, config) {
      const { directory, writer } = describe();
      const result = (fields: Partial<GitWorklogExportRun>): GitWorklogExportRun => ({
        state: "off",
        directory,
        written: 0,
        repos: 0,
        error: null,
        finishedAt: now().toISOString(),
        ...fields,
      });
      if (!config.repos.some((entry) => entry.syncExport)) return result({ state: "off" });
      if (!directory) return result({ state: "no-root" });
      if (!writer) return result({ state: "not-writer" });
      try {
        const { written, repos } = await writeGitLogExport({
          directory,
          stateDirectory,
          projection,
          config,
        });
        if (written > 0) log("info", `git 作業ログを書き出しました: ${written} ファイル`);
        return result({ state: "ok", written, repos });
      } catch (error) {
        log("warn", `git 作業ログを書き出せませんでした: ${errorMessage(error)}`);
        return result({ state: "failed", error: errorMessage(error) });
      }
    },
  };
}
