/**
 * View（現在形の射影）の書き手（#802・#811・#850 [802U3]）。
 *
 * main の側で、決定的な Markdown の射影を {root}/View/ に書く。射影の中身の決まりは
 * shared の taskenViewSnapshot.mjs（材料と内容モデル）と taskenViewMarkdown.mjs（形）が
 * 持ち、ここは台帳・書き手の判定・差分の書き出し・作るタイミングを担う。repository と
 * 読み取り口だけに依存するので、NAS の node でも同じコードが使える。
 *
 * 差分の書き出し（#850）:
 * - 生成と比較はメモリの上で済ませ、変わったファイルだけをその場で上書きする。
 *   一時ファイル＋rename は使わない。OneDrive は一時ファイルを掴んでロックで落とし、
 *   作成と削除の往復が同期と再索引の負荷になるため（#802 の Gemini 相談の結果）。
 *   射影は作り直せる派生物なので、途中で落ちたときの原子性は要らない（次回に直る）。
 * - 比べるときは中身を読まない。台帳 .tasken-view.json のハッシュと、stat（有無・
 *   大きさ・更新時刻）で比べる（クラウドにしかないファイルをダウンロードさせない）。
 * - 順序は、個々のファイルの作成・更新 → 要らないファイルの削除（prune）→ 最後に
 *   index.md → 台帳。読み手が index を見た時点で、リンク先がそろっているように。
 * - prune は View の中で期待の一覧に無いものをすべて消す（OneDrive の競合の複製
 *   「name (1).md」「name-DESKTOP-xxx.md」、前の形の now.md・README.md・archive/・docx、
 *   本人が置いたファイルも）。View の外には触らない。View の中の本物のリンクは辿らず
 *   消さない（外を指しうるため）。
 * - 一時的なロック（EBUSY・EPERM・EACCES・EAGAIN）は 100ms → 300ms → 1000ms 待って
 *   4 回まで試す。
 * - 変わりが無ければ、index も台帳も含めて 1 つも書かない（generated_at は、前回
 *   何かが変わったときの時刻を保つ）。
 *
 * 台帳 .tasken-view.json は View の中に置き、期待の一覧に含める（prune しない）。
 * 書き手の端末の主張（writerDeviceId）を端末をまたいで見せる役があるため（#851 で
 * 見直す）。書くのは何かが変わったとき・書き手が替わったときだけ。
 *
 * 書き手は Workspace に 1 台。Settings の「この端末で View を書く」を本人が入れた端末
 * だけが書く。書く前に台帳の writerDeviceId を見て、別の端末なら書かない（引き継ぐ
 * ときだけ台帳の書き手を自分に変える）。段 4（#812）以降は、本体の指定（同期される
 * 記録）が書き手の既定になる。
 *
 * 書き出しは同期の出来事を作らない（DB に何も書かない。台帳も View の中だけ）。
 */

import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import path from "node:path";

import {
  TASKEN_VIEW_LEDGER_FILE,
  TASKEN_VIEW_LEDGER_SCHEMA,
  taskenViewInstantOf,
  taskenViewIsoOf,
} from "../../shared/taskenView.mjs";
import { renderTaskenViewMarkdown } from "../../shared/taskenViewMarkdown.mjs";
import {
  TASKEN_VIEW_INDEX_FILE,
  buildTaskenViewModel,
  collectTaskenViewSnapshot,
} from "../../shared/taskenViewSnapshot.mjs";
import {
  detectTaskenRootKind,
  effectiveTaskenRootKind,
  normalizeTaskenRootKindPreference,
} from "../../shared/taskenRoot.mjs";
import { viewSegments } from "../../shared/taskenRootLayout.mjs";
import {
  findWorkspaceDesignation,
  workspaceDesignationDeviceId,
} from "../../shared/workspaceDesignation.mjs";

/** 保存・受信のあと静かになるまで待つ時間（設計 3.4）。 */
export const TASKEN_VIEW_QUIET_MS = 30 * 1000;
/** 作り直しの最短間隔（設計 3.4「2 分に 1 回まで」）。 */
export const TASKEN_VIEW_MIN_INTERVAL_MS = 2 * 60 * 1000;
/** 一時的なロックで落ちたときの待ち（#850）。最初の 1 回と合わせて 4 回まで試す。 */
export const TASKEN_VIEW_RETRY_DELAYS_MS = Object.freeze([100, 300, 1000]);
/** 日付の変わり目を見張る間隔。 */
const DATE_CHECK_MS = 60 * 1000;
/** OneDrive などがファイルを掴んでいる間に返る、待てば通りうる失敗。 */
const TRANSIENT_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error) {
  return error && typeof error === "object" && "code" in error ? String(error.code) : "";
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function toBuffers(markdownFiles) {
  const files = new Map();
  for (const [relative, content] of markdownFiles) {
    files.set(relative, Buffer.from(content, "utf8"));
  }
  return files;
}

/** 台帳の中身を読む。形が違えば invalid。 */
function parseLedger(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema !== TASKEN_VIEW_LEDGER_SCHEMA ||
      !parsed.files ||
      typeof parsed.files !== "object"
    ) {
      return { state: "invalid" };
    }
    return { state: "present", ledger: parsed };
  } catch (error) {
    return { state: "invalid", error: errorMessage(error) };
  }
}

/**
 * 台帳を読む。無い・壊れているは例外にせず状態で返す。
 * @returns {{ state: "missing" } | { state: "invalid", error?: string } | { state: "present", ledger: object }}
 */
export function readTaskenViewLedger(viewDirectory, fileSystem = nodeFs) {
  let raw;
  try {
    raw = fileSystem.readFileSync(path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE), "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { state: "missing" };
    return { state: "invalid", error: errorMessage(error) };
  }
  return parseLedger(raw);
}

/**
 * View の中のファイルとフォルダを、中身を読まずに列べる。
 * - OneDrive のクラウドにしか無いファイル・フォルダは reparse point なので、Node の
 *   dirent では symlink に見えることがある。readlink できない物はクラウドの置き場と
 *   みなし、stat で種類を見る（stat は中身を読まないのでダウンロードさせない）。
 * - 本物のリンク（readlink できる物。junction を含む）は View の外を指しうるので、
 *   辿らず、消さない。
 * @returns {{ files: string[], directories: string[], links: string[] }}
 */
export function scanTaskenView(viewDirectory, fileSystem = nodeFs) {
  const files = [];
  const directories = [];
  const links = [];
  const walk = (directory, prefix) => {
    let entries;
    try {
      entries = fileSystem.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      let kind = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "";
      if (!kind && entry.isSymbolicLink()) {
        let realLink;
        try {
          fileSystem.readlinkSync(absolute);
          realLink = true;
        } catch {
          realLink = false;
        }
        if (realLink) {
          links.push(relative);
          continue;
        }
        try {
          const stat = fileSystem.statSync(absolute);
          kind = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "";
        } catch {
          kind = "";
        }
      }
      if (kind === "dir") {
        directories.push(relative);
        walk(absolute, relative);
      } else if (kind === "file") {
        files.push(relative);
      }
    }
  };
  walk(viewDirectory, "");
  return { files: files.sort(), directories: directories.sort(), links: links.sort() };
}

export class TaskenViewService {
  /**
   * @param {{
   *   repository: {
   *     workspaceId: string,
   *     deviceId: string,
   *     getPreference(key: string): unknown,
   *     taskenViewWriterTouched?: () => boolean,
   *     list(type: string, includeDeleted?: boolean): Array<Record<string, unknown>>,
   *     syncCursors(): Record<string, number>,
   *   },
   *   readDocumentHtml?: (document: Record<string, unknown>) => string | null,
   *   env?: Record<string, string | undefined>,
   *   now?: () => Date,
   *   log?: (level: "info" | "warn" | "error", message: string) => void,
   *   timers?: { setTimeout: Function, clearTimeout: Function, setInterval: Function, clearInterval: Function },
   *   fileSystem?: typeof nodeFs,
   *   sleep?: (ms: number) => Promise<void>,
   *   retryDelaysMs?: readonly number[],
   * }} options
   */
  constructor({
    repository,
    readDocumentHtml,
    env = process.env,
    now,
    log = () => {},
    timers,
    fileSystem = nodeFs,
    sleep,
    retryDelaysMs = TASKEN_VIEW_RETRY_DELAYS_MS,
  }) {
    this.repository = repository;
    this.readDocumentHtml = readDocumentHtml || (() => null);
    this.env = env;
    this.now = now || (() => new Date());
    this.log = log;
    this.timers = timers || {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (handle) => clearInterval(handle),
    };
    this.fs = fileSystem;
    this.sleep = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retryDelaysMs = retryDelaysMs;
    this.lastRun = null;
    this.timer = null;
    this.dateTimer = null;
    this.lastRequestAtMs = 0;
    this.lastRunAtMs = 0;
    this.lastDate = "";
    this.running = false;
    this.queued = false;
    this.stopped = true;
    // 書き出しは 1 本ずつ（予定の作り直しと Settings の「作り直す」が重ならないように）。
    this.tail = Promise.resolve();
  }

  root() {
    return text(this.repository.getPreference("artifactDirectory"));
  }

  viewDirectory() {
    const root = this.root();
    return root ? path.join(root, ...viewSegments()) : "";
  }

  rootKind() {
    const preference = normalizeTaskenRootKindPreference(
      this.repository.getPreference("taskenRootKind"),
    );
    return effectiveTaskenRootKind(preference, detectTaskenRootKind(this.root(), this.env));
  }

  /** 本体の指定（同期される記録）。指定が無ければ null。 */
  designation() {
    try {
      return findWorkspaceDesignation(this.repository.list("workspace_designation"));
    } catch {
      return null;
    }
  }

  /** 本体に指定されている端末。指定が無ければ空文字。 */
  designatedDeviceId() {
    return workspaceDesignationDeviceId(this.designation());
  }

  /**
   * 本体の指定による既定で書き手になるか（段 4）。本体に指定されていて、
   * 自分のルートの性質が cloud のときだけ。cloud でなければ既定にはならない。
   */
  writerByDesignation() {
    const designated = this.designatedDeviceId();
    return (
      Boolean(designated) && designated === this.repository.deviceId && this.rootKind() === "cloud"
    );
  }

  writerEnabled() {
    // 本人が書き手の設定を触っていたら、その値が正。本体の指定は既定にだけ効く。
    const touched =
      typeof this.repository.taskenViewWriterTouched === "function"
        ? this.repository.taskenViewWriterTouched()
        : true;
    if (touched) return this.repository.getPreference("taskenViewWriter") === true;
    return this.writerByDesignation();
  }

  /**
   * Settings に出す状態。台帳の書き手と、この端末の関係を言う。
   * writerState: no-root / disabled（この端末で書く設定が無い）/ self / other /
   * none（まだ書き手がいない）/ invalid（台帳が読めない）
   * conflicts は、View の中にあって射影の物でないファイル（競合の複製・本人が置いた物・
   * 前の形の残り）。書き手が次に作り直すときに消す（#850）。
   */
  status() {
    const root = this.root();
    const designatedDeviceId = this.designatedDeviceId();
    const base = {
      root,
      kind: this.rootKind(),
      writerEnabled: this.writerEnabled(),
      deviceId: this.repository.deviceId,
      designatedDeviceId,
      isDesignatedDevice:
        Boolean(designatedDeviceId) && designatedDeviceId === this.repository.deviceId,
      writerDeviceId: "",
      writerState: "no-root",
      lastGeneratedAt: "",
      fileCount: 0,
      conflicts: [],
      lastRun: this.lastRun,
    };
    if (!root) return base;
    const viewDirectory = this.viewDirectory();
    const read = readTaskenViewLedger(viewDirectory, this.fs);
    if (read.state === "invalid") return { ...base, writerState: "invalid" };
    if (read.state === "missing") {
      return { ...base, writerState: this.writerEnabled() ? "none" : "disabled" };
    }
    const ledger = read.ledger;
    const writerDeviceId = text(ledger.writerDeviceId);
    const managed = new Set(Object.keys(ledger.files || {}));
    const conflicts = scanTaskenView(viewDirectory, this.fs).files.filter(
      (relative) => relative !== TASKEN_VIEW_LEDGER_FILE && !managed.has(relative),
    );
    return {
      ...base,
      writerDeviceId,
      writerState: !writerDeviceId
        ? this.writerEnabled()
          ? "none"
          : "disabled"
        : writerDeviceId === this.repository.deviceId
          ? "self"
          : "other",
      lastGeneratedAt: text(ledger.generatedAt),
      fileCount: managed.size,
      conflicts,
    };
  }

  snapshot() {
    return collectTaskenViewSnapshot(this.repository, { readDocumentHtml: this.readDocumentHtml });
  }

  /** 一時的なロックなら 100ms → 300ms → 1000ms 待って試し直す。ほかの失敗はそのまま投げる。 */
  async withRetry(operation) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return operation();
      } catch (error) {
        if (!TRANSIENT_CODES.has(errorCode(error)) || attempt >= this.retryDelaysMs.length) {
          throw error;
        }
        await this.sleep(this.retryDelaysMs[attempt]);
      }
    }
  }

  /** 書き出しを 1 本ずつに並べる。 */
  enqueue(job) {
    const run = this.tail.then(job);
    this.tail = run.catch(() => {});
    return run;
  }

  /**
   * 射影を作り直す。作るタイミングの制御はせず、その場で判定して書く。
   * 途中で失敗したら台帳は更新しない（次回に、台帳と違うファイルを書き直す）。
   * @returns {Promise<{ status: string, written: string[], deleted: string[], error?: string }>}
   */
  generateNow(reason = "manual") {
    return this.enqueue(() => this.generateOnce(reason));
  }

  async readLedger(viewDirectory) {
    try {
      const raw = await this.withRetry(() =>
        this.fs.readFileSync(path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE), "utf8"),
      );
      return parseLedger(raw);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { state: "missing" };
      return { state: "invalid", error: errorMessage(error) };
    }
  }

  async writeLedger(viewDirectory, ledger) {
    const content = `${JSON.stringify(ledger, null, 2)}\n`;
    await this.withRetry(() => this.fs.mkdirSync(viewDirectory, { recursive: true }));
    await this.withRetry(() =>
      this.fs.writeFileSync(path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE), content, "utf8"),
    );
  }

  async generateOnce(reason) {
    const result = (status, extra = {}) => {
      const outcome = { status, written: [], deleted: [], ...extra };
      this.lastRun = {
        at: this.now().toISOString(),
        reason,
        status,
        written: outcome.written.length,
        deleted: outcome.deleted.length,
        ...(outcome.error ? { error: outcome.error } : {}),
      };
      return outcome;
    };
    const root = this.root();
    if (!root) return result("no-root");
    if (!this.writerEnabled()) return result("not-enabled");
    const viewDirectory = this.viewDirectory();
    const read = await this.readLedger(viewDirectory);
    if (read.state === "invalid") return result("ledger-invalid", { error: read.error || "" });
    const ledger = read.state === "present" ? read.ledger : null;
    const writerDeviceId = text(ledger?.writerDeviceId);
    if (writerDeviceId && writerDeviceId !== this.repository.deviceId) {
      return result("other-writer", { writerDeviceId });
    }
    const previousFiles = ledger?.files && typeof ledger.files === "object" ? ledger.files : {};

    let plan;
    try {
      plan = this.plan(viewDirectory, ledger, previousFiles);
    } catch (error) {
      return result("failed", { error: errorMessage(error) });
    }
    const { files, toWrite, toPrune, emptyDirectories, generatedAt } = plan;

    const written = [];
    const deleted = [];
    const stamps = new Map();
    const writeOne = async (relative) => {
      const target = path.join(viewDirectory, relative);
      const content = files.get(relative);
      await this.withRetry(() => this.fs.mkdirSync(path.dirname(target), { recursive: true }));
      // その場で上書きする（一時ファイル＋rename は OneDrive が掴んで落ちるので使わない）。
      await this.withRetry(() => this.fs.writeFileSync(target, content));
      const stat = this.fs.statSync(target);
      stamps.set(relative, {
        sha256: sha256(content),
        size: content.length,
        mtimeMs: stat.mtimeMs,
      });
      written.push(relative);
    };
    try {
      // 1. 個々のファイル（docs/ などのリンク先を先に、Theme を後に）。index は最後。
      for (const relative of toWrite) {
        if (relative !== TASKEN_VIEW_INDEX_FILE) await writeOne(relative);
      }
      // 2. 要らないファイルを消す。中身が空になったフォルダも消す（深い方から）。
      for (const relative of toPrune) {
        try {
          await this.withRetry(() => this.fs.unlinkSync(path.join(viewDirectory, relative)));
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error;
        }
        deleted.push(relative);
      }
      for (const relative of emptyDirectories) {
        try {
          await this.withRetry(() => this.fs.rmdirSync(path.join(viewDirectory, relative)));
        } catch (error) {
          // 中身が残っている（本物のリンクなど）・もう無いフォルダはそのまま。
          if (!["ENOTEMPTY", "ENOENT", "EEXIST"].includes(errorCode(error))) throw error;
        }
      }
      // 3. 最後に index.md。読み手が見た時点で、リンク先がそろっている。
      if (toWrite.includes(TASKEN_VIEW_INDEX_FILE)) await writeOne(TASKEN_VIEW_INDEX_FILE);
      // 4. 台帳。何かが変わったとき・書き手が替わったとき・まだ無いときだけ書く。
      if (written.length || deleted.length || writerDeviceId !== this.repository.deviceId) {
        const nextFiles = {};
        for (const relative of [...files.keys()].sort()) {
          nextFiles[relative] = stamps.get(relative) || previousFiles[relative];
        }
        await this.writeLedger(viewDirectory, {
          schema: TASKEN_VIEW_LEDGER_SCHEMA,
          writerDeviceId: this.repository.deviceId,
          generatedAt,
          cursors: this.repository.syncCursors ? this.repository.syncCursors() : {},
          files: nextFiles,
        });
      }
    } catch (error) {
      return result("failed", { error: errorMessage(error), written, deleted });
    }
    if (written.length || deleted.length) {
      this.log(
        "info",
        `View を作り直しました（${reason}）: 書き換え ${written.length} 件、削除 ${deleted.length} 件`,
      );
    }
    return result(written.length || deleted.length ? "written" : "unchanged", { written, deleted });
  }

  /**
   * メモリの上で作って比べ、書くもの・消すものを決める。ファイルの中身は読まない。
   * generated_at は、前の回の時刻で作って何も変わらなければそのまま、変われば今の時刻。
   */
  plan(viewDirectory, ledger, previousFiles) {
    const models = buildTaskenViewModel(this.snapshot(), { now: this.now() });
    const nowIso = taskenViewIsoOf(this.now().getTime());
    const previousMs = taskenViewInstantOf(text(ledger?.generatedAt));
    let generatedAt = previousMs === null ? nowIso : taskenViewIsoOf(previousMs);
    let files = toBuffers(renderTaskenViewMarkdown(models, { generatedAt }));

    const scan = scanTaskenView(viewDirectory, this.fs);
    const present = new Set(scan.files);
    // 台帳のハッシュと、stat（有無・大きさ・更新時刻）で比べる。更新時刻を持たない古い
    // 台帳では大きさだけで見る。
    const needsWrite = (relative, content) => {
      const previous = previousFiles[relative];
      if (!previous || previous.sha256 !== sha256(content) || !present.has(relative)) return true;
      try {
        const stat = this.fs.statSync(path.join(viewDirectory, relative));
        if (!stat.isFile() || stat.size !== Number(previous.size)) return true;
        return typeof previous.mtimeMs === "number" && stat.mtimeMs !== previous.mtimeMs;
      } catch {
        return true;
      }
    };
    const toPrune = scan.files.filter(
      (relative) => relative !== TASKEN_VIEW_LEDGER_FILE && !files.has(relative),
    );
    let toWrite = [...files.keys()].filter((relative) => needsWrite(relative, files.get(relative)));
    if ((toWrite.length || toPrune.length) && generatedAt !== nowIso) {
      generatedAt = nowIso;
      files = toBuffers(renderTaskenViewMarkdown(models, { generatedAt }));
      toWrite = [...files.keys()].filter((relative) => needsWrite(relative, files.get(relative)));
    }
    // Theme のファイルは docs/ を指すので後に書く。並びは決まった順。
    const rank = (relative) =>
      relative === TASKEN_VIEW_INDEX_FILE ? 2 : relative.startsWith("themes/") ? 1 : 0;
    toWrite.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
    // 中身が空になるフォルダ（期待のファイルを持たず、残るファイルも無い物）。深い方から。
    const keep = [...files.keys(), TASKEN_VIEW_LEDGER_FILE, ...scan.links];
    const emptyDirectories = scan.directories
      .filter((directory) => !keep.some((relative) => relative.startsWith(`${directory}/`)))
      .sort((a, b) => b.split("/").length - a.split("/").length || (a < b ? 1 : -1));
    return { files, toWrite, toPrune, emptyDirectories, generatedAt };
  }

  /** 別の端末が書き手のとき、本人が引き継ぐ。台帳の書き手を自分にして作り直す。 */
  takeOver() {
    return this.enqueue(async () => {
      const root = this.root();
      if (!root) return { status: "no-root", written: [], deleted: [] };
      const viewDirectory = this.viewDirectory();
      const read = await this.readLedger(viewDirectory);
      try {
        await this.writeLedger(
          viewDirectory,
          read.state === "present"
            ? { ...read.ledger, writerDeviceId: this.repository.deviceId }
            : {
                schema: TASKEN_VIEW_LEDGER_SCHEMA,
                writerDeviceId: this.repository.deviceId,
                generatedAt: "",
                cursors: {},
                files: {},
              },
        );
      } catch (error) {
        return { status: "failed", written: [], deleted: [], error: errorMessage(error) };
      }
      return this.generateOnce("takeover");
    });
  }

  /** Settings の「作り直す」。タイミング制御を通さず、その場で作る。 */
  rebuild() {
    return this.generateNow("manual");
  }

  /**
   * 保存・受信のあとの作り直し依頼。30 秒静かになってから、ただし
   * 前回から 2 分は空ける（設計 3.4）。
   */
  requestGenerate() {
    if (this.stopped) return;
    this.lastRequestAtMs = this.now().getTime();
    if (this.running) {
      this.queued = true;
      return;
    }
    this.armTimer();
  }

  armTimer() {
    if (this.timer !== null) return;
    const nowMs = this.now().getTime();
    const fireAt = Math.max(
      this.lastRequestAtMs + TASKEN_VIEW_QUIET_MS,
      this.lastRunAtMs + TASKEN_VIEW_MIN_INTERVAL_MS,
    );
    const delay = Math.max(0, fireAt - nowMs);
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      const currentMs = this.now().getTime();
      if (
        currentMs < this.lastRequestAtMs + TASKEN_VIEW_QUIET_MS ||
        currentMs < this.lastRunAtMs + TASKEN_VIEW_MIN_INTERVAL_MS
      ) {
        this.armTimer();
        return;
      }
      void this.runScheduled();
    }, delay);
  }

  async runScheduled() {
    if (this.running) {
      this.queued = true;
      return;
    }
    this.running = true;
    try {
      await this.generateNow("scheduled");
    } catch (error) {
      this.log("warn", `View の生成に失敗しました: ${errorMessage(error)}`);
    } finally {
      this.running = false;
      this.lastRunAtMs = this.now().getTime();
    }
    if (this.queued) {
      this.queued = false;
      this.requestGenerate();
    }
  }

  /** 起動時に呼ぶ。起動の生成と、日付の変わり目の見張りを始める。 */
  start() {
    this.stopped = false;
    this.lastDate = this.todayString();
    void this.runScheduled();
    if (this.dateTimer === null) {
      this.dateTimer = this.timers.setInterval(() => {
        const today = this.todayString();
        if (today !== this.lastDate) {
          this.lastDate = today;
          this.requestGenerate();
        }
      }, DATE_CHECK_MS);
      this.dateTimer?.unref?.();
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.dateTimer !== null) {
      this.timers.clearInterval(this.dateTimer);
      this.dateTimer = null;
    }
  }

  todayString() {
    // 日付の区切りは射影と同じ +09:00 で見る。
    const shifted = new Date(this.now().getTime() + 9 * 60 * 60 * 1000);
    const pad = (value) => String(value).padStart(2, "0");
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
  }
}
