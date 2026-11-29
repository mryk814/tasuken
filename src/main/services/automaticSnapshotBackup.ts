import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  AutomaticSnapshotBackupConfig,
  AutomaticSnapshotBackupStatus,
} from "../../shared/ipc/contracts";
import { resolveBackupDirectory } from "../../shared/taskenRootLayout.mjs";
import { backupAttachmentRoot, mirrorAttachments } from "./workspaceRestore";

/**
 * 自動バックアップは正本DBそのもの（SQLite）の写しにする。
 *
 * 以前はWorkspace全体をJSONにしてZIPへ書き、読み直して確かめていた。変更履歴が増えると
 * 1ファイル10MB・全体50MBの読み込み上限に当たり、2026-10-06以降の起動では毎回失敗していた
 * （実データでchange_events.jsonが137MB）。失敗するまでにも起動時のMainを約3秒止めていた。
 * SQLiteのbackupは同期の状態や設定まで含めて写せて、上限もなく、小分けに進むのでMainをほぼ止めない。
 * 戻すときは、設定の「控えから戻す」を使う（workspaceRestore.ts）。
 *
 * ノートの画像と撮影した写真は、保存先の attachments/ へ足すだけの写しを置く。ファイルは
 * 名前で中身が決まり書き換わらないので、世代ごとに丸ごと持たず、消しもしない。
 *
 * 保存先は Tasken ルートの Backups/{deviceId}/（#846）。本人が選んだ場所があればそこ、ルートが無い・
 * 見えないときはアプリのデータ内の Backups（前の既定）。ルートの Backups/ を使っている間は、前の既定に
 * 残った世代を動かさず、消さず、入れ替えにも数えない（戻す一覧には previousDirectories として載る）。
 * ルートが見えずアプリのデータ内へ戻ったときは、そこが今の保存先なので、前の世代も含めて入れ替える。
 *
 * ルートと選んだ場所は、ほかの PC と共有されうる（クラウド・NAS）。別の PC の控えから戻した PC は
 * 端末 ID も持ち越すので、2 台が同じ Backups/{deviceId}/ に書くことがある。そこでは、この PC が
 * 自分で作った世代（台帳 OWN_BACKUP_LEDGER に名前がある物）だけを入れ替え、ほかの世代は消さない。
 * アプリのデータ内はもともと PC ごとなので、前と同じく Workspace の世代をすべて数える。
 */
const AUTOMATIC_BACKUP_PATTERN = /^tasken-auto-(\d{8}T\d{9}Z)-[0-9a-f]{8}\.sqlite$/;
/** 終了や失敗で残った作成途中のファイル。自分が作る名前だけを片付ける。 */
const AUTOMATIC_BACKUP_TEMPORARY_PATTERN =
  /^\.tasken-auto-\d{8}T\d{9}Z-[0-9a-f]{8}\.sqlite\.tmp(?:-journal|-wal|-shm)?$/;
/**
 * この PC が作った自動の控えの名前の台帳。アプリのデータ内の保存先（defaultDirectory）に置く。
 * PC ごとの場所なので同期されず、DB にも入らない（別の PC の DB を戻しても持ち越さない）。
 */
const OWN_BACKUP_LEDGER = ".tasken-own-backups.json";
const OWN_BACKUP_LEDGER_SCHEMA = "tasken-own-backups/v1";
/** 台帳に残す名前の上限。世代数の上限（20）より十分大きく、場所を替えた後の分も入る。 */
const OWN_BACKUP_LEDGER_LIMIT = 200;

export interface AutomaticBackupDatabase {
  /** 正本の件数（削除済みを含む）。写しの確認に使う。 */
  entityCount(): number;
  /** 本人が作ったEntityの件数。0なら空の作業台として保存しない（自動の既定Themeは数えない）。 */
  userEntityCount(): number;
  /** 正本のWorkspace ID。別のWorkspaceの写しは世代の入れ替えで消さない。 */
  workspaceId(): string;
  /** 正本の一貫した写しを filePath へ書く。shouldAbort が true を返したら途中でやめて投げる。 */
  backupTo(filePath: string, shouldAbort: () => boolean): Promise<void>;
  /** 写しを開き直して件数とWorkspace IDを返す。Taskenの正本として開けなければ投げる。 */
  inspectBackup(filePath: string): { entityCount: number; workspaceId: string };
}

interface AutomaticSnapshotBackupOptions extends AutomaticSnapshotBackupConfig {
  database: AutomaticBackupDatabase;
  /** アプリのデータ内の保存先（前の版の既定）。ルートが無い・見えないときに使う。 */
  defaultDirectory: string;
  /**
   * この端末の Tasken ルートと端末 ID。設定で変わるので使うたびにたずねる。渡さなければ
   * （headless など）いつも defaultDirectory を使う。
   */
  taskenRoot?: () => { root: string; deviceId: string };
  /** 正本の添付（userData/attachments）。指定すると、写しと一緒に保存先へ控える。 */
  attachmentDirectory?: string;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string, error?: unknown) => void;
}

export type AutomaticSnapshotTrigger = "startup" | "manual";

/** 切った機能の記録を写す前の控え（#755 束7）。自動の控えの名前と違うので、世代の入れ替えに入らない。 */
const RETIREMENT_BACKUP_PREFIX = "tasken-retirement-";
/** 本体の引っ越し（#843）の前の控え。同じく世代の入れ替えに入らない。 */
const HANDOVER_BACKUP_PREFIX = "tasken-handover-";
const SIDE_BACKUP_TEMPORARY_PATTERN =
  /^\.tasken-(?:retirement|handover)-\d{8}T\d{9}Z-[0-9a-f]{8}\.sqlite\.tmp(?:-journal|-wal|-shm)?$/;

function boundedGenerations(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.min(20, Math.round(number))) : 5;
}

function safeError(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "EACCES") return "保存先へ書き込めません。フォルダの権限を確認してください。";
  if (code === "ENOSPC") return "空き容量が不足しています。保存先の容量を確保してください。";
  return "バックアップを作成できませんでした。保存先を確認して、もう一度試してください。";
}

function timestamp(date: Date): string {
  return date.toISOString().replaceAll("-", "").replaceAll(":", "").replace(".", "");
}

/** ファイル名の時刻（20261107T140508945Z）をISO形式に戻す。 */
function isoFromFileTimestamp(value: string): string {
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}.${value.slice(15, 18)}Z`;
}

class BackupCancelledError extends Error {}

/**
 * フォルダとして見えるか。つながらない UNC（\\nas\share が落ちている）では statSync が
 * throwIfNoEntry: false でも UNKNOWN などで投げるので、どの失敗も「見えない」として扱う。
 * ここで投げると、サービスの constructor（起動）や Settings の状態の取得まで止まる。
 */
function isReachableDirectory(directory: string): boolean {
  try {
    return fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

export class AutomaticSnapshotBackupService {
  private readonly database: AutomaticBackupDatabase;
  private readonly defaultDirectory: string;
  private readonly taskenRoot: AutomaticSnapshotBackupOptions["taskenRoot"];
  private readonly attachmentDirectory: string;
  private readonly now: () => Date;
  private readonly log: NonNullable<AutomaticSnapshotBackupOptions["log"]>;
  private config: AutomaticSnapshotBackupConfig;
  private running: Promise<AutomaticSnapshotBackupStatus> | null = null;
  private retirementCopy: Promise<string | null> | null = null;
  private cancelRequested = false;
  private closed = false;
  private runtime: Omit<
    AutomaticSnapshotBackupStatus,
    keyof AutomaticSnapshotBackupConfig | "directorySource"
  > = {
    lastAttemptAt: "",
    lastSuccessAt: "",
    latestFilePath: "",
    backupCount: 0,
    lastError: "",
    skippedReason: "",
  };

  constructor(options: AutomaticSnapshotBackupOptions) {
    this.database = options.database;
    this.defaultDirectory = path.resolve(options.defaultDirectory);
    this.taskenRoot = options.taskenRoot;
    this.attachmentDirectory = options.attachmentDirectory
      ? path.resolve(options.attachmentDirectory)
      : "";
    this.now = options.now || (() => new Date());
    this.log = options.log || (() => {});
    this.config = this.normalizeConfig(options);
    this.refreshInventory();
  }

  configure(config: AutomaticSnapshotBackupConfig): AutomaticSnapshotBackupStatus {
    this.config = this.normalizeConfig(config);
    this.runtime.lastError = "";
    this.runtime.skippedReason = "";
    this.refreshInventory();
    return this.status();
  }

  status(): AutomaticSnapshotBackupStatus {
    this.refreshInventory();
    const location = this.location();
    return {
      ...this.config,
      directory: location.path,
      directorySource: location.source,
      ...this.runtime,
    };
  }

  /**
   * 本人が選んだ場所として設定に保存する値。決まりの場所（ルートの Backups/{deviceId} か、
   * アプリのデータ内）と同じなら ""（決まりに従う）。Settings は表示した場所を送り返すので、
   * そのまま保存するとルートを変えた後も前の場所に固定されてしまう。
   */
  configuredDirectory(): string {
    return this.config.directory;
  }

  /**
   * 前の既定の場所（アプリのデータ内）。ルートの Backups/ へ切り替えた後も、切り替える前の
   * 最新の控えから戻せるよう、戻す一覧で読む。ルートの Backups/ を使っている間は、ここを消さず、
   * 世代の入れ替えにも数えない。
   */
  previousDirectories(): string[] {
    const location = this.location();
    if (location.source !== "root" || location.path === this.defaultDirectory) return [];
    return [this.defaultDirectory];
  }

  /** 実行中なら同じ結果を待つ。同時に2つの写しを作らない。終了の後は作らない。 */
  run(trigger: AutomaticSnapshotTrigger = "manual"): Promise<AutomaticSnapshotBackupStatus> {
    if (this.running) return this.running;
    if (this.closed) return Promise.resolve(this.status());
    this.cancelRequested = false;
    this.running = this.runOnce(trigger).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * 終了時に呼ぶ。作成途中の写しを止めて片付け終わるまで待つ。完成済みの世代には触れない。
   * 以後の run（起動30秒後のタイマーなど）は何もしない。
   */
  async cancel(): Promise<void> {
    this.closed = true;
    await this.retirementCopy?.catch(() => undefined);
    if (!this.running) return;
    this.cancelRequested = true;
    await this.running.catch(() => undefined);
  }

  /**
   * 切った機能の記録を写す前の控え（#755 束7）。自動の控えと同じ保存先に、別の名前
   * （tasken-retirement-*.sqlite）で作る。名前が違うので世代の入れ替えでは消えず、控えの一覧にも
   * 数えない。自動バックアップを止めていても作る。作れたらファイルの場所、作れなければ null。
   * 動いている自動の控えがあれば、終わるのを待ってから作る（同時に 2 つの写しを作らない）。
   */
  createRetirementCopy(): Promise<string | null> {
    return this.createSideCopy(RETIREMENT_BACKUP_PREFIX, "切った機能の記録を写す前の控え", false);
  }

  /**
   * 本体の引っ越し（#843）の前の控え。自動の控えと同じ保存先に tasken-handover-*.sqlite で作る。
   * 記録が空でも作る（引っ越しの前の状態を必ず残す）。作れなければ null（引っ越しを止める）。
   */
  createHandoverCopy(): Promise<string | null> {
    return this.createSideCopy(HANDOVER_BACKUP_PREFIX, "本体の引っ越しの前の控え", true);
  }

  /** 世代の入れ替えに入らない別名の控え。同時に 2 つの写しを作らない。 */
  private createSideCopy(
    prefix: string,
    label: string,
    evenIfEmpty: boolean,
  ): Promise<string | null> {
    if (this.retirementCopy) return this.retirementCopy;
    this.retirementCopy = this.createSideCopyOnce(prefix, label, evenIfEmpty).finally(() => {
      this.retirementCopy = null;
    });
    return this.retirementCopy;
  }

  private async createSideCopyOnce(
    prefix: string,
    label: string,
    evenIfEmpty: boolean,
  ): Promise<string | null> {
    await this.running?.catch(() => undefined);
    if (this.closed || (!evenIfEmpty && this.database.userEntityCount() === 0)) return null;
    let temporaryPath = "";
    try {
      const directory = this.location().path;
      fs.mkdirSync(directory, { recursive: true });
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isFile() && SIDE_BACKUP_TEMPORARY_PATTERN.test(entry.name))
          this.removeTemporaryFile(
            path.join(directory, entry.name.replace(/(-journal|-wal|-shm)$/, "")),
          );
      }
      const fileName = `${prefix}${timestamp(this.now())}-${crypto.randomUUID().slice(0, 8)}.sqlite`;
      const finalPath = path.join(directory, fileName);
      temporaryPath = path.join(directory, `.${fileName}.tmp`);
      await this.database.backupTo(temporaryPath, () => this.closed);
      if (this.closed) throw new BackupCancelledError("終了のため中止した");
      const liveCount = this.database.entityCount();
      if (this.database.inspectBackup(temporaryPath).entityCount !== liveCount)
        throw new Error("控えの確認でEntity件数が一致しませんでした。");
      fs.renameSync(temporaryPath, finalPath);
      this.log("info", `${label}を作成した`);
      return finalPath;
    } catch (error) {
      if (temporaryPath) this.removeTemporaryFile(temporaryPath);
      if (!(error instanceof BackupCancelledError)) this.log("error", `${label}に失敗した`, error);
      return null;
    }
  }

  private async runOnce(trigger: AutomaticSnapshotTrigger): Promise<AutomaticSnapshotBackupStatus> {
    // 写す前の控えを作っている途中なら、終わってから作る（同時に 2 つの写しを作らない）。
    await this.retirementCopy?.catch(() => undefined);
    const attemptedAt = this.now();
    this.runtime.lastAttemptAt = attemptedAt.toISOString();
    this.runtime.lastError = "";
    this.runtime.skippedReason = "";

    if (trigger === "startup" && !this.config.enabled) {
      this.runtime.skippedReason = "自動バックアップは停止中です。";
      return this.status();
    }

    let temporaryPath = "";
    try {
      // 場所を決められない失敗も、投げずに lastError として返す（起動時のタイマーから呼ばれる）。
      const location = this.location();
      const directory = location.path;
      // 起動のたびに既定Theme「個人業務」が自動で作られるので、全件の数では空を判定できない。
      // DBを移した直後などに空の写しを作ると、世代の入れ替えで本物の写しが消えていく。
      if (this.database.userEntityCount() === 0) {
        this.runtime.skippedReason =
          "保存するデータがまだないため、バックアップを作成しませんでした。";
        return this.status();
      }

      fs.mkdirSync(directory, { recursive: true });
      this.removeStaleTemporaryFiles(directory);
      const fileName = `tasken-auto-${timestamp(attemptedAt)}-${crypto.randomUUID().slice(0, 8)}.sqlite`;
      const finalPath = path.join(directory, fileName);
      temporaryPath = path.join(directory, `.${fileName}.tmp`);
      await this.database.backupTo(temporaryPath, () => this.cancelRequested);
      if (this.cancelRequested) throw new BackupCancelledError("終了のため中止した");
      // backupの最後の1歩とこの行の間に他の処理は割り込まない（同じtickの続き）。
      const liveCount = this.database.entityCount();
      const { entityCount } = this.database.inspectBackup(temporaryPath);
      if (entityCount !== liveCount) {
        throw new Error("バックアップの確認でEntity件数が一致しませんでした。");
      }
      fs.renameSync(temporaryPath, finalPath);
      temporaryPath = "";
      this.recordOwnBackup(fileName);
      this.runtime.lastSuccessAt = attemptedAt.toISOString();
      this.runtime.latestFilePath = finalPath;
      this.log(
        "info",
        `自動バックアップを作成した (trigger=${trigger}, generations=${this.config.generations})`,
      );
      this.removeOldGenerations(directory, location.source);
      await this.backupAttachments(directory);
    } catch (error) {
      if (temporaryPath) this.removeTemporaryFile(temporaryPath);
      // 中止はbackupTo自身が投げる（進捗の途中で止める）ことも、終わった直後に気づくこともある。
      if (error instanceof BackupCancelledError || this.cancelRequested) {
        this.runtime.skippedReason = "終了のため、作成途中のバックアップを中止しました。";
      } else {
        this.runtime.lastError = safeError(error);
        this.log("error", `自動バックアップに失敗した (trigger=${trigger})`, error);
      }
    }
    this.refreshInventory();
    return this.status();
  }

  /**
   * 添付を保存先へ足す。失敗してもDBの写しは成功のまま残し、理由だけ伝える
   * （次の作成で、足りない分をもう一度写す）。
   */
  private async backupAttachments(directory: string): Promise<void> {
    if (!this.attachmentDirectory) return;
    try {
      await mirrorAttachments(
        this.attachmentDirectory,
        backupAttachmentRoot(directory, true),
        () => this.cancelRequested,
      );
    } catch (error) {
      this.runtime.lastError =
        "記録は控えましたが、画像と写真を控えられませんでした。保存先を確認して、もう一度試してください。";
      this.log("error", "添付の控えに失敗した", error);
    }
  }

  /**
   * 今のWorkspaceの写しを新しい順に数え、世代数を超えた古いものを消す。
   * 別のWorkspaceの写し（DBを作り直す前のものなど）と、開けない写しは数えず消さない。
   * 消せないファイル（同期ソフトが掴んでいるなど）は警告にとどめ、作成の成功は取り消さない。
   * ルートと選んだ場所では、この PC が作った世代（台帳にある物）だけを数えて消す。
   */
  private removeOldGenerations(directory: string, source: "explicit" | "root" | "app_data"): void {
    const workspaceId = this.database.workspaceId();
    const own = source === "app_data" ? null : this.readOwnBackups();
    let kept = 0;
    // 今の保存先の世代だけを数えて消す。前の既定の場所（previousDirectories）には触れない。
    for (const backup of this.listBackups(directory)) {
      if (own && !own.has(path.basename(backup.path))) continue;
      let backupWorkspaceId = "";
      try {
        backupWorkspaceId = this.database.inspectBackup(backup.path).workspaceId;
      } catch (error) {
        this.log("warn", "開けない自動バックアップは入れ替えの対象にしない", error);
        continue;
      }
      if (backupWorkspaceId !== workspaceId) continue;
      kept += 1;
      if (kept <= this.config.generations) continue;
      try {
        fs.unlinkSync(backup.path);
      } catch (error) {
        this.log("warn", "古い自動バックアップを消せなかった（次の作成で再び試す）", error);
      }
    }
  }

  private ownBackupLedgerPath(): string {
    return path.join(this.defaultDirectory, OWN_BACKUP_LEDGER);
  }

  /** 台帳を読む。無い・壊れているときは空（何も自分の物と見なさず、消さない側に倒す）。 */
  private readOwnBackups(): Set<string> {
    try {
      const value = JSON.parse(fs.readFileSync(this.ownBackupLedgerPath(), "utf8"));
      if (value?.schema !== OWN_BACKUP_LEDGER_SCHEMA || !Array.isArray(value.files))
        return new Set();
      return new Set(
        value.files.filter(
          (name: unknown): name is string =>
            typeof name === "string" && AUTOMATIC_BACKUP_PATTERN.test(name),
        ),
      );
    } catch {
      return new Set();
    }
  }

  /**
   * 作った控えの名前を台帳に足す。書けなくても控えの作成は成功のまま（その世代は入れ替えで
   * 消されず残るだけ）。名前は時刻で始まるので、新しい順に上限まで残す。
   */
  private recordOwnBackup(fileName: string): void {
    try {
      const files = [...this.readOwnBackups(), fileName]
        .sort((left, right) => right.localeCompare(left))
        .slice(0, OWN_BACKUP_LEDGER_LIMIT);
      fs.mkdirSync(this.defaultDirectory, { recursive: true });
      const target = this.ownBackupLedgerPath();
      const temporary = `${target}.tmp`;
      fs.writeFileSync(
        temporary,
        `${JSON.stringify({ schema: OWN_BACKUP_LEDGER_SCHEMA, files }, null, 2)}\n`,
        "utf8",
      );
      fs.renameSync(temporary, target);
    } catch (error) {
      this.log(
        "warn",
        "自分で作った控えの台帳を書けなかった（この世代は入れ替えで消さない）",
        error,
      );
    }
  }

  private removeTemporaryFile(temporaryPath: string): void {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      try {
        fs.rmSync(`${temporaryPath}${suffix}`, { force: true });
      } catch {
        // 作成途中のファイルを消せなくても、元の失敗理由を優先する。次回の実行でも片付ける。
      }
    }
  }

  private removeStaleTemporaryFiles(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && AUTOMATIC_BACKUP_TEMPORARY_PATTERN.test(entry.name)) {
        this.removeTemporaryFile(
          path.join(directory, entry.name.replace(/(-journal|-wal|-shm)$/, "")),
        );
      }
    }
  }

  /** config.directory は本人が選んだ場所だけを持つ。決まりの場所と同じなら ""。 */
  private normalizeConfig(config: AutomaticSnapshotBackupConfig): AutomaticSnapshotBackupConfig {
    const requestedDirectory = typeof config.directory === "string" ? config.directory.trim() : "";
    const resolved = requestedDirectory ? this.location(path.resolve(requestedDirectory)) : null;
    return {
      enabled: config.enabled !== false,
      directory: resolved?.source === "explicit" ? resolved.path : "",
      generations: boundedGenerations(config.generations),
    };
  }

  /** 今の保存先。ルートは設定で変わるので、使うたびに引き直す。 */
  private location(configuredDirectory: string = this.config?.directory || ""): {
    path: string;
    source: "explicit" | "root" | "app_data";
  } {
    let root = "";
    let deviceId = "";
    try {
      const current = this.taskenRoot?.();
      root = typeof current?.root === "string" ? current.root.trim() : "";
      deviceId = typeof current?.deviceId === "string" ? current.deviceId.trim() : "";
    } catch {
      // ルートを読めなければ、前の既定の場所に置く（控えを作ることを優先する）。
    }
    const absoluteRoot = root && path.isAbsolute(root) ? path.resolve(root) : "";
    const resolved = resolveBackupDirectory({
      root: absoluteRoot,
      deviceId,
      // ルートのフォルダが見えないとき（外れたドライブ、消えたフォルダ、つながらない NAS）は
      // 作り直さない。
      rootAvailable: Boolean(absoluteRoot) && isReachableDirectory(absoluteRoot),
      configuredDirectory,
      appDataDirectory: this.defaultDirectory,
    });
    return { path: path.resolve(resolved.path), source: resolved.source };
  }

  /**
   * SQLiteの写しを、ファイル名の時刻の新しい順に並べる（更新時刻は写しを開いて書き換えると
   * 変わるので使わない）。以前のZIP（tasken-auto-*.zip）は数えず、触れない。
   */
  private listBackups(directory: string): Array<{ path: string; createdAt: string }> {
    if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) => {
        const match = entry.isFile() ? AUTOMATIC_BACKUP_PATTERN.exec(entry.name) : null;
        return match
          ? [
              {
                path: path.join(directory, entry.name),
                createdAt: isoFromFileTimestamp(match[1]),
              },
            ]
          : [];
      })
      .sort(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) || right.path.localeCompare(left.path),
      );
  }

  private refreshInventory(): void {
    try {
      const backups = this.listBackups(this.location().path);
      this.runtime.backupCount = backups.length;
      this.runtime.latestFilePath = backups[0]?.path || "";
      if (!this.runtime.lastSuccessAt && backups[0]) {
        this.runtime.lastSuccessAt = backups[0].createdAt;
      }
    } catch (error) {
      this.runtime.backupCount = 0;
      this.runtime.latestFilePath = "";
      this.runtime.lastError ||= safeError(error);
      this.log("warn", "自動バックアップの一覧を確認できなかった", error);
    }
  }
}
