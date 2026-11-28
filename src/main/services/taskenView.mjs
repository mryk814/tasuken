/**
 * View（現在形の射影）の書き手（#802・#803 設計 3 節・#811 段 3）。
 *
 * main の側で、決定的な Markdown の射影を {root}/View/ に書く。射影の中身の
 * 決まりは shared/taskenView.mjs が持ち、ここは台帳・書き手の判定・書き込み・
 * 作るタイミングを担う。repository と読み取り口だけに依存するので、NAS の
 * node でも同じコードが使える。
 *
 * #849 から、射影の材料と内容モデルは shared の taskenViewSnapshot.mjs、Markdown の
 * 形は taskenViewMarkdown.mjs が作る。View の自動の射影は Markdown だけで、docx は
 * もう書かない（#815 の docx は人に渡す別の役割。前に書いた docx は、台帳に載って
 * いるので次の作り直しで消える）。
 *
 * index.md の generated_at は、何かが変わった回の時刻にする。変わりが無ければ前の
 * 回の時刻（台帳の generatedAt）を保ち、index も台帳も書き換えない。
 *
 * 書き手は Workspace に 1 台。Settings の「この端末で View を書く」を本人が
 * 入れた端末だけが書く。書く前に台帳 .tasken-view.json の writerDeviceId を
 * 見て、別の端末なら書かない（引き継ぐときだけ台帳の書き手を自分に変える）。
 * 書き換え・削除は台帳にあるファイルだけ。中身は読まず、台帳のハッシュと
 * stat（有無と大きさ）で比べる（クラウドにしかないファイルを全部読んで
 * ダウンロードさせないため）。
 *
 * 段 4（#812）以降は、本体の指定（同期される記録）が書き手の既定になる。
 * 本人が書き手の設定をまだ触っていない端末では、本体に指定されていて、
 * かつ自分のルートの性質が cloud のときだけ、既定で書き手になる。本人が
 * 設定を触ったら、その値が常に正（指定より本人の明示が優先）。
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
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
/** 日付の変わり目を見張る間隔。 */
const DATE_CHECK_MS = 60 * 1000;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * View の中の相対パスを、大文字小文字を区別しない比べ方のために畳む。Windows の
 * ファイル名の比べ方（大文字に寄せる）に合わせる。
 */
function foldViewPath(relative) {
  return relative.toUpperCase();
}

function toBuffers(markdownFiles) {
  const files = new Map();
  for (const [relative, content] of markdownFiles) {
    files.set(relative, Buffer.from(content, "utf8"));
  }
  return files;
}

/** 一時ファイルに書いてから rename する。途中で失敗しても壊れたファイルを残さない。 */
function writeFileAtomic(filePath, content) {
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

/**
 * 台帳を読む。無い・壊れているは例外にせず状態で返す。
 * @returns {{ state: "missing" } | { state: "invalid", error?: string } | { state: "present", ledger: object }}
 */
export function readTaskenViewLedger(viewDirectory) {
  const filePath = path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE);
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { state: "missing" };
    }
    return { state: "invalid", error: errorMessage(error) };
  }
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

/** View の中にあるファイルの相対パス（/ 区切り）すべて。中身は読まない。 */
function listViewFiles(viewDirectory) {
  const found = [];
  const walk = (directory, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(directory, entry.name), relative);
      else if (entry.isFile()) found.push(relative);
    }
  };
  walk(viewDirectory, "");
  return found.sort();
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
   * }} options
   */
  constructor({ repository, readDocumentHtml, env = process.env, now, log = () => {}, timers }) {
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
    this.lastRun = null;
    this.timer = null;
    this.dateTimer = null;
    this.lastRequestAtMs = 0;
    this.lastRunAtMs = 0;
    this.lastDate = "";
    this.running = false;
    this.queued = false;
    this.stopped = true;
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
    const read = readTaskenViewLedger(viewDirectory);
    if (read.state === "invalid") return { ...base, writerState: "invalid" };
    if (read.state === "missing") {
      return { ...base, writerState: this.writerEnabled() ? "none" : "disabled" };
    }
    const ledger = read.ledger;
    const writerDeviceId = text(ledger.writerDeviceId);
    const managed = new Set(Object.keys(ledger.files || {}));
    const conflicts = listViewFiles(viewDirectory).filter(
      (relative) =>
        relative !== TASKEN_VIEW_LEDGER_FILE &&
        !managed.has(relative) &&
        !relative.includes(".tmp"),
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

  /**
   * 射影を作り直す。作るタイミングの制御はせず、その場で判定して書く。
   * 途中で失敗したら台帳は更新しない（次回に作り直す）。
   * @returns {{ status: string, written: string[], deleted: string[], error?: string }}
   */
  generateNow(reason = "manual") {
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
    const read = readTaskenViewLedger(viewDirectory);
    if (read.state === "invalid") return result("ledger-invalid", { error: read.error || "" });
    const ledger = read.state === "present" ? read.ledger : null;
    const writerDeviceId = text(ledger?.writerDeviceId);
    if (writerDeviceId && writerDeviceId !== this.repository.deviceId) {
      return result("other-writer", { writerDeviceId });
    }
    const previousFiles = ledger?.files && typeof ledger.files === "object" ? ledger.files : {};
    // NTFS・OneDrive は名前の大文字小文字を区別しない。残す・消すの判定は畳んだ名前で
    // 比べる（区別して比べると、題名の大文字小文字だけを変えたとき、書いたばかりの
    // ファイルを古い名前として消してしまう）。
    const previousByFold = new Map(
      Object.keys(previousFiles).map((relative) => [foldViewPath(relative), relative]),
    );
    // 中身は読まず、台帳のハッシュ・大きさと stat で比べる。無い・違えば書き直す。
    const needsWrite = (relative, content) => {
      if (previousByFold.get(foldViewPath(relative)) !== relative) return true;
      const previous = previousFiles[relative];
      if (!previous || previous.sha256 !== sha256(content)) return true;
      try {
        const stat = fs.statSync(path.join(viewDirectory, relative));
        return !stat.isFile() || stat.size !== Number(previous.size);
      } catch {
        return true;
      }
    };
    let files;
    let generatedAt;
    try {
      const models = buildTaskenViewModel(this.snapshot(), { now: this.now() });
      const nowIso = taskenViewIsoOf(this.now().getTime());
      const previousMs = taskenViewInstantOf(text(ledger?.generatedAt));
      // まず前の回の generated_at で作り、何も変わらなければそのまま（書かない）。
      generatedAt = previousMs === null ? nowIso : taskenViewIsoOf(previousMs);
      files = toBuffers(renderTaskenViewMarkdown(models, { generatedAt }));
      const expectedFolds = new Set([...files.keys()].map(foldViewPath));
      const changed =
        [...files].some(([relative, content]) => needsWrite(relative, content)) ||
        Object.keys(previousFiles).some((relative) => !expectedFolds.has(foldViewPath(relative)));
      if (changed && generatedAt !== nowIso) {
        generatedAt = nowIso;
        files = toBuffers(renderTaskenViewMarkdown(models, { generatedAt }));
      }
    } catch (error) {
      return result("failed", { error: errorMessage(error) });
    }
    const written = [];
    const deleted = [];
    try {
      fs.mkdirSync(viewDirectory, { recursive: true });
      // index.md は最後に書く（読み手が index を見た時点で、リンク先がそろっているように）。
      const order = [...files.keys()].filter((relative) => relative !== TASKEN_VIEW_INDEX_FILE);
      if (files.has(TASKEN_VIEW_INDEX_FILE)) order.push(TASKEN_VIEW_INDEX_FILE);
      // ディスクの上の実際の名前（畳んだ名前 → 名前）。大文字小文字だけが違う物は、
      // 消して作り直さず、期待の名前へ付け替えてから書く。
      const onDisk = new Map(
        listViewFiles(viewDirectory).map((relative) => [foldViewPath(relative), relative]),
      );
      const expectedFolds = new Set([...files.keys()].map(foldViewPath));
      for (const relative of order) {
        const content = files.get(relative);
        if (!needsWrite(relative, content)) continue;
        const actual = onDisk.get(foldViewPath(relative));
        if (actual && actual !== relative) {
          fs.renameSync(path.join(viewDirectory, actual), path.join(viewDirectory, relative));
        }
        writeFileAtomic(path.join(viewDirectory, relative), content);
        written.push(relative);
      }
      for (const relative of Object.keys(previousFiles)) {
        if (expectedFolds.has(foldViewPath(relative))) continue;
        fs.rmSync(path.join(viewDirectory, relative), { force: true });
        deleted.push(relative);
      }
      // 台帳は、何かが変わったとき・書き手が替わったとき・まだ無いときだけ書く。
      if (written.length || deleted.length || writerDeviceId !== this.repository.deviceId) {
        const nextFiles = {};
        for (const relative of [...files.keys()].sort()) {
          const content = files.get(relative);
          nextFiles[relative] = { sha256: sha256(content), size: content.length };
        }
        const nextLedger = {
          schema: TASKEN_VIEW_LEDGER_SCHEMA,
          writerDeviceId: this.repository.deviceId,
          generatedAt,
          cursors: this.repository.syncCursors ? this.repository.syncCursors() : {},
          files: nextFiles,
        };
        writeFileAtomic(
          path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE),
          `${JSON.stringify(nextLedger, null, 2)}\n`,
        );
      }
    } catch (error) {
      return result("failed", { error: errorMessage(error) });
    }
    if (written.length || deleted.length) {
      this.log(
        "info",
        `View を作り直しました（${reason}）: 書き換え ${written.length} 件、削除 ${deleted.length} 件`,
      );
    }
    return result(written.length || deleted.length ? "written" : "unchanged", { written, deleted });
  }

  /** 別の端末が書き手のとき、本人が引き継ぐ。台帳の書き手を自分にして作り直す。 */
  takeOver() {
    const root = this.root();
    if (!root) return { status: "no-root", written: [], deleted: [] };
    const viewDirectory = this.viewDirectory();
    const read = readTaskenViewLedger(viewDirectory);
    try {
      fs.mkdirSync(viewDirectory, { recursive: true });
      const ledger =
        read.state === "present"
          ? { ...read.ledger, writerDeviceId: this.repository.deviceId }
          : {
              schema: TASKEN_VIEW_LEDGER_SCHEMA,
              writerDeviceId: this.repository.deviceId,
              generatedAt: "",
              cursors: {},
              files: {},
            };
      writeFileAtomic(
        path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE),
        `${JSON.stringify(ledger, null, 2)}\n`,
      );
    } catch (error) {
      return { status: "failed", written: [], deleted: [], error: errorMessage(error) };
    }
    return this.generateNow("takeover");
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
      this.runScheduled();
    }, delay);
  }

  runScheduled() {
    if (this.running) {
      this.queued = true;
      return;
    }
    this.running = true;
    try {
      this.generateNow("scheduled");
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
    this.runScheduled();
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
