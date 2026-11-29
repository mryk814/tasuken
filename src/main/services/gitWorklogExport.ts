/**
 * git 作業ログを、同期フォルダの {root}/Logs/git/ へ書き出す（#854）。中身の決まりは
 * shared/gitWorklogExport.ts、ここは「誰が・何を・どう書くか」を持つ。
 *
 * - 書くのは View の書き手の端末だけ（#851 の設定「この端末で View を書く」に相乗りする）。端末ごとの
 *   フォルダを作らず、ドライブを読む AI が読む木を 1 本に保つ。読み取り器の出力先は端末のキャッシュの
 *   ままなので、#835 のレビューの「2 台が同じ出力先を消し合う」は起きない。
 * - 書くのは、本人が「同期フォルダにも出す」を入れたリポだけ（既定は出さない。仕事の事情を含む）。
 * - 履歴なので消さない。対象期間から外れた月も、出すのをやめたリポのファイルも残す（本人が消せる）。
 *   対象期間の始まりを含む欠けた月は、まだファイルが無いときだけ書く（前に書いた完全な中身を上書きしない）。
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
  renderGitLogIndex,
  renderGitLogMonths,
  type GitWorklogExportClock,
} from "../../shared/gitWorklogExport.ts";
import type {
  GitWorklogConfig,
  GitWorklogExportRun,
  GitWorklogProjection,
} from "../../shared/ipc/contracts.ts";
import { taskenViewDocxFromMarkdown, taskenViewDocxTwinOf } from "../../shared/taskenView.mjs";
import { gitLogSegments } from "../../shared/taskenRootLayout.mjs";

export const GIT_LOG_LEDGER_FILE = ".tasken-gitlog.json";
const GIT_LOG_LEDGER_SCHEMA = "tasken-gitlog/v1";
const INDEX_FILE = "index.md";
const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const TRANSIENT_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);
const RETRY_DELAYS_MS = [100, 300, 1000];

interface LedgerEntry {
  sha256: string;
  size: number;
  mtimeMs: number;
}

type Ledger = Record<string, LedgerEntry>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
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
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as { schema?: unknown }).schema === GIT_LOG_LEDGER_SCHEMA &&
      (parsed as { files?: unknown }).files &&
      typeof (parsed as { files?: unknown }).files === "object"
    ) {
      return { ...(parsed as { files: Ledger }).files };
    }
  } catch {
    // 無い・壊れた台帳は空から始める（中身を比べて、同じなら書かない）。
  }
  return {};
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

export interface WriteGitLogOptions extends GitWorklogExportClock {
  directory: string;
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
  projection,
  config,
  fs = nodeFs,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  utcOffsetMinutes,
}: WriteGitLogOptions): Promise<{ written: number; repos: number }> {
  const manifest = projection.manifest;
  if (projection.state !== "ready" || !manifest) return { written: 0, repos: 0 };
  const chosen = new Set(
    config.repos.filter((entry) => entry.syncExport).map((entry) => normalizeRepoPath(entry.path)),
  );
  const repos = manifest.repos.filter(
    (repo) => repo.status === "ok" && chosen.has(normalizeRepoPath(repo.path)),
  );
  if (repos.length === 0) return { written: 0, repos: 0 };
  fs.mkdirSync(directory, { recursive: true });

  const months = renderGitLogMonths({
    commits: projection.commits,
    repos,
    windowStart: manifest.windowStart,
    knownRepoNames: manifest.repos.map((repo) => repo.name),
    utcOffsetMinutes,
  });
  const ledger = readLedger(directory, fs);
  const before = JSON.stringify(ledger);
  let written = 0;

  const writeIfChanged = async (relative: string, bytes: Uint8Array): Promise<void> => {
    const target = path.join(directory, ...relative.split("/"));
    const hash = sha256(bytes);
    const known = ledger[relative];
    // 無い（初めて書く）ときは null。statSync の throwIfNoEntry: false で例外にしない。
    const stat = fs.statSync(target, { throwIfNoEntry: false }) ?? null;
    if (stat && stat.size === bytes.byteLength) {
      if (known && known.sha256 === hash && known.mtimeMs === stat.mtimeMs) return;
      // 時刻だけ違う（OneDrive・exFAT が動かす）・台帳が無い：読んで比べ、同じなら台帳だけ直す。
      try {
        if (sha256(fs.readFileSync(target)) === hash) {
          ledger[relative] = { sha256: hash, size: stat.size, mtimeMs: stat.mtimeMs };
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
    ledger[relative] = { sha256: hash, size: after.size, mtimeMs: after.mtimeMs };
    written += 1;
  };

  const encoder = new TextEncoder();
  for (const month of months) {
    // 欠けた月は、前に書いた完全な中身を上書きしない。
    if (month.partial && fs.existsSync(path.join(directory, ...month.relative.split("/")))) {
      continue;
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
    // 台帳だけは一時ファイル＋rename（小さく、壊れると比べ直しが全部読みになる）。
    const ledgerPath = path.join(directory, GIT_LOG_LEDGER_FILE);
    const temporary = `${ledgerPath}.${process.pid}.tmp`;
    const sorted = Object.fromEntries(
      Object.entries(ledger).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    await withRetry(() => {
      fs.writeFileSync(
        temporary,
        JSON.stringify({ schema: GIT_LOG_LEDGER_SCHEMA, files: sorted }, null, 2) + "\n",
      );
      fs.renameSync(temporary, ledgerPath);
    }, sleep);
  }
  return { written, repos: repos.length };
}

export interface GitLogExportTarget {
  /** Tasken ルート（設定 artifactDirectory）。空ならルートが無い。 */
  root: string;
  /** この端末が View の書き手か（#851）。 */
  writer: boolean;
}

/** git 作業ログの更新の終わりに呼ぶ書き出し。失敗は投げずに結果で返す。 */
export function createGitLogExporter({
  target,
  now = () => new Date(),
  log = () => {},
}: {
  target: () => GitLogExportTarget;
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
        const { written, repos } = await writeGitLogExport({ directory, projection, config });
        if (written > 0) log("info", `git 作業ログを書き出しました: ${written} ファイル`);
        return result({ state: "ok", written, repos });
      } catch (error) {
        log("warn", `git 作業ログを書き出せませんでした: ${errorMessage(error)}`);
        return result({ state: "failed", error: errorMessage(error) });
      }
    },
  };
}
