/**
 * View（現在形の射影）の書き手（#802・#811・#850 [802U3]）。
 *
 * main の側で、決定的な Markdown の射影を {root}/View/ に書く。射影の中身の決まりは
 * shared の taskenViewSnapshot.mjs（材料と内容モデル）と taskenViewMarkdown.mjs（形）が
 * 持ち、片付けの決まりは taskenViewCleanup.mjs が持つ。ここは台帳・書き手の判定・差分の
 * 書き出し・作るタイミングを担う。repository と読み取り口だけに依存するので、NAS の
 * node でも同じコードが使える。
 *
 * 差分の書き出し（#850）:
 * - 生成と比較はメモリの上で済ませ、変わったファイルだけをその場で上書きする。
 *   射影のファイルには一時ファイル＋rename を使わない。OneDrive は一時ファイルを掴んで
 *   ロックで落とし、作成と削除の往復が同期と再索引の負荷になるため（#802 の Gemini
 *   相談の結果）。射影は作り直せる派生物なので、途中で落ちたときの原子性は要らない。
 * - 比べるときは中身を読まない。台帳 .tasken-view.json のハッシュと、stat（有無・
 *   大きさ・更新時刻）で比べる（クラウドにしかないファイルをダウンロードさせない）。
 *   ただし大きさが同じで更新時刻だけが違うときは、読んでハッシュを比べる。OneDrive や
 *   exFAT は中身を変えずに更新時刻を動かすことがあり、書き直しが止まらなくなるため。
 *   同じなら台帳の時刻だけ直し、違えば（途中で切れたファイルなど）書き直す。
 * - 名前は大文字小文字を区別せずに比べ、大文字小文字だけが違えば付け替える。
 * - 順序は、名前の付け替え → 個々のファイルの作成・更新 → 片付け → 最後に index.md →
 *   台帳。読み手が index を見た時点で、リンク先がそろっているように。
 * - 片付けは taskenViewCleanup.mjs の決まりで、書き手が作った物と競合の複製だけを消し、
 *   ほかの見知らぬファイルは {root}/Inbox/View から退避/{日付}/ へ移す。View がリンク
 *   （symlink・junction）なら片付けをしない。消す・移すに失敗しても（Word で開いている
 *   など）作り直しは止めず、index と台帳まで書く（消し損ねた物は台帳の leftovers に
 *   残し、次の回に消す）。
 * - 一時的なロック（EBUSY・EPERM・EACCES・EAGAIN）は 100ms → 300ms → 1000ms 待って
 *   4 回まで試す。
 * - 変わりが無ければ、index も台帳も含めて 1 つも書かない（generated_at は、前回
 *   何かが変わったときの時刻を保つ）。
 *
 * 台帳 .tasken-view.json は View の中に置き、期待の一覧に含める（片付けない）。
 * 書き手の端末の主張（writerDeviceId）を端末をまたいで見せる役がある。台帳だけは
 * 一時ファイル＋rename で書く。小さく、壊れると書き手が止まるので、churn より形が
 * 保たれることを取る。読めない台帳は、本人が Settings の「引き継ぐ」「作り直す」で
 * 書き直せる。
 *
 * 書き手（#851 [802U4]）:
 * - Workspace に 1 台。Settings の「この端末で View を書く」を本人が入れた端末だけが
 *   自動で書く。段 4（#812）以降は、本体の指定（同期される記録）が書き手の既定になる
 *   （将来 NAS replica に任せるときも、本体の指定で同じように決める）。書く前に台帳の
 *   writerDeviceId を見て、別の端末なら書かない（引き継ぐときだけ台帳の書き手を自分に
 *   変える）。書き手でない端末は、予定の作り直しを組まない。
 * - 作るタイミングは、保存（ローカルの編集の確定）と同期の受信のあと。30 秒静かに
 *   なってから、前回から 2 分は空ける。編集が続いても、最初の依頼から 5 分で 1 回は作る。
 * - 差分は 2 段で見る。予定の作り直しでは、先に到達点（端末ごとの連番）・最新の更新
 *   時刻・日付・View の場所の組を、前回に全部を比べ終えたときの組と比べ、同じなら
 *   何も読まずに終える（粗い判定）。違えば #850 のファイル単位の比較をする。起動時と
 *   本人の操作では、粗い判定を使わない（版の更新や、外から触られたファイルを直すため）。
 * - フェイルセーフ: 何かを書く前に index.md の front matter（publisher_device・
 *   source_watermark）を読む。別の端末が、この端末の知らない連番まで進んだ内容で
 *   書いていたら（どこか 1 台でも、相手の連番 > こちらの連番）、書かずに止める
 *   （foreign-newer）。互いに相手の知らない連番を持つ（並行）ときも止める。こちらが
 *   書くと、相手だけが知る変更が View から消えるため。自分が書いた index・相手の到達点が
 *   こちら以下・印の無い index（Tasken の書き手は必ず印を書くので、本人が書き換えた物）・
 *   index が無いときは書く。index を読めない（ロック・まだ下ろせないクラウドのファイル）
 *   ときは、相手の到達点が分からないので書かずに止め（index-unreadable）、次の依頼で
 *   試し直す。止めた理由は Settings に出し、同期が追いついて到達点が変われば自動で試し
 *   直す。本人が「上書きする」か「引き継ぐ」を選んだときだけ、この判定を飛ばす。
 * - 書き手でない端末の「今すぐ書き出す」（書き手の端末が使えないときの補い）は、
 *   書き手の設定も台帳の書き手（writerDeviceId）も変えずに 1 回だけ書く。台帳の
 *   ファイルの一覧は更新する（書き手の次の回が、補いが作ったファイルを本人の物と
 *   取り違えて退避しないように）。フェイルセーフはそのまま効く。index.md の
 *   publisher_device は、実際に書いた端末になる。
 *
 * 書き出しは同期の出来事を作らない（DB に何も書かない。台帳も View の中だけ）。
 */

import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import path from "node:path";

import {
  TASKEN_VIEW_LEDGER_FILE,
  TASKEN_VIEW_LEDGER_SCHEMA,
  buildTaskenViewDocxFiles,
  taskenViewDateOf,
  taskenViewDocxTwinOf,
  taskenViewInstantOf,
  taskenViewIsoOf,
} from "../../shared/taskenView.mjs";
import { renderTaskenViewMarkdown } from "../../shared/taskenViewMarkdown.mjs";
import {
  TASKEN_VIEW_INDEX_FILE,
  buildTaskenViewModel,
  collectTaskenViewSnapshot,
  formatTaskenViewWatermark,
  parseTaskenViewWatermark,
} from "../../shared/taskenViewSnapshot.mjs";
import {
  detectTaskenRootKind,
  effectiveTaskenRootKind,
  normalizeTaskenRootKindPreference,
} from "../../shared/taskenRoot.mjs";
import { viewSegments } from "../../shared/taskenRootLayout.mjs";
import {
  TASKEN_VIEW_EVACUATION_SEGMENTS,
  classifyTaskenViewFiles,
  evacuationTarget,
  foldViewPath,
  oldLayoutMatcher,
  scanTaskenView,
  taskenViewIsLink,
} from "./taskenViewCleanup.mjs";

export { scanTaskenView } from "./taskenViewCleanup.mjs";

/** 保存・受信のあと静かになるまで待つ時間（設計 3.4）。 */
export const TASKEN_VIEW_QUIET_MS = 30 * 1000;
/** 作り直しの最短間隔（設計 3.4「2 分に 1 回まで」）。 */
export const TASKEN_VIEW_MIN_INTERVAL_MS = 2 * 60 * 1000;
/**
 * 編集が続いて静かにならなくても、最初の依頼からこの時間で 1 回は作る（#851）。
 * 長い Note を打ち続けると自動保存が 30 秒より短い間隔で続き、View がいつまでも古いままになるため。
 */
export const TASKEN_VIEW_MAX_WAIT_MS = 5 * 60 * 1000;
/** 一時的なロックで落ちたときの待ち（#850）。最初の 1 回と合わせて 4 回まで試す。 */
export const TASKEN_VIEW_RETRY_DELAYS_MS = Object.freeze([100, 300, 1000]);
/** 台帳に残す、最近退避したファイルの数（Settings に出す）。 */
const RECENTLY_MOVED_LIMIT = 100;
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

/**
 * 書く物のバイト列。Markdown のすべてに同じ名前の docx を添える（M365 Copilot の
 * セマンティックインデックスは docx を引き、.md は引かれにくいため。2026-11-29 本人）。
 */
function toBuffers(markdownFiles) {
  const files = new Map();
  for (const [relative, content] of markdownFiles) {
    files.set(relative, Buffer.from(content, "utf8"));
  }
  for (const [relative, content] of buildTaskenViewDocxFiles(markdownFiles)) {
    files.set(relative, Buffer.from(content));
  }
  return files;
}

/** 内容モデルから、書くはずのファイルの名前（Markdown と、添える docx）。 */
function expectedNamesOf(models) {
  const names = [];
  for (const relative of models.keys()) {
    names.push(relative);
    const twin = taskenViewDocxTwinOf(relative);
    if (twin) names.push(twin);
  }
  return names;
}

function toSlash(value) {
  return value.split(path.sep).join("/");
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
 * index.md の front matter から鮮度の印を読む（#851 のフェイルセーフ）。値は
 * taskenViewMarkdown.mjs の yamlValue の形（そのままか JSON の文字列）。front matter が
 * 無い・閉じていなければ null。
 * @returns {{ publisherDevice: string, sourceWatermark: string, generatedAt: string } | null}
 */
export function readTaskenViewIndexMarks(content) {
  const lines = String(content || "")
    .replace(/^﻿/, "")
    .split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const values = {};
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "---") {
      return {
        publisherDevice: text(values.publisher_device),
        sourceWatermark: text(values.source_watermark),
        generatedAt: text(values.generated_at),
      };
    }
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"')) {
      try {
        value = String(JSON.parse(value));
      } catch {
        continue;
      }
    }
    values[match[1]] = value;
  }
  return null;
}

/**
 * 相手の到達点のうち、こちらより先に進んでいる端末（相手の連番 > こちらの連番。
 * こちらに無い端末は 0 とみなす）。空なら、相手の到達点はこちら以下。
 * @param {Record<string, number>} theirs
 * @param {Record<string, number>} ours
 */
export function taskenViewWatermarkAhead(theirs, ours) {
  const ahead = [];
  for (const deviceId of Object.keys(theirs || {}).sort()) {
    const theirSequence = Number(theirs[deviceId]) || 0;
    const ourSequence = Number(ours?.[deviceId]) || 0;
    if (theirSequence > ourSequence) {
      ahead.push({ deviceId, theirs: theirSequence, ours: ourSequence });
    }
  }
  return ahead;
}

/** 台帳の名前（ファイルと、消し損ねて残した物）。 */
function ledgerNamesOf(ledger) {
  const files = ledger?.files && typeof ledger.files === "object" ? Object.keys(ledger.files) : [];
  const leftovers = Array.isArray(ledger?.leftovers) ? ledger.leftovers.map(String) : [];
  return [...files, ...leftovers];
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
   *   designatedPrimaryDeviceId?: () => string,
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
    designatedPrimaryDeviceId = () => "",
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
    this.designatedPrimaryDeviceId = designatedPrimaryDeviceId;
    this.lastRun = null;
    this.timer = null;
    this.dateTimer = null;
    this.lastRequestAtMs = 0;
    // まだ作っていない依頼のうち最初の時刻（0 は依頼なし）。編集が続いても待ちすぎないため。
    this.pendingSinceMs = 0;
    this.lastRunAtMs = 0;
    // 前回に全部を比べ終えて、書くべき物が残らなかったときの粗い判定の組（#851）。
    this.settledKey = "";
    // フェイルセーフで止めたときの理由と、その時の粗い判定の組。到達点が動けば試し直す。
    this.blocked = null;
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

  /**
   * 本体に指定されている端末（同期フォルダの本体の指定、#838）。指定が無ければ空文字。
   * 同期を使っていない端末は、自分の記録の本体ではあっても「指定」は無いので空になる
   * （同期を使わない端末の View の既定を、本体の扱いで変えない）。
   */
  designatedDeviceId() {
    try {
      const value = this.designatedPrimaryDeviceId();
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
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
   * 今この端末が自動で書く書き手か（設定が入っていて、台帳の書き手が空か自分）。generateOnce と同じ判定。
   * 同じ書き手に相乗りする書き出し（git 作業ログ #854）が使う。台帳を読めなければ書き手としない。
   */
  activeWriter() {
    const root = this.root();
    if (!root || !this.writerEnabled()) return false;
    const read = readTaskenViewLedger(this.viewDirectory(), this.fs);
    if (read.state === "invalid") return false;
    const writerDeviceId = read.state === "present" ? text(read.ledger.writerDeviceId) : "";
    return !writerDeviceId || writerDeviceId === this.repository.deviceId;
  }

  /** 退避の置き場（{root}/Inbox/View から退避）。ルートが無ければ空文字。 */
  evacuationDirectory() {
    const root = this.root();
    return root ? path.join(root, ...TASKEN_VIEW_EVACUATION_SEGMENTS) : "";
  }

  /**
   * View の中を見て、片付けの中身を決める。書き出しと Settings の一覧が同じ計算を使う。
   * View がリンクなら、何も片付けない（viewLinked）。
   */
  inspectView(viewDirectory, ledger, expectedNames, themes) {
    if (taskenViewIsLink(viewDirectory, this.fs)) {
      return {
        viewLinked: true,
        present: null,
        renames: [],
        remove: [],
        move: [],
        directories: [],
        links: [],
      };
    }
    const scan = scanTaskenView(viewDirectory, this.fs);
    return {
      viewLinked: false,
      ...classifyTaskenViewFiles({
        files: scan.files,
        expected: expectedNames,
        ledgerNames: ledgerNamesOf(ledger),
        isOldLayout: oldLayoutMatcher(themes),
      }),
      directories: scan.directories,
      links: scan.links,
    };
  }

  /**
   * Settings に出す状態。台帳の書き手と、この端末の関係を言う。
   * writerState: no-root / disabled（この端末で書く設定が無い）/ self / other /
   * none（まだ書き手がいない）/ invalid（台帳が読めない。引き継ぐ・作り直すで直せる）
   * cleanup は、書き手が次に作り直すときに消す・退避するファイル（書き出しと同じ計算）。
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
      cleanup: [],
      viewLinked: false,
      evacuationDirectory: this.evacuationDirectory(),
      recentlyMoved: [],
      publisherDeviceId: "",
      lastRun: this.lastRun,
    };
    if (!root) return base;
    const viewDirectory = this.viewDirectory();
    const read = readTaskenViewLedger(viewDirectory, this.fs);
    const ledger = read.state === "present" ? read.ledger : null;
    // 今の View を最後に書いた端末（index.md の publisher_device）。補いの書き出しの後は
    // 台帳の書き手と違う。読めなければ空。
    let publisherDeviceId = "";
    try {
      const content = this.fs.readFileSync(
        path.join(viewDirectory, TASKEN_VIEW_INDEX_FILE),
        "utf8",
      );
      publisherDeviceId = readTaskenViewIndexMarks(content)?.publisherDevice || "";
    } catch {
      // 無い・読めないときは空のまま。
    }
    base.publisherDeviceId = publisherDeviceId;
    let cleanup = [];
    let viewLinked = false;
    try {
      const snapshot = this.snapshot();
      const expected = expectedNamesOf(buildTaskenViewModel(snapshot, { now: this.now() }));
      const view = this.inspectView(viewDirectory, ledger, expected, snapshot.themes);
      viewLinked = view.viewLinked;
      cleanup = [
        ...view.remove.map((relative) => ({ path: relative, action: "remove" })),
        ...view.move.map((relative) => ({ path: relative, action: "move" })),
      ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    } catch (error) {
      // 一覧を出せなくても、状態の残りは出す（書き出しは別に判定する）。
      this.log("warn", `View の片付けの一覧を作れませんでした: ${errorMessage(error)}`);
    }
    const recentlyMoved = Array.isArray(ledger?.moved) ? ledger.moved : [];
    const shared = { ...base, cleanup, viewLinked, recentlyMoved };
    if (read.state === "invalid") return { ...shared, writerState: "invalid" };
    if (read.state === "missing") {
      return { ...shared, writerState: this.writerEnabled() ? "none" : "disabled" };
    }
    const writerDeviceId = text(ledger.writerDeviceId);
    return {
      ...shared,
      writerDeviceId,
      writerState: !writerDeviceId
        ? this.writerEnabled()
          ? "none"
          : "disabled"
        : writerDeviceId === this.repository.deviceId
          ? "self"
          : "other",
      lastGeneratedAt: text(ledger.generatedAt),
      fileCount: Object.keys(ledger.files || {}).length,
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
   * 個々のファイルの書き込みに失敗したら台帳は更新しない（次回に、台帳と違うファイルを
   * 書き直す）。片付けの失敗では止めない。
   * options:
   * - standIn: 書き手でない端末からの補い（書き手の設定と台帳の書き手を見ず、変えない）。
   * - overrideNewer: 本人が「上書きする」を選んだ。index.md のフェイルセーフを飛ばす。
   * - coarse: 予定の作り直し。粗い判定で変わりが無ければ何も読まずに終える。
   * @param {string} [reason]
   * @param {{ standIn?: boolean, overrideNewer?: boolean, coarse?: boolean }} [options]
   * @returns {Promise<{ status: string, written: string[], deleted: string[], moved: Array<{ from: string, to: string }>, failures: Array<{ path: string, action: string, error: string }>, blockedBy?: { publisherDevice: string, ahead: Array<{ deviceId: string, theirs: number, ours: number }> }, error?: string }>}
   */
  generateNow(reason = "manual", options = {}) {
    return this.enqueue(() => this.generateOnce(reason, options));
  }

  /**
   * 粗い判定の組（#851）。到達点（受け取った連番と、この端末が出した最後の連番）・
   * DB 全体の最新の更新時刻・射影の日付（期限の区分が日付で変わる）・View の場所。
   * 射影の中身はこれらと時計の日付だけで決まるので、組が同じなら書く物は無い。
   */
  coarseKey() {
    const marks =
      typeof this.repository.taskenViewSourceMarks === "function"
        ? this.repository.taskenViewSourceMarks()
        : null;
    const cursors = { ...(this.repository.syncCursors ? this.repository.syncCursors() : {}) };
    if (marks && Number(marks.localSequence) > 0) {
      cursors[this.repository.deviceId] = Number(marks.localSequence);
    }
    return JSON.stringify([
      this.viewDirectory(),
      formatTaskenViewWatermark(cursors),
      marks?.latestChangeAt ?? null,
      taskenViewDateOf(this.now().getTime()),
    ]);
  }

  /**
   * フェイルセーフ（#851）。index.md の publisher_device と source_watermark を読み、
   * 別の端末がこちらの知らない連番まで進んだ内容で書いていないかを見る。
   * @returns {Promise<{ state: "clear" } | { state: "foreign-newer", publisherDevice: string, ahead: Array<{ deviceId: string, theirs: number, ours: number }> } | { state: "unreadable", error: string }>}
   */
  async checkIndexPublisher(viewDirectory, ownWatermark) {
    let content;
    try {
      content = await this.withRetry(() =>
        this.fs.readFileSync(path.join(viewDirectory, TASKEN_VIEW_INDEX_FILE), "utf8"),
      );
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { state: "clear" };
      return { state: "unreadable", error: errorMessage(error) };
    }
    const marks = readTaskenViewIndexMarks(content);
    // 印の無い index は Tasken の書き手の物ではない（本人が書き換えた）。守る相手がいない。
    if (!marks || !marks.publisherDevice) return { state: "clear" };
    if (marks.publisherDevice === this.repository.deviceId) return { state: "clear" };
    const ahead = taskenViewWatermarkAhead(
      parseTaskenViewWatermark(marks.sourceWatermark),
      parseTaskenViewWatermark(ownWatermark),
    );
    if (!ahead.length) return { state: "clear" };
    return { state: "foreign-newer", publisherDevice: marks.publisherDevice, ahead };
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

  /** 台帳だけは一時ファイル＋rename で書く（小さく、壊れると書き手が止まるため）。 */
  async writeLedger(viewDirectory, ledger) {
    const content = `${JSON.stringify(ledger, null, 2)}\n`;
    const target = path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE);
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await this.withRetry(() => this.fs.mkdirSync(viewDirectory, { recursive: true }));
    try {
      await this.withRetry(() => this.fs.writeFileSync(temporary, content, "utf8"));
      await this.withRetry(() => this.fs.renameSync(temporary, target));
    } catch (error) {
      try {
        this.fs.rmSync(temporary, { force: true });
      } catch {
        // 一時ファイルが残っても、次の作り直しで書き手の一時ファイルとして消す。
      }
      throw error;
    }
  }

  async generateOnce(reason, { standIn = false, overrideNewer = false, coarse = false } = {}) {
    const result = (status, extra = {}) => {
      const outcome = { status, written: [], deleted: [], moved: [], failures: [], ...extra };
      this.lastRun = {
        at: this.now().toISOString(),
        reason,
        status,
        written: outcome.written.length,
        deleted: outcome.deleted.length,
        moved: outcome.moved.length,
        failures: outcome.failures.length,
        ...(standIn ? { standIn: true } : {}),
        ...(outcome.viewLinked ? { viewLinked: true } : {}),
        ...(outcome.blockedBy ? { blockedBy: outcome.blockedBy } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      };
      return outcome;
    };
    const root = this.root();
    if (!root) return result("no-root");
    if (!standIn && !this.writerEnabled()) return result("not-enabled");
    const viewDirectory = this.viewDirectory();
    const read = await this.readLedger(viewDirectory);
    // 読めない台帳では自動では書かない（誰が書き手か分からない）。本人の「引き継ぐ」
    // 「作り直す」が台帳を書き直してから作る。補いも書かない（引き継ぐで直す）。
    if (read.state === "invalid") return result("ledger-invalid", { error: read.error || "" });
    const ledger = read.state === "present" ? read.ledger : null;
    const writerDeviceId = text(ledger?.writerDeviceId);
    if (!standIn && writerDeviceId && writerDeviceId !== this.repository.deviceId) {
      return result("other-writer", { writerDeviceId });
    }
    // 台帳に書く書き手。補いは今の主張を変えない（まだ誰もいなければ空のまま）。
    const ledgerWriterDeviceId = standIn ? writerDeviceId : this.repository.deviceId;
    const previousFiles = ledger?.files && typeof ledger.files === "object" ? ledger.files : {};

    // 粗い判定（#851）。組を作り直しの前に取る（作る間に入った編集を見落とさないため）。
    const key = this.coarseKey();
    if (coarse && this.settledKey && key === this.settledKey) {
      return result("unchanged", { coarse: true });
    }
    this.settledKey = "";

    let plan;
    try {
      plan = this.plan(viewDirectory, ledger, previousFiles);
    } catch (error) {
      return result("failed", { error: errorMessage(error) });
    }
    const { files, toWrite, view, emptyDirectories, generatedAt, refreshed, watermark } = plan;

    // フェイルセーフ（#851）。書く物があるときだけ index.md を読む（何も書かない回は読まない）。
    const cleans = view.viewLinked ? 0 : view.remove.length + view.move.length;
    if (!overrideNewer && (toWrite.length || view.renames.length || cleans)) {
      const check = await this.checkIndexPublisher(viewDirectory, watermark);
      if (check.state === "foreign-newer") {
        const blockedBy = { publisherDevice: check.publisherDevice, ahead: check.ahead };
        this.blocked = { status: "foreign-newer", key };
        this.log(
          "warn",
          `別の端末（${check.publisherDevice}）がこの端末より新しい到達点で View を書いているため、書きませんでした: ${check.ahead
            .map((entry) => `${entry.deviceId} ${entry.theirs} > ${entry.ours}`)
            .join(", ")}`,
        );
        return result("foreign-newer", { blockedBy });
      }
      if (check.state === "unreadable") {
        this.blocked = { status: "index-unreadable", key };
        this.log("warn", `View の index.md を読めないため、書きませんでした: ${check.error}`);
        return result("index-unreadable", { error: check.error });
      }
    }
    this.blocked = null;

    const written = [];
    const deleted = [];
    const moved = [];
    const renamed = [];
    const failures = [];
    const leftovers = [];
    const stamps = new Map(refreshed);
    const fail = (relative, action, error) => {
      failures.push({ path: relative, action, error: errorMessage(error) });
      this.log(
        "warn",
        `View の片付けで ${relative} を${action === "move" ? "退避" : action === "rename" ? "付け替え" : "削除"}できませんでした: ${errorMessage(error)}`,
      );
    };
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
      // 0. 大文字小文字だけが違う名前を、期待の名前へ付け替える（消して作り直さない）。
      for (const { from, to } of view.renames) {
        try {
          await this.withRetry(() =>
            this.fs.renameSync(path.join(viewDirectory, from), path.join(viewDirectory, to)),
          );
          renamed.push(to);
        } catch (error) {
          fail(from, "rename", error);
        }
      }
      // 1. 個々のファイル（docs/ などのリンク先を先に、Theme を後に）。index は最後。
      for (const relative of toWrite) {
        if (relative !== TASKEN_VIEW_INDEX_FILE) await writeOne(relative);
      }
      // 2. 片付け。失敗しても止めない（記録して次へ）。View がリンクなら何もしない。
      if (!view.viewLinked) {
        for (const relative of view.remove) {
          try {
            await this.withRetry(() => this.fs.unlinkSync(path.join(viewDirectory, relative)));
            deleted.push(relative);
          } catch (error) {
            if (errorCode(error) === "ENOENT") {
              deleted.push(relative);
              continue;
            }
            leftovers.push(relative);
            fail(relative, "remove", error);
          }
        }
        const evacuationRoot = path.join(
          this.evacuationDirectory(),
          taskenViewDateOf(this.now().getTime()),
        );
        for (const relative of view.move) {
          try {
            const target = evacuationTarget(evacuationRoot, relative, (absolute) =>
              this.fs.existsSync(absolute),
            );
            await this.withRetry(() =>
              this.fs.mkdirSync(path.dirname(target), { recursive: true }),
            );
            await this.withRetry(() =>
              this.fs.renameSync(path.join(viewDirectory, relative), target),
            );
            const entry = { from: relative, to: toSlash(path.relative(root, target)) };
            moved.push(entry);
            this.log(
              "info",
              `View の中の見知らぬファイルを退避しました: ${entry.from} → ${entry.to}`,
            );
          } catch (error) {
            fail(relative, "move", error);
          }
        }
        for (const relative of emptyDirectories) {
          try {
            await this.withRetry(() => this.fs.rmdirSync(path.join(viewDirectory, relative)));
          } catch {
            // 中身が残っている（OS のファイル・移せなかった物など）・もう無いフォルダはそのまま。
          }
        }
      }
      // 3. 最後に index.md。読み手が見た時点で、リンク先がそろっている。
      if (toWrite.includes(TASKEN_VIEW_INDEX_FILE)) await writeOne(TASKEN_VIEW_INDEX_FILE);
      // 4. 台帳。何かが変わったとき・時刻だけ直したとき・書き手が替わったときだけ書く。
      const previousLeftovers = Array.isArray(ledger?.leftovers) ? ledger.leftovers : [];
      const changed =
        written.length || deleted.length || moved.length || renamed.length || failures.length;
      if (
        changed ||
        refreshed.size ||
        !ledger ||
        writerDeviceId !== ledgerWriterDeviceId ||
        previousLeftovers.length !== leftovers.length
      ) {
        const ledgerByFold = new Map(
          Object.entries(previousFiles).map(([relative, entry]) => [foldViewPath(relative), entry]),
        );
        const nextFiles = {};
        for (const relative of [...files.keys()].sort()) {
          const entry = stamps.get(relative) || ledgerByFold.get(foldViewPath(relative));
          if (entry) nextFiles[relative] = entry;
        }
        const now = this.now().toISOString();
        const recentlyMoved = [
          ...moved.map((entry) => ({ ...entry, at: now })),
          ...(Array.isArray(ledger?.moved) ? ledger.moved : []),
        ].slice(0, RECENTLY_MOVED_LIMIT);
        await this.writeLedger(viewDirectory, {
          schema: TASKEN_VIEW_LEDGER_SCHEMA,
          writerDeviceId: ledgerWriterDeviceId,
          generatedAt,
          cursors: this.repository.syncCursors ? this.repository.syncCursors() : {},
          files: nextFiles,
          ...(leftovers.length ? { leftovers: leftovers.sort() } : {}),
          ...(recentlyMoved.length ? { moved: recentlyMoved } : {}),
        });
      }
    } catch (error) {
      return result("failed", {
        error: errorMessage(error),
        written,
        deleted,
        moved,
        failures,
        viewLinked: view.viewLinked,
      });
    }
    const changed = written.length || deleted.length || moved.length || renamed.length;
    if (changed) {
      this.log(
        "info",
        `View を作り直しました（${reason}${standIn ? "・補い" : ""}）: 書き換え ${written.length} 件、削除 ${deleted.length} 件、退避 ${moved.length} 件`,
      );
    }
    // 全部を比べ終え、書き残しが無いときだけ、次の予定の作り直しの粗い判定に使う。
    if (!failures.length) this.settledKey = key;
    return result(changed ? "written" : "unchanged", {
      written,
      deleted,
      moved,
      failures,
      viewLinked: view.viewLinked,
    });
  }

  /**
   * メモリの上で作って比べ、付け替える・書く・片付けるものを決める。中身は読まない
   * （大きさが同じで更新時刻だけが違うファイルだけ、読んでハッシュを比べる）。
   * generated_at は、前の回の時刻で作って何も変わらなければそのまま、変われば今の時刻。
   */
  plan(viewDirectory, ledger, previousFiles) {
    const snapshot = this.snapshot();
    const models = buildTaskenViewModel(snapshot, { now: this.now() });
    const nowIso = taskenViewIsoOf(this.now().getTime());
    const previousMs = taskenViewInstantOf(text(ledger?.generatedAt));
    let generatedAt = previousMs === null ? nowIso : taskenViewIsoOf(previousMs);
    let files = toBuffers(renderTaskenViewMarkdown(models, { generatedAt }));
    const view = this.inspectView(viewDirectory, ledger, files.keys(), snapshot.themes);
    const ledgerByFold = new Map(
      Object.entries(previousFiles).map(([relative, entry]) => [foldViewPath(relative), entry]),
    );
    const refreshed = new Map();
    const needsWrite = (relative, content) => {
      const entry = ledgerByFold.get(foldViewPath(relative));
      if (!entry || entry.sha256 !== sha256(content)) return true;
      const actual = view.present ? view.present.get(foldViewPath(relative)) : relative;
      if (!actual) return true;
      const absolute = path.join(viewDirectory, actual);
      let stat;
      try {
        stat = this.fs.statSync(absolute);
      } catch {
        return true;
      }
      if (!stat.isFile() || stat.size !== Number(entry.size)) return true;
      if (typeof entry.mtimeMs === "number" && stat.mtimeMs !== entry.mtimeMs) {
        // 更新時刻だけが動いた。読んで同じなら台帳の時刻だけ直す（書き直しの輪を作らない）。
        let hash;
        try {
          hash = sha256(this.fs.readFileSync(absolute));
        } catch {
          return true;
        }
        if (hash !== entry.sha256) return true;
        refreshed.set(relative, { sha256: entry.sha256, size: entry.size, mtimeMs: stat.mtimeMs });
      }
      return false;
    };
    const writesOf = () =>
      [...files.keys()].filter((relative) => needsWrite(relative, files.get(relative)));
    let toWrite = writesOf();
    const cleans = view.viewLinked ? 0 : view.remove.length + view.move.length;
    if ((toWrite.length || view.renames.length || cleans) && generatedAt !== nowIso) {
      generatedAt = nowIso;
      files = toBuffers(renderTaskenViewMarkdown(models, { generatedAt }));
      refreshed.clear();
      toWrite = writesOf();
    }
    // Theme のファイルは docs/ を、完了の保管（#852）は Theme と docs/ を指すので後に書く。
    // 並びは決まった順。
    const rank = (relative) =>
      relative === TASKEN_VIEW_INDEX_FILE ||
      relative === taskenViewDocxTwinOf(TASKEN_VIEW_INDEX_FILE)
        ? 3
        : relative.startsWith("completed/")
          ? 2
          : relative.startsWith("themes/")
            ? 1
            : 0;
    toWrite.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
    // 空になりうるフォルダ（期待のファイル・台帳・リンクを持たない物）。深い方から。
    const keep = [...files.keys(), TASKEN_VIEW_LEDGER_FILE, ...view.links].map(foldViewPath);
    const emptyDirectories = view.directories
      .filter(
        (directory) => !keep.some((relative) => relative.startsWith(`${foldViewPath(directory)}/`)),
      )
      .sort((a, b) => b.split("/").length - a.split("/").length || (a < b ? 1 : -1));
    return {
      files,
      toWrite,
      view,
      emptyDirectories,
      generatedAt,
      refreshed,
      watermark: snapshot.marks?.sourceWatermark || "",
    };
  }

  /**
   * 別の端末が書き手のとき・台帳が読めないとき、本人が引き継ぐ。台帳の書き手を自分に
   * して作り直す。読めない台帳は新しく書き直す（前の台帳の名前は分からなくなるので、
   * 見知らぬファイルは消さずに退避する）。
   */
  takeOver() {
    return this.enqueue(async () => {
      const root = this.root();
      if (!root) return { status: "no-root", written: [], deleted: [], moved: [], failures: [] };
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
        return {
          status: "failed",
          written: [],
          deleted: [],
          moved: [],
          failures: [],
          error: errorMessage(error),
        };
      }
      // 引き継ぎは本人が「この端末で書く」と決めた操作なので、index.md のフェイルセーフを
      // 飛ばす（#851）。前の書き手が使えなくなって引き継ぐことが多く、その端末の未送信の
      // 変更は届かないまま止まり続けるため。前の書き手は台帳を見て書かなくなる。
      return this.generateOnce("takeover", { overrideNewer: true });
    });
  }

  /**
   * Settings の「作り直す」「今すぐ書き出す」。
   * - この端末が書き手（書く設定があり、台帳の書き手が自分かまだいない）なら作り直す。
   *   台帳が読めなければ引き継いで書き直す。
   * - 書き手でなければ、補いとして 1 回だけ書く（書き手の設定も台帳の書き手も変えない）。
   *   台帳が読めなければ書かない（補いで台帳の書き手を奪わないため。引き継ぐで直す）。
   * overrideNewer は、本人が「上書きする」を選んだとき（index.md のフェイルセーフを飛ばす）。
   * @param {{ overrideNewer?: boolean }} [options]
   */
  async rebuild({ overrideNewer = false } = {}) {
    const read = await this.readLedger(this.viewDirectory());
    const enabled = this.writerEnabled();
    if (this.root() && read.state === "invalid" && enabled) return this.takeOver();
    const ledgerWriter = read.state === "present" ? text(read.ledger.writerDeviceId) : "";
    const isWriter = enabled && (!ledgerWriter || ledgerWriter === this.repository.deviceId);
    return this.generateNow("manual", {
      standIn: !isWriter,
      overrideNewer: overrideNewer === true,
    });
  }

  /**
   * 保存・受信のあとの作り直し依頼。30 秒静かになってから、ただし
   * 前回から 2 分は空ける（設計 3.4）。編集が続いても、最初の依頼から 5 分で 1 回は作る。
   * 書き手でない端末では何も組まない（自動では書かない。#851）。
   */
  requestGenerate() {
    if (this.stopped) return;
    if (!this.writerEnabled()) return;
    const nowMs = this.now().getTime();
    this.lastRequestAtMs = nowMs;
    if (!this.pendingSinceMs) this.pendingSinceMs = nowMs;
    if (this.running) {
      this.queued = true;
      return;
    }
    this.armTimer();
  }

  /**
   * 本体の指定先が変わった時（#838）。指定の正本は同期フォルダにあり、起動の直後はまだ
   * 読めていないので、指定で書き手になる端末では起動時の作り直しが飛んでいる。
   * 分かった時に、起動時と同じく粗い判定を使わずに全部を比べ直す。書き手でなければ何もしない。
   */
  designationChanged() {
    if (this.stopped) return;
    void this.runScheduled("designation");
  }

  /** 次に作る時刻。静かになった時か、待ちの上限の早い方。ただし前回から最短間隔は空ける。 */
  scheduledAtMs() {
    const quietAt = this.lastRequestAtMs + TASKEN_VIEW_QUIET_MS;
    const capAt = this.pendingSinceMs ? this.pendingSinceMs + TASKEN_VIEW_MAX_WAIT_MS : quietAt;
    return Math.max(Math.min(quietAt, capAt), this.lastRunAtMs + TASKEN_VIEW_MIN_INTERVAL_MS);
  }

  armTimer() {
    if (this.timer !== null) return;
    const delay = Math.max(0, this.scheduledAtMs() - this.now().getTime());
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      // 待つ間に依頼が増えていたら、組み直す（タイマーは 1 本だけにしておく）。
      if (this.now().getTime() < this.scheduledAtMs()) {
        this.armTimer();
        return;
      }
      void this.runScheduled();
    }, delay);
  }

  /**
   * 予定の作り直し。起動時（startup）は粗い判定を使わずに全部を比べる（版の更新で
   * 形が変わった・止まっている間に外から触られた、を直すため）。
   */
  async runScheduled(reason = "scheduled") {
    if (this.running) {
      this.queued = true;
      return;
    }
    // 書き手でなければ作らない（設定を切った後に残っていた依頼も含めて）。
    if (!this.writerEnabled()) {
      this.pendingSinceMs = 0;
      return;
    }
    this.running = true;
    this.pendingSinceMs = 0;
    try {
      await this.generateNow(reason, { coarse: reason === "scheduled" });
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
    void this.runScheduled("startup");
    if (this.dateTimer === null) {
      this.dateTimer = this.timers.setInterval(() => {
        const today = this.todayString();
        if (today !== this.lastDate) {
          this.lastDate = today;
          this.requestGenerate();
          return;
        }
        // フェイルセーフで止めた後は、到達点が動いた（同期が追いついた）ら試し直す。
        // index を読めなかったときは、組が同じでも試し直す（ロックは待てば外れる）。
        const blocked = this.blocked;
        if (
          blocked &&
          this.timer === null &&
          (blocked.status === "index-unreadable" || blocked.key !== this.coarseKey())
        ) {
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
