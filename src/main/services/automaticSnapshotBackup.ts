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
 * 見えないときはアプリのデータ内の Backups（前の既定）。前の既定に残った世代は動かさず、消さず、
 * 入れ替えにも数えない（戻す一覧には previousDirectories として載る）。
 */
const AUTOMATIC_BACKUP_PATTERN = /^tasken-auto-(\d{8}T\d{9}Z)-[0-9a-f]{8}\.sqlite$/;
/** 終了や失敗で残った作成途中のファイル。自分が作る名前だけを片付ける。 */
const AUTOMATIC_BACKUP_TEMPORARY_PATTERN =
  /^\.tasken-auto-\d{8}T\d{9}Z-[0-9a-f]{8}\.sqlite\.tmp(?:-journal|-wal|-shm)?$/;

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
const RETIREMENT_BACKUP_TEMPORARY_PATTERN =
  /^\.tasken-retirement-\d{8}T\d{9}Z-[0-9a-f]{8}\.sqlite\.tmp(?:-journal|-wal|-shm)?$/;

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
   * 最新の控えから戻せるよう、戻す一覧で読む。ここは消さず、世代の入れ替えにも数えない。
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
    if (this.retirementCopy) return this.retirementCopy;
    this.retirementCopy = this.createRetirementCopyOnce().finally(() => {
      this.retirementCopy = null;
    });
    return this.retirementCopy;
  }

  private async createRetirementCopyOnce(): Promise<string | null> {
    await this.running?.catch(() => undefined);
    if (this.closed || this.database.userEntityCount() === 0) return null;
    const directory = this.location().path;
    let temporaryPath = "";
    try {
      fs.mkdirSync(directory, { recursive: true });
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isFile() && RETIREMENT_BACKUP_TEMPORARY_PATTERN.test(entry.name))
          this.removeTemporaryFile(
            path.join(directory, entry.name.replace(/(-journal|-wal|-shm)$/, "")),
          );
      }
      const fileName = `${RETIREMENT_BACKUP_PREFIX}${timestamp(this.now())}-${crypto.randomUUID().slice(0, 8)}.sqlite`;
      const finalPath = path.join(directory, fileName);
      temporaryPath = path.join(directory, `.${fileName}.tmp`);
      await this.database.backupTo(temporaryPath, () => this.closed);
      if (this.closed) throw new BackupCancelledError("終了のため中止した");
      const liveCount = this.database.entityCount();
      if (this.database.inspectBackup(temporaryPath).entityCount !== liveCount)
        throw new Error("控えの確認でEntity件数が一致しませんでした。");
      fs.renameSync(temporaryPath, finalPath);
      this.log("info", "切った機能の記録を写す前の控えを作成した");
      return finalPath;
    } catch (error) {
      if (temporaryPath) this.removeTemporaryFile(temporaryPath);
      if (!(error instanceof BackupCancelledError))
        this.log("error", "切った機能の記録を写す前の控えに失敗した", error);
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

    const directory = this.location().path;
    let temporaryPath = "";
    try {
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
      this.runtime.lastSuccessAt = attemptedAt.toISOString();
      this.runtime.latestFilePath = finalPath;
      this.log(
        "info",
        `自動バックアップを作成した (trigger=${trigger}, generations=${this.config.generations})`,
      );
      this.removeOldGenerations(directory);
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
   */
  private removeOldGenerations(directory: string): void {
    const workspaceId = this.database.workspaceId();
    let kept = 0;
    // 今の保存先の世代だけを数えて消す。前の既定の場所（previousDirectories）には触れない。
    for (const backup of this.listBackups(directory)) {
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
      // ルートのフォルダが見えないとき（外れたドライブ、消えたフォルダ）は作り直さない。
      rootAvailable:
        Boolean(absoluteRoot) &&
        fs.statSync(absoluteRoot, { throwIfNoEntry: false })?.isDirectory() === true,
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
