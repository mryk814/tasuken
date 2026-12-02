/**
 * git 作業ログの射影を作って読む（#835 段2）。
 *
 * - 読み取り器（tools/git-worklog/cli.mjs）は子プロセスで起こす。本体が知るのは CLI の引数と、出力の
 *   manifest.json ＋ repos/*.jsonl の形だけ（#829 の境界）。
 * - 更新は裏で走らせ、View はその間も今ある射影をすぐ読む。終わったら購読者（IPC の通知）に知らせ、
 *   View が読み直して差し替える。変わったリポだけが書き換わるのは読み取り器の参照ダイジェストの仕事。
 * - 更新は同時に 1 本だけ。走っている間の依頼は今の 1 本に相乗りさせ、強制と設定の変更だけは
 *   終わった後にもう 1 本（まとめて 1 本）走らせる。
 * - 全部の作り直し（--force）は、本人の強制・版数の不一致・対象期間を広げたときだけ。
 * - 壊れたリポ・git が無い・読み取り器が起きない、はどれも例外にせず状態に出す。
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { createGitLogExporter, type GitLogExportTarget } from "./gitWorklogExport.ts";
import {
  checkoutRepoBranch,
  fetchRepo,
  listRepoBranches,
} from "./gitWorklogRepoOps.ts";
import type {
  GitWorklogCheckoutRequest,
  GitWorklogCheckoutResult,
  GitWorklogCommit,
  GitWorklogExportRun,
  GitWorklogFetchItemResult,
  GitWorklogFetchResult,
  GitWorklogConfig,
  GitWorklogConfigState,
  GitWorklogFullRegeneration,
  GitWorklogManifest,
  GitWorklogManifestRepo,
  GitWorklogProjection,
  GitWorklogReference,
  GitWorklogRepoBranches,
  GitWorklogRepoEntry,
  GitWorklogRun,
  GitWorklogStatus,
  GitWorklogTargetRun,
} from "../../shared/ipc/contracts.ts";
import {
  GIT_WORKLOG_DIRECTORY,
  resolveGitWorklogPlacement,
  resolveGitWorklogReader,
  type GitWorklogPlacement,
  type GitWorklogReaderCommand,
  type GitWorklogTarget,
} from "./gitWorklogPlacement.ts";

/**
 * 本体が読める射影の版（整数のメジャー版）。項目の追加は版を上げずに足され、本体は知らない項目を捨てる。
 * 読み取り器の SCHEMA_VERSION をここで import しないのは、境界を CLI と出力の形だけに保つため。
 */
export const GIT_WORKLOG_SUPPORTED_SCHEMA = 1;
export const GIT_WORKLOG_DEFAULT_WINDOW_DAYS = 90;
const MAX_WINDOW_DAYS = 3650;
/** 読み取り器 1 回の時間の上限。10 リポで数秒の見立てに対し、大きな履歴の初回も収まる長さ。 */
const DEFAULT_RUN_TIMEOUT_MS = 5 * 60 * 1000;
/** 起動の直後の読み込みと競らせない。 */
const DEFAULT_STARTUP_DELAY_MS = 15_000;
const FETCH_CONCURRENCY = 4;
const HOST_KINDS = new Set(["github", "gitlab", "unknown"]);

function repoPathKey(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

type LogLevel = "info" | "warn" | "error";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, content, "utf8");
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

// ---- 設定 ---------------------------------------------------------------------

const EMPTY_CONFIG: GitWorklogConfig = { windowDays: null, repos: [] };

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** 設定ファイルを読む。無い・壊れているは例外にせず状態で返す。 */
export function readGitWorklogConfig(configPath: string): GitWorklogConfigState {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
    return {
      configPath,
      exists: !missing,
      config: EMPTY_CONFIG,
      error: missing ? null : `設定ファイルを読めません: ${errorMessage(error)}`,
    };
  }
  try {
    return {
      configPath,
      exists: true,
      config: normalizeGitWorklogConfig(JSON.parse(raw.replace(/^\uFEFF/, ""))),
      error: null,
    };
  } catch (error) {
    return {
      configPath,
      exists: true,
      config: EMPTY_CONFIG,
      error: `設定ファイルを読めません: ${errorMessage(error)}`,
    };
  }
}

/** 画面から来た設定を確かめる。読み取り器の loadConfig と同じ形に、本体側の制約（絶対パス等）を足す。 */
export function normalizeGitWorklogConfig(input: unknown): GitWorklogConfig {
  if (!isRecord(input) || !Array.isArray(input.repos)) {
    throw new Error("対象リポの設定に repos の一覧がありません。");
  }
  let windowDays: number | null = null;
  if (input.windowDays != null) {
    const days = Number(input.windowDays);
    if (!Number.isInteger(days) || days < 1 || days > MAX_WINDOW_DAYS) {
      throw new Error(`対象期間は 1〜${MAX_WINDOW_DAYS} 日の整数で指定してください。`);
    }
    windowDays = days;
  }
  const repos = input.repos.map((entry, index): GitWorklogRepoEntry => {
    const label = `${index + 1} 件目のリポ`;
    if (!isRecord(entry) || typeof entry.path !== "string" || !entry.path.trim()) {
      throw new Error(`${label}に場所（path）がありません。`);
    }
    const repoPath = entry.path.trim();
    if (!path.isAbsolute(repoPath)) {
      throw new Error(`${label}の場所は絶対パスで指定してください。`);
    }
    const hostKind = optionalText(entry.hostKind);
    if (hostKind && !HOST_KINDS.has(hostKind)) {
      throw new Error(`${label}のホスト種別は github・gitlab・unknown のどれかにしてください。`);
    }
    const baseUrl = optionalText(entry.baseUrl);
    if (baseUrl && !/^https?:\/\/[^\s/]+/i.test(baseUrl)) {
      throw new Error(`${label}の基底 URL は http(s):// で始めてください。`);
    }
    return {
      path: repoPath,
      name: optionalText(entry.name),
      hostKind: hostKind as GitWorklogRepoEntry["hostKind"],
      baseUrl,
      syncExport: entry.syncExport === true,
    };
  });
  return { windowDays, repos };
}

/** 設定を書く。本体の知らない上位の項目（後の版の自動検出・除外の指定など）は残す。 */
export function writeGitWorklogConfig(configPath: string, input: unknown): GitWorklogConfigState {
  const config = normalizeGitWorklogConfig(input);
  let previous: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
    if (isRecord(parsed)) previous = parsed;
  } catch {
    // 無い・壊れている設定は、新しい設定で置き換える。
  }
  // 書き出し（#854）は入れたリポにだけ書く（出さないリポの設定を、知らない項目で膨らませない）。
  const repos = config.repos.map(({ syncExport, ...entry }) =>
    syncExport ? { ...entry, syncExport: true } : entry,
  );
  const next: Record<string, unknown> = { ...previous, repos };
  if (config.windowDays === null) delete next.windowDays;
  else next.windowDays = config.windowDays;
  writeFileAtomic(configPath, JSON.stringify(next, null, 2) + "\n");
  return { configPath, exists: true, config, error: null };
}

// ---- 全部の作り直しの判断 -----------------------------------------------------------

/** 対象期間の開始（UTC の日の頭）。読み取り器の computeWindowStart と同じ式。 */
export function gitWorklogWindowStart(now: Date, days: number): Date {
  const start = new Date(now.getTime() - days * 86400000);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
}

/**
 * 全部を作り直すか。前の manifest が無ければ読み取り器がどのみち全部作るので、ここでは理由を付けない。
 * 対象期間の開始は日ごとに後ろへずれる（狭まる方向）ので、前より早まったときだけ「広げた」とみなす。
 */
export function decideGitWorklogFullRegeneration({
  manifest,
  windowStart,
  manual,
}: {
  manifest: { schemaVersion?: unknown; windowStart?: unknown } | null;
  windowStart: Date;
  manual: boolean;
}): GitWorklogFullRegeneration | null {
  if (manual) return "manual";
  if (!manifest) return null;
  if (manifest.schemaVersion !== GIT_WORKLOG_SUPPORTED_SCHEMA) return "schema";
  const previous = Date.parse(String(manifest.windowStart ?? ""));
  if (Number.isNaN(previous) || windowStart.getTime() < previous) return "window";
  return null;
}

// ---- 射影の読み取り -----------------------------------------------------------------

function readManifestJson(outDir: string): { value: unknown; error: string | null } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(outDir, "manifest.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return { value: null, error: errorMessage(error) };
  }
  try {
    return { value: JSON.parse(raw), error: null };
  } catch (error) {
    return { value: null, error: errorMessage(error) };
  }
}

const text = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;
const nullableText = (value: unknown): string | null => (typeof value === "string" ? value : null);
const textList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

function normalizeManifestRepo(value: unknown): GitWorklogManifestRepo & { file: string | null } {
  const repo = isRecord(value) ? value : {};
  return {
    id: text(repo.id),
    name: text(repo.name, text(repo.id)),
    path: text(repo.path),
    remoteUrl: nullableText(repo.remoteUrl),
    hostKind: text(repo.hostKind, "unknown"),
    baseUrl: nullableText(repo.baseUrl),
    defaultBranch: nullableText(repo.defaultBranch),
    status: repo.status === "ok" ? "ok" : "error",
    error: repo.status === "ok" ? null : text(repo.error, "読み取りに失敗しました"),
    commitCount: count(repo.commitCount),
    file: nullableText(repo.file),
  };
}

function normalizeReference(value: unknown): GitWorklogReference | null {
  if (!isRecord(value) || typeof value.kind !== "string" || typeof value.raw !== "string") {
    return null;
  }
  const id = typeof value.id === "number" || typeof value.id === "string" ? value.id : null;
  return { kind: value.kind, raw: value.raw, id };
}

/** コミット行 1 件を、本体が知っている項目だけの形にする。識別できない行は null（飛ばす）。 */
export function normalizeGitWorklogCommit(value: unknown): GitWorklogCommit | null {
  if (!isRecord(value) || typeof value.repo !== "string" || typeof value.hash !== "string") {
    return null;
  }
  const changes = isRecord(value.changes)
    ? {
        files: count(value.changes.files),
        added: count(value.changes.added),
        deleted: count(value.changes.deleted),
        binary: count(value.changes.binary),
      }
    : null;
  return {
    repo: value.repo,
    hash: value.hash,
    parents: textList(value.parents),
    authorDate: text(value.authorDate),
    commitDate: text(value.commitDate),
    authorName: text(value.authorName),
    authorEmail: text(value.authorEmail),
    branchHint: nullableText(value.branchHint),
    branches: textList(value.branches),
    hintSource: nullableText(value.hintSource),
    decorations: textList(value.decorations),
    subject: text(value.subject),
    body: text(value.body),
    bodyTruncated: value.bodyTruncated === true,
    isMerge: value.isMerge === true,
    isRevert: value.isRevert === true,
    revertedHash: nullableText(value.revertedHash),
    cherryPickedFrom: nullableText(value.cherryPickedFrom),
    changes,
    refs: Array.isArray(value.refs)
      ? value.refs.map(normalizeReference).filter((ref): ref is GitWorklogReference => ref !== null)
      : [],
  };
}

/** 出力先の射影を読む。壊れた行・読めないリポは飛ばして状態に出し、例外にしない。 */
export function readGitWorklogProjection(outDir: string): GitWorklogProjection {
  const empty = (state: GitWorklogProjection["state"]): GitWorklogProjection => ({
    state,
    updating: false,
    manifest: null,
    commits: [],
    skippedLines: 0,
  });
  const loaded = readManifestJson(outDir);
  if (!loaded) return empty("empty");
  if (loaded.error || !isRecord(loaded.value)) return empty("invalid");
  const raw = loaded.value;
  if (raw.schemaVersion !== GIT_WORKLOG_SUPPORTED_SCHEMA) return empty("unsupported-schema");

  const root = path.resolve(outDir);
  const commits: GitWorklogCommit[] = [];
  let skippedLines = 0;
  const repos = (Array.isArray(raw.repos) ? raw.repos : []).map((value) => {
    const { file, ...repo } = normalizeManifestRepo(value);
    if (repo.status !== "ok") return repo;
    const filePath = file ? path.resolve(root, file) : "";
    // manifest が指すのは出力先の中だけ（外を指していたら読まない）。
    if (!file || !filePath.startsWith(root + path.sep)) {
      return { ...repo, status: "error" as const, error: "キャッシュのファイルを読めません" };
    }
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      return { ...repo, status: "error" as const, error: "キャッシュのファイルを読めません" };
    }
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        skippedLines += 1;
        continue;
      }
      const commit = normalizeGitWorklogCommit(parsed);
      if (commit) commits.push(commit);
      else skippedLines += 1;
    }
    return repo;
  });
  commits.sort(
    (a, b) =>
      (Date.parse(b.authorDate) || 0) - (Date.parse(a.authorDate) || 0) ||
      (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) ||
      (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0),
  );
  const manifest: GitWorklogManifest = {
    schemaVersion: raw.schemaVersion as number,
    generatedAt: text(raw.generatedAt),
    windowStart: text(raw.windowStart),
    repos,
    duplicates: (Array.isArray(raw.duplicates) ? raw.duplicates : [])
      .filter(isRecord)
      .map((item) => ({
        id: text(item.id),
        path: text(item.path),
        duplicateOf: text(item.duplicateOf),
      })),
  };
  return { state: "ready", updating: false, manifest, commits, skippedLines };
}

// ---- 読み取り器の実行 -----------------------------------------------------------------

interface ReaderExit {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError: Error | null;
  timedOut: boolean;
}

function summaryFrom(stdout: string): GitWorklogTargetRun["summary"] {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) return null;
    return {
      repos: count(parsed.repos),
      ok: count(parsed.ok),
      failed: count(parsed.failed),
      generated: count(parsed.generated),
      skipped: count(parsed.skipped),
      duplicates: count(parsed.duplicates),
      commits: count(parsed.commits),
    };
  } catch {
    return null;
  }
}

function lastLine(textValue: string): string {
  return textValue.trim().split("\n").pop()?.trim() ?? "";
}

/** 更新の終わりに、同期フォルダへ書き出す口（#854）。失敗は投げずに結果で返す。 */
export interface GitWorklogExporter {
  describe(): { directory: string | null; writer: boolean };
  run(projection: GitWorklogProjection, config: GitWorklogConfig): Promise<GitWorklogExportRun>;
}

export interface GitWorklogServiceOptions {
  /** 置き場を決める。更新のたびに呼ぶ（置き場が後から増える・変わることがある）。 */
  resolvePlacement: () => GitWorklogPlacement;
  reader: GitWorklogReaderCommand;
  /** 子プロセスに渡す元の環境変数（git を探す PATH を含む）。 */
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  timeoutMs?: number;
  log?: (level: LogLevel, message: string) => void;
  exporter?: GitWorklogExporter | null;
}

type Listener = (status: GitWorklogStatus) => void;

interface UpdateRequest {
  force: boolean;
  reason: string;
}

export class GitWorklogService {
  private readonly resolvePlacement: () => GitWorklogPlacement;
  private readonly reader: GitWorklogReaderCommand;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly log: (level: LogLevel, message: string) => void;
  private readonly exporter: GitWorklogExporter | null;
  private readonly listeners = new Set<Listener>();
  private current: Promise<GitWorklogStatus> | null = null;
  private queued: UpdateRequest | null = null;
  private queuedPromise: Promise<GitWorklogStatus> | null = null;
  private child: ChildProcess | null = null;
  private lastRun: GitWorklogRun | null = null;
  /** 更新の前に最後に読んだ射影。更新の最中はこれを返す（書きかけを見せない）。 */
  private snapshot: GitWorklogProjection | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor({
    resolvePlacement,
    reader,
    env = process.env,
    now = () => new Date(),
    timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
    log = () => {},
    exporter = null,
  }: GitWorklogServiceOptions) {
    this.resolvePlacement = resolvePlacement;
    this.reader = reader;
    this.env = env;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.exporter = exporter;
  }

  /** 起動時の更新を、少し遅らせて裏で始める。 */
  start({ delayMs = DEFAULT_STARTUP_DELAY_MS }: { delayMs?: number } = {}): void {
    if (this.startupTimer) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.update({ reason: "startup" });
    }, delayMs);
    this.startupTimer.unref?.();
  }

  /** 終了時。走っている読み取り器を止める（射影はファイルごとの置き換えなので、途中で止めても壊れない）。 */
  stop(): void {
    this.stopped = true;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    this.child?.kill();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  status(): GitWorklogStatus {
    const placement = this.resolvePlacement();
    const config = readGitWorklogConfig(placement.configPath);
    return {
      configured: config.exists && !config.error && config.config.repos.length > 0,
      running: this.current !== null,
      configPath: placement.configPath,
      viewTarget: { id: placement.viewTarget.id, outDir: placement.viewTarget.outDir },
      lastRun: this.lastRun,
      exportTarget: this.describeExport(),
    };
  }

  private describeExport(): GitWorklogStatus["exportTarget"] {
    if (!this.exporter) return null;
    try {
      return this.exporter.describe();
    } catch {
      return { directory: null, writer: false };
    }
  }

  /** View が読む射影。更新の最中は、更新の前に読んだ射影をそのまま返す。 */
  read(): GitWorklogProjection {
    if (this.current && this.snapshot) return { ...this.snapshot, updating: true };
    const projection = readGitWorklogProjection(this.resolvePlacement().viewTarget.outDir);
    if (this.current) return { ...projection, updating: true };
    this.snapshot = projection;
    return projection;
  }

  readConfig(): GitWorklogConfigState {
    return readGitWorklogConfig(this.resolvePlacement().configPath);
  }

  /** 設定を書き、裏で更新を始める（走っている最中なら、終わった後にもう 1 回）。 */
  writeConfig(input: unknown): GitWorklogConfigState {
    const state = writeGitWorklogConfig(this.resolvePlacement().configPath, input);
    void this.enqueue({ force: false, reason: "config" }, true);
    return state;
  }

  /**
   * 更新する。走っている最中の依頼は、その 1 本に相乗りする（同時には走らせない）。
   * 強制は、走っている 1 本が終わってから全部を作り直す 1 本を走らせる。
   */
  update({
    force = false,
    reason = "manual",
  }: { force?: boolean; reason?: string } = {}): Promise<GitWorklogStatus> {
    return this.enqueue({ force, reason }, force);
  }

  private resolveConfiguredRepoPath(repoPath: string): string | null {
    if (typeof repoPath !== "string" || !repoPath.trim()) return null;
    const targetKey = repoPathKey(repoPath.trim());
    const config = this.readConfig();
    if (config.error) return null;
    const match = config.config.repos.find((entry) => repoPathKey(entry.path) === targetKey);
    return match ? match.path : null;
  }

  /** リモートから fetch してから射影を更新する（#885）。repoPath を省くと登録済みの全リポが対象。 */
  async fetch({ repoPath }: { repoPath?: string } = {}): Promise<GitWorklogFetchResult> {
    if (this.stopped) return { results: [], status: this.status() };
    let targets: string[];
    if (repoPath !== undefined) {
      const configured = this.resolveConfiguredRepoPath(repoPath);
      if (!configured) {
        throw new Error("設定に登録されていないリポには操作できません。");
      }
      targets = [configured];
    } else {
      const config = this.readConfig();
      const seen = new Set<string>();
      targets = [];
      for (const entry of config.config.repos) {
        const key = repoPathKey(entry.path);
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(entry.path);
      }
    }

    const results: GitWorklogFetchItemResult[] = new Array(targets.length);
    let cursor = 0;
    const workerCount = Math.min(FETCH_CONCURRENCY, targets.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targets.length) {
          const index = cursor;
          cursor += 1;
          results[index] = await fetchRepo(targets[index], { env: this.env });
        }
      }),
    );

    // fetch 完了後に必ず 1 回読み取り器を走らせ、取得したリモート参照を射影へ反映する。
    const status = await this.enqueue({ force: false, reason: "fetch" }, true);
    return { results, status };
  }

  /** 登録済みリポ 1 件のローカル・リモートブランチ一覧と作業ツリー安全状態を返す（#885）。 */
  listBranches(repoPath: string): Promise<GitWorklogRepoBranches> {
    const configured = this.resolveConfiguredRepoPath(repoPath);
    if (!configured) {
      return Promise.reject(new Error("設定に登録されていないリポには操作できません。"));
    }
    return listRepoBranches(configured, { env: this.env });
  }

  /** 安全確認のうえで登録済みリポのブランチを切り替え、成功したら射影を更新する（#885）。 */
  async checkout(request: GitWorklogCheckoutRequest): Promise<GitWorklogCheckoutResult> {
    const configured = this.resolveConfiguredRepoPath(request.repoPath);
    if (!configured) {
      return {
        ok: false,
        repoPath: request.repoPath,
        branch: null,
        errorCode: "not_configured",
        error: "設定に登録されていないリポには操作できません。",
        status: null,
      };
    }
    const outcome = await checkoutRepoBranch(
      { ...request, repoPath: configured },
      { env: this.env },
    );
    if (!outcome.ok) {
      return { ...outcome, status: null };
    }
    const status = await this.enqueue({ force: false, reason: "checkout" }, true);
    return { ...outcome, status };
  }

  private enqueue(request: UpdateRequest, mustStartAfter: boolean): Promise<GitWorklogStatus> {
    if (this.stopped) return Promise.resolve(this.status());
    if (!this.current) return this.launch(request);
    if (!mustStartAfter) return this.current;
    if (this.queued) {
      this.queued.force ||= request.force;
      return this.queuedPromise as Promise<GitWorklogStatus>;
    }
    this.queued = { ...request };
    this.queuedPromise = this.current.then(() => {
      const next = this.queued as UpdateRequest;
      this.queued = null;
      this.queuedPromise = null;
      return this.stopped ? this.status() : this.launch(next);
    });
    return this.queuedPromise;
  }

  private launch(request: UpdateRequest): Promise<GitWorklogStatus> {
    const running = this.execute(request).finally(() => {
      this.current = null;
    });
    this.current = running.then(() => this.status());
    this.emit();
    return this.current.then(() => {
      const status = this.status();
      this.emit(status);
      return status;
    });
  }

  private async execute(request: UpdateRequest): Promise<void> {
    const startedAt = this.now().toISOString();
    const targets: GitWorklogTargetRun[] = [];
    try {
      for (const target of this.resolvePlacement().targets) {
        // 止めた後（終了の途中）に次の置き場の読み取り器を起こさない。親の居ない子が
        // 同期フォルダ等へ書き続けるのを防ぐ（置き場が 2 つになる #854 で効く）。
        if (this.stopped) break;
        targets.push(await this.runTarget(target, request.force));
      }
    } catch (error) {
      // 置き場を決められない等の思いがけない失敗も、例外にせず状態に出す。
      this.log("error", `git 作業ログの更新に失敗しました: ${errorMessage(error)}`);
      targets.push({
        targetId: "",
        outcome: "failed",
        fullRegeneration: null,
        summary: null,
        errorCode: "failed",
        error: errorMessage(error),
      });
    }
    // 次に読むときは、作り直した射影をファイルから読む。
    this.snapshot = null;
    // 作り直した射影から、同期フォルダへ書き出す（#854）。止めた後（終了の途中）は書かない。
    let exported: GitWorklogExportRun | null = null;
    if (this.exporter && !this.stopped) {
      try {
        const placement = this.resolvePlacement();
        exported = await this.exporter.run(
          readGitWorklogProjection(placement.viewTarget.outDir),
          readGitWorklogConfig(placement.configPath).config,
        );
      } catch (error) {
        this.log("warn", `git 作業ログを書き出せませんでした: ${errorMessage(error)}`);
      }
    }
    this.lastRun = {
      reason: request.reason,
      startedAt,
      finishedAt: this.now().toISOString(),
      targets,
      export: exported,
    };
  }

  private async runTarget(target: GitWorklogTarget, manual: boolean): Promise<GitWorklogTargetRun> {
    const result = (fields: Partial<GitWorklogTargetRun>): GitWorklogTargetRun => ({
      targetId: target.id,
      outcome: "failed",
      fullRegeneration: null,
      summary: null,
      errorCode: null,
      error: null,
      ...fields,
    });
    const config = readGitWorklogConfig(target.configPath);
    if (!config.exists) return result({ outcome: "skipped", errorCode: "not-configured" });
    if (config.error) {
      return result({ errorCode: "config-invalid", error: config.error });
    }
    const days = config.config.windowDays ?? GIT_WORKLOG_DEFAULT_WINDOW_DAYS;
    const previous = readManifestJson(target.outDir);
    const fullRegeneration = decideGitWorklogFullRegeneration({
      manifest: previous && isRecord(previous.value) ? previous.value : null,
      windowStart: gitWorklogWindowStart(this.now(), days),
      manual,
    });
    const args = [
      this.reader.cliPath,
      "--config",
      target.configPath,
      "--out",
      target.outDir,
      "--days",
      String(days),
    ];
    if (fullRegeneration) args.push("--force");
    const exit = await this.spawnReader(args);
    if (exit.spawnError) {
      this.log("warn", `読み取り器を起動できません: ${exit.spawnError.message}`);
      return result({
        fullRegeneration,
        errorCode: "reader-unavailable",
        error: `読み取り器を起動できません: ${exit.spawnError.message}`,
      });
    }
    if (exit.timedOut) {
      this.log("warn", `読み取り器が ${this.timeoutMs} ms で終わらず止めました`);
      return result({
        fullRegeneration,
        errorCode: "timeout",
        error: "時間内に終わらなかったので止めました",
      });
    }
    if (exit.code !== 0) {
      const message = lastLine(exit.stderr) || `終了コード ${exit.code}`;
      this.log("warn", `読み取り器が失敗しました: ${message}`);
      return result({
        fullRegeneration,
        errorCode: exit.code === 2 ? "config-invalid" : "failed",
        error: message,
      });
    }
    const written = readManifestJson(target.outDir);
    const schemaVersion = written && isRecord(written.value) ? written.value.schemaVersion : null;
    if (schemaVersion !== GIT_WORKLOG_SUPPORTED_SCHEMA) {
      return result({
        fullRegeneration,
        errorCode: "schema-unsupported",
        error: `この版の Tasken は射影の版 ${GIT_WORKLOG_SUPPORTED_SCHEMA} だけを読めます（読み取り器は ${String(schemaVersion)}）`,
      });
    }
    const summary = summaryFrom(exit.stdout);
    if (summary && summary.failed > 0) {
      this.log("info", `git 作業ログ: ${summary.failed} 件のリポを読めませんでした`);
    }
    return result({ outcome: "ok", fullRegeneration, summary });
  }

  private spawnReader(args: string[]): Promise<ReaderExit> {
    return new Promise((resolve) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;
      let timedOut = false;
      const finish = (code: number | null, spawnError: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.child = null;
        resolve({
          code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          spawnError,
          timedOut,
        });
      };
      let child: ChildProcess;
      try {
        child = spawn(this.reader.execPath, args, {
          env: { ...this.env, ...this.reader.env },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        resolve({
          code: null,
          stdout: "",
          stderr: "",
          spawnError: error instanceof Error ? error : new Error(String(error)),
          timedOut: false,
        });
        return;
      }
      this.child = child;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, this.timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error) => finish(null, error));
      child.on("close", (code) => finish(code, null));
    });
  }

  private emit(status: GitWorklogStatus = this.status()): void {
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (error) {
        this.log("warn", `git 作業ログの通知に失敗しました: ${errorMessage(error)}`);
      }
    }
  }
}

/** Desktop の起動が使う組み立て。置き場はプロファイル（userData）の下、読み取り器は Tasken 自身で起こす。 */
export function createDesktopGitWorklogService({
  userDataPath,
  isPackaged,
  resourcesPath,
  appPath,
  execPath,
  log,
  exportTarget,
}: {
  userDataPath: string;
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  execPath: string;
  log?: (level: LogLevel, message: string) => void;
  /** 同期フォルダへの書き出し（#854）の行き先と、この端末が書くか。省くと書き出さない。 */
  exportTarget?: () => GitLogExportTarget;
}): GitWorklogService {
  const placement = resolveGitWorklogPlacement({ userDataPath });
  return new GitWorklogService({
    resolvePlacement: () => placement,
    reader: resolveGitWorklogReader({ isPackaged, resourcesPath, appPath, execPath }),
    log,
    exporter: exportTarget
      ? createGitLogExporter({
          target: exportTarget,
          // 書き出したコミットの貯め（#854）。キャッシュと違い消すと履歴の合わせ先が無くなるので、cache の外に置く。
          stateDirectory: path.join(userDataPath, GIT_WORKLOG_DIRECTORY, "export-state"),
          log,
        })
      : null,
  });
}
