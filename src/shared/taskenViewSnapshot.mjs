/**
 * View（現在形の射影）のスナップショットと内容モデル（#848 [802U1]）。
 *
 * 2 段に分ける：
 * 1. collectTaskenViewSnapshot: ローカルの DB（repository の読み取り口）から、射影の
 *    材料になる記録を集める。読むだけで何も書かない。
 * 2. buildTaskenViewModel: 集めた記録から「相対パス → 内容モデル」を組む純粋な関数。
 *    Markdown にするのは taskenViewMarkdown.mjs（#849）。
 *
 * 範囲（#802 の Gemini 相談の結果、2026-11-29）:
 * - 中核は Theme・Task・Note・Document。Task は未完了（完了・中止を除く）だけ。
 * - Chat Ref（会話録）は題名・日時・ID だけ。URL・本文・説明は写さない。外した
 *   （archived_at のある）物は出さない。
 * - 作業の記録は入れない。例外として、進行中（doing）の Task には Work Receipt
 *   （Task の作業の進捗を追記する記録）の新しい方から 2 件を「最新の進捗」として埋める。
 *   AI の作業（agent_work_record）は Task に結ばないので入れない。
 * - Timeline（plan_node・schedule のうち Task に結ばない物）、来歴（change_event）、
 *   消した記録（deleted_at のある物・Tombstone）は入れない。
 * - 大きさは未完了の数に比例する（完了した Task は時間とともに増えるので、Theme の
 *   ファイルには出さない）。
 * - 完了の保管（#852 [802U5]）：完了（done）した Task は Theme のファイルから外し、
 *   completed/YYYY-MM.md に完了した月ごとに畳む。残すのは当月と前 2 か月（窓）だけで、
 *   窓を出た月のファイルは射影から消える（書き手の出力なので、片付けで消す）。
 *   月は completed_at（完了の日時）を +09:00 で読んで決める。completed_at の無い完了は
 *   保管に入れない（updated_at で代えると、古い完了を触っただけで当月に入ってしまう）。
 *   中止（cancelled）は入れない。保管は「何を終えたか」に答える場所で、中止を混ぜると
 *   その答えがぼやけるため。1 か月に載せるのは新しい方から
 *   TASKEN_VIEW_ARCHIVE_MONTH_LIMIT 件まで（それより古い分は数だけ書く）。
 *
 * 決定性：同じ DB の状態からは、時計が違っても同じモデルになる。例外は index の
 * Focus（期限切れ・7 日以内・知らせ）と、完了の保管の窓（どの月のファイルがあるか）
 * だけで、これは「今日」の日付で区切る。保管の各月のファイルの中身・Theme と docs の
 * モデルは時計に依らない（期限切れの印や保管へのリンクを Theme の側に書かない）。
 */

import {
  canonicalMarkdownBindingFromProperties,
  canonicalMarkdownBindingRef,
} from "./canonicalMarkdown.mjs";
import { isPersonalDefaultTheme } from "./personalTheme.mjs";
import { safeFolderSegment } from "./storageResolver.mjs";
import {
  taskenViewDateOf,
  taskenViewDateTimeOf,
  taskenViewHtmlToText,
  taskenViewInstantOf,
  taskenViewIsoOf,
} from "./taskenView.mjs";
import { TASKEN_VIEW_INBOX_FILE, assignTaskenViewPaths } from "./taskenViewNaming.mjs";

/** 進行中の Task に埋める進捗の件数。 */
export const TASKEN_VIEW_PROGRESS_LIMIT = 2;
/**
 * これより長いノートは Theme のファイルに埋めず、docs/ の別ファイルにする（文字数、
 * コードポイント）。画面 1 枚ほどの長さ。Theme のファイルを短く保ち、ドライブ側の
 * AI が長いノートを 1 件の文書として引けるようにする。
 */
export const TASKEN_VIEW_LONG_NOTE_CHARS = 1000;
/** Task の概要（メタ行）に出す説明の長さ。これより長い説明は本文として下に続ける。 */
export const TASKEN_VIEW_SUMMARY_CHARS = 160;
/** index の Focus の「近い期限」の幅（今日から何日先まで）。 */
export const TASKEN_VIEW_DUE_SOON_DAYS = 7;

/** 完了の保管に残す月の数（当月を含む。当月＋前 2 か月）。 */
export const TASKEN_VIEW_ARCHIVE_MONTHS = 3;
/**
 * 完了の保管の 1 か月のファイルに載せる Task の上限。繰り返しの Task が多い月でも
 * ファイルを数百 KB に収める（1 件はメタ行と概要・完了メモで数百バイト）。
 */
export const TASKEN_VIEW_ARCHIVE_MONTH_LIMIT = 300;
/** 完了メモを載せる長さ。 */
export const TASKEN_VIEW_COMPLETION_NOTE_CHARS = 200;
/** 完了の保管の置き場。 */
export const TASKEN_VIEW_COMPLETED_FOLDER = "completed";

export const TASKEN_VIEW_INDEX_FILE = "index.md";

/** 完了の保管のファイルの名前（completed/YYYY-MM.md）。 */
export function taskenViewCompletedPath(month) {
  return `${TASKEN_VIEW_COMPLETED_FOLDER}/${month}.md`;
}

/** YYYY-MM-DD から months か月ずらした月（YYYY-MM）。 */
function shiftMonth(dateString, months) {
  const [year, month] = dateString.split("-").map(Number);
  const total = year * 12 + (month - 1) + months;
  return `${String(Math.floor(total / 12)).padStart(4, "0")}-${pad2((total % 12) + 1)}`;
}

const STATE_LABELS = {
  todo: "未着手",
  doing: "進行中",
  waiting: "待ち",
  review: "確認待ち",
  done: "完了",
  cancelled: "中止",
};
const THEME_STATUS_LABELS = {
  active: "進行中",
  on_track: "順調",
  at_risk: "注意",
  delayed: "遅延",
  paused: "保留",
  completed: "完了",
};
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareKeys(a, b) {
  for (let index = 0; index < a.length; index += 1) {
    const order = compareText(String(a[index]), String(b[index]));
    if (order) return order;
  }
  return 0;
}

function dateToMs(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function addDays(dateString, days) {
  return taskenViewDateOf(dateToMs(dateString) + days * DAY_MS - JST_OFFSET_MS);
}

function isLive(record) {
  return Boolean(record && record.id && !record.deleted_at);
}

function isIncompleteState(state) {
  return state !== "done" && state !== "cancelled";
}

/** 持ち主の Task が閉じていれば「完了」「中止」、開いていれば空文字。 */
function closedLabelOf(task) {
  const state = text(task?.state) || "todo";
  return task && !isIncompleteState(state) ? STATE_LABELS[state] : "";
}

function maxIso(records) {
  let max = null;
  for (const record of records) {
    const ms = taskenViewInstantOf(record?.updated_at);
    if (ms !== null && (max === null || ms > max)) max = ms;
  }
  return max === null ? null : taskenViewIsoOf(max);
}

function oneLine(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(value, limit) {
  const chars = Array.from(value);
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : value;
}

const CHAT_SERVICE_TYPES = new Set(["chatgpt", "claude", "gemini", "copilot"]);
const CHAT_SERVICE_HOSTS = [
  "chatgpt.com",
  "chat.openai.com",
  "claude.ai",
  "gemini.google.com",
  "aistudio.google.com",
  "copilot.microsoft.com",
  "m365.cloud.microsoft",
  "office.com",
  "microsoft365.com",
];

function chatHostOf(url) {
  const raw = text(url);
  if (!raw) return "";
  for (const candidate of [raw, `https://${raw}`]) {
    try {
      return new URL(candidate).hostname.toLowerCase();
    } catch {
      // 次の形で試す
    }
  }
  return "";
}

/**
 * Chat Ref（会話録）か。renderer の chatRefs.ts の isChatReference と同じ決まり
 * （resource_scope → 既知の会話サービス → URL の host → reference_status）。
 */
function isChatReference(resource) {
  if (resource.resource_scope === "note") return false;
  if (resource.resource_scope === "chat_ref") return true;
  if (CHAT_SERVICE_TYPES.has(text(resource.link_type))) return true;
  const host = chatHostOf(resource.url);
  if (host && CHAT_SERVICE_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    return true;
  }
  return Boolean(text(resource.reference_status));
}

// ---------------------------------------------------------------------------
// 1. 集める
// ---------------------------------------------------------------------------

/**
 * 同期の到達点（端末 → 連番）を 1 行の文字列にする。端末 ID の順に並べる。
 * @param {Record<string, number>} cursors
 */
export function formatTaskenViewWatermark(cursors) {
  return Object.keys(cursors || {})
    .filter((deviceId) => Number(cursors[deviceId]) > 0)
    .sort()
    .map((deviceId) => `${deviceId}:${Number(cursors[deviceId])}`)
    .join(",");
}

/** formatTaskenViewWatermark の逆。読めない欄は捨てる。 */
export function parseTaskenViewWatermark(value) {
  const cursors = {};
  for (const part of String(value || "").split(",")) {
    const match = part.trim().match(/^(.+):(\d+)$/);
    if (match) cursors[match[1]] = Number(match[2]);
  }
  return cursors;
}

/**
 * ローカルの DB から射影の材料を集める。読むだけ。
 * @param {{
 *   deviceId?: string,
 *   list(type: string): Array<Record<string, unknown>>,
 *   syncCursors?: () => Record<string, number>,
 *   taskenViewSourceMarks?: () => { latestChangeAt: string | null, localSequence: number },
 * }} source
 * @param {{ readDocumentHtml?: (document: Record<string, unknown>) => string | null }} [options]
 */
export function collectTaskenViewSnapshot(source, { readDocumentHtml } = {}) {
  const list = (type) => {
    const rows = source.list(type);
    return Array.isArray(rows) ? rows.filter(isLive) : [];
  };
  const readHtml = (document) => {
    try {
      return readDocumentHtml ? readDocumentHtml(document) : null;
    } catch {
      return null;
    }
  };
  const documents = list("document").map((document) => ({ ...document, html: readHtml(document) }));
  const snapshot = {
    themes: list("theme"),
    tasks: list("task"),
    schedules: list("schedule"),
    notes: list("note"),
    documents,
    resources: list("resource"),
    references: list("reference"),
    workReceipts: list("work_receipt"),
  };
  const cursors = { ...(source.syncCursors ? source.syncCursors() : {}) };
  const marks = source.taskenViewSourceMarks ? source.taskenViewSourceMarks() : null;
  const deviceId = text(source.deviceId);
  if (deviceId && marks && Number(marks.localSequence) > 0) {
    cursors[deviceId] = Number(marks.localSequence);
  }
  const latestMs = taskenViewInstantOf(marks?.latestChangeAt ?? null);
  return {
    ...snapshot,
    marks: {
      // 消した記録も含めた DB 全体の最新の更新。無ければ集めた記録の最新。
      sourceAsOf:
        latestMs !== null
          ? taskenViewIsoOf(latestMs)
          : maxIso(Object.values(snapshot).flat()) || null,
      sourceWatermark: formatTaskenViewWatermark(cursors),
      publisherDevice: deviceId,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. 組む
// ---------------------------------------------------------------------------

/** Task に Schedule（owner_type: task）を結ぶ。複数あれば更新が新しい方（同点は ID の大きい方）。 */
function scheduleByTask(schedules) {
  const byOwner = new Map();
  const ordered = [...schedules]
    .filter((schedule) => isLive(schedule) && schedule.owner_type === "task" && schedule.owner_id)
    .sort(
      (a, b) =>
        compareText(String(a.updated_at || ""), String(b.updated_at || "")) ||
        compareText(String(a.id || ""), String(b.id || "")),
    );
  for (const schedule of ordered) byOwner.set(schedule.owner_id, schedule);
  return byOwner;
}

function themeIdOf(record) {
  return text(record?.project_id) || text(record?.theme_id) || "";
}

function taskDates(record, schedule) {
  const startDate = text(schedule?.start_date) || null;
  const endDate = text(schedule?.end_date) || null;
  return { startDate, endDate, dueDate: endDate || startDate };
}

/** メタ行の期日・予定・知らせ（#811 の View の書き方を引き継ぐ）。 */
function taskTimeFacts(record, schedule, { startDate, endDate }) {
  const facts = { due: null, planned: null, reminders: [], placeReminder: null };
  if (schedule && endDate && schedule.date_kind === "deadline") {
    facts.due = endDate;
  } else if (schedule && endDate && startDate !== endDate && text(record.planned_start_time)) {
    // 予定（作業の窓）が別にあるときは、期間の終わりを期日として言う。
    facts.due = endDate;
  }
  const endTime = text(schedule?.end_time);
  const plannedDate = text(record.today_date) || startDate;
  if (text(record.planned_start_time) && plannedDate) {
    const start = text(record.planned_start_time);
    const duration = Number(record.planned_duration_minutes);
    let planned = `${plannedDate} ${start}`;
    if (Number.isFinite(duration) && duration > 0) {
      const [hour, minute] = start.split(":").map(Number);
      const endTotal = hour * 60 + minute + duration;
      planned += `–${pad2(Math.floor(endTotal / 60) % 24)}:${pad2(endTotal % 60)}`;
    }
    facts.planned = planned;
  } else if (startDate && endDate && startDate !== endDate) {
    facts.planned = `${startDate}–${endDate}${endTime ? `（${endTime} まで）` : ""}`;
  } else if (startDate && schedule?.date_kind !== "deadline") {
    facts.planned = `${startDate}${endTime ? `（${endTime} まで）` : ""}`;
  }
  if (schedule?.date_kind === "deadline" && facts.due && endTime) {
    facts.due = `${facts.due} ${endTime}`;
  }
  const reminderMs = taskenViewInstantOf(record.reminder_at);
  if (reminderMs !== null) facts.reminders.push(taskenViewDateTimeOf(reminderMs));
  if (
    schedule &&
    schedule.notify_before_minutes !== null &&
    schedule.notify_before_minutes !== undefined &&
    endTime &&
    endDate
  ) {
    const [hour, minute] = endTime.split(":").map(Number);
    const notifyMs =
      dateToMs(endDate) -
      JST_OFFSET_MS +
      (hour * 60 + minute - Number(schedule.notify_before_minutes)) * 60 * 1000;
    facts.reminders.push(taskenViewDateTimeOf(notifyMs));
  }
  if (record.place_reminder && text(record.place_reminder.name)) {
    facts.placeReminder = text(record.place_reminder.name);
  }
  return facts;
}

/**
 * Task の説明を、概要（最初の段落の 160 文字）と、概要に出し切れなかった残りに分ける。
 * 本文に続けるのは、概要に出し切れなかった分だけ。最初の段落が概要に収まったら
 * 2 段落目から、収まらず切ったら全文（同じ文を 2 度出さない）。
 */
function descriptionParts(record) {
  const description = String(record.description || "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*\n/, "")
    .replace(/\s+$/, "");
  const [head = "", ...rest] = description.split(/\n\s*\n/);
  const firstParagraph = oneLine(head);
  const summary = firstParagraph ? truncate(firstParagraph, TASKEN_VIEW_SUMMARY_CHARS) : "";
  const remainder =
    summary === firstParagraph ? rest.join("\n\n").replace(/^\s+/, "") : description;
  return { summary, remainder };
}

/** Work Receipt の新しい順（reportedAt 降順 → version 降順 → ID 昇順。workReceiptSelection と同じ）。 */
function compareLatestReceipts(a, b) {
  const aMs = taskenViewInstantOf(a.reported_at) ?? 0;
  const bMs = taskenViewInstantOf(b.reported_at) ?? 0;
  return (
    bMs - aMs ||
    Number(b.version || 0) - Number(a.version || 0) ||
    compareText(String(a.id), String(b.id))
  );
}

/**
 * 射影の内容モデルを組む。
 * @param {ReturnType<typeof collectTaskenViewSnapshot> | Record<string, unknown>} snapshot
 * @param {{ now?: Date, today?: string }} [options] today（YYYY-MM-DD、+09:00）か now。
 *   index の Focus だけが使う。
 * @returns {Map<string, object>} 相対パス（/ 区切り）→ 内容モデル。並びは index → themes → docs。
 */
export function buildTaskenViewModel(snapshot = {}, { now, today } = {}) {
  const day = text(today) || taskenViewDateOf((now instanceof Date ? now : new Date()).getTime());
  const listOf = (key) => (Array.isArray(snapshot[key]) ? snapshot[key].filter(isLive) : []);
  const themes = listOf("themes");
  const allTasks = listOf("tasks");
  const notes = listOf("notes");
  const documents = listOf("documents");
  const chatRefs = listOf("resources").filter(
    (resource) => isChatReference(resource) && !text(resource.archived_at),
  );
  const schedules = scheduleByTask(listOf("schedules"));
  const themeById = new Map(themes.map((theme) => [theme.id, theme]));
  const allTaskById = new Map(allTasks.map((task) => [task.id, task]));

  // 置き場（Theme ごとの束と inbox）。Theme なしと個人業務は inbox に置く。
  const buckets = new Map();
  function bucketFor(themeId) {
    const theme = themeId ? themeById.get(themeId) : undefined;
    const key = theme && !isPersonalDefaultTheme(theme) ? `theme:${theme.id}` : "inbox";
    if (!buckets.has(key)) {
      const code = theme && key !== "inbox" ? text(theme.code) : "";
      const name = theme && key !== "inbox" ? text(theme.name) || code || String(theme.id) : "";
      buckets.set(key, {
        key,
        theme: key === "inbox" ? null : theme,
        code,
        title: key === "inbox" ? "Theme なし・個人業務" : name,
        // 名前が既にコードで始まるとき（「XRD 装置…」と XRD）は、コードを重ねない。
        heading:
          key === "inbox"
            ? "Theme なし・個人業務"
            : code && !name.startsWith(code)
              ? `${code} ${name}`
              : name,
        allTasks: [],
        notes: [],
        documents: [],
        chatRefs: [],
      });
    }
    return buckets.get(key);
  }
  // Theme は記録が無くてもファイルにする（index の一覧に並ぶ）。
  for (const theme of themes) if (!isPersonalDefaultTheme(theme)) bucketFor(theme.id);
  for (const task of allTasks) bucketFor(themeIdOf(task)).allTasks.push(task);
  for (const note of notes) bucketFor(themeIdOf(note)).notes.push(note);
  for (const resource of chatRefs) bucketFor(themeIdOf(resource)).chatRefs.push(resource);
  for (const document of documents) {
    const owner = document.task_id ? allTaskById.get(document.task_id) : undefined;
    bucketFor(text(document.theme_id) || (owner ? themeIdOf(owner) : "")).documents.push(document);
  }
  const compareBuckets = (a, b) => {
    if (!a.theme && b.theme) return 1;
    if (a.theme && !b.theme) return -1;
    return (
      compareText(a.code || "￿", b.code || "￿") ||
      compareText(a.title, b.title) ||
      compareText(a.key, b.key)
    );
  };
  const orderedBuckets = [...buckets.values()]
    .filter((bucket) => bucket.theme || hasContent(bucket))
    .sort(compareBuckets);
  function hasContent(bucket) {
    return (
      bucket.allTasks.some((task) => isIncompleteState(text(task.state) || "todo")) ||
      bucket.notes.length > 0 ||
      bucket.documents.length > 0 ||
      bucket.chatRefs.length > 0
    );
  }

  // ファイルの名前。Theme は themes/、Document と長いノートは docs/。
  const themePaths = assignTaskenViewPaths(
    "themes",
    orderedBuckets
      .filter((bucket) => bucket.theme)
      .map((bucket) => ({ key: bucket.key, id: bucket.theme.id, title: bucket.heading })),
    new Set([TASKEN_VIEW_INBOX_FILE]),
  );
  const themePathOf = (bucket) =>
    bucket.theme ? themePaths.get(bucket.key) : TASKEN_VIEW_INBOX_FILE;

  const noteMode = new Map();
  const docEntries = [];
  for (const bucket of orderedBuckets) {
    for (const note of bucket.notes) {
      // 記録の置き場は properties_json（本体の保存形）。properties は旧い呼び名の互換。
      const binding = canonicalMarkdownBindingFromProperties(
        note.properties || note.properties_json || {},
        { noteId: note.id },
      );
      if (binding && (binding.canonical_path || canonicalMarkdownBindingRef(binding))) {
        // 正本 Markdown を持つノートは本文を写さず、正本へのリンクにする（#814）。
        noteMode.set(note.id, { mode: "canonical", binding });
      } else if (
        Array.from(String(note.body_markdown || "")).length > TASKEN_VIEW_LONG_NOTE_CHARS
      ) {
        noteMode.set(note.id, { mode: "doc" });
        docEntries.push({ key: `note:${note.id}`, id: note.id, title: text(note.title) });
      } else {
        noteMode.set(note.id, { mode: "inline" });
      }
    }
    for (const document of bucket.documents) {
      docEntries.push({
        key: `document:${document.id}`,
        id: document.id,
        title: text(document.title),
      });
    }
  }
  docEntries.sort((a, b) => compareText(a.key, b.key));
  const docPaths = assignTaskenViewPaths("docs", docEntries);

  // 未完了の Task と、その並び（期日 → 作成日時 → ID）。
  const incompleteById = new Map();
  for (const bucket of orderedBuckets) {
    bucket.incomplete = bucket.allTasks
      .filter((task) => isIncompleteState(text(task.state) || "todo"))
      .map((record) => {
        const schedule = schedules.get(record.id) || null;
        const dates = taskDates(record, schedule);
        return { record, schedule, ...dates, bucket };
      })
      .sort((a, b) =>
        compareKeys(
          [a.dueDate || "9999-12-31", a.record.created_at || "", String(a.record.id)],
          [b.dueDate || "9999-12-31", b.record.created_at || "", String(b.record.id)],
        ),
      );
    for (const task of bucket.incomplete) incompleteById.set(task.record.id, task);
  }

  // 進行中の Task の最新の進捗（Work Receipt）。
  const receiptsByTask = new Map();
  for (const receipt of listOf("workReceipts")) {
    const task = incompleteById.get(text(receipt.task_id));
    if (!task || text(task.record.state) !== "doing") continue;
    if (!receiptsByTask.has(task.record.id)) receiptsByTask.set(task.record.id, []);
    receiptsByTask.get(task.record.id).push(receipt);
  }
  for (const [taskId, receipts] of receiptsByTask) {
    receiptsByTask.set(
      taskId,
      receipts.sort(compareLatestReceipts).slice(0, TASKEN_VIEW_PROGRESS_LIMIT),
    );
  }

  // 参照先の見え方。View の中に出ている物だけを結ぶ（消えた物・完了した物は結ばない）。
  const noteById = new Map(notes.map((note) => [note.id, note]));
  const documentById = new Map(documents.map((document) => [document.id, document]));
  const chatRefById = new Map(chatRefs.map((resource) => [resource.id, resource]));
  const noteBucket = new Map();
  for (const bucket of orderedBuckets)
    for (const note of bucket.notes) noteBucket.set(note.id, bucket);
  function targetOf(type, id) {
    if (type === "task" && incompleteById.has(id)) {
      const task = incompleteById.get(id);
      return {
        kind: "task",
        id,
        title: text(task.record.title) || "（無題）",
        path: themePathOf(task.bucket),
      };
    }
    if (type === "note" && noteById.has(id)) {
      const note = noteById.get(id);
      const mode = noteMode.get(id)?.mode;
      return {
        kind: "note",
        id,
        title: text(note.title) || "（無題）",
        path: mode === "doc" ? docPaths.get(`note:${id}`) : themePathOf(noteBucket.get(id)),
      };
    }
    if (type === "document" && documentById.has(id)) {
      return {
        kind: "document",
        id,
        title: text(documentById.get(id).title) || "（無題）",
        path: docPaths.get(`document:${id}`),
      };
    }
    if (type === "resource" && chatRefById.has(id)) {
      return {
        kind: "chat_ref",
        id,
        title: text(chatRefById.get(id).title) || "（無題）",
        path: null,
      };
    }
    return null;
  }
  const referencesByTask = new Map();
  const pushReference = (taskId, target) => {
    if (!target) return;
    if (!referencesByTask.has(taskId)) referencesByTask.set(taskId, new Map());
    referencesByTask.get(taskId).set(`${target.kind}:${target.id}`, target);
  };
  for (const reference of listOf("references")) {
    if (text(reference.status) && text(reference.status) !== "asserted") continue;
    const sourceType = text(reference.source_type || reference.subject?.type);
    const sourceId = text(reference.source_id || reference.subject?.id);
    const targetType = text(reference.target_type || reference.object?.type);
    const targetId = text(reference.target_id || reference.object?.id);
    if (sourceType === "task" && incompleteById.has(sourceId)) {
      pushReference(sourceId, targetOf(targetType, targetId));
    }
    if (targetType === "task" && incompleteById.has(targetId)) {
      pushReference(targetId, targetOf(sourceType, sourceId));
    }
  }
  for (const document of documents) {
    if (incompleteById.has(text(document.task_id))) {
      pushReference(text(document.task_id), targetOf("document", document.id));
    }
  }

  function taskModel(task, visited) {
    const { record, schedule } = task;
    const state = text(record.state) || "todo";
    const { summary, remainder } = descriptionParts(record);
    const facts = taskTimeFacts(record, schedule, task);
    const references = [...(referencesByTask.get(record.id)?.values() || [])].sort(
      (a, b) =>
        compareText(a.kind, b.kind) || compareText(a.title, b.title) || compareText(a.id, b.id),
    );
    const checklist = [...(Array.isArray(record.checklist_items) ? record.checklist_items : [])]
      .sort(
        (a, b) =>
          Number(a?.sort_order || 0) - Number(b?.sort_order || 0) ||
          compareText(String(a?.id || ""), String(b?.id || "")),
      )
      .map((item) => ({ title: oneLine(item?.title), done: Boolean(item?.done) }))
      .filter((item) => item.title);
    const attachments = (Array.isArray(record.images) ? record.images : [])
      .map((image) => text(image?.file_name))
      .filter(Boolean);
    const progress = (receiptsByTask.get(record.id) || []).map((receipt) => {
      const ms = taskenViewInstantOf(receipt.reported_at);
      return {
        id: String(receipt.id),
        at: ms === null ? "" : taskenViewDateTimeOf(ms),
        by: oneLine(receipt.executor_label),
        summary: truncate(oneLine(receipt.summary), 200),
      };
    });
    const children = [];
    for (const child of task.children || []) {
      if (visited.has(child.record.id)) continue;
      visited.add(child.record.id);
      children.push(taskModel(child, visited));
    }
    return {
      id: String(record.id),
      title: oneLine(record.title) || "（無題）",
      state,
      stateLabel: STATE_LABELS[state] || state,
      due: facts.due,
      planned: facts.planned,
      reminders: facts.reminders,
      placeReminder: facts.placeReminder,
      references,
      summary,
      // 概要（最初の段落の 160 文字）に出し切れなかった説明。
      description: remainder,
      checklist,
      attachments,
      progress,
      children,
    };
  }

  const models = new Map();
  const docModels = [];
  const themeIndexRows = [];
  const allFocus = [];
  for (const bucket of orderedBuckets) {
    // 親子：同じ束の中で、親も未完了のときだけ子を親の下にぶら下げる。
    const topLevel = [];
    for (const task of bucket.incomplete) task.children = [];
    for (const task of bucket.incomplete) {
      const parent = task.record.parent_task_id
        ? incompleteById.get(task.record.parent_task_id)
        : undefined;
      if (parent && parent !== task && parent.bucket === bucket) parent.children.push(task);
      else topLevel.push(task);
    }
    const visited = new Set();
    const tasks = topLevel.map((task) => {
      visited.add(task.record.id);
      return taskModel(task, visited);
    });
    const path = themePathOf(bucket);
    const noteModels = [...bucket.notes]
      .sort(
        (a, b) =>
          compareText(text(a.title), text(b.title)) || compareText(String(a.id), String(b.id)),
      )
      .map((note) => {
        const entry = noteMode.get(note.id);
        const base = { id: String(note.id), title: oneLine(note.title) || "（無題）" };
        if (entry.mode === "canonical") {
          return { ...base, mode: "canonical", href: canonicalHref(entry.binding, bucket) };
        }
        if (entry.mode === "doc")
          return { ...base, mode: "doc", path: docPaths.get(`note:${note.id}`) };
        return {
          ...base,
          mode: "inline",
          body: String(note.body_markdown || "")
            .replace(/\r\n?/g, "\n")
            .replace(/\s+$/, ""),
        };
      });
    const documentModels = [...bucket.documents]
      .sort(
        (a, b) =>
          compareText(text(a.title), text(b.title)) || compareText(String(a.id), String(b.id)),
      )
      .map((document) => {
        const owner = document.task_id ? allTaskById.get(document.task_id) : undefined;
        return {
          id: String(document.id),
          title: oneLine(document.title) || "（無題）",
          path: docPaths.get(`document:${document.id}`),
          ownerTaskTitle: owner ? oneLine(owner.title) || "（無題）" : "",
          // 持ち主の Task が完了・中止なら、その印（docs/ の側と同じ）。未完了なら空。
          ownerTaskClosedLabel: closedLabelOf(owner),
        };
      });
    const chatRefModels = [...bucket.chatRefs]
      .map((resource) => {
        const ms =
          taskenViewInstantOf(resource.captured_at) ?? taskenViewInstantOf(resource.created_at);
        return {
          id: String(resource.id),
          title: oneLine(resource.title) || "（無題）",
          at: ms === null ? "" : taskenViewDateTimeOf(ms),
          sortAt: ms ?? 0,
        };
      })
      .sort((a, b) => b.sortAt - a.sortAt || compareText(a.id, b.id))
      .map(({ sortAt: _sortAt, ...rest }) => rest);
    // content_updated_at：このファイルに属する記録の updated_at の最大。完了した Task も
    // 数える（完了してこのファイルから外れたことも中身の変化なので）。docs/ へのリンクは
    // 題名しか出さないので、リンク先の記録は数えない（長いノートの編集で Theme の
    // ファイルまで書き換えないため）。
    const owned = [
      ...(bucket.theme ? [bucket.theme] : []),
      ...bucket.allTasks,
      ...bucket.incomplete.map((task) => task.schedule).filter(Boolean),
      ...bucket.incomplete.flatMap((task) => receiptsByTask.get(task.record.id) || []),
      ...bucket.notes.filter((note) => noteMode.get(note.id)?.mode !== "doc"),
      ...bucket.chatRefs,
    ];
    models.set(path, {
      kind: "theme",
      path,
      frontMatter: {
        id: bucket.theme ? String(bucket.theme.id) : "inbox",
        title: bucket.title,
        status: bucket.theme ? text(bucket.theme.status) || null : null,
        content_updated_at: maxIso(owned),
      },
      heading: bucket.heading,
      description: bucket.theme ? String(bucket.theme.description || "").trim() : "",
      openCount: bucket.incomplete.length,
      tasks,
      notes: noteModels,
      documents: documentModels,
      chatRefs: chatRefModels,
    });

    const overdue = bucket.incomplete.filter((task) => task.dueDate && task.dueDate < day);
    themeIndexRows.push({
      id: bucket.theme ? String(bucket.theme.id) : "inbox",
      title: bucket.heading,
      status: bucket.theme
        ? THEME_STATUS_LABELS[text(bucket.theme.status)] || text(bucket.theme.status)
        : "",
      path,
      openCount: bucket.incomplete.length,
      overdueCount: overdue.length,
    });
    for (const task of bucket.incomplete) allFocus.push({ task, path, themeTitle: bucket.heading });

    for (const note of bucket.notes) {
      if (noteMode.get(note.id)?.mode !== "doc") continue;
      docModels.push({
        kind: "note",
        path: docPaths.get(`note:${note.id}`),
        frontMatter: {
          id: String(note.id),
          title: oneLine(note.title) || "（無題）",
          status: null,
          content_updated_at: maxIso([note]),
        },
        title: oneLine(note.title) || "（無題）",
        themeTitle: bucket.heading,
        themePath: path,
        ownerTask: null,
        body: String(note.body_markdown || "")
          .replace(/\r\n?/g, "\n")
          .replace(/\s+$/, ""),
      });
    }
    for (const document of bucket.documents) {
      const owner = document.task_id ? allTaskById.get(document.task_id) : undefined;
      const ownerIncomplete = owner ? incompleteById.get(owner.id) : undefined;
      docModels.push({
        kind: "document",
        path: docPaths.get(`document:${document.id}`),
        frontMatter: {
          id: String(document.id),
          title: oneLine(document.title) || "（無題）",
          status: null,
          content_updated_at: maxIso([document]),
        },
        title: oneLine(document.title) || "（無題）",
        themeTitle: bucket.heading,
        themePath: path,
        ownerTask: owner
          ? {
              id: String(owner.id),
              title: oneLine(owner.title) || "（無題）",
              // 持ち主の Task が完了していれば、Theme のファイルには出ていない。
              open: Boolean(ownerIncomplete),
              closedLabel: closedLabelOf(owner),
            }
          : null,
        body:
          document.html === null || document.html === undefined
            ? "（本文ファイルを読めませんでした）"
            : taskenViewHtmlToText(document.html),
      });
    }
  }
  docModels.sort((a, b) => compareText(a.path, b.path));

  // 完了の保管（#852）。窓（当月＋前 2 か月）だけが時計に依る。各月の中身は時計に依らない。
  const archiveModels = buildCompletedArchives({
    buckets: [...buckets.values()].sort(compareBuckets),
    visiblePaths: new Set(orderedBuckets.map(themePathOf)),
    themePathOf,
    documents,
    docPaths,
    firstMonth: shiftMonth(day, 1 - TASKEN_VIEW_ARCHIVE_MONTHS),
  });

  // index の Focus（日付で区切る。ここだけが時計に依る）。
  const soonEnd = addDays(day, TASKEN_VIEW_DUE_SOON_DAYS);
  const focusEntry = ({ task, path, themeTitle }, extra) => ({
    id: String(task.record.id),
    title: oneLine(task.record.title) || "（無題）",
    themeTitle,
    path,
    ...extra,
  });
  const byDue = (a, b) =>
    compareText(a.task.dueDate, b.task.dueDate) ||
    compareText(String(a.task.record.id), String(b.task.record.id));
  const focus = {
    overdue: allFocus
      .filter(({ task }) => task.dueDate && task.dueDate < day)
      .sort(byDue)
      .map((entry) => focusEntry(entry, { due: entry.task.dueDate })),
    dueSoon: allFocus
      .filter(({ task }) => task.dueDate && task.dueDate >= day && task.dueDate <= soonEnd)
      .sort(byDue)
      .map((entry) => focusEntry(entry, { due: entry.task.dueDate })),
    reminders: allFocus
      .map((entry) => ({
        entry,
        facts: taskTimeFacts(entry.task.record, entry.task.schedule, entry.task),
      }))
      .filter(({ facts }) => facts.reminders.length > 0)
      .sort(
        (a, b) =>
          compareText(a.facts.reminders[0], b.facts.reminders[0]) ||
          compareText(String(a.entry.task.record.id), String(b.entry.task.record.id)),
      )
      .map(({ entry, facts }) => focusEntry(entry, { reminder: facts.reminders.join("・") })),
  };

  const marks = snapshot.marks || {};
  models.set(TASKEN_VIEW_INDEX_FILE, {
    kind: "index",
    path: TASKEN_VIEW_INDEX_FILE,
    marks: {
      source_as_of: marks.sourceAsOf || null,
      source_watermark: marks.sourceWatermark || "",
      publisher_device: marks.publisherDevice || "",
    },
    today: day,
    focus,
    themes: themeIndexRows,
    docs: docModels.map((doc) => ({
      id: doc.frontMatter.id,
      kind: doc.kind,
      title: doc.title,
      path: doc.path,
      themeTitle: doc.themeTitle,
    })),
    // 完了の保管（completed/YYYY-MM.md）。出すファイルだけを、新しい月から結ぶ。
    completedArchives: archiveModels.map((archive) => ({
      path: archive.path,
      title: archive.month,
      count: archive.count,
    })),
  });

  // 並び：index → themes → docs → completed（新しい月から）。
  const ordered = new Map();
  ordered.set(TASKEN_VIEW_INDEX_FILE, models.get(TASKEN_VIEW_INDEX_FILE));
  for (const [path, model] of models) if (model.kind === "theme") ordered.set(path, model);
  for (const doc of docModels) ordered.set(doc.path, doc);
  for (const archive of archiveModels) ordered.set(archive.path, archive);
  return ordered;
}

/**
 * 完了の保管の内容モデル（#852）。月（completed_at を +09:00 で読んだ YYYY-MM）が
 * firstMonth 以降の完了（done）の Task を、月ごとの 1 ファイルに畳む。
 * - 窓の上の端は切らない（別の端末の時計が進んでいて、completed_at が来月になって
 *   いても落とさない）。
 * - 月の中は Theme ごと（index の Theme の並び。Theme なし・個人業務は最後）、
 *   Theme の中は完了の新しい順（同じ時刻は ID の順）。
 * - 載せるのは月の中で完了の新しい方から TASKEN_VIEW_ARCHIVE_MONTH_LIMIT 件まで。
 * - content_updated_at は載せた Task の updated_at の最大。Theme の見出しと文書への
 *   リンクは題名しか出さないので、Theme と文書の記録は数えない（Theme の状態を
 *   変えただけで保管まで書き換えないため。docs/ へのリンクと同じ扱い）。
 */
function buildCompletedArchives({
  buckets,
  visiblePaths,
  themePathOf,
  documents,
  docPaths,
  firstMonth,
}) {
  const documentsByTask = new Map();
  for (const document of documents) {
    const taskId = text(document.task_id);
    if (!taskId) continue;
    if (!documentsByTask.has(taskId)) documentsByTask.set(taskId, []);
    documentsByTask.get(taskId).push(document);
  }
  const bucketRank = new Map(buckets.map((bucket, index) => [bucket, index]));
  const byMonth = new Map();
  for (const bucket of buckets) {
    for (const record of bucket.allTasks) {
      if (text(record.state) !== "done") continue;
      const completedMs = taskenViewInstantOf(record.completed_at);
      if (completedMs === null) continue;
      const month = taskenViewDateOf(completedMs).slice(0, 7);
      if (month < firstMonth) continue;
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month).push({ record, bucket, completedMs });
    }
  }
  const newestFirst = (a, b) =>
    b.completedMs - a.completedMs || compareText(String(a.record.id), String(b.record.id));
  return [...byMonth.keys()]
    .sort()
    .reverse()
    .map((month) => {
      const all = byMonth.get(month).sort(newestFirst);
      const listed = all.slice(0, TASKEN_VIEW_ARCHIVE_MONTH_LIMIT);
      const groups = new Map();
      for (const entry of listed) {
        if (!groups.has(entry.bucket)) groups.set(entry.bucket, []);
        groups.get(entry.bucket).push(entry);
      }
      const path = taskenViewCompletedPath(month);
      return {
        kind: "completed",
        path,
        month,
        frontMatter: {
          id: `completed-${month}`,
          title: `${month} に完了した Task`,
          status: null,
          content_updated_at: maxIso(listed.map((entry) => entry.record)),
        },
        count: all.length,
        omitted: all.length - listed.length,
        groups: [...groups.entries()]
          .sort(([a], [b]) => bucketRank.get(a) - bucketRank.get(b))
          .map(([bucket, entries]) => {
            const themePath = themePathOf(bucket);
            return {
              id: bucket.theme ? String(bucket.theme.id) : "inbox",
              title: bucket.heading,
              // Theme なしの置き場は、未完了などが無ければファイルが無い（結ばない）。
              path: visiblePaths.has(themePath) ? themePath : null,
              tasks: entries.sort(newestFirst).map(({ record, completedMs }) => ({
                id: String(record.id),
                title: oneLine(record.title) || "（無題）",
                completedAt: taskenViewDateTimeOf(completedMs),
                note: truncate(oneLine(record.completion_note), TASKEN_VIEW_COMPLETION_NOTE_CHARS),
                summary: descriptionParts(record).summary,
                documents: (documentsByTask.get(String(record.id)) || [])
                  .map((document) => ({
                    id: String(document.id),
                    title: oneLine(document.title) || "（無題）",
                    path: docPaths.get(`document:${document.id}`) || null,
                  }))
                  .sort((a, b) => compareText(a.title, b.title) || compareText(a.id, b.id)),
              })),
            };
          }),
      };
    });
}

/**
 * 正本 Markdown へのリンク（View/themes/ から見た相対）。ルート相対の結び付け（#814）は
 * そのまま、絶対パスの結び付けは Theme の Notes の置き場を仮定する（#811 と同じ）。
 */
function canonicalHref(binding, bucket) {
  const ref = canonicalMarkdownBindingRef(binding);
  const fileName =
    text(binding.file_name) ||
    text(ref ? ref.relative_path : binding.canonical_path)
      .split(/[\\/]/)
      .pop() ||
    "";
  if (ref) {
    const folder = ref.relative_path.split("/").slice(0, -1).join("/");
    return folder ? `../../${folder}/${fileName}` : `../../${fileName}`;
  }
  const folder = bucket.theme
    ? `../../Themes/${safeFolderSegment(bucket.theme.code || bucket.theme.id, "theme")}/Notes`
    : "../../Inbox/Notes";
  return `${folder}/${fileName}`;
}
