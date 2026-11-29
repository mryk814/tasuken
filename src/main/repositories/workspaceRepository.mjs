import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  artifactSourceEntityTypes,
  assertEntityType,
  assertItemParentAcyclic,
  hasPath,
  isKnowledgeDirectionalRelationType,
  normalizeEntity,
  withoutRetiredAiVisibility,
  normalizeTaskAssignment,
  validateEntity,
  workspaceEntityTypes,
} from "./domain.mjs";
import { normalizeDueNotificationTimes } from "../../shared/taskNotifications.ts";
import {
  TASKEN_ROOT_KIND_PREFERENCES,
  normalizeTaskenRootKindPreference,
} from "../../shared/taskenRoot.mjs";
import { applyRepositoryDeletePolicy } from "./repositoryDeletePolicy.mjs";
import { migratePublishedFeedNotes } from "./feedPostMigration.mjs";
import {
  assertSyncPacket,
  isRetiredSyncPacket,
  isUnknownEntityTypePacket,
  parseSyncOpId,
  retiredSyncEnvelope,
  syncConfirmationMismatch,
  syncOpId,
  syncOpIdOf,
} from "./syncPacketContract.mjs";
import {
  derivedRootMetaKey,
  derivedRootRevisionId,
  isDerivedRootPacket,
} from "./derivedRecords.mjs";
import { normalizeAgentWorkRecord } from "../../shared/contracts/task/public.ts";
import {
  isPersonalDefaultTheme,
  isThemeDeletable,
  PERSONAL_DEFAULT_THEME_ID,
  planPersonalDefaultTheme,
} from "../../shared/personalTheme.mjs";
import { validateRepositoryGraph } from "./repositoryGraphPolicy.mjs";
import {
  collectionKeyForEntityType,
  legacyThemeFieldsForEntityType,
  themeFieldForEntityType,
} from "../../shared/entityRegistry.mjs";
import {
  buildActivityEvent,
  migrateChangeEvent,
  normalizeActivityEvent,
  activityEventDedupeKey,
} from "../../shared/activityEvent.mjs";
import {
  buildActivityRootRegistry,
  publicActivityRootStatus,
} from "../../shared/activityRootRegistry.mjs";
import {
  normalizeReferenceAssertion,
  referenceAssertionIdentity,
} from "../../shared/relationAssertion.mjs";
import { TASKEN_MOBILE_SCOPES } from "../../shared/contracts/mobile/public.mjs";

const SCHEMA_VERSION = 7;
const MOBILE_DEVICE_SCOPES = Object.freeze(Object.values(TASKEN_MOBILE_SCOPES));

const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();

// 索引の式。壊れたJSONの行があっても索引の作成・更新が失敗しないよう json_valid で守る。
// 問い合わせ側も同じ式を使わないと、SQLiteは索引を使えない。
const CHANGE_EVENT_JSON_SQL = "CASE WHEN json_valid(data_json) THEN data_json END";
const CHANGE_EVENT_DEDUPE_KEY_SQL = `json_extract(${CHANGE_EVENT_JSON_SQL}, '$.metadata.dedupe_key')`;
const CHANGE_EVENT_COMMAND_ID_SQL = `json_extract(${CHANGE_EVENT_JSON_SQL}, '$.command_id')`;
// String.prototype.trim が落とす空白（WhiteSpaceとLineTerminator）。
const JS_TRIM_CHARACTERS_SQL =
  "char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)";
// activityEventDedupeKey が保存済みの metadata.dedupe_key をそのまま返さない行。
const CHANGE_EVENT_IRREGULAR_DEDUPE_KEY_SQL = [
  `json_type(${CHANGE_EVENT_JSON_SQL}, '$.metadata.dedupe_key') IS NOT 'text'`,
  `trim(${CHANGE_EVENT_DEDUPE_KEY_SQL}, ${JS_TRIM_CHARACTERS_SQL}) = ''`,
  `${CHANGE_EVENT_DEDUPE_KEY_SQL} <> trim(${CHANGE_EVENT_DEDUPE_KEY_SQL}, ${JS_TRIM_CHARACTERS_SQL})`,
].join(" OR ");
// 画面が日付の範囲や作業のSessionで来歴を読むための式（#755 束0b）。
const CHANGE_EVENT_OCCURRED_AT_SQL = `json_extract(${CHANGE_EVENT_JSON_SQL}, '$.occurred_at')`;
const CHANGE_EVENT_CHANGED_AT_SQL = `json_extract(${CHANGE_EVENT_JSON_SQL}, '$.changed_at')`;
const CHANGE_EVENT_SESSION_ID_SQL = `json_extract(${CHANGE_EVENT_JSON_SQL}, '$.origin.session_id')`;
// occurred_at が日付で始まる文字列でない行。範囲で絞れないので、いつも候補に入れる。
const CHANGE_EVENT_IRREGULAR_TIME_SQL = [
  `json_type(${CHANGE_EVENT_JSON_SQL}, '$.occurred_at') IS NOT 'text'`,
  `${CHANGE_EVENT_OCCURRED_AT_SQL} NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'`,
].join(" OR ");
const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_PREFIX_PATTERN = /^\d{4}-\d{2}-\d{2}/;

function calendarDateValue(value, label) {
  const date = typeof value === "string" ? value : "";
  const parsed = Date.parse(`${date}T00:00:00.000Z`);
  if (
    !CALENDAR_DATE_PATTERN.test(date) ||
    !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().slice(0, 10) !== date
  )
    throw new Error(`来歴を読む${label}の日付が不正です（YYYY-MM-DD）。`);
  return parsed;
}

function shiftedCalendarDate(epochMs, days) {
  return new Date(epochMs + days * 86_400_000).toISOString().slice(0, 10);
}

// list() は idx_entities_type_updated を逆向きに読むので、updated_at の新しい順、同時刻なら
// rowid の大きい順になる。索引で引いた行も同じ並びにする（同時刻の重複判定で同じ1件を選ぶため）。
function newestRowFirst(left, right) {
  if (left.updated_at === right.updated_at) return right.__rowid - left.__rowid;
  return left.updated_at < right.updated_at ? 1 : -1;
}

function parseRow(row) {
  if (!row) return null;
  const entity = {
    ...JSON.parse(row.data_json),
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
    device_id: row.device_id,
    source: row.source,
    version: row.version,
  };
  return row.entity_type === "reference"
    ? normalizeReferenceAssertion(entity, { legacyRead: true })
    : entity;
}

function parseMobileDeviceRow(row) {
  if (!row) return null;
  let scopes;
  try {
    scopes = JSON.parse(row.scopes_json);
  } catch {
    throw new Error("Mobile device scopes are invalid");
  }
  if (!Array.isArray(scopes) || scopes.some((scope) => !MOBILE_DEVICE_SCOPES.includes(scope))) {
    throw new Error("Mobile device scopes are invalid");
  }
  return {
    id: row.id,
    label: row.label,
    tokenHash: row.token_hash,
    scopes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    version: row.version,
  };
}

function contentOf(entity) {
  const { id, created_at, updated_at, deleted_at, device_id, source, version, ...data } = entity;
  return data;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** キー順に依存せずに比較する。 */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * 同期で届いたReceiptが、いま持っている内容と実質同じか。
 * 版と更新時刻は同期のたびに変わるため比較しない。
 */
function sameReceiptPayload(local, incoming) {
  const strip = (entity) => {
    const copy = { ...(entity || {}) };
    delete copy.version;
    delete copy.updated_at;
    return stableJson(copy);
  };
  return strip(local) === strip(incoming);
}

/**
 * 同期で届いたTaskは、送った端末が保存のときに同じ割り当ての正規化と守りを通したもの、
 * または本人が競合の解決で選んだもの。受け手がもう一度守りをかけると、正しい差分を
 * 「作業中の再割当」として断り、その端末は同じ差分で永久に止まる（画面の無いNAS replicaは
 * 自分で解決もできない）。Snapshotなどの取り込みも、控えの委任の値をそのまま戻す（#755 束10b から
 * 担当と作業の状態は書かないので、取り込みで初期化も拒否もしない。値は残す）。
 */
function normalizeImportedTask(input) {
  return input;
}

/** 直接の書き込みを一度だけ有効にした印（#755 束10a。enableAiDirectWriteOnce）。端末ごとで同期しない。 */
const AI_DIRECT_WRITE_DEFAULT_MARK = "ai_direct_write_default_v1";

/** ルートの外の指定（Theme の storage_root・日誌の個別指定）の知らせを済ませた印（#810）。端末ごとで同期しない。 */
const OUTSIDE_ROOT_NOTICE_MARK = "outside_root_notice_v1";

/** 次の起動でファイルを縮める（VACUUM）印。端末ごとの印で、同期には載せない。 */
const COMPACTION_MARK = "compaction_requested_v1";

/** 古い会話（agent_session）を主語か目的語に持つ結び付けか。読めない古い形は欄をそのまま見る。 */
function referenceTouchesAgentSession(reference) {
  try {
    const { subject, object } = referenceAssertionIdentity(reference);
    return subject.type === "agent_session" || object.type === "agent_session";
  } catch {
    return [
      reference?.subject?.type,
      reference?.object?.type,
      reference?.source_type,
      reference?.target_type,
    ].includes("agent_session");
  }
}

function retiredExportMarkKey(name) {
  if (!/^[a-z][a-z_]{0,40}$/.test(String(name))) throw new Error("切る前の控えの名前が不正です。");
  return `retired_export_${name}_v1`;
}

function automaticSnapshotGenerations(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 5;
  return Math.max(1, Math.min(20, Math.round(parsed)));
}

export class WorkspaceDatabase {
  constructor(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new Database(filePath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
    this.ensurePerformanceIndexes();
    this.ensureSyncOpLedger();
    this.deviceId = this.ensureMeta("device_id", uuid());
    this.workspaceId = this.ensureMeta("workspace_id", uuid());
    this.ensureMeta("theme_mode", "light");
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const current = Number(
      this.db.prepare("SELECT value FROM workspace_meta WHERE key = 'schema_version'").get()
        ?.value || 0,
    );
    if (current > SCHEMA_VERSION) {
      throw new Error(`DB schema version ${current}は、このアプリでは読み込めません。`);
    }
    const migrations = [
      {
        version: 1,
        up: () =>
          this.db.exec(`
          CREATE TABLE IF NOT EXISTS entities (
            entity_type TEXT NOT NULL,
            id TEXT NOT NULL,
            data_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            device_id TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'manual',
            version INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (entity_type, id)
          );

          CREATE INDEX IF NOT EXISTS idx_entities_type_updated
            ON entities(entity_type, updated_at);
          CREATE INDEX IF NOT EXISTS idx_entities_deleted
            ON entities(entity_type, deleted_at);

          CREATE TABLE IF NOT EXISTS plan_revisions (
            id TEXT PRIMARY KEY,
            item_id TEXT NOT NULL,
            changed_at TEXT NOT NULL,
            changed_by_device_id TEXT NOT NULL,
            old_json TEXT NOT NULL,
            new_json TEXT NOT NULL,
            reason TEXT,
            related_note_id TEXT,
            created_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_plan_revisions_item
            ON plan_revisions(item_id, changed_at DESC);
        `),
      },
      {
        version: 2,
        up: () =>
          this.db.exec(`
          CREATE TABLE IF NOT EXISTS sync_entity_heads (
            entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            revision_id TEXT NOT NULL,
            PRIMARY KEY (entity_type, entity_id)
          );

          CREATE TABLE IF NOT EXISTS sync_outbox (
            change_id TEXT PRIMARY KEY,
            device_sequence INTEGER NOT NULL UNIQUE,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            published_at TEXT
          );

          CREATE TABLE IF NOT EXISTS sync_device_cursors (
            device_id TEXT PRIMARY KEY,
            last_sequence INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS sync_conflicts (
            id TEXT PRIMARY KEY,
            entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            local_revision_id TEXT NOT NULL,
            incoming_revision_id TEXT NOT NULL,
            packet_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(entity_type, entity_id)
          );
        `),
      },
      {
        version: 3,
        up: () => {
          // Activity migration is intentionally idempotent. The old columns
          // remain in data_json so snapshots and older readers retain access
          // to the original record while structured fields become canonical.
          const rows = this.db
            .prepare("SELECT * FROM entities WHERE entity_type = 'change_event'")
            .all();
          const target = this.db.prepare("SELECT * FROM entities WHERE entity_type = ? AND id = ?");
          const update = this.db.prepare(
            "UPDATE entities SET data_json = ? WHERE entity_type = 'change_event' AND id = ?",
          );
          for (const row of rows) {
            const event = parseRow(row);
            const after = (() => {
              if (event.after_json && typeof event.after_json === "object") return event.after_json;
              try {
                return event.after_json ? JSON.parse(event.after_json) : null;
              } catch {
                return null;
              }
            })();
            const targetRow = after || target.get(event.entity_type, event.entity_id);
            // after_json is already a plain entity. Only SQLite rows need
            // parseRow; parsing the plain object used to throw during v3.
            const entity = after || (targetRow ? parseRow(targetRow) : null);
            const migrated = migrateChangeEvent(event, { entity });
            update.run(JSON.stringify(contentOf(migrated)), event.id);
          }
        },
      },
      {
        version: 4,
        up: () =>
          this.db.exec(`
          CREATE TABLE IF NOT EXISTS transcription_operations (
            operation_id TEXT PRIMARY KEY,
            artifact_id TEXT NOT NULL,
            revision_id TEXT NOT NULL,
            attempt_key TEXT NOT NULL UNIQUE,
            preview_fingerprint TEXT NOT NULL,
            status TEXT NOT NULL,
            lease_token TEXT,
            lease_expires_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(artifact_id, revision_id)
          );

          CREATE INDEX IF NOT EXISTS idx_transcription_operations_artifact
            ON transcription_operations(artifact_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_transcription_operations_lease
            ON transcription_operations(status, lease_expires_at);
        `),
      },
      {
        version: 5,
        up: () =>
          this.db.exec(`
          CREATE TABLE IF NOT EXISTS mobile_devices (
            id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            scopes_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL DEFAULT '',
            revoked_at TEXT NOT NULL DEFAULT '',
            deleted_at TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            source TEXT NOT NULL DEFAULT 'pairing'
          );

          CREATE INDEX IF NOT EXISTS idx_mobile_devices_active
            ON mobile_devices(revoked_at, updated_at DESC);
        `),
      },
      {
        // #501 で文字起こしの実行を撤去した。終わらないまま残る queued / processing は
        // failed / provider_failure で終端し、原音と完了済みの履歴は消さない。
        // 新しい文字起こしが要るなら、外部ツールの成果物を取り込む契約を先に設計する。
        // 未定義の自動 Import 経路は作らない。
        version: 6,
        up: () => {
          const retiredAt = new Date().toISOString();
          const rows = this.db
            .prepare("SELECT * FROM entities WHERE entity_type IN ('artifact', 'capture_entry')")
            .all();
          const update = this.db.prepare(
            "UPDATE entities SET data_json = ? WHERE entity_type = ? AND id = ?",
          );
          for (const row of rows) {
            const entity = parseRow(row);
            if (!Array.isArray(entity.transcription_revisions)) continue;
            let changed = false;
            const revisions = entity.transcription_revisions.map((value) => {
              if (!value || typeof value !== "object" || Array.isArray(value)) return value;
              if (value.status !== "queued" && value.status !== "processing") return value;
              changed = true;
              return {
                ...value,
                status: "failed",
                raw_text: "",
                started_at:
                  typeof value.started_at === "string" && value.started_at
                    ? value.started_at
                    : retiredAt,
                completed_at: retiredAt,
                error_code: "provider_failure",
              };
            });
            if (!changed) continue;
            update.run(
              JSON.stringify(
                contentOf({
                  ...entity,
                  transcription_status: "failed",
                  transcription_revisions: revisions,
                }),
              ),
              row.entity_type,
              entity.id,
            );
          }
          this.db.exec("DROP TABLE IF EXISTS transcription_operations");
        },
      },
      {
        version: 7,
        up: () => {
          // 自分の投稿はFeed専用の正本へ移す。投稿IDは移行前の投稿IDと同じにし、
          // 反応・返信・会話の対応を保つ。元のNoteは論理削除で残す。
          // save系はthis.deviceIdを使うため、移行前に既存値（なければ新規）を確定する。
          this.deviceId = this.ensureMeta("device_id", uuid());
          migratePublishedFeedNotes(this);
        },
      },
    ];
    const applyMigrations = this.db.transaction(() => {
      for (const migration of migrations) {
        if (migration.version <= current) continue;
        migration.up();
        this.db
          .prepare(
            `
          INSERT INTO workspace_meta(key, value) VALUES('schema_version', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `,
          )
          .run(String(migration.version));
      }
    });
    applyMigrations();
  }

  /**
   * 読み取りを速くするための索引。行の中身（保存形式）は変えず、schema_versionも上げない。
   * versionを上げると、旧版のアプリがmigrate()で新しいversionを拒んでDBを開けなくなる。
   * 索引は起動ごとに「なければ作る」にとどめ、旧版で開いてもSQLiteがそのまま保守する。
   *
   * - sync_outbox: payload_json（1件数KB〜）の後ろにpublished_atがあり、未公開件数や
   *   一覧のたびに全payloadのoverflow pageを辿っていた。必要な列だけを索引に持つ。
   * - change_event: 保存のたびの重複判定が全Eventを読み直していた。判定に使うキーで引く。
   * - change_event の command_id: Taskの保存・完了やProposalの採用など、Application Commandの
   *   たびに冪等性の確認で全Eventを読み直していた（1回あたり約0.65秒、1コマンドで2回以上）。
   *
   * - change_event の occurred_at・changed_at・origin.session_id: 画面は来歴を全件で受け取らず、
   *   日誌やActivityを開いた時に日付の範囲やSessionで絞って読む（#755 束0b）。その絞り込み用。
   *
   * 作成に失敗しても起動は止めない。索引がないときは従来の全件走査に戻る。
   *
   * CREATE INDEX IF NOT EXISTS は同じ名前の古い定義を残す。式や列を変えるときは名前の版
   * （_v1）を上げ、古い名前をDROPする。そのままだと問い合わせが合わない索引を全件読み、
   * 黙って遅さが戻る。
   */
  ensurePerformanceIndexes() {
    this.performanceIndexes = {
      changeEventDedupe: false,
      changeEventCommandId: false,
      changeEventTime: false,
    };
    try {
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sync_outbox_publish_state_v1
          ON sync_outbox(device_sequence, change_id, published_at);
        CREATE INDEX IF NOT EXISTS idx_change_event_command_id_v1
          ON entities(${CHANGE_EVENT_COMMAND_ID_SQL})
          WHERE entity_type = 'change_event';
        CREATE INDEX IF NOT EXISTS idx_change_event_dedupe_key_v1
          ON entities(${CHANGE_EVENT_DEDUPE_KEY_SQL})
          WHERE entity_type = 'change_event';
        CREATE INDEX IF NOT EXISTS idx_change_event_irregular_dedupe_key_v1
          ON entities(updated_at)
          WHERE entity_type = 'change_event' AND (${CHANGE_EVENT_IRREGULAR_DEDUPE_KEY_SQL});
      `);
      this.performanceIndexes.changeEventDedupe = true;
      this.performanceIndexes.changeEventCommandId = true;
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_change_event_occurred_at_v1
          ON entities(${CHANGE_EVENT_OCCURRED_AT_SQL})
          WHERE entity_type = 'change_event';
        CREATE INDEX IF NOT EXISTS idx_change_event_changed_at_v1
          ON entities(${CHANGE_EVENT_CHANGED_AT_SQL})
          WHERE entity_type = 'change_event';
        CREATE INDEX IF NOT EXISTS idx_change_event_irregular_time_v1
          ON entities(updated_at)
          WHERE entity_type = 'change_event' AND (${CHANGE_EVENT_IRREGULAR_TIME_SQL});
        CREATE INDEX IF NOT EXISTS idx_change_event_session_id_v1
          ON entities(${CHANGE_EVENT_SESSION_ID_SQL})
          WHERE entity_type = 'change_event';
      `);
      this.performanceIndexes.changeEventTime = true;
    } catch (error) {
      console.warn("[tasken-db] 読み取り用の索引を作れませんでした。全件走査で続けます。", error);
    }
  }

  /**
   * 画面が開いた日付の範囲（from〜to、どちらも端末の暦日 YYYY-MM-DD）で読む来歴（削除済みを除く）。
   * workspace:load は来歴を載せない（#734 で全体の読み込みの約9割が change_event だった）。
   *
   * 表示側は queryActivityEvents などで日付を正確に絞り直す（重複判定も日付で絞った後に行う）。
   * ここは前後1日ずつ広げた候補を返す：
   * - occurred_at か changed_at の先頭の日付が範囲に入る行（時差は±1日に収まる）
   * - occurred_at が日付で始まる文字列でない行（範囲で絞れないので、いつも入れる）
   * 並びは list("change_event") と同じ（updated_at の新しい順、同時刻なら rowid の大きい順）。
   */
  listChangeEventsForDates({ from, to } = {}) {
    const fromMs = calendarDateValue(from, "始め");
    const toMs = calendarDateValue(to, "終わり");
    if (fromMs > toMs) throw new Error("来歴を読む範囲の始めが終わりより後です。");
    const lower = shiftedCalendarDate(fromMs, -1);
    const upperExclusive = shiftedCalendarDate(toMs, 2);
    const inRange = (value) =>
      typeof value === "string" && value >= lower && value < upperExclusive;
    if (!this.performanceIndexes?.changeEventTime) {
      return this.list("change_event").filter(
        (event) =>
          inRange(event.occurred_at) ||
          inRange(event.changed_at) ||
          typeof event.occurred_at !== "string" ||
          !DATE_PREFIX_PATTERN.test(event.occurred_at),
      );
    }
    const rows = new Map();
    const collect = (found) => {
      for (const row of found) if (!rows.has(row.__rowid)) rows.set(row.__rowid, row);
    };
    for (const [indexName, expression] of [
      ["idx_change_event_occurred_at_v1", CHANGE_EVENT_OCCURRED_AT_SQL],
      ["idx_change_event_changed_at_v1", CHANGE_EVENT_CHANGED_AT_SQL],
    ]) {
      collect(
        this.db
          .prepare(
            `SELECT *, rowid AS __rowid FROM entities INDEXED BY ${indexName}
             WHERE entity_type = 'change_event' AND deleted_at IS NULL
               AND ${expression} >= ? AND ${expression} < ?`,
          )
          .all(lower, upperExclusive),
      );
    }
    collect(
      this.db
        .prepare(
          `SELECT *, rowid AS __rowid FROM entities INDEXED BY idx_change_event_irregular_time_v1
           WHERE entity_type = 'change_event' AND deleted_at IS NULL
             AND (${CHANGE_EVENT_IRREGULAR_TIME_SQL})`,
        )
        .all(),
    );
    return [...rows.values()].sort(newestRowFirst).map(parseRow);
  }

  /**
   * 作業のSession（origin.session_id）ごとの来歴（削除済みを除く）。並びは list("change_event") と同じ。
   * AI作業の行を開いた時に、そのSessionの分だけを読む（#755 束0b）。
   */
  listChangeEventsForSessions(sessionIds) {
    const ids = [
      ...new Set(
        (Array.isArray(sessionIds) ? sessionIds : []).filter((id) => typeof id === "string" && id),
      ),
    ];
    if (!ids.length) return [];
    const wanted = new Set(ids);
    if (!this.performanceIndexes?.changeEventTime) {
      return this.list("change_event").filter((event) => wanted.has(event.origin?.session_id));
    }
    return this.db
      .prepare(
        `SELECT *, rowid AS __rowid FROM entities INDEXED BY idx_change_event_session_id_v1
         WHERE entity_type = 'change_event' AND deleted_at IS NULL
           AND ${CHANGE_EVENT_SESSION_ID_SQL} IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids))
      .sort(newestRowFirst)
      .map(parseRow)
      .filter((event) => wanted.has(event.origin?.session_id));
  }

  /**
   * activityEventDedupeKeyが一致する最新のEventを返す（削除済みも含む）。
   * 従来の list("change_event", true).find(...) と同じ結果を、索引で引いた候補だけで出す。
   * 候補は「保存済みキーが一致する行」と「保存済みキーをそのまま使えない行」
   * （キーがない・文字列でない・前後に空白がある）。後者はJSの関数でキーを計算し直す。
   */
  findChangeEventByDedupeKey(dedupeKey) {
    if (!this.performanceIndexes?.changeEventDedupe) {
      return (
        this.list("change_event", true).find(
          (candidate) => activityEventDedupeKey(candidate) === dedupeKey,
        ) || null
      );
    }
    const matching = this.db
      .prepare(
        `SELECT *, rowid AS __rowid FROM entities INDEXED BY idx_change_event_dedupe_key_v1
         WHERE entity_type = 'change_event' AND ${CHANGE_EVENT_DEDUPE_KEY_SQL} = ?`,
      )
      .all(dedupeKey);
    const irregular = this.db
      .prepare(
        `SELECT *, rowid AS __rowid FROM entities INDEXED BY idx_change_event_irregular_dedupe_key_v1
         WHERE entity_type = 'change_event' AND (${CHANGE_EVENT_IRREGULAR_DEDUPE_KEY_SQL})`,
      )
      .all();
    // 従来の list() は idx_entities_type_updated を逆向きに読むので、updated_at の新しい順、
    // 同時刻なら rowid の大きい順になる。同じ並びにして、同時刻の行でも同じ1件を選ぶ。
    const newestFirst = (left, right) =>
      left.updated_at === right.updated_at
        ? right.__rowid - left.__rowid
        : left.updated_at < right.updated_at
          ? 1
          : -1;
    return (
      [...matching, ...irregular]
        .sort(newestFirst)
        .map(parseRow)
        .find((candidate) => activityEventDedupeKey(candidate) === dedupeKey) || null
    );
  }

  /**
   * command_id が一致するActivity Event（削除済みを含む）を、list("change_event", true) と
   * 同じ並び（updated_at の新しい順、同時刻なら rowid の大きい順）で返す。
   * 従来の list("change_event", true).filter((event) => event.command_id === commandId) と同じ結果。
   * 呼び出し側は src/shared/activityEvent.mjs の changeEventsForCommand を使う。
   */
  listChangeEventsByCommandId(commandId) {
    // 文字列でないIDは「command_idを持たない行」にも一致しうる（=== undefined）。従来の走査に任せる。
    if (!this.performanceIndexes?.changeEventCommandId || typeof commandId !== "string") {
      return this.list("change_event", true).filter((event) => event.command_id === commandId);
    }
    return this.db
      .prepare(
        `SELECT * FROM entities INDEXED BY idx_change_event_command_id_v1
         WHERE entity_type = 'change_event' AND ${CHANGE_EVENT_COMMAND_ID_SQL} = ?
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(commandId)
      .map(parseRow)
      .filter((event) => event.command_id === commandId);
  }

  /**
   * prefix で始まる command_id の集まり。従来の
   * list("change_event", true).map((event) => String(event.command_id || "")).filter(startsWith)
   * と同じ集合（prefix が空でない文字列のとき）。
   */
  /**
   * あるEntityのChange Event（削除済みを含む）。索引は無く、data_jsonを走査する。
   * AIの直接変更で「AIが作って本人がまだ触っていないか」を確かめるときだけ使う（頻度が低い）。
   */
  listChangeEventsForEntity(recordType, entityId) {
    return this.db
      .prepare(
        `SELECT * FROM entities
         WHERE entity_type = 'change_event'
           AND json_extract(data_json, '$.entity_id') = ?
           AND coalesce(json_extract(data_json, '$.record_type'), json_extract(data_json, '$.entity_type')) = ?
         ORDER BY updated_at, rowid`,
      )
      .all(String(entityId), String(recordType))
      .map(parseRow);
  }

  /** 共有フォルダ同期の競合が、このEntityに未解決で残っているか。 */
  hasSyncConflict(entityType, entityId) {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM sync_conflicts WHERE entity_type = ? AND entity_id = ?")
        .get(String(entityType), String(entityId)),
    );
  }

  changeEventCommandIdsWithPrefix(prefix) {
    if (!this.performanceIndexes?.changeEventCommandId || typeof prefix !== "string" || !prefix) {
      return new Set(
        this.list("change_event", true)
          .map((event) => String(event.command_id || ""))
          .filter((id) => id.startsWith(prefix)),
      );
    }
    // 文字列の比較はUTF-8のバイト順。prefix で始まる文字列はすべて [prefix, prefix + U+10FFFF) に入る。
    return new Set(
      this.db
        .prepare(
          `SELECT DISTINCT ${CHANGE_EVENT_COMMAND_ID_SQL} AS command_id
           FROM entities INDEXED BY idx_change_event_command_id_v1
           WHERE entity_type = 'change_event'
             AND ${CHANGE_EVENT_COMMAND_ID_SQL} >= ? AND ${CHANGE_EVENT_COMMAND_ID_SQL} < ?`,
        )
        .all(prefix, `${prefix}${String.fromCodePoint(0x10ffff)}`)
        .map((row) => String(row.command_id || ""))
        .filter((id) => id.startsWith(prefix)),
    );
  }

  ensureMeta(key, fallback) {
    const existing = this.db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(key);
    if (existing) return existing.value;
    this.db.prepare("INSERT INTO workspace_meta(key, value) VALUES(?, ?)").run(key, fallback);
    return fallback;
  }

  getViewPreferences() {
    const raw = this.ensureMeta(
      "view_preferences",
      JSON.stringify({ schemaVersion: 1, revision: 0, values: {} }),
    );
    try {
      const parsed = JSON.parse(raw);
      const values = isPlainObject(parsed?.values) ? parsed.values : {};
      return {
        schemaVersion: 1,
        revision: Number.isFinite(Number(parsed?.revision)) ? Number(parsed.revision) : 0,
        values,
      };
    } catch {
      return { schemaVersion: 1, revision: 0, values: {} };
    }
  }

  setViewPreference(id, scopeKey, value, schemaVersion) {
    const current = this.getViewPreferences();
    const next = {
      schemaVersion: 1,
      revision: current.revision + 1,
      values: {
        ...current.values,
        [`${id}::${scopeKey || ""}`]: { schemaVersion: Number(schemaVersion) || 1, value },
      },
    };
    this.db
      .prepare(
        `
      INSERT INTO workspace_meta(key, value) VALUES('view_preferences', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
      )
      .run(JSON.stringify(next));
    return {
      id,
      scopeKey: scopeKey || "",
      schemaVersion: Number(schemaVersion) || 1,
      value,
      revision: next.revision,
    };
  }

  getMeta() {
    return {
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      deviceId: this.deviceId,
      themeMode: this.readPreference("themeMode"),
      activeGroups: this.readPreference("activeGroups"),
      entityCount: this.db
        .prepare("SELECT COUNT(*) AS count FROM entities WHERE deleted_at IS NULL")
        .get().count,
      syncPendingCount: this.syncPendingCount(),
      syncConflictCount: this.syncConflictCount(),
    };
  }

  // 種類ごとの数と日付だけを返す。data_json と id は取り出さない（#755 束 0a）。created_at と deleted_at は
  // 索引に無いので、SQLite は行を引く（1.5 万行で約 0.1 秒。ボタンを押した時だけなので索引は足していない）。
  countRecordsByType() {
    return this.db
      .prepare(
        `SELECT entity_type AS type,
                SUM(deleted_at IS NULL) AS count,
                SUM(deleted_at IS NOT NULL) AS deleted,
                MAX(created_at) AS lastCreatedAt
           FROM entities
          GROUP BY entity_type
          ORDER BY entity_type`,
      )
      .all();
  }

  getPreference(key) {
    if (key === "themeMode") return this.ensureMeta("theme_mode", "light");
    if (key === "activeGroups") {
      const value = this.ensureMeta("active_groups", "[]");
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "string") : [];
      } catch {
        return [];
      }
    }
    if (key === "activityLogDirectory") return this.ensureMeta("activity_log_directory", "");
    if (key === "activityLogAutoExportTime")
      return this.ensureMeta("activity_log_auto_export_time", "");
    if (key === "activityLogLastAutoExportDate")
      return this.ensureMeta("activity_log_last_auto_export_date", "");
    if (key === "activityLogLastFinalizedDate")
      return this.ensureMeta("activity_log_last_finalized_date", "");
    if (key === "artifactDirectory") return this.ensureMeta("artifact_directory", "");
    // Tasken ルートの性質（#809）。端末ごとの設定で、auto は場所から判定する。
    if (key === "taskenRootKind")
      return normalizeTaskenRootKindPreference(this.ensureMeta("tasken_root_kind", "auto"));
    if (key === "sharedSyncDirectory") return this.ensureMeta("shared_sync_directory", "");
    if (key === "sharedSyncEnabled")
      return this.ensureMeta("shared_sync_enabled", "false") === "true";
    if (key === "sharedSyncLastAt") return this.ensureMeta("shared_sync_last_at", "");
    if (key === "sharedSyncLastError") return this.ensureMeta("shared_sync_last_error", "");
    if (key === "automaticSnapshotBackupEnabled")
      return this.ensureMeta("automatic_snapshot_backup_enabled", "true") === "true";
    // 画面のアマガエル（#776）。表示の好みなので端末ごとで、同期しない。値が無い時は出す。
    if (key === "animalShown") return this.ensureMeta("animal_shown", "true") === "true";
    // ローカルのAIに直接の書き込みを許すか（#703）。端末ごとの設定で、同期しない。値が無い時は無効だが、
    // Desktopは新しい版の最初の起動で一度だけ有効にする（enableAiDirectWriteOnce。#755 束10a）。
    if (key === "aiDirectWriteEnabled")
      return this.ensureMeta("ai_direct_write_enabled", "false") === "true";
    // View（現在形の射影）をこの端末で書くか（#811）。端末ごとの設定で、同期しない。既定は書かない。
    if (key === "taskenViewWriter")
      return this.ensureMeta("tasken_view_writer", "false") === "true";
    if (key === "automaticSnapshotBackupDirectory")
      return this.ensureMeta("automatic_snapshot_backup_directory", "");
    if (key === "automaticSnapshotBackupGenerations") {
      return automaticSnapshotGenerations(
        this.ensureMeta("automatic_snapshot_backup_generations", "5"),
      );
    }
    // 期限の日の知らせの時刻と、もう出した知らせの控え（#753）。端末ごとの設定で、同期しない。
    if (key === "dueNotificationTimes" || key === "taskNotificationsFired") {
      let stored = null;
      try {
        stored = JSON.parse(
          this.ensureMeta(
            key === "dueNotificationTimes" ? "due_notification_times" : "task_notifications_fired",
            "null",
          ),
        );
      } catch {
        // 読めない値は、無いものとして既定に戻す。
      }
      if (key === "dueNotificationTimes") return normalizeDueNotificationTimes(stored);
      return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
    }
    throw new Error(`未対応の設定です: ${key}`);
  }

  /** Read a Core query preference without materializing its default in workspace_meta. */
  readPreference(key) {
    const readMeta = (metaKey) =>
      this.db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(metaKey)?.value;
    if (key === "themeMode") return readMeta("theme_mode") ?? "light";
    if (key === "activeGroups") {
      const value = readMeta("active_groups");
      if (value === undefined) return [];
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "string") : [];
      } catch {
        return [];
      }
    }
    if (key === "artifactDirectory") return readMeta("artifact_directory") ?? "";
    // Coreが書き込みのたびに読む。値が無い時の無効を書き出さない（一度だけの有効化は enableAiDirectWriteOnce）。
    if (key === "aiDirectWriteEnabled") return readMeta("ai_direct_write_enabled") === "true";
    if (key === "taskenViewWriter") return readMeta("tasken_view_writer") === "true";
    throw new Error(`未対応のread-only設定です: ${key}`);
  }

  /**
   * View の書き手の設定を、本人が Settings で触ったか（#812）。
   * getPreference の既定値は読むだけで書き込まれる（ensureMeta）ので、触ったかどうかは
   * この印でだけ判断する。触っていない端末では、本体の指定が書き手の既定になる。
   */
  taskenViewWriterTouched() {
    return (
      this.db
        .prepare("SELECT value FROM workspace_meta WHERE key = ?")
        .get("tasken_view_writer_touched")?.value === "true"
    );
  }

  /**
   * #755 束2 で外した AI Pack・日別 Context が書き出した場所を、一度だけの片付け
   * （services/retiredOutputCleanup.mjs）のためだけに読む。日別 Context の保存先は、
   * 前の版が daily_context_publication と daily_context_auto_state に残した値から拾う。
   */
  readRetiredOutputLocations() {
    const readMeta = (metaKey) =>
      this.db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(metaKey)?.value;
    const parse = (raw) => {
      try {
        const value = JSON.parse(raw ?? "null");
        return value && typeof value === "object" ? value : null;
      } catch {
        return null;
      }
    };
    const publication = parse(readMeta("daily_context_publication"));
    const automatic = parse(readMeta("daily_context_auto_state"));
    const dailyContextRoots = [
      publication?.root,
      publication?.retiring?.root,
      automatic?.config?.root,
    ].filter((root) => typeof root === "string" && path.isAbsolute(root));
    return {
      workspaceId: this.workspaceId,
      artifactDirectory: String(this.readPreference("artifactDirectory") || ""),
      themes: this.list("theme", true).map((theme) => ({
        themeId: String(theme.id || ""),
        storageRoot: typeof theme.storage_root === "string" ? theme.storage_root : "",
      })),
      dailyContextRoots,
      // 値は片付けが済んだ時刻。あれば二度目は走らない。
      cleanedAt: readMeta("retired_outputs_cleanup_v1") ?? null,
    };
  }

  markRetiredOutputsCleaned(at) {
    this.db
      .prepare(
        "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run("retired_outputs_cleanup_v1", String(at));
  }

  /** ごみ箱へ移せないファイルが残った片付けを数え、今までの回数を返す。 */
  recordRetiredOutputCleanupAttempt() {
    const key = "retired_outputs_cleanup_attempts_v1";
    const transaction = this.db.transaction(() => {
      const current = Number(
        this.db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(key)?.value || 0,
      );
      const next = (Number.isSafeInteger(current) && current > 0 ? current : 0) + 1;
      this.db
        .prepare(
          "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(key, String(next));
      return next;
    });
    return transaction.immediate();
  }

  /**
   * 切る前の控え（#755）を書き出す処理の、済んだ印。値は書き出す側が決める文字列（Knowledge は
   * 済んだ時刻と、その時の件数・いちばん新しい更新の時刻の JSON）。まだなら null。
   * name は切った機能の名前（"knowledge" など）。端末ごとの印なので、同期には載せない。
   */
  readRetiredExportMark(name) {
    return (
      this.db
        .prepare("SELECT value FROM workspace_meta WHERE key = ?")
        .get(retiredExportMarkKey(name))?.value ?? null
    );
  }

  markRetiredExportDone(name, at) {
    this.db
      .prepare(
        "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(retiredExportMarkKey(name), String(at));
  }

  /**
   * 「ローカルのAIに直接の書き込みを許す」（aiDirectWriteEnabled）を、この版を最初に開いた時に
   * 一度だけ有効にする（#755 束10a）。AI Readyと開始の道具を外したので、AIがTaskを動かす道は
   * 直接の書き込みだけになった。本人の答えは「更新で勝手に設定が変わるとよい」。
   * 済んだ印（ai_direct_write_default_v1）を残すので、後で本人が無効にしても二度と戻さない。
   * 端末ごとの設定で同期しない。Desktopの起動だけが呼ぶ（NAS replicaは配備ごとの明示の設定で決める）。
   * @param {string} at 済んだ時刻
   * @returns {boolean} この呼び出しで有効にした時だけtrue（既に有効・済んでいる時はfalse）
   */
  enableAiDirectWriteOnce(at = new Date().toISOString()) {
    const markKey = AI_DIRECT_WRITE_DEFAULT_MARK;
    const readMeta = (key) =>
      this.db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(key)?.value;
    const upsert = this.db.prepare(
      "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    const transaction = this.db.transaction(() => {
      if (readMeta(markKey) !== undefined) return false;
      const enabledBefore = readMeta("ai_direct_write_enabled") === "true";
      if (!enabledBefore) upsert.run("ai_direct_write_enabled", "true");
      upsert.run(markKey, String(at));
      return !enabledBefore;
    });
    return transaction.immediate();
  }

  /**
   * 控えから戻す時に、戻した写しへ持ち越す一度だけの有効化の印と、今の設定の値（#755 束10a）。
   * 更新より前の控えには印が無いので、持ち越さないと次の起動でまた有効になり、本人が無効にした
   * 選択を消してしまう。印がまだ無ければ（この版で一度も起動していない）null。
   * @returns {{ mark: string, enabled: boolean } | null}
   */
  readAiDirectWriteDefaultCarry() {
    const readMeta = (key) =>
      this.db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(key)?.value;
    const mark = readMeta(AI_DIRECT_WRITE_DEFAULT_MARK);
    if (mark === undefined) return null;
    return { mark: String(mark), enabled: readMeta("ai_direct_write_enabled") === "true" };
  }

  /**
   * 「ルートの外の指定を新しい保存に使わない」知らせ（#810）を済ませた時刻。まだなら null。
   * この版の最初の起動で一度だけ出すための印で、端末ごとに持ち、同期しない。
   * @returns {string | null}
   */
  readOutsideRootNoticeDoneAt() {
    const value = this.db
      .prepare("SELECT value FROM workspace_meta WHERE key = ?")
      .get(OUTSIDE_ROOT_NOTICE_MARK)?.value;
    return value === undefined ? null : String(value);
  }

  /** 知らせを済ませた印を付ける（#810）。もう付いていれば変えない。 */
  markOutsideRootNoticeDone(at = new Date().toISOString()) {
    this.db
      .prepare("INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO NOTHING")
      .run(OUTSIDE_ROOT_NOTICE_MARK, String(at));
  }

  setPreference(key, value) {
    if (key === "themeMode") {
      if (!["light", "dark"].includes(value)) throw new Error("カラーモードの値が不正です。");
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('theme_mode', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(value);
      return value;
    }
    if (key === "activeGroups") {
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        throw new Error("表示グループの値が不正です。");
      }
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('active_groups', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(JSON.stringify(value));
      return value;
    }
    if (key === "activityLogDirectory") {
      const directory = typeof value === "string" ? value : "";
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('activity_log_directory', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(directory);
      return directory;
    }
    if (key === "activityLogAutoExportTime") {
      const time =
        typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : "";
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('activity_log_auto_export_time', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(time);
      return time;
    }
    if (key === "activityLogLastAutoExportDate" || key === "activityLogLastFinalizedDate") {
      const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
      const metaKey =
        key === "activityLogLastFinalizedDate"
          ? "activity_log_last_finalized_date"
          : "activity_log_last_auto_export_date";
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES(?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(metaKey, date);
      return date;
    }
    if (key === "artifactDirectory") {
      const directory = typeof value === "string" ? value : "";
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('artifact_directory', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(directory);
      return directory;
    }
    if (key === "taskenRootKind") {
      if (!TASKEN_ROOT_KIND_PREFERENCES.includes(value)) {
        throw new Error("Tasken ルートの性質の値が不正です。");
      }
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('tasken_root_kind', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(value);
      return value;
    }
    if (key === "sharedSyncDirectory") {
      const directory = typeof value === "string" ? value : "";
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('shared_sync_directory', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(directory);
      return directory;
    }
    if (key === "sharedSyncEnabled") {
      const enabled = Boolean(value);
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('shared_sync_enabled', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(enabled ? "true" : "false");
      return enabled;
    }
    if (key === "sharedSyncLastAt" || key === "sharedSyncLastError") {
      const metaKey = key === "sharedSyncLastAt" ? "shared_sync_last_at" : "shared_sync_last_error";
      const text = typeof value === "string" ? value : "";
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES(?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(metaKey, text);
      return text;
    }
    if (key === "aiDirectWriteEnabled") {
      if (typeof value !== "boolean") throw new Error("直接の書き込みの設定の値が不正です。");
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('ai_direct_write_enabled', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(value ? "true" : "false");
      return value;
    }
    if (key === "taskenViewWriter") {
      if (typeof value !== "boolean") throw new Error("View の書き手の設定の値が不正です。");
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('tasken_view_writer', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(value ? "true" : "false");
      // 本人が触った印。読んだだけで立つ既定値（ensureMeta）と区別し、本体の指定による
      // 既定（#812）が、本人の明示の設定を上書きしないようにする。
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('tasken_view_writer_touched', 'true')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run();
      return value;
    }
    if (key === "automaticSnapshotBackupEnabled") {
      const enabled = Boolean(value);
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('automatic_snapshot_backup_enabled', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(enabled ? "true" : "false");
      return enabled;
    }
    if (key === "animalShown") {
      if (typeof value !== "boolean") throw new Error("アマガエルの表示の値が不正です。");
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('animal_shown', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(value ? "true" : "false");
      return value;
    }
    if (key === "automaticSnapshotBackupDirectory") {
      const directory = typeof value === "string" ? value.trim() : "";
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('automatic_snapshot_backup_directory', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(directory);
      return directory;
    }
    if (key === "automaticSnapshotBackupGenerations") {
      const generations = automaticSnapshotGenerations(value);
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES('automatic_snapshot_backup_generations', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(String(generations));
      return generations;
    }
    if (key === "dueNotificationTimes" || key === "taskNotificationsFired") {
      const saved =
        key === "dueNotificationTimes"
          ? normalizeDueNotificationTimes(value)
          : value && typeof value === "object" && !Array.isArray(value)
            ? value
            : {};
      this.db
        .prepare(
          `
        INSERT INTO workspace_meta(key, value) VALUES(?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
        )
        .run(
          key === "dueNotificationTimes" ? "due_notification_times" : "task_notifications_fired",
          JSON.stringify(saved),
        );
      return saved;
    }
    throw new Error(`未対応の設定です: ${key}`);
  }

  isEmpty() {
    return this.entityCount() === 0;
  }

  /** 削除済みを含むEntityの件数。 */
  entityCount() {
    return this.db.prepare("SELECT COUNT(*) AS count FROM entities").get().count;
  }

  /**
   * 本人が作ったEntityの件数（削除済みを含む）。起動のたびに自動で作る既定Theme「個人業務」は
   * 数えない。DBを移した直後などの空の作業台で自動バックアップを作り、本物の世代を
   * 入れ替えて消してしまわないための判定に使う。
   */
  userEntityCount() {
    return this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM entities WHERE NOT (entity_type = 'theme' AND id = ?)",
      )
      .get(PERSONAL_DEFAULT_THEME_ID).count;
  }

  /**
   * 自動バックアップ用に、正本の一貫した写しを filePath へ書く。
   * SQLiteのbackupは100 pageずつ setImmediate で進むので、Mainを長く止めない。
   * 写しはrollback journalの単体ファイルにする（WALのまま開くと -wal / -shm が並ぶ）。
   */
  async backupTo(filePath, shouldAbort = () => false) {
    await this.db.backup(filePath, {
      progress: () => {
        if (shouldAbort()) throw new Error("バックアップを中止しました。");
        return undefined;
      },
    });
    // WALの正本から写したファイルはheaderがWALのまま。そのまま開くと -wal / -shm を作るので、
    // 共有メモリを使わない排他モードで開いてからrollback journalへ切り替える
    // （NASなど共有メモリを使えない保存先でも失敗しない）。
    const copy = new Database(filePath, { fileMustExist: true });
    try {
      copy.pragma("locking_mode = EXCLUSIVE");
      copy.pragma("journal_mode = DELETE");
    } finally {
      copy.close();
    }
  }

  isEmptyForSyncJoin() {
    const entities = [];
    for (const type of workspaceEntityTypes) {
      for (const entity of this.list(type, true)) entities.push({ type, entity });
    }
    if (entities.length === 0) return true;
    return (
      entities.length === 1 &&
      entities[0].type === "theme" &&
      entities[0].entity.id === PERSONAL_DEFAULT_THEME_ID &&
      isPersonalDefaultTheme(entities[0].entity) &&
      !entities[0].entity.deleted_at
    );
  }

  list(type, includeDeleted = false) {
    assertEntityType(type);
    const sql = includeDeleted
      ? "SELECT * FROM entities WHERE entity_type = ? ORDER BY updated_at DESC"
      : "SELECT * FROM entities WHERE entity_type = ? AND deleted_at IS NULL ORDER BY updated_at DESC";
    return this.db.prepare(sql).all(type).map(parseRow);
  }

  /**
   * 常設の既定Theme「個人業務」を1件だけ用意する（#282）。
   * 起動のたびに呼ばれるので、存在すれば何もしない。既存データは書き換えない。
   */
  /**
   * 同じAIの同じ会話のAIの作業（消した物も含む）。同じ作業を2回数えないための判定に使う（#751）。
   * 種類の全件を読まずに、会話のIDで絞る。
   */
  listAgentWorkRecordsForSession(clientKind, sourceSessionId) {
    return this.db
      .prepare(
        `SELECT * FROM entities
         WHERE entity_type = 'agent_work_record'
           AND json_extract(data_json, '$.client_kind') = ?
           AND json_extract(data_json, '$.source_session_id') = ?
         ORDER BY json_extract(data_json, '$.ended_at')`,
      )
      .all(String(clientKind), String(sourceSessionId))
      .map(parseRow);
  }

  /**
   * 同じAIの同じ会話の、古い会話（agent_session。消した物も含む）。ログからの拾い上げが、
   * 古い形でもう入っている会話を拾い直さないために読む（#751）。移行で会話を畳んだ後に消す。
   */
  listLegacyAgentSessionsForSession(clientKind, sourceSessionId) {
    return this.db
      .prepare(
        `SELECT * FROM entities
         WHERE entity_type = 'agent_session'
           AND json_extract(data_json, '$.client_kind') = ?
           AND json_extract(data_json, '$.source_session_id') = ?`,
      )
      .all(String(clientKind), String(sourceSessionId))
      .map(parseRow);
  }

  /**
   * 同じAIが、そのリポジトリのどれかについて書いたAIの作業のうち、createdSince以降に書かれた物
   * （消した物も含む）。拾い上げが、会話のIDが違う記録との時間の重なりを見るために読む（#751）。
   */
  listAgentWorkReportsForRepositories(clientKind, repositoryContextIds, createdSince) {
    const ids = [...new Set((repositoryContextIds || []).map(String))];
    if (!ids.length) return [];
    return this.db
      .prepare(
        `SELECT * FROM entities
         WHERE entity_type = 'agent_work_record'
           AND created_at >= ?
           AND json_extract(data_json, '$.client_kind') = ?
           AND EXISTS (
             SELECT 1 FROM json_each(data_json, '$.repository_context_ids')
             WHERE value IN (${ids.map(() => "?").join(",")})
           )
         ORDER BY json_extract(data_json, '$.ended_at')`,
      )
      .all(String(createdSince), String(clientKind), ...ids)
      .map(parseRow);
  }

  /**
   * AI の作業を書いた AI ごとの、最後に書いた時刻と件数（つなぎ先の 1 枚、#840）。消した物も含む
   * （本人が消しても、その AI が来た事実は変わらない）。書き手は client_kind と written_by の組。
   */
  summarizeAgentWorkWriters() {
    return this.db
      .prepare(
        `SELECT json_extract(data_json, '$.client_kind') AS clientKind,
                json_extract(data_json, '$.written_by') AS writtenBy,
                MAX(json_extract(data_json, '$.client_label')) AS clientLabel,
                MAX(created_at) AS lastAt,
                COUNT(*) AS count
           FROM entities
          WHERE entity_type = 'agent_work_record'
          GROUP BY clientKind, writtenBy
          ORDER BY lastAt DESC`,
      )
      .all()
      .map((row) => ({
        clientKind: String(row.clientKind || ""),
        writtenBy: String(row.writtenBy || ""),
        clientLabel: row.clientLabel ? String(row.clientLabel) : null,
        lastAt: String(row.lastAt || ""),
        count: Number(row.count || 0),
      }));
  }

  /** 書き手がsince以降に書いたAIの作業の件数（消した物も含む）。1日の上限に使う。 */
  countAgentWorkRecordsWrittenSince(writtenBy, since) {
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM entities
           WHERE entity_type = 'agent_work_record'
             AND json_extract(data_json, '$.written_by') = ?
             AND created_at >= ?`,
        )
        .get(String(writtenBy), String(since))?.count || 0,
    );
  }

  ensurePersonalDefaultTheme() {
    const plan = planPersonalDefaultTheme(this.list("theme"), now());
    if (!plan.create) return null;
    return this.save("theme", plan.create, { source: "system" });
  }

  /**
   * withoutChangeEvents: 画面へ渡す読み込み。来歴（change_event）は読まず、change_events の項目も
   * 載せない。画面は listChangeEventsForDates / listChangeEventsForSessions で絞って読む（#755 束0b）。
   */
  loadWorkspace(includeDeleted = false, { withoutChangeEvents = false } = {}) {
    this.ensurePersonalDefaultTheme();
    return this.readWorkspaceSnapshot(includeDeleted, { withoutChangeEvents });
  }

  /** Read the current persisted workspace without creating or updating records. */
  readWorkspaceSnapshot(includeDeleted = false, { withoutChangeEvents = false } = {}) {
    const result = {};
    for (const type of workspaceEntityTypes) {
      if (withoutChangeEvents && type === "change_event") continue;
      result[collectionKeyForEntityType(type)] = this.list(type, includeDeleted);
    }
    result.plan_revisions = this.db
      .prepare("SELECT * FROM plan_revisions ORDER BY changed_at DESC")
      .all()
      .map((row) => ({
        ...row,
        old: JSON.parse(row.old_json),
        next: JSON.parse(row.new_json),
      }));
    result.meta = this.getMeta();
    result.canonical_root_status = this.getActivityCanonicalRootStatus();
    return result;
  }

  getActivityCanonicalRootPaths() {
    return buildActivityRootRegistry({
      artifactDirectory: this.readPreference("artifactDirectory"),
      themes: this.list("theme", true),
    });
  }

  getActivityCanonicalRootStatus() {
    return publicActivityRootStatus(this.getActivityCanonicalRootPaths(), (root) =>
      fs.existsSync(root),
    );
  }

  get(type, id, includeDeleted = false) {
    const row = this.db
      .prepare(
        `SELECT * FROM entities WHERE entity_type = ? AND id = ? ${includeDeleted ? "" : "AND deleted_at IS NULL"}`,
      )
      .get(type, String(id));
    return parseRow(row);
  }

  save(type, input, options = {}) {
    const transaction = this.db.transaction(() => this.saveWithinTransaction(type, input, options));
    return transaction();
  }

  ensureMcpPackageSmokeFixture() {
    const themeId = "theme-mcp-package-smoke";
    const taskId = "task-mcp-package-smoke";
    if (!this.get("theme", themeId, true)) {
      this.save("theme", {
        id: themeId,
        name: "MCP Package Smoke",
        code: "MCPSMOKE",
      });
    }
    if (!this.get("task", taskId, true)) {
      this.save("task", {
        id: taskId,
        title: "Canonical packaged MCP task",
        description: "Read through packaged Desktop Core and bundled MCP.",
        state: "todo",
        priority: "high",
        project_id: themeId,
      });
    }
    return { themeId, taskId };
  }

  verifyMcpPackageSmokeProposal(proposalId) {
    const proposal = this.get("ai_proposal", proposalId, true);
    const matching = this.list("ai_proposal", true).filter(
      (entry) =>
        entry.source_app === "package-smoke" &&
        entry.request?.idempotency_key === "package-smoke-note-v1",
    );
    const verified =
      proposal &&
      proposal.status === "pending" &&
      proposal.source === "mcp" &&
      proposal.source_app === "package-smoke" &&
      proposal.payload_type === "notes" &&
      proposal.payload?.notes?.[0]?.title === "Packaged MCP Smoke Proposal" &&
      proposal.payload?.notes?.[0]?.body === "Pending review from the packaged MCP smoke." &&
      matching.length === 1;
    if (!verified)
      throw new Error("packaged Desktopのcanonical ai_proposalを検証できませんでした。");
    return { proposal_id: proposal.id, status: proposal.status, matching_count: matching.length };
  }

  saveMany(operations) {
    if (!Array.isArray(operations) || !operations.length) {
      throw new Error("保存するデータがありません。");
    }
    const transaction = this.db.transaction(() => {
      const beforeByKey = new Map();
      for (const operation of operations) {
        if (!operation || operation.action !== "save" || operation.type === "change_event")
          continue;
        const id = String(operation.entity?.id || "");
        if (!id) continue;
        beforeByKey.set(`${operation.type}:${id}`, this.get(operation.type, id, true));
      }
      return operations.map((operation) => {
        if (!operation || operation.action !== "save") {
          throw new Error("saveManyではaction=saveのみ利用できます。");
        }
        if (operation.type !== "change_event") {
          return this.saveWithinTransaction(
            operation.type,
            operation.entity,
            operation.options || {},
          );
        }
        const raw = operation.entity || {};
        const type = String(raw.entity_ref?.type || raw.entity_type || "");
        const id = String(raw.entity_ref?.id || raw.entity_id || "");
        const before = beforeByKey.get(`${type}:${id}`) || null;
        const after = (() => {
          try {
            return raw.after_json ? JSON.parse(raw.after_json) : null;
          } catch {
            return null;
          }
        })();
        const event = buildActivityEvent({
          ...raw,
          before: raw.before_json ?? before,
          after: raw.after_json ?? after,
          before_json: raw.before_json ?? (before ? JSON.stringify(before) : null),
          after_json: raw.after_json ?? (after ? JSON.stringify(after) : null),
          // Direct renderer saves have no command identity, so their event kind
          // is recalculated with the pre-save record (create vs update).
          event_kind: raw.command_id || raw.command_name ? raw.event_kind : undefined,
        });
        return this.saveWithinTransaction("change_event", event, operation.options || {});
      });
    });
    return transaction();
  }

  /** Application Command専用。読み取りとsaveWithinTransactionを同じtransactionへ束ねる。 */
  runTransaction(callback) {
    const transaction = this.db.transaction(() =>
      callback({
        list: (type, includeDeleted = false) => this.list(type, includeDeleted),
        // 冪等性の確認はtransactionの中で走る。窓口にも索引で引く道を渡す（同じ接続なので
        // このtransactionの書き込みも見える）。渡さないと全Eventの走査に戻る。
        listChangeEventsByCommandId: (commandId) => this.listChangeEventsByCommandId(commandId),
        changeEventCommandIdsWithPrefix: (prefix) => this.changeEventCommandIdsWithPrefix(prefix),
        listChangeEventsForEntity: (recordType, entityId) =>
          this.listChangeEventsForEntity(recordType, entityId),
        hasSyncConflict: (entityType, entityId) => this.hasSyncConflict(entityType, entityId),
        // better-sqlite3のtransactionは入れ子でsavepointになるので、復元もこのtransactionに入る。
        restore: (type, id) => this.restore(type, id),
        get: (type, id, includeDeleted = false) => this.get(type, id, includeDeleted),
        listAgentWorkRecordsForSession: (clientKind, sourceSessionId) =>
          this.listAgentWorkRecordsForSession(clientKind, sourceSessionId),
        listLegacyAgentSessionsForSession: (clientKind, sourceSessionId) =>
          this.listLegacyAgentSessionsForSession(clientKind, sourceSessionId),
        listAgentWorkReportsForRepositories: (clientKind, repositoryContextIds, createdSince) =>
          this.listAgentWorkReportsForRepositories(clientKind, repositoryContextIds, createdSince),
        countAgentWorkRecordsWrittenSince: (writtenBy, since) =>
          this.countAgentWorkRecordsWrittenSince(writtenBy, since),
        save: (type, entity, options = {}) => this.saveWithinTransaction(type, entity, options),
        saveMany: (operations) =>
          operations.map((operation) => {
            if (!operation || operation.action !== "save")
              throw new Error("Application Commandの保存内容が不正です。");
            return this.saveWithinTransaction(
              operation.type,
              operation.entity,
              operation.options || {},
            );
          }),
        remove: (type, id) => this.removeWithinTransaction(type, id),
      }),
    );
    return transaction();
  }

  saveWithinTransaction(type, input, options = {}) {
    assertEntityType(type);
    const id = String(input.id || uuid());
    const normalizedActivityInput = type === "change_event" ? normalizeActivityEvent(input) : input;
    const requestedDedupeKey =
      type === "change_event" ? activityEventDedupeKey(normalizedActivityInput) : "";
    const dedupedExisting =
      type === "change_event" && requestedDedupeKey
        ? this.findChangeEventByDedupeKey(requestedDedupeKey)
        : null;
    const existing = dedupedExisting || this.get(type, id, true);
    if (type === "work_receipt" && existing)
      throw new Error("Work Receiptはappend-onlyです。既存Receiptを更新できません。");
    // AIの作業は1回だけ書き、書き換えない（#751）。直したい時は新しい1件を書く。
    // 消した印と戻すのはremove・restoreが別の道で付け外しする。
    if (type === "agent_work_record" && existing)
      throw new Error("AIの作業の記録は書き換えられません。直す時は新しい1件を書いてください。");
    const persistedId = existing?.id || id;
    const canAggregateActivity =
      type === "change_event" &&
      dedupedExisting &&
      !normalizedActivityInput.command_id &&
      !normalizedActivityInput.command_name &&
      normalizedActivityInput.origin?.kind === "renderer_save";
    const activityInput = canAggregateActivity
      ? buildActivityEvent({
          ...normalizedActivityInput,
          id: persistedId,
          // A session event is an aggregate: keep the session-start before and
          // replace only its latest after/occurred_at fields.
          before_json:
            dedupedExisting.before_json !== undefined
              ? dedupedExisting.before_json
              : normalizedActivityInput.before_json,
          after_json: normalizedActivityInput.after_json,
        })
      : normalizedActivityInput;
    const requestedTimestamp =
      typeof options.__canonicalOperationAt === "string" &&
      !Number.isNaN(Date.parse(options.__canonicalOperationAt))
        ? options.__canonicalOperationAt
        : "";
    const timestamp = requestedTimestamp || now();
    let protectedInput = activityInput;
    if (type === "resource" && options.__conversationContextPublicationWrite !== true) {
      protectedInput = { ...activityInput };
      if (
        existing &&
        Object.prototype.hasOwnProperty.call(existing, "conversation_context_publication")
      ) {
        protectedInput.conversation_context_publication = existing.conversation_context_publication;
      } else {
        delete protectedInput.conversation_context_publication;
      }
    }
    const normalizedInput =
      type === "task" ? normalizeTaskAssignment(protectedInput, existing) : protectedInput;
    const entity = normalizeEntity(type, {
      ...normalizedInput,
      id: persistedId,
      created_at: existing?.created_at || input.created_at || timestamp,
      updated_at: timestamp,
      deleted_at: null,
      device_id: this.deviceId,
      source: input.source || existing?.source || options.source || "manual",
      version: (existing?.version || Number(input.version) || 0) + 1,
    });
    this.validateReferences(type, entity);
    this.validateGraph(type, entity);

    if (type === "item" && existing) this.recordPlanRevision(existing, entity, options.reason);
    this.db
      .prepare(
        `
      INSERT INTO entities(
        entity_type, id, data_json, created_at, updated_at, deleted_at, device_id, source, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity_type, id) DO UPDATE SET
        data_json = excluded.data_json,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at,
        device_id = excluded.device_id,
        source = excluded.source,
        version = excluded.version
    `,
      )
      .run(
        type,
        persistedId,
        JSON.stringify(contentOf(entity)),
        entity.created_at,
        entity.updated_at,
        entity.deleted_at,
        entity.device_id,
        entity.source,
        entity.version,
      );
    const saved = this.get(type, persistedId);
    if (!options.skipSync) this.enqueueSyncEntity(type, saved, options.syncParents);
    return saved;
  }

  validateReferences(type, entity) {
    const requireReference = (targetType, id, field) => {
      if (!id) return;
      if (!this.get(targetType, id)) {
        throw new Error(`${type}.${field}が存在しない${targetType}を参照しています。`);
      }
    };

    requireReference("item", entity.item_id, "item_id");
    requireReference("note", entity.note_id, "note_id");
    requireReference("source_record", entity.source_record_id, "source_record_id");
    requireReference("item", entity.parent_item_id, "parent_item_id");
    requireReference("field_definition", entity.field_definition_id, "field_definition_id");
    requireReference("note", entity.source_note_id, "source_note_id");
    requireReference("link", entity.source_link_id, "source_link_id");
    requireReference("item", entity.source_item_id, "source_item_id");

    if (type === "field_value" || type === "entity_source") {
      requireReference(entity.entity_type, entity.entity_id, "entity_id");
    }
    if (type === "entity_source") {
      requireReference("source_record", entity.source_record_id, "source_record_id");
    }

    // v2 domain references
    const requireV2 = (targetType, id, field) => {
      if (!id) return;
      // project_id は project と旧 theme の両方を許容する（移行期間中）
      if (field === "project_id" && (this.get("project", id) || this.get("theme", id))) return;
      if (field !== "project_id" && this.get(targetType, id)) return;
      throw new Error(`${type}.${field}が存在しない${targetType}を参照しています。`);
    };

    // Theme参照の正本はRegistryのcanonical field。legacyThemeFieldsは
    // migration境界からまだ届くraw recordだけを検証し、独自type mappingは持たない。
    const themeField = themeFieldForEntityType(type);
    if (themeField === "project_id") {
      requireV2("project", entity[themeField], themeField);
    } else if (themeField) {
      requireReference("theme", entity[themeField], themeField);
    }
    for (const legacyField of legacyThemeFieldsForEntityType(type)) {
      if (legacyField !== themeField) requireReference("theme", entity[legacyField], legacyField);
    }

    if (type === "theme" || type === "project" || type === "task") {
      for (const contextId of entity.repository_context_ids || []) {
        requireReference("repository_context", contextId, "repository_context_ids");
      }
      requireReference(
        "repository_context",
        entity.primary_repository_context_id,
        "primary_repository_context_id",
      );
    }

    if (type === "working_copy") {
      requireReference("repository_context", entity.repository_context_id, "repository_context_id");
    }

    if (type === "task") {
      requireV2("plan_node", entity.plan_node_id, "plan_node_id");
      requireV2("task", entity.parent_task_id, "parent_task_id");
    }
    if (type === "work_receipt") requireV2("task", entity.task_id, "task_id");
    // 実施記録はHabitの一部。Habitの無い記録を保存しない（#454後半）。
    if (type === "habit_entry") requireV2("habit", entity.habit_id, "habit_id");
    // 手入れの実施記録も同じ扱いにする（#454後半のMaintenance）。
    if (type === "maintenance_entry")
      requireV2("maintenance", entity.maintenance_id, "maintenance_id");
    if (type === "waiting") {
      requireV2("task", entity.task_id, "task_id");
    }
    if (type === "plan_node") {
      requireV2("plan_node", entity.parent_plan_node_id, "parent_plan_node_id");
    }
    if (type === "schedule") {
      const ownerType = entity.owner_type;
      if (ownerType && entity.owner_id) {
        requireV2(ownerType, entity.owner_id, "owner_id");
      }
    }
    if (type === "reference") {
      const { subject, object } = referenceAssertionIdentity(entity);
      requireV2(subject.type, subject.id, "subject.id");
      requireV2(object.type, object.id, "object.id");
    }
    if (type === "task_dependency") {
      requireV2("task", entity.task_id, "task_id");
      requireV2("task", entity.depends_on_task_id, "depends_on_task_id");
    }
    if (type === "plan_dependency") {
      requireV2("plan_node", entity.plan_node_id, "plan_node_id");
      requireV2("plan_node", entity.depends_on_plan_node_id, "depends_on_plan_node_id");
    }
    if (type === "knowledge_edge") {
      requireV2("knowledge_node", entity.source_node_id, "source_node_id");
      requireV2("knowledge_node", entity.target_node_id, "target_node_id");
    }
    if (type === "capture_entry" && entity.triaged_to_type && entity.triaged_to_id) {
      requireV2(entity.triaged_to_type, entity.triaged_to_id, "triaged_to_id");
    }
    if (type === "artifact") {
      const sourceEntityType = artifactSourceEntityTypes[entity.source_type];
      requireV2(sourceEntityType, entity.source_id, "source_id");
      requireV2("note", entity.origin_note_id, "origin_note_id");
    }
  }

  validateGraph(type, entity) {
    validateRepositoryGraph(this, type, entity);
  }

  validateSnapshotWorkspace(snapshot) {
    if (!isPlainObject(snapshot)) throw new Error("Snapshotのworkspace構造が不正です。");
    const activeIds = new Map();
    const allIds = new Map();
    for (const type of workspaceEntityTypes) {
      const records = snapshot[collectionKeyForEntityType(type)] || [];
      if (!Array.isArray(records))
        throw new Error(`${collectionKeyForEntityType(type)}は配列で指定してください。`);
      const ids = new Set();
      const everyId = new Set();
      for (const record of records) {
        if (!isPlainObject(record)) throw new Error(`${type}のレコード構造が不正です。`);
        if (typeof record.id !== "string" || !record.id.trim())
          throw new Error(`${type}.idがありません。`);
        validateEntity(type, record);
        everyId.add(String(record.id));
        if (!record.deleted_at) ids.add(String(record.id));
      }
      activeIds.set(type, ids);
      allIds.set(type, everyId);
    }

    const requireSnapshotReference = (type, record, targetType, id, field) => {
      if (!id || record.deleted_at) return;
      if (!activeIds.get(targetType)?.has(String(id))) {
        throw new Error(`${type}.${field}がSnapshot内に存在しない${targetType}を参照しています。`);
      }
    };

    for (const type of workspaceEntityTypes) {
      for (const record of snapshot[collectionKeyForEntityType(type)] || []) {
        requireSnapshotReference(type, record, "theme", record.theme_id, "theme_id");
        requireSnapshotReference(type, record, "item", record.item_id, "item_id");
        requireSnapshotReference(type, record, "note", record.note_id, "note_id");
        requireSnapshotReference(
          type,
          record,
          "source_record",
          record.source_record_id,
          "source_record_id",
        );
        requireSnapshotReference(type, record, "item", record.parent_item_id, "parent_item_id");
        requireSnapshotReference(
          type,
          record,
          "field_definition",
          record.field_definition_id,
          "field_definition_id",
        );
        requireSnapshotReference(type, record, "note", record.source_note_id, "source_note_id");
        requireSnapshotReference(type, record, "link", record.source_link_id, "source_link_id");
        requireSnapshotReference(type, record, "item", record.source_item_id, "source_item_id");
        if (type === "field_value" || type === "entity_source") {
          if (!workspaceEntityTypes.includes(record.entity_type))
            throw new Error(`${type}.entity_typeが不正です。`);
          requireSnapshotReference(type, record, record.entity_type, record.entity_id, "entity_id");
        }

        // v2 domain references
        const requireV2Ref = (targetType, id, field) => {
          if (!id || record.deleted_at) return;
          if (
            field === "project_id" &&
            (activeIds.get("project")?.has(String(id)) || activeIds.get("theme")?.has(String(id)))
          )
            return;
          if (field !== "project_id" && activeIds.get(targetType)?.has(String(id))) return;
          throw new Error(
            `${type}.${field}がSnapshot内に存在しない${targetType}を参照しています。`,
          );
        };

        // Snapshotも同じRegistry契約を使う。canonical project_idと、
        // compatibility boundaryのlegacy theme_idを混同しない。
        const themeField = themeFieldForEntityType(type);
        if (themeField === "project_id") {
          requireV2Ref("project", record[themeField], themeField);
        } else if (themeField) {
          requireSnapshotReference(type, record, "theme", record[themeField], themeField);
        }
        for (const legacyField of legacyThemeFieldsForEntityType(type)) {
          if (legacyField !== themeField) {
            requireSnapshotReference(type, record, "theme", record[legacyField], legacyField);
          }
        }
        if (type === "theme" || type === "project" || type === "task") {
          for (const contextId of record.repository_context_ids || []) {
            requireSnapshotReference(
              type,
              record,
              "repository_context",
              contextId,
              "repository_context_ids",
            );
          }
          requireSnapshotReference(
            type,
            record,
            "repository_context",
            record.primary_repository_context_id,
            "primary_repository_context_id",
          );
          for (const marker of record.repository_context_detachments || []) {
            if (!allIds.get("repository_context")?.has(String(marker.contextId))) {
              throw new Error(
                `${type}.repository_context_detachmentsがSnapshot内に存在しないrepository_contextを記録しています。`,
              );
            }
          }
        }
        if (type === "task") {
          requireV2Ref("plan_node", record.plan_node_id, "plan_node_id");
          requireV2Ref("task", record.parent_task_id, "parent_task_id");
        }
        if (type === "waiting") {
          requireV2Ref("task", record.task_id, "task_id");
        }
        if (type === "plan_node") {
          requireV2Ref("plan_node", record.parent_plan_node_id, "parent_plan_node_id");
        }
        if (type === "schedule" && record.owner_type && record.owner_id) {
          requireV2Ref(record.owner_type, record.owner_id, "owner_id");
        }
        if (type === "reference") {
          const { subject, object } = referenceAssertionIdentity(record);
          requireV2Ref(subject.type, subject.id, "subject.id");
          requireV2Ref(object.type, object.id, "object.id");
        }
        if (type === "task_dependency") {
          requireV2Ref("task", record.task_id, "task_id");
          requireV2Ref("task", record.depends_on_task_id, "depends_on_task_id");
        }
        if (type === "plan_dependency") {
          requireV2Ref("plan_node", record.plan_node_id, "plan_node_id");
          requireV2Ref("plan_node", record.depends_on_plan_node_id, "depends_on_plan_node_id");
        }
        if (type === "knowledge_edge") {
          requireV2Ref("knowledge_node", record.source_node_id, "source_node_id");
          requireV2Ref("knowledge_node", record.target_node_id, "target_node_id");
        }
        if (type === "capture_entry" && record.triaged_to_type && record.triaged_to_id) {
          requireV2Ref(record.triaged_to_type, record.triaged_to_id, "triaged_to_id");
        }
        if (type === "artifact") {
          requireV2Ref(
            artifactSourceEntityTypes[record.source_type],
            record.source_id,
            "source_id",
          );
          requireV2Ref("note", record.origin_note_id, "origin_note_id");
        }
      }
    }

    this.validateSnapshotItemParentGraph(snapshot.items || []);
    this.validateSnapshotTaskParentGraph(snapshot.tasks || []);
    this.validateSnapshotPlanNodeParentGraph(snapshot.plan_nodes || []);
    this.validateSnapshotTaskDependencyGraph(snapshot.task_dependencies || []);
    this.validateSnapshotPlanDependencyGraph(snapshot.plan_dependencies || []);
    this.validateSnapshotKnowledgeEdgeGraph(snapshot.knowledge_edges || []);
  }

  validateSnapshotItemParentGraph(items) {
    for (const item of items.filter((entry) => !entry.deleted_at)) {
      assertItemParentAcyclic(
        items,
        item,
        "Snapshot内のItem親子関係が循環しています。Import前に親Itemを修正してください。",
      );
    }
  }

  validateSnapshotTaskParentGraph(tasks) {
    const active = tasks.filter((t) => !t.deleted_at);
    for (const task of active) {
      if (!task.parent_task_id) continue;
      const byId = new Map(active.map((t) => [String(t.id), t]));
      const seen = new Set([String(task.id)]);
      let currentId = String(task.parent_task_id);
      while (currentId) {
        if (seen.has(currentId))
          throw new Error(
            "Snapshot内のTask親子関係が循環しています。Import前に親Taskを修正してください。",
          );
        seen.add(currentId);
        currentId = String(byId.get(currentId)?.parent_task_id || "");
      }
    }
  }

  validateSnapshotPlanNodeParentGraph(nodes) {
    const active = nodes.filter((n) => !n.deleted_at);
    for (const node of active) {
      if (!node.parent_plan_node_id) continue;
      const byId = new Map(active.map((n) => [String(n.id), n]));
      const seen = new Set([String(node.id)]);
      let currentId = String(node.parent_plan_node_id);
      while (currentId) {
        if (seen.has(currentId))
          throw new Error(
            "Snapshot内のPlanNode親子関係が循環しています。Import前に親PlanNodeを修正してください。",
          );
        seen.add(currentId);
        currentId = String(byId.get(currentId)?.parent_plan_node_id || "");
      }
    }
  }

  validateSnapshotTaskDependencyGraph(deps) {
    for (const dep of deps.filter((d) => !d.deleted_at)) {
      if (!dep.task_id || !dep.depends_on_task_id) continue;
      const edges = deps
        .filter((d) => !d.deleted_at && String(d.id) !== String(dep.id))
        .map((d) => [String(d.task_id), String(d.depends_on_task_id)]);
      edges.push([String(dep.task_id), String(dep.depends_on_task_id)]);
      if (hasPath(edges, String(dep.depends_on_task_id), String(dep.task_id))) {
        throw new Error(
          "Snapshot内のTaskDependencyが循環しています。Import前に依存関係を修正してください。",
        );
      }
    }
  }

  validateSnapshotPlanDependencyGraph(deps) {
    for (const dep of deps.filter((d) => !d.deleted_at)) {
      if (!dep.plan_node_id || !dep.depends_on_plan_node_id) continue;
      const edges = deps
        .filter((d) => !d.deleted_at && String(d.id) !== String(dep.id))
        .map((d) => [String(d.plan_node_id), String(d.depends_on_plan_node_id)]);
      edges.push([String(dep.plan_node_id), String(dep.depends_on_plan_node_id)]);
      if (hasPath(edges, String(dep.depends_on_plan_node_id), String(dep.plan_node_id))) {
        throw new Error(
          "Snapshot内のPlanDependencyが循環しています。Import前に依存関係を修正してください。",
        );
      }
    }
  }

  validateSnapshotKnowledgeEdgeGraph(edges) {
    for (const edge of edges.filter(
      (entry) => !entry.deleted_at && isKnowledgeDirectionalRelationType(entry.relation_type),
    )) {
      if (!edge.source_node_id || !edge.target_node_id) continue;
      const graph = edges
        .filter(
          (entry) =>
            !entry.deleted_at &&
            String(entry.id) !== String(edge.id) &&
            isKnowledgeDirectionalRelationType(entry.relation_type),
        )
        .map((entry) => [String(entry.source_node_id), String(entry.target_node_id)]);
      graph.push([String(edge.source_node_id), String(edge.target_node_id)]);
      if (hasPath(graph, String(edge.target_node_id), String(edge.source_node_id))) {
        throw new Error(
          "Snapshot内のKnowledgeEdgeが循環しています。Import前にrelationの向きを修正してください。",
        );
      }
    }
  }

  recordPlanRevision(oldItem, newItem, reason = "") {
    const fields = ["planned_start", "planned_end", "due_date"];
    const oldValues = Object.fromEntries(fields.map((field) => [field, oldItem[field] ?? null]));
    const newValues = Object.fromEntries(fields.map((field) => [field, newItem[field] ?? null]));
    if (JSON.stringify(oldValues) === JSON.stringify(newValues)) return;
    const timestamp = now();
    this.db
      .prepare(
        `
      INSERT INTO plan_revisions(
        id, item_id, changed_at, changed_by_device_id, old_json, new_json, reason, related_note_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        uuid(),
        newItem.id,
        timestamp,
        this.deviceId,
        JSON.stringify(oldValues),
        JSON.stringify(newValues),
        reason || null,
        newItem.related_note_id || null,
        timestamp,
      );
  }

  remove(type, id) {
    assertEntityType(type);
    const transaction = this.db.transaction(() => this.removeWithinTransaction(type, id));
    return transaction();
  }

  removeWithinTransaction(type, id) {
    assertEntityType(type);
    const existing = this.get(type, id);
    if (!existing) return null;
    // 常設の既定Themeは削除させない。消えるとTheme未設定の解決先が失われる（#282）。
    if (type === "theme" && !isThemeDeletable(existing)) {
      throw new Error("既定Theme「個人業務」は削除できません。");
    }
    this.applyDeletePolicy(type, String(id));
    this.markRemoved(type, String(id));
    return this.get(type, id, true);
  }

  restore(type, id) {
    assertEntityType(type);
    const transaction = this.db.transaction(() => {
      const existing = this.get(type, id, true);
      if (!existing) return null;
      const timestamp = now();
      this.db
        .prepare(
          `
        UPDATE entities
        SET deleted_at = NULL, updated_at = ?, device_id = ?, version = version + 1
        WHERE entity_type = ? AND id = ?
      `,
        )
        .run(timestamp, this.deviceId, type, String(id));
      this.restoreCascadeChildren(type, String(id));
      if (type === "repository_context") this.restoreRepositoryContextReferences(String(id));
      const restored = this.get(type, id);
      this.enqueueSyncEntity(type, restored);
      return restored;
    });
    return transaction();
  }

  applyDeletePolicy(type, id) {
    applyRepositoryDeletePolicy(this, type, id);
  }

  nullifyReferences(parentType, targets, removedId) {
    for (const [entityType, field] of targets) {
      for (const entity of this.list(entityType)) {
        if (entity[field] !== removedId) continue;
        const detached = Array.isArray(entity.detached_references)
          ? entity.detached_references
          : [];
        this.saveWithinTransaction(entityType, {
          ...entity,
          [field]: null,
          detached_references: [
            ...detached.filter((entry) => entry.field !== field),
            { field, parentType, parentId: removedId },
          ],
        });
      }
    }
  }

  nullifyRepositoryContextReferences(removedId) {
    const contextId = String(removedId);
    for (const entityType of ["project", "theme", "task"]) {
      for (const entity of this.list(entityType)) {
        const previousContextIds = Array.isArray(entity.repository_context_ids)
          ? [...new Set(entity.repository_context_ids.map(String).filter(Boolean))]
          : [];
        const previousPrimaryContextId = entity.primary_repository_context_id
          ? String(entity.primary_repository_context_id)
          : null;
        const previousIndex = previousContextIds.indexOf(contextId);
        const wasPrimary = previousPrimaryContextId === contextId;
        if (previousIndex < 0 && !wasPrimary) continue;

        const detachments = Array.isArray(entity.repository_context_detachments)
          ? entity.repository_context_detachments
          : [];
        const marker = {
          kind: "repository_context_detachment",
          contextId,
          previousIndex: previousIndex < 0 ? null : previousIndex,
          wasPrimary,
        };
        this.saveWithinTransaction(entityType, {
          ...entity,
          repository_context_ids: previousContextIds.filter((id) => id !== contextId),
          primary_repository_context_id: wasPrimary ? null : previousPrimaryContextId,
          repository_context_detachments: [
            ...detachments.filter((entry) => String(entry?.contextId || "") !== contextId),
            marker,
          ],
        });
      }
    }
  }

  cascadeWhere(entityType, predicate, parentType, parentId) {
    for (const entity of this.list(entityType)) {
      if (!predicate(entity)) continue;
      this.markRemoved(entityType, entity.id, { parentType, parentId });
    }
  }

  markRemoved(type, id, cascade = null) {
    const existing = this.get(type, id, true);
    if (!existing || existing.deleted_at) return;
    const timestamp = now();
    const data = contentOf(existing);
    if (cascade) data.cascade_deleted_by = cascade;
    this.db
      .prepare(
        `
      UPDATE entities
      SET data_json = ?, deleted_at = ?, updated_at = ?, device_id = ?, version = version + 1
      WHERE entity_type = ? AND id = ?
    `,
      )
      .run(JSON.stringify(data), timestamp, timestamp, this.deviceId, type, id);
    this.enqueueSyncEntity(type, this.get(type, id, true));
  }

  restoreCascadeChildren(parentType, parentId) {
    for (const entityType of workspaceEntityTypes) {
      for (const entity of this.list(entityType, true)) {
        if (!entity.deleted_at) continue;
        const marker = entity.cascade_deleted_by;
        if (marker?.parentType !== parentType || marker?.parentId !== parentId) continue;
        const { cascade_deleted_by: _marker, ...data } = contentOf(entity);
        const timestamp = now();
        this.db
          .prepare(
            `
          UPDATE entities
          SET data_json = ?, deleted_at = NULL, updated_at = ?, device_id = ?, version = version + 1
          WHERE entity_type = ? AND id = ?
        `,
          )
          .run(JSON.stringify(data), timestamp, this.deviceId, entityType, entity.id);
        this.enqueueSyncEntity(entityType, this.get(entityType, entity.id, true));
      }
    }
    this.restoreDetachedReferences(parentType, parentId);
  }

  restoreDetachedReferences(parentType, parentId) {
    for (const entityType of workspaceEntityTypes) {
      for (const entity of this.list(entityType)) {
        const detached = Array.isArray(entity.detached_references)
          ? entity.detached_references
          : [];
        const matching = detached.filter(
          (entry) => entry.parentType === parentType && entry.parentId === parentId,
        );
        if (!matching.length) continue;
        const next = { ...entity };
        for (const entry of matching) {
          if (!next[entry.field]) next[entry.field] = parentId;
        }
        const remaining = detached.filter((entry) => !matching.includes(entry));
        if (remaining.length) next.detached_references = remaining;
        else delete next.detached_references;
        this.saveWithinTransaction(entityType, next);
      }
    }
  }

  restoreRepositoryContextReferences(contextId) {
    for (const entityType of ["project", "theme", "task"]) {
      for (const entity of this.list(entityType)) {
        const detachments = Array.isArray(entity.repository_context_detachments)
          ? entity.repository_context_detachments
          : [];
        const matching = detachments.filter(
          (entry) =>
            entry?.kind === "repository_context_detachment" &&
            String(entry.contextId || "") === String(contextId),
        );
        if (!matching.length) continue;

        const restoredIds = [
          ...new Set((entity.repository_context_ids || []).map(String).filter(Boolean)),
        ];
        for (const entry of matching) {
          if (restoredIds.includes(String(entry.contextId))) continue;
          const index = Number.isInteger(entry.previousIndex)
            ? Math.max(0, Math.min(entry.previousIndex, restoredIds.length))
            : restoredIds.length;
          restoredIds.splice(index, 0, String(entry.contextId));
        }
        const restoredPrimary =
          entity.primary_repository_context_id ||
          (matching.some((entry) => entry.wasPrimary) ? String(contextId) : null);
        const remaining = detachments.filter((entry) => !matching.includes(entry));
        const next = {
          ...entity,
          repository_context_ids: restoredIds,
          primary_repository_context_id: restoredPrimary,
        };
        if (remaining.length) next.repository_context_detachments = remaining;
        else delete next.repository_context_detachments;
        this.saveWithinTransaction(entityType, next);
      }
    }
  }

  bootstrap(legacyWorkspace) {
    if (!this.isEmpty()) return this.loadWorkspace();
    const transaction = this.db.transaction(() => {
      for (const type of workspaceEntityTypes) {
        const records = legacyWorkspace?.[collectionKeyForEntityType(type)] || [];
        for (const record of records) this.insertImported(type, record, "legacy");
      }
    });
    transaction();
    return this.loadWorkspace();
  }

  insertImported(type, input, fallbackSource = "imported", _previous = null, options = {}) {
    assertEntityType(type);
    // AIの作業は、同期で届いた差分に余計な欄があっても決まった欄だけを残す（#751）。
    const normalizedInput =
      type === "task"
        ? normalizeImportedTask(input)
        : type === "agent_work_record"
          ? normalizeAgentWorkRecord(input)
          : input;
    // Receiptはローカルではappend-only。正本が公開した後継revisionの取り込みだけを許す。
    const updatingReceipt =
      type === "work_receipt" && normalizedInput.id && this.get(type, normalizedInput.id, true);
    if (updatingReceipt && !options.allowReceiptRevision) {
      throw new Error("Work Receiptはappend-onlyです。既存Receiptを取り込みで更新できません。");
    }
    validateEntity(type, normalizedInput);
    const timestamp = now();
    const entity = {
      ...withoutRetiredAiVisibility(normalizedInput),
      id: String(normalizedInput.id || uuid()),
      created_at: normalizedInput.created_at || timestamp,
      updated_at: normalizedInput.updated_at || timestamp,
      deleted_at: normalizedInput.deleted_at || null,
      device_id: normalizedInput.device_id || this.deviceId,
      source: normalizedInput.source || fallbackSource,
      version: Number(normalizedInput.version) || 1,
    };
    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO entities(
        entity_type, id, data_json, created_at, updated_at, deleted_at, device_id, source, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        type,
        entity.id,
        JSON.stringify(contentOf(entity)),
        entity.created_at,
        entity.updated_at,
        entity.deleted_at,
        entity.device_id,
        entity.source,
        entity.version,
      );
  }

  mobileGatewayState() {
    return {
      serverId: this.workspaceId,
      serverRevision: Number(this.ensureMeta("sync_device_sequence", "0")) || 0,
      generatedAt: now(),
    };
  }

  pairMobileDevice(input) {
    const id = String(input?.id || "").trim();
    const label = String(input?.label || "").trim();
    const tokenHash = String(input?.tokenHash || "")
      .trim()
      .toLowerCase();
    const scopes = Array.isArray(input?.scopes) ? [...new Set(input.scopes)] : [];
    const pairedAt = String(input?.pairedAt || "").trim();
    if (!id || !label || !pairedAt || !/^[a-f0-9]{64}$/.test(tokenHash)) {
      throw new Error("Mobile device record is invalid");
    }
    if (scopes.length === 0 || scopes.some((scope) => !MOBILE_DEVICE_SCOPES.includes(scope))) {
      throw new Error("Mobile device scopes are invalid");
    }
    const pair = this.db.transaction(() => {
      const existing = this.db
        .prepare(
          `
        SELECT * FROM mobile_devices WHERE id = ?
      `,
        )
        .get(id);
      if (!existing) {
        this.db
          .prepare(
            `
          INSERT INTO mobile_devices(
            id, label, token_hash, scopes_json, created_at, updated_at,
            last_seen_at, revoked_at, deleted_at, version, source
          ) VALUES (?, ?, ?, ?, ?, ?, '', '', NULL, 1, 'pairing')
        `,
          )
          .run(id, label, tokenHash, JSON.stringify(scopes), pairedAt, pairedAt);
      } else {
        if (existing.deleted_at !== null || existing.revoked_at === "") {
          throw new Error("Mobile device already exists");
        }
        this.db
          .prepare(
            `
          UPDATE mobile_devices
          SET label = ?, token_hash = ?, scopes_json = ?, updated_at = ?,
              last_seen_at = '', revoked_at = '', version = version + 1
          WHERE id = ? AND deleted_at IS NULL AND revoked_at <> ''
        `,
          )
          .run(label, tokenHash, JSON.stringify(scopes), pairedAt, id);
      }
      return parseMobileDeviceRow(
        this.db
          .prepare(
            `
        SELECT * FROM mobile_devices WHERE id = ? AND deleted_at IS NULL
      `,
          )
          .get(id),
      );
    });
    const paired = pair();
    if (!paired) throw new Error("Mobile device record was not paired");
    return paired;
  }

  findMobileDeviceByTokenHash(tokenHash) {
    const hash = String(tokenHash || "")
      .trim()
      .toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    return parseMobileDeviceRow(
      this.db
        .prepare(
          `
      SELECT * FROM mobile_devices
      WHERE token_hash = ? AND deleted_at IS NULL
    `,
        )
        .get(hash),
    );
  }

  listMobileDevices() {
    return this.db
      .prepare(
        `
      SELECT * FROM mobile_devices
      WHERE deleted_at IS NULL
      ORDER BY created_at DESC, id ASC
    `,
      )
      .all()
      .map(parseMobileDeviceRow);
  }

  revokeMobileDevice(id, revokedAt) {
    const deviceId = String(id || "").trim();
    const timestamp = String(revokedAt || "").trim();
    if (!deviceId || !timestamp) return null;
    this.db
      .prepare(
        `
      UPDATE mobile_devices
      SET revoked_at = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND deleted_at IS NULL AND revoked_at = ''
    `,
      )
      .run(timestamp, timestamp, deviceId);
    return parseMobileDeviceRow(
      this.db
        .prepare(
          `
      SELECT * FROM mobile_devices WHERE id = ? AND deleted_at IS NULL
    `,
        )
        .get(deviceId),
    );
  }

  touchMobileDevice(id, lastSeenAt) {
    const deviceId = String(id || "").trim();
    const timestamp = String(lastSeenAt || "").trim();
    if (!deviceId || !timestamp) return;
    this.db
      .prepare(
        `
      UPDATE mobile_devices
      SET last_seen_at = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND deleted_at IS NULL AND revoked_at = ''
    `,
      )
      .run(timestamp, timestamp, deviceId);
  }

  /**
   * 差分の目印の台帳（#754 設計の確定 6・#841）。差分ごとの op_id（端末 ID と端末内の連番）と、
   * 本体が振った確定の連番（seq）の対応を、この端末の手元に持つ。同期される記録ではなく、
   * 同期フォルダの差分と、本体が書く確定の知らせ（devices/<本体>/confirmations/）から
   * いつでも作り直せる派生の値。
   *
   * schema_version は上げない（ensurePerformanceIndexes と同じ考え）。上げると前の版の
   * アプリが DB を開けなくなり、NAS の入れ替えの切り戻しも効かなくなる。前の版は、この表を
   * 知らずに無視する。
   *
   * - seq が NULL の行は未確定。本体はこの行を、入った順（端末ごとの順は保たれる）に採番する。
   * - op_id が主キーなので、同じ差分を二度読んでも二度採番しない。
   * - confirmed_by は採番した本体、published_at はその本体が確定の知らせを書き出した時刻。
   */
  ensureSyncOpLedger() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_op_ledger (
        op_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_sequence INTEGER NOT NULL,
        entity_type TEXT,
        entity_id TEXT,
        base_seq INTEGER,
        recorded_at TEXT NOT NULL,
        seq INTEGER UNIQUE,
        epoch INTEGER,
        confirmed_by TEXT,
        confirmed_at TEXT,
        published_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sync_op_ledger_device_v1
        ON sync_op_ledger(device_id, seq);
      CREATE INDEX IF NOT EXISTS idx_sync_op_ledger_device_sequence_v1
        ON sync_op_ledger(device_id, device_sequence);
      CREATE INDEX IF NOT EXISTS idx_sync_op_ledger_unpublished_v1
        ON sync_op_ledger(confirmed_by, seq)
        WHERE published_at IS NULL AND seq IS NOT NULL;
    `);
  }

  /**
   * from の次から途切れずに知っている確定の連番の最大（from から始まって 1 つも無ければ from）。
   * 知らせのファイルが前後して届いた時、途切れた先のファイルを読まずに待つために使う（先に読むと、
   * 前のファイルを読み落とす）。世代ごとの範囲の始まりから数えるので、前の世代の本体のフォルダが
   * 消えていても、今の世代の知らせは待ち続けない。
   */
  syncContiguousConfirmedSeq(from = 0) {
    const start = Number.isSafeInteger(from) && from >= 0 ? from : 0;
    const first = this.db
      .prepare("SELECT 1 AS found FROM sync_op_ledger WHERE seq = ?")
      .get(start + 1);
    if (!first) return start;
    return Number(
      this.db
        .prepare(
          `SELECT MIN(a.seq) AS seq FROM sync_op_ledger AS a
            WHERE a.seq > ?
              AND NOT EXISTS (SELECT 1 FROM sync_op_ledger AS b WHERE b.seq = a.seq + 1)`,
        )
        .get(start)?.seq || start,
    );
  }

  /**
   * 有効でない確定（isValid が false）を未確定に戻す。指定の世代の歴史が変わった時に呼ぶ。
   * 降格に気づく前の旧本体が引き継ぎより上に振った連番を、書き出し済みでも全端末で外し、
   * 新しい本体が振り直した連番とそろえる。
   * @param {(row: { epoch: number, source: string, seq: number }) => boolean} isValid
   * @returns {number} 戻した行の数
   */
  invalidateSyncConfirmations(isValid) {
    const rows = this.db
      .prepare("SELECT op_id, epoch, confirmed_by, seq FROM sync_op_ledger WHERE seq IS NOT NULL")
      .all();
    const reset = this.db.prepare(
      `UPDATE sync_op_ledger
          SET seq = NULL, epoch = NULL, confirmed_by = NULL, confirmed_at = NULL, published_at = NULL
        WHERE op_id = ?`,
    );
    return this.db.transaction(() => {
      let count = 0;
      for (const row of rows) {
        if (isValid({ epoch: row.epoch, source: row.confirmed_by, seq: row.seq })) continue;
        reset.run(row.op_id);
        count += 1;
      }
      return count;
    })();
  }

  /** この端末の差分のうち、目印（op_id）を持つ最初の連番。前の版から上げた端末で、境目になる。 */
  syncOpIdsSince() {
    const row = this.db
      .prepare("SELECT MIN(device_sequence) AS since FROM sync_op_ledger WHERE device_id = ?")
      .get(this.deviceId);
    return row?.since ? Number(row.since) : null;
  }

  /**
   * ほかの端末の差分 from..to（取り込み済みの範囲）のうち、台帳に無い行を足す（本体だけが呼ぶ）。
   * 本体が前の版で動いていた間に取り込んだ差分は台帳に入っていないので、そのままでは採番されず、
   * 作った端末で永久に未確定が残る。op_id は「端末 ID:連番」なので、ファイルを読まずに作れる。
   * @returns {number} 足した行の数
   */
  ensureSyncOpsRange(deviceId, from, to) {
    if (
      !deviceId ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 1 ||
      to < from
    )
      return 0;
    const present = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM sync_op_ledger
            WHERE device_id = ? AND device_sequence BETWEEN ? AND ?`,
        )
        .get(String(deviceId), from, to)?.count || 0,
    );
    if (present >= to - from + 1) return 0;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO sync_op_ledger(op_id, device_id, device_sequence, recorded_at)
       VALUES(?, ?, ?, ?)`,
    );
    const timestamp = now();
    return this.db.transaction(() => {
      let added = 0;
      for (let sequence = from; sequence <= to; sequence += 1) {
        added += insert.run(
          syncOpId(deviceId, sequence),
          String(deviceId),
          sequence,
          timestamp,
        ).changes;
      }
      return added;
    })();
  }

  /**
   * 本体でなくなった端末が、振ったのに知らせを書き出していない連番を外す（未確定に戻す）。
   * 書き出していない連番はほかの端末が知らず、新しい本体が同じ差分に別の連番を振るので、
   * 残すと知らせと台帳が食い違う。書き出し済みの連番は、ほかの端末も知っているので残す。
   */
  revertUnpublishedSyncConfirmations(deviceId) {
    return this.db
      .prepare(
        `UPDATE sync_op_ledger
            SET seq = NULL, epoch = NULL, confirmed_by = NULL, confirmed_at = NULL
          WHERE confirmed_by = ? AND published_at IS NULL AND seq IS NOT NULL`,
      )
      .run(String(deviceId)).changes;
  }

  /** この端末が知っている確定の連番の最大（無ければ 0）。新しい差分の base_seq にする。 */
  syncKnownConfirmedSeq() {
    return Number(this.db.prepare("SELECT MAX(seq) AS seq FROM sync_op_ledger").get()?.seq || 0);
  }

  /**
   * 差分を台帳に入れる（自端末で作った時と、他の端末の差分を取り込んだ時）。op_id の無い差分
   * （前の版の端末が書いた物）と、op_id が封筒（端末 ID・連番）と食い違う差分は入れない。
   * 既に確定の知らせで入っていた行には、記録の種類と ID だけを足す。
   */
  recordSyncOp(packet) {
    const opId = syncOpIdOf(packet);
    if (!opId) return false;
    this.db
      .prepare(
        `
      INSERT INTO sync_op_ledger(op_id, device_id, device_sequence, entity_type, entity_id, base_seq, recorded_at)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(op_id) DO UPDATE SET
        entity_type = COALESCE(sync_op_ledger.entity_type, excluded.entity_type),
        entity_id = COALESCE(sync_op_ledger.entity_id, excluded.entity_id),
        base_seq = COALESCE(sync_op_ledger.base_seq, excluded.base_seq)
    `,
      )
      .run(
        opId,
        String(packet.deviceId),
        Number(packet.deviceSequence),
        typeof packet.entityType === "string" ? packet.entityType : null,
        packet.entityId === undefined || packet.entityId === null ? null : String(packet.entityId),
        Number.isSafeInteger(packet.baseSeq) && packet.baseSeq >= 0 ? packet.baseSeq : null,
        now(),
      );
    return true;
  }

  /**
   * 本体として、未確定の差分に確定の連番を振る。今知っている最大と、この世代が引き継いだ連番
   * （handoverSeq）の大きい方の次から、入った順（rowid）に振る。入った順の並びの中で、同じ端末の
   * 差分どうしは端末内の連番の順に並べ直す（後から足した行 ensureSyncOpsRange が、先に入った
   * 新しい差分より前に来るように）。端末をまたいだ入った順はそのまま保つ。
   * @returns {Array<{ opId: string, seq: number }>}
   */
  confirmPendingSyncOps({ epoch, primaryDeviceId, startAfter = 0 }) {
    return this.db.transaction(() => {
      const pending = this.db
        .prepare(
          // 競合の候補（#842）：本体の手元で競合として本人の選択を待っている記録への差分は、選ばれる
          // まで振らない（保留）。選んだ結果は新しい差分として届き、競合が閉じた回に、保留した差分も
          // その結果の差分も確定する。記録の種類と ID の分からない行（足し込み・知らせで先に入った行）は、
          // 競合を確かめられないので振る。
          `SELECT op_id, device_id, device_sequence FROM sync_op_ledger AS ledger
            WHERE seq IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM sync_conflicts AS conflict
                 WHERE conflict.entity_type = ledger.entity_type
                   AND conflict.entity_id = ledger.entity_id
              )
            ORDER BY rowid`,
        )
        .all();
      if (!pending.length) return [];
      const byDevice = new Map();
      for (const row of pending) {
        if (!byDevice.has(row.device_id)) byDevice.set(row.device_id, []);
        byDevice.get(row.device_id).push(row);
      }
      for (const rows of byDevice.values())
        rows.sort((a, b) => a.device_sequence - b.device_sequence);
      const ordered = pending.map((row) => byDevice.get(row.device_id).shift());
      // 今の世代で振った最大と、この世代の始まり（引き継いだ連番）の大きい方の次から。前の世代の
      // 有効な連番は始まり以下に収まる（範囲の外は invalidateSyncConfirmations が外している）。
      const epochMax = Number(
        this.db.prepare("SELECT MAX(seq) AS seq FROM sync_op_ledger WHERE epoch = ?").get(epoch)
          ?.seq || 0,
      );
      let seq = Math.max(epochMax, startAfter);
      const timestamp = now();
      const update = this.db.prepare(
        `UPDATE sync_op_ledger
            SET seq = ?, epoch = ?, confirmed_by = ?, confirmed_at = ?
          WHERE op_id = ? AND seq IS NULL`,
      );
      return ordered.map((row) => {
        seq += 1;
        update.run(seq, epoch, primaryDeviceId, timestamp, row.op_id);
        return { opId: row.op_id, seq };
      });
    })();
  }

  /** この端末が本体として振り、まだ知らせを書き出していない確定（連番の順）。 */
  unpublishedSyncConfirmations(primaryDeviceId) {
    return this.db
      .prepare(
        `SELECT op_id, seq, epoch FROM sync_op_ledger
          WHERE confirmed_by = ? AND published_at IS NULL AND seq IS NOT NULL
          ORDER BY seq`,
      )
      .all(String(primaryDeviceId))
      .map((row) => ({ opId: row.op_id, seq: row.seq, epoch: row.epoch }));
  }

  markSyncConfirmationsPublished(opIds) {
    const update = this.db.prepare(
      "UPDATE sync_op_ledger SET published_at = ? WHERE op_id = ? AND published_at IS NULL",
    );
    const timestamp = now();
    this.db.transaction(() => {
      for (const opId of opIds) update.run(timestamp, opId);
    })();
  }

  /**
   * 本体の確定の知らせを台帳に入れる。同じ op_id に別の連番、同じ連番に別の op_id が来たら、
   * 二重の採番として全部を入れずに止める（code: SYNC_CONFIRMATION_MISMATCH）。
   * 差分がまだ届いていない op_id も、端末 ID と連番を op_id から読んで先に入れておく。
   * @returns {number} 新しく確定になった件数
   */
  applySyncConfirmations(entries, { epoch, primaryDeviceId, isValid = () => true, own = false }) {
    return this.db.transaction(() => {
      const byOp = this.db.prepare("SELECT seq FROM sync_op_ledger WHERE op_id = ?");
      const bySeq = this.db.prepare("SELECT op_id FROM sync_op_ledger WHERE seq = ?");
      const upsert = this.db.prepare(
        `INSERT INTO sync_op_ledger(op_id, device_id, device_sequence, recorded_at, seq, epoch, confirmed_by, confirmed_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(op_id) DO UPDATE SET
           seq = excluded.seq, epoch = excluded.epoch,
           confirmed_by = excluded.confirmed_by, confirmed_at = excluded.confirmed_at
         WHERE sync_op_ledger.seq IS NULL`,
      );
      const markPublished = this.db.prepare(
        "UPDATE sync_op_ledger SET published_at = COALESCE(published_at, ?) WHERE op_id = ?",
      );
      let confirmed = 0;
      const timestamp = now();
      for (const entry of entries) {
        const parsed = parseSyncOpId(entry?.opId);
        if (!parsed || !Number.isSafeInteger(entry.seq) || entry.seq <= 0) {
          throw syncConfirmationMismatch("確定の知らせの形が不正です。");
        }
        // 有効な範囲の外（降格に気づく前の旧本体の書き出しなど）は受けない。
        if (!isValid(entry.seq)) continue;
        const known = byOp.get(entry.opId);
        if (known && known.seq !== null && known.seq !== entry.seq) {
          throw syncConfirmationMismatch(
            `差分 ${entry.opId} に、別の確定の連番（${known.seq} と ${entry.seq}）が振られています。`,
          );
        }
        const holder = bySeq.get(entry.seq);
        if (holder && holder.op_id !== entry.opId) {
          throw syncConfirmationMismatch(
            `確定の連番 ${entry.seq} が、二つの差分（${holder.op_id} と ${entry.opId}）に振られています。`,
          );
        }
        if (known?.seq === entry.seq) {
          // 自分のフォルダに書き出してあった確定は、書き出し済みにする（落ちて印を付け損ねた分）。
          if (own) markPublished.run(timestamp, entry.opId);
          continue;
        }
        upsert.run(
          entry.opId,
          parsed.deviceId,
          parsed.deviceSequence,
          timestamp,
          entry.seq,
          epoch,
          primaryDeviceId,
          timestamp,
        );
        if (own) markPublished.run(timestamp, entry.opId);
        confirmed += 1;
      }
      return confirmed;
    })();
  }

  /** 台帳の未確定の数（全端末の差分。引っ越しの前に本体が確定し切ったかを見る。#843）。 */
  syncPendingConfirmationCount() {
    return Number(
      this.db.prepare("SELECT COUNT(*) AS count FROM sync_op_ledger WHERE seq IS NULL").get()
        ?.count || 0,
    );
  }

  /** ある世代で振った確定の連番の最大（無ければ 0）。 */
  syncEpochMaxSeq(epoch) {
    return Number(
      this.db.prepare("SELECT MAX(seq) AS seq FROM sync_op_ledger WHERE epoch = ?").get(epoch)
        ?.seq || 0,
    );
  }

  /** 本体の手元で、競合の候補として確定を保留している差分の数（#842）。 */
  syncHeldForConflictCount() {
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM sync_op_ledger AS ledger
            WHERE seq IS NULL
              AND EXISTS (
                SELECT 1 FROM sync_conflicts AS conflict
                 WHERE conflict.entity_type = ledger.entity_type
                   AND conflict.entity_id = ledger.entity_id
              )`,
        )
        .get()?.count || 0,
    );
  }

  /** この端末が作った差分のうち、まだ本体の確定が届いていない数。 */
  syncUnconfirmedCount() {
    return Number(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM sync_op_ledger WHERE device_id = ? AND seq IS NULL")
        .get(this.deviceId)?.count || 0,
    );
  }

  /** 差分の op_id から、確定の連番を引く（無ければ null）。 */
  syncConfirmedSeq(opId) {
    const row = this.db.prepare("SELECT seq FROM sync_op_ledger WHERE op_id = ?").get(String(opId));
    return row?.seq ?? null;
  }

  /** ある本体の確定の知らせを、どのファイルまで読んだか（ファイル名。無ければ空）。 */
  syncConfirmationsReadThrough(sourceDeviceId) {
    return (
      this.db
        .prepare("SELECT value FROM workspace_meta WHERE key = ?")
        .get(`sync_confirmations_read:${sourceDeviceId}`)?.value || ""
    );
  }

  setSyncConfirmationsReadThrough(sourceDeviceId, fileName) {
    this.db
      .prepare(
        `INSERT INTO workspace_meta(key, value) VALUES(?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(`sync_confirmations_read:${sourceDeviceId}`, String(fileName));
  }

  /** 自端末が最後に採番した差分の連番。共有フォルダに公開済みの連番との照合に使う。 */
  syncDeviceSequence() {
    return Number(this.ensureMeta("sync_device_sequence", "0")) || 0;
  }

  nextSyncSequence() {
    const current = Number(this.ensureMeta("sync_device_sequence", "0")) || 0;
    const next = current + 1;
    this.db
      .prepare(
        `
      INSERT INTO workspace_meta(key, value) VALUES('sync_device_sequence', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
      )
      .run(String(next));
    return next;
  }

  syncHead(type, id) {
    return (
      this.db
        .prepare(
          "SELECT revision_id FROM sync_entity_heads WHERE entity_type = ? AND entity_id = ?",
        )
        .get(type, String(id))?.revision_id || ""
    );
  }

  setSyncHead(type, id, revisionId) {
    this.db
      .prepare(
        `
      INSERT INTO sync_entity_heads(entity_type, entity_id, revision_id) VALUES(?, ?, ?)
      ON CONFLICT(entity_type, entity_id) DO UPDATE SET revision_id = excluded.revision_id
    `,
      )
      .run(type, String(id), revisionId);
  }

  enqueueSyncEntity(type, entity, parentRevisionIds, relayRevisionId = "", fixedRevisionId = "") {
    if (!entity) return null;
    // 写した記録の最初の版（writeDerivedRecords）は、change ID も版の ID と同じ値にする。
    // 自端末の差分は revisionId = change_id という前提（enqueueOrphanSyncRelays）を崩さないため。
    const changeId = fixedRevisionId || uuid();
    const sequence = this.nextSyncSequence();
    const currentHead = this.syncHead(type, entity.id);
    const parents = Array.isArray(parentRevisionIds)
      ? [...new Set(parentRevisionIds.filter((entry) => typeof entry === "string" && entry))]
      : currentHead
        ? [currentHead]
        : [];
    const timestamp = now();
    const packet = {
      format: "tasken-sync-change",
      formatVersion: 1,
      workspaceId: this.workspaceId,
      changeId,
      revisionId: relayRevisionId || changeId,
      parentRevisionIds: parents,
      deviceId: this.deviceId,
      deviceSequence: sequence,
      // 差分の目印（#841）。op_id は重複を防ぐ鍵、base_seq は競合を見る基準（作った時点で
      // この端末が知っていた本体の確定の連番の最大）。端末が仮の連番を振ることはしない。
      opId: syncOpId(this.deviceId, sequence),
      baseSeq: this.syncKnownConfirmedSeq(),
      entityType: type,
      entityId: entity.id,
      entity,
      createdAt: timestamp,
      ...(relayRevisionId ? { relay: true } : {}),
    };
    this.db
      .prepare(
        `
      INSERT INTO sync_outbox(change_id, device_sequence, payload_json, created_at)
      VALUES(?, ?, ?, ?)
    `,
      )
      .run(changeId, sequence, JSON.stringify(packet), timestamp);
    this.recordSyncOp(packet);
    if (!relayRevisionId) this.setSyncHead(type, entity.id, changeId);
    return packet;
  }

  /**
   * 切った機能の記録を、別の種類へ写した記録として書く（#755 束7。待ち → Task と、その期限）。
   * records は { type, entity, operationAt } の並び。entity の中身と operationAt（更新の時刻）は
   * 元の記録だけから決まる値にし、どの端末で写しても同じ中身にする。
   *
   * - 同じ ID の記録が、消した物（墓標）も含めて既にあれば書かない。写すのは一度だけで、
   *   本人が消した写しを作り直さない。
   * - 差分の版の ID は種類・ID・中身から決める（derivedRecords.mjs）。2 台が同じ中身を独立に
   *   写しても、同期では同じ版として 1 件に収まる。中身が違えば競合になる。
   * - 最初の版の ID は端末ごとの控え（workspace_meta）にも残し、後から届いた最初の版と比べる。
   * - 全部を 1 つの transaction で書き、どれかが書けなければ何も書かない。書いた件数を返す。
   */
  writeDerivedRecords(records) {
    return this.db.transaction(() => {
      let written = 0;
      for (const { type, entity, operationAt } of records) {
        if (!entity?.id || this.get(type, entity.id, true)) continue;
        const saved = this.saveWithinTransaction(type, entity, {
          skipSync: true,
          __canonicalOperationAt: operationAt,
        });
        const revisionId = derivedRootRevisionId(type, saved);
        this.rememberDerivedRoot(type, saved.id, revisionId);
        this.enqueueSyncEntity(type, saved, [], "", revisionId);
        written += 1;
      }
      return written;
    })();
  }

  /**
   * 同期される記録の中のパスをルート相対へ移す（#803 段 6・#814）。
   *
   * 変換後の Entity は呼び手（services/pathRelativization.ts）が元の記録だけから決める。
   * ここは保存と差分の積み方だけを持つ。
   * - 更新時刻は元の記録のままにする（__canonicalOperationAt）。変換した端末の時計で決めると、
   *   2 台が同じ変換をしても中身が食い違い、版の ID がそろわない。
   * - 差分の版の ID は呼び手が決めた固定の ID（元の版と変換後の Entity から決まる）を使い、
   *   親は変換前の head にする。同じ変換が別の端末でも走っていれば、その端末では head が
   *   既に固定の ID になっているので何もしない（同期で届いた同じ版は duplicate になる）。
   * - 既に変換済みの head なら null を返す。
   */
  applyPathRelativization(type, entity, fixedRevisionId) {
    if (!entity?.id || !fixedRevisionId) return null;
    return this.db.transaction(() => {
      const existing = this.get(type, entity.id, true);
      if (!existing || existing.deleted_at) return null;
      const headBefore = this.syncHead(type, entity.id);
      if (headBefore === fixedRevisionId) return null;
      const saved = this.saveWithinTransaction(type, entity, {
        skipSync: true,
        __canonicalOperationAt: existing.updated_at,
      });
      this.enqueueSyncEntity(type, saved, headBefore ? [headBefore] : [], "", fixedRevisionId);
      return saved;
    })();
  }

  /**
   * 古い AI の作業ログを畳んだ後に、手元から退かせる物の ID（#751 PR 4。services/agentSessionFold.ts）。
   * - 会話（agent_session）。消した物も含めて全部。
   * - 会話の案（ai_proposal の payload_type = agent_sessions）。ほかの案（task_work など）は残す。
   * - 会話を主語か目的語に持つ結び付け（reference）。
   * - 会話・上の案・上の結び付けを指す来歴（change_event）。会話を指す来歴は、会話が手元に
   *   無くても退かせる（古い版の端末から後で届いた物）。
   */
  agentSessionRetirementTargets() {
    const ids = (sql) =>
      this.db
        .prepare(sql)
        .all()
        .map((row) => String(row.id));
    const sessions = ids("SELECT id FROM entities WHERE entity_type = 'agent_session'");
    const proposals = ids(
      `SELECT id FROM entities WHERE entity_type = 'ai_proposal' AND json_valid(data_json)
         AND json_extract(data_json, '$.payload_type') = 'agent_sessions'`,
    );
    const references = this.list("reference", true)
      .filter((reference) => referenceTouchesAgentSession(reference))
      .map((reference) => String(reference.id));
    const proposalIds = new Set(proposals);
    const referenceIds = new Set(references);
    const events = this.db
      .prepare(
        `SELECT id,
           COALESCE(json_extract(data_json, '$.entity_type'), json_extract(data_json, '$.entity_ref.type')) AS target_type,
           COALESCE(json_extract(data_json, '$.entity_id'), json_extract(data_json, '$.entity_ref.id')) AS target_id
         FROM entities WHERE entity_type = 'change_event' AND json_valid(data_json)`,
      )
      .all()
      .filter(
        (row) =>
          row.target_type === "agent_session" ||
          (row.target_type === "ai_proposal" && proposalIds.has(String(row.target_id))) ||
          (row.target_type === "reference" && referenceIds.has(String(row.target_id))),
      )
      .map((row) => String(row.id));
    return {
      agent_session: sessions,
      ai_proposal: proposals,
      change_event: events,
      reference: references,
    };
  }

  /**
   * 古い AI の作業ログを畳み、退かせる（#751 PR 4）。全部を 1 つの transaction で行う。
   * records は services/agentSessionFold.ts が会話だけから決めた { entity, operationAt }。
   * targets は控えを取る前に決めた退かせる物（agentSessionRetirementTargets の形）。控えを取る
   * 間に届いた物は控えに無いので、ここでは退かせず、次の起動（新しい控えを取る）に回す。
   * 省くと、今ある物を全部退かせる（試験と測る台本のため）。
   *
   * - 畳む: 同じ ID の記録が消した物も含めて既にあれば書かない。記録は同期に載せずに保存し、
   *   版の ID を中身から決めた最初の版の差分を 1 つ出す（待ちを写した Task と同じ道。
   *   derivedRecords.mjs）。2 台が同じ中身に畳めば同じ版として 1 件に収まり、中身が違えば
   *   （片方にだけ削除や Theme の付け替えが届いていた）ふつうの競合として本人に見せる。
   *   黙って片方を残さない。消した会話を畳んだ記録は、同じ版の中で消した印を持つ。
   * - 後から届いた、消した印の付いた会話: 同じ ID の記録が消されずにあれば（先に畳んだ後に、
   *   古い版の端末で本人が会話を消した）、その記録をふつうの道で消す（差分が他の端末へ届く）。
   * - 退かせる: 退かせる物の行を entities・sync_entity_heads・sync_conflicts から消す。この端末の
   *   送信済みの差分のうち、それらを指す行は、行を消さずに封筒だけの空の差分（retired）へ
   *   書き換える（連番が欠けると受け手が止まる）。書き換えた行は未公開に戻し、次の同期で共有
   *   フォルダの同じファイルも空の差分へ書き直させる（sharedFolderSync.mjs の publishPacket）。
   * - 何かを消したら、次の起動でファイルを縮める印を付ける（compactIfRequested）。
   */
  foldAgentSessions(records, plannedTargets) {
    return this.db.transaction(() => {
      const type = "agent_work_record";
      let folded = 0;
      for (const { entity, operationAt } of records || []) {
        if (!entity?.id || this.get(type, entity.id, true)) continue;
        const { deleted_at: deletedAt, ...content } = entity;
        this.saveWithinTransaction(type, content, {
          skipSync: true,
          source: "migration",
          __canonicalOperationAt: operationAt,
        });
        if (deletedAt)
          this.db
            .prepare("UPDATE entities SET deleted_at = ? WHERE entity_type = ? AND id = ?")
            .run(String(deletedAt), type, String(entity.id));
        const saved = this.get(type, entity.id, true);
        const revisionId = derivedRootRevisionId(type, saved);
        this.rememberDerivedRoot(type, saved.id, revisionId);
        this.enqueueSyncEntity(type, saved, [], "", revisionId);
        folded += 1;
      }

      const targets = plannedTargets || this.agentSessionRetirementTargets();
      let recordsDeleted = 0;
      for (const id of targets.agent_session) {
        const session = this.get("agent_session", id, true);
        if (session?.deleted_at && this.get(type, id)) {
          this.removeWithinTransaction(type, id);
          recordsDeleted += 1;
        }
      }
      const removeEntity = this.db.prepare("DELETE FROM entities WHERE entity_type = ? AND id = ?");
      const removeHead = this.db.prepare(
        "DELETE FROM sync_entity_heads WHERE entity_type = ? AND entity_id = ?",
      );
      const removeConflict = this.db.prepare(
        "DELETE FROM sync_conflicts WHERE entity_type = ? AND entity_id = ?",
      );
      const retired = {};
      for (const [entityType, ids] of Object.entries(targets)) {
        retired[entityType] = 0;
        for (const id of ids) {
          retired[entityType] += removeEntity.run(entityType, id).changes;
          removeHead.run(entityType, id);
          removeConflict.run(entityType, id);
        }
      }
      // 行の無い会話の head と競合も残さない（控えの後に届いた、行のある会話の物は次の起動へ）。
      const orphanSession = `entity_type = 'agent_session' AND NOT EXISTS (
        SELECT 1 FROM entities WHERE entities.entity_type = 'agent_session' AND entities.id = entity_id)`;
      this.db.prepare(`DELETE FROM sync_entity_heads WHERE ${orphanSession}`).run();
      this.db.prepare(`DELETE FROM sync_conflicts WHERE ${orphanSession}`).run();

      const targetIds = Object.fromEntries(
        Object.entries(targets).map(([entityType, ids]) => [entityType, new Set(ids)]),
      );
      const sessionRowExists = this.db.prepare(
        "SELECT 1 FROM entities WHERE entity_type = 'agent_session' AND id = ?",
      );
      // 中身（数百 MB）を JS で読まないよう、封筒の欄だけを SQL で取り出す。
      const candidates = this.db
        .prepare(
          `SELECT change_id,
             json_extract(payload_json, '$.format') AS format,
             json_extract(payload_json, '$.formatVersion') AS format_version,
             json_extract(payload_json, '$.workspaceId') AS workspace_id,
             json_extract(payload_json, '$.changeId') AS packet_change_id,
             json_extract(payload_json, '$.revisionId') AS revision_id,
             json_extract(payload_json, '$.parentRevisionIds') AS parent_revision_ids,
             json_extract(payload_json, '$.deviceId') AS device_id,
             json_extract(payload_json, '$.deviceSequence') AS device_sequence,
             json_extract(payload_json, '$.entityType') AS entity_type,
             json_extract(payload_json, '$.entityId') AS entity_id,
             json_extract(payload_json, '$.createdAt') AS created_at,
             json_extract(payload_json, '$.opId') AS op_id,
             json_extract(payload_json, '$.baseSeq') AS base_seq
           FROM sync_outbox
           WHERE json_valid(payload_json)
             AND json_extract(payload_json, '$.entityType')
               IN ('agent_session', 'ai_proposal', 'change_event', 'reference')
             AND json_extract(payload_json, '$.retired') IS NULL`,
        )
        .all();
      const rewrite = this.db.prepare(
        "UPDATE sync_outbox SET payload_json = ?, published_at = NULL WHERE change_id = ?",
      );
      let outboxRetired = 0;
      for (const row of candidates) {
        const entityId = String(row.entity_id ?? "");
        // 会話の差分は、退かせる会話の物と、手元に行の無い会話の物（前に退かせた会話の中継など）。
        const retire =
          targetIds[row.entity_type]?.has(entityId) ||
          (row.entity_type === "agent_session" && !sessionRowExists.get(entityId));
        if (!retire) continue;
        const envelope = retiredSyncEnvelope({
          format: row.format,
          formatVersion: row.format_version,
          workspaceId: row.workspace_id,
          changeId: row.packet_change_id,
          revisionId: row.revision_id,
          parentRevisionIds:
            typeof row.parent_revision_ids === "string"
              ? JSON.parse(row.parent_revision_ids)
              : undefined,
          deviceId: row.device_id,
          deviceSequence: row.device_sequence,
          entityType: row.entity_type,
          entityId,
          createdAt: row.created_at,
          // 差分の目印（#841）。前の版の差分には無い（null は retiredSyncEnvelope が抜く）。
          opId: row.op_id,
          baseSeq: row.base_seq,
        });
        rewrite.run(JSON.stringify(envelope), row.change_id);
        outboxRetired += 1;
      }

      const removed = Object.values(retired).reduce((sum, value) => sum + value, 0);
      if (removed || outboxRetired)
        this.db
          .prepare(
            "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          )
          .run(COMPACTION_MARK, JSON.stringify({ reason: "agent_session_fold", attempts: 0 }));
      return {
        folded,
        records_deleted: recordsDeleted,
        retired,
        outbox_retired: outboxRetired,
      };
    })();
  }

  /**
   * 印があれば、ファイルを縮める（VACUUM）。退かせた行の場所は、auto_vacuum の無い SQLite では
   * 空きのまま残り、ファイルは縮まない。VACUUM は数百 MB の写しを作り直すので数秒〜十数秒かかり、
   * その間ほかの処理を止める（better-sqlite3 は同期）。そこで畳んだ起動では行わず、次の起動で
   * DB を開いた直後、窓を出す前に一度だけ行う。WAL に書かれた分は TRUNCATE で戻す。
   * 失敗しても起動は止めず、3 回続けて失敗したら印を外す（起動のたびに長く待たせない）。
   * @returns {null | { state: "done", before: number, after: number, ms: number } |
   *   { state: "failed", before: number, attempts: number, code: string }}
   */
  compactIfRequested() {
    const raw = this.db
      .prepare("SELECT value FROM workspace_meta WHERE key = ?")
      .get(COMPACTION_MARK)?.value;
    if (raw === undefined) return null;
    let attempts;
    try {
      attempts = Number(JSON.parse(raw).attempts) || 0;
    } catch {
      attempts = 0;
    }
    const fileSize = (filePath) => {
      try {
        return fs.statSync(filePath).size;
      } catch {
        return 0;
      }
    };
    const size = () => fileSize(this.db.name) + fileSize(`${this.db.name}-wal`);
    const before = size();
    const started = Date.now();
    try {
      this.db.exec("VACUUM");
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch (error) {
      attempts += 1;
      const mark = this.db.prepare(
        "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      if (attempts >= 3)
        this.db.prepare("DELETE FROM workspace_meta WHERE key = ?").run(COMPACTION_MARK);
      else mark.run(COMPACTION_MARK, JSON.stringify({ reason: "agent_session_fold", attempts }));
      return { state: "failed", before, attempts, code: String(error?.code || "") };
    }
    this.db.prepare("DELETE FROM workspace_meta WHERE key = ?").run(COMPACTION_MARK);
    return { state: "done", before, after: size(), ms: Date.now() - started };
  }

  /** その記録を作った写しの最初の版の ID（端末ごとの控え）。写した記録でなければ空文字。 */
  derivedRoot(type, id) {
    return (
      this.db
        .prepare("SELECT value FROM workspace_meta WHERE key = ?")
        .get(derivedRootMetaKey(type, String(id)))?.value || ""
    );
  }

  rememberDerivedRoot(type, id, revisionId) {
    this.db
      .prepare(
        "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(derivedRootMetaKey(type, String(id)), revisionId);
  }

  /**
   * 作成端末の差分が共有フォルダから消えたEntityを、自端末の差分として中継する。
   * 受信した変更は自端末のOutboxに入らないため、作成端末のリセットや同期フォルダの
   * 作り直しの後は、記録を持つ端末があっても新しい端末へ届かなかった。
   * 中継は既存のRevision IDを保ち、親には自端末が公開した同じEntityのRevisionを並べる。
   * 受信側は欠けているEntityの補充と、親を持つheadの早送りだけに使う。
   */
  enqueueOrphanSyncRelays(availableDeviceIds) {
    return this.db.transaction(() => {
      // 中継が要るのは、headが自端末の送信履歴になく（publishedでない）、作成端末の差分も
      // 共有フォルダから消えたEntityだけ。起動後の最初の同期で走り、従来は送信履歴
      // （実データ257MB）と全Entityを読んで1.6秒かかっていた。
      // まず列だけで候補を絞る。自端末の通常の差分は revisionId = change_id なので、headが
      // change_idにあれば必ず公開済み。作成端末（entities.device_id）のフォルダがあれば中継しない。
      // 候補が残ったときだけ送信履歴を読み、従来と同じ判定をする。
      const candidates = this.db
        .prepare(
          `
        SELECT head.entity_type, head.entity_id, entity.device_id
        FROM sync_entity_heads AS head
        JOIN entities AS entity
          ON entity.entity_type = head.entity_type AND entity.id = head.entity_id
        WHERE head.revision_id <> ''
          AND NOT EXISTS (SELECT 1 FROM sync_outbox AS outbox WHERE outbox.change_id = head.revision_id)
      `,
        )
        .all()
        .filter((row) => row.device_id === this.deviceId || !availableDeviceIds.has(row.device_id));
      if (!candidates.length) return 0;
      const candidateIds = new Map();
      for (const row of candidates) {
        if (!candidateIds.has(row.entity_type)) candidateIds.set(row.entity_type, new Set());
        candidateIds.get(row.entity_type).add(row.entity_id);
      }

      const published = new Set();
      const ownRevisions = new Map();
      const rows = this.db
        .prepare(
          `
        SELECT
          json_extract(payload_json, '$.revisionId') AS revision_id,
          json_extract(payload_json, '$.entityType') AS entity_type,
          json_extract(payload_json, '$.entityId') AS entity_id
        FROM sync_outbox
        ORDER BY device_sequence
      `,
        )
        .all();
      for (const row of rows) {
        published.add(row.revision_id);
        const key = `${row.entity_type}\u0000${row.entity_id}`;
        const revisions = ownRevisions.get(key);
        if (revisions) revisions.push(row.revision_id);
        else ownRevisions.set(key, [row.revision_id]);
      }
      // 並びは従来どおり、種類ごと・updated_at の新しい順（中継の連番の付き方を変えない）。
      // 中継はheadを書き換えないので、先に候補を選んでも結果は同じ。
      const idsNewestFirst = this.db.prepare(
        "SELECT id FROM entities WHERE entity_type = ? ORDER BY updated_at DESC",
      );
      let count = 0;
      for (const type of workspaceEntityTypes) {
        const ids = candidateIds.get(type);
        if (!ids) continue;
        for (const { id } of idsNewestFirst.all(type)) {
          if (!ids.has(id)) continue;
          const entity = this.get(type, id, true);
          const head = this.syncHead(type, entity.id);
          if (!head || published.has(head)) continue;
          if (entity.device_id !== this.deviceId && availableDeviceIds.has(entity.device_id)) {
            continue;
          }
          // 受信側では中継端末を送り元とみなし、受け取った中継を再び中継しない。
          this.enqueueSyncEntity(
            type,
            { ...entity, device_id: this.deviceId },
            ownRevisions.get(`${type}\u0000${entity.id}`) || [],
            head,
          );
          count += 1;
        }
      }
      return count;
    })();
  }

  ensureSyncBaseline() {
    // 共有フォルダ同期が10秒ごとに呼ぶ。headを持つ行（ほぼ全部）はJSONを読まずにSQLで除く。
    // syncHead() は空文字のrevisionを「なし」と扱うので、ここでも同じに数える。
    // 並び順は従来の list(type, true) と同じ（種類ごと、updated_at の新しい順）。
    const headMissing = `
      NOT EXISTS (
        SELECT 1 FROM sync_entity_heads AS head
        WHERE head.entity_type = entity.entity_type
          AND head.entity_id = entity.id
          AND head.revision_id <> ''
      )`;
    // ふだんは欠けがないので、主キーの索引だけで「1件もない」を先に確かめる。
    const anyMissing = this.db
      .prepare(`SELECT 1 FROM entities AS entity WHERE ${headMissing} LIMIT 1`)
      .get();
    if (!anyMissing) return 0;
    const missingHead = this.db.prepare(`
      SELECT * FROM entities AS entity
      WHERE entity.entity_type = ? AND ${headMissing}
      ORDER BY entity.updated_at DESC
    `);
    const transaction = this.db.transaction(() => {
      let count = 0;
      for (const type of workspaceEntityTypes) {
        for (const row of missingHead.all(type)) {
          this.enqueueSyncEntity(type, parseRow(row), []);
          count += 1;
        }
      }
      return count;
    });
    return transaction();
  }

  pendingSyncChanges() {
    return this.db
      .prepare(
        `
      SELECT change_id, device_sequence, payload_json
      FROM sync_outbox
      WHERE published_at IS NULL
      ORDER BY device_sequence
    `,
      )
      .all()
      .map((row) => ({
        changeId: row.change_id,
        deviceSequence: row.device_sequence,
        packet: JSON.parse(row.payload_json),
      }));
  }

  allSyncPackets() {
    return this.db
      .prepare(
        `
      SELECT change_id, device_sequence, payload_json
      FROM sync_outbox
      ORDER BY device_sequence
    `,
      )
      .all()
      .map((row) => ({
        changeId: row.change_id,
        deviceSequence: row.device_sequence,
        packet: JSON.parse(row.payload_json),
      }));
  }

  syncPacketHeaders() {
    return this.db
      .prepare(
        `
      SELECT change_id, device_sequence, published_at
      FROM sync_outbox
      ORDER BY device_sequence
    `,
      )
      .all()
      .map((row) => ({
        changeId: row.change_id,
        deviceSequence: row.device_sequence,
        published: row.published_at !== null,
      }));
  }

  syncPacket(changeId) {
    const row = this.db
      .prepare(
        `
      SELECT change_id, device_sequence, payload_json
      FROM sync_outbox
      WHERE change_id = ?
    `,
      )
      .get(changeId);
    if (!row) throw new Error("同期差分が見つかりません。");
    return {
      changeId: row.change_id,
      deviceSequence: row.device_sequence,
      packet: JSON.parse(row.payload_json),
    };
  }

  markSyncPublished(changeId) {
    this.db
      .prepare("UPDATE sync_outbox SET published_at = ? WHERE change_id = ?")
      .run(now(), changeId);
  }

  syncPendingCount() {
    return Number(
      this.db.prepare("SELECT COUNT(*) AS count FROM sync_outbox WHERE published_at IS NULL").get()
        ?.count || 0,
    );
  }

  syncConflictCount() {
    return Number(
      this.db.prepare("SELECT COUNT(*) AS count FROM sync_conflicts").get()?.count || 0,
    );
  }

  syncCursor(deviceId) {
    return Number(
      this.db
        .prepare("SELECT last_sequence FROM sync_device_cursors WHERE device_id = ?")
        .get(deviceId)?.last_sequence || 0,
    );
  }

  /**
   * View（現在形の射影、#848）の鮮度の印の材料。消した記録も含めた全記録の最新の
   * updated_at と、この端末が出した同期差分の最後の連番。どちらも読むだけ。
   */
  taskenViewSourceMarks() {
    const latest = this.db.prepare("SELECT MAX(updated_at) AS latest FROM entities").get();
    const sequence = this.db
      .prepare("SELECT MAX(device_sequence) AS sequence FROM sync_outbox")
      .get();
    return {
      latestChangeAt: latest?.latest || null,
      localSequence: Number(sequence?.sequence) || 0,
    };
  }

  /** 端末ごとの取り込み済みの連番すべて。View の台帳（#811）にだけ書く端末ごとの値。 */
  syncCursors() {
    const rows = this.db
      .prepare("SELECT device_id, last_sequence FROM sync_device_cursors ORDER BY device_id")
      .all();
    return Object.fromEntries(rows.map((row) => [row.device_id, Number(row.last_sequence) || 0]));
  }

  setSyncCursor(deviceId, sequence) {
    this.db
      .prepare(
        `
      INSERT INTO sync_device_cursors(device_id, last_sequence, updated_at) VALUES(?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        last_sequence = MAX(sync_device_cursors.last_sequence, excluded.last_sequence),
        updated_at = excluded.updated_at
    `,
      )
      .run(deviceId, Number(sequence) || 0, now());
  }

  adoptSyncWorkspace(workspaceId) {
    if (!this.isEmptyForSyncJoin()) {
      throw new Error(
        "この端末には既存データがあります。空のTaskenから同期フォルダへ参加してください。",
      );
    }
    if (typeof workspaceId !== "string" || !workspaceId.trim()) {
      throw new Error("同期先のWorkspace IDが不正です。");
    }
    this.db.transaction(() => {
      this.repairSyncWorkspacePackets(workspaceId);
      this.db
        .prepare(
          `
      INSERT INTO workspace_meta(key, value) VALUES('workspace_id', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
        )
        .run(workspaceId);
    })();
    this.workspaceId = workspaceId;
    return workspaceId;
  }

  repairSyncWorkspacePackets(workspaceId = this.workspaceId) {
    // 旧版は空の端末の参加時に、自動作成ThemeのOutboxだけ旧Workspaceに残した。
    // 通常データの所属変更は許さず、Revisionと連番を保ったまま再送する。
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          "SELECT change_id, payload_json FROM sync_outbox WHERE json_extract(payload_json, '$.workspaceId') <> ?",
        )
        .all(workspaceId);
      for (const row of rows) {
        const packet = JSON.parse(row.payload_json);
        if (
          packet.deviceId !== this.deviceId ||
          packet.entityType !== "theme" ||
          packet.entityId !== PERSONAL_DEFAULT_THEME_ID ||
          packet.entity?.id !== PERSONAL_DEFAULT_THEME_ID ||
          !isPersonalDefaultTheme(packet.entity) ||
          packet.entity.source !== "system" ||
          packet.entity.version !== 1 ||
          packet.entity.deleted_at ||
          packet.parentRevisionIds?.length !== 0
        ) {
          throw new Error(
            "送信履歴に別のWorkspaceのデータがあります。同期を停止して保存先を確認してください。",
          );
        }
        packet.workspaceId = workspaceId;
        this.db
          .prepare(
            "UPDATE sync_outbox SET payload_json = ?, published_at = NULL WHERE change_id = ?",
          )
          .run(JSON.stringify(packet), row.change_id);
      }
      return rows.length;
    })();
  }

  applySyncPacket(packet) {
    assertSyncPacket(packet, this.workspaceId);
    // 空の差分（retired）。移行で中身を抜いた送信済みの差分で、連番を埋めるためだけにある（#751）。
    // 中身が無いので何も書かずに受け、呼び手が連番を進める。記録の削除は各端末の移行が手元で行う。
    if (isRetiredSyncPacket(packet)) return { status: "retired", entity: null };
    // この版が知らない種類の差分（#812）。中身は書けないので、版の先端（head）だけを残して
    // 受け、呼び手が連番を進める。止めると、その端末からの後続の差分まで取り込めなくなる。
    // 中身は同期フォルダの差分に残り続け、その種類を知る版になった端末が改めて指定・保存
    // し直せば新しい版として届く（パケットは記録の全文を持つ）。
    if (isUnknownEntityTypePacket(packet)) {
      return this.db.transaction(() => {
        const type = packet.entityType;
        const id = String(packet.entityId);
        const revisionId = String(packet.revisionId || packet.changeId || "");
        if (this.syncHead(type, id) === revisionId) return { status: "duplicate", entity: null };
        this.setSyncHead(type, id, revisionId);
        return { status: "unknown", entity: null };
      })();
    }
    const transaction = this.db.transaction(() => {
      const type = packet.entityType;
      const id = String(packet.entityId);
      const revisionId = String(packet.revisionId || packet.changeId || "");
      const incomingParents = Array.isArray(packet.parentRevisionIds)
        ? packet.parentRevisionIds.filter((entry) => typeof entry === "string")
        : [];
      const currentHead = this.syncHead(type, id);
      if (currentHead === revisionId)
        return { status: "duplicate", entity: this.get(type, id, true) };
      const local = this.get(type, id, true);
      // 写した記録の最初の版（#755 束7。待ち → Task）。別の端末も同じ記録を独立に写すので、
      // 手元の記録がこれと同じ最初の版から生まれていれば（版の ID は中身から決まり、端末ごとの
      // 控えに残してある）、手元の版はこの版から続いている。版が進んだ後に届いても競合にしない。
      // 最初の版が違う（中身の違う写し）なら、下のふつうの判定で競合として登録し、本人が選ぶ。
      if (
        local &&
        incomingParents.length === 0 &&
        revisionId &&
        this.derivedRoot(type, id) === revisionId
      )
        return { status: "duplicate", entity: local };
      const canApply = !local || !currentHead || incomingParents.includes(currentHead);
      // 中継は欠けた記録の補充用。手元が別系統へ進んでいれば上書きも競合登録もしない。
      if (!canApply && packet.relay === true) return { status: "duplicate", entity: local };
      if (canApply) {
        // 正本は同じReceiptの後継revisionを公開することがある（Taskの削除→復元など）。
        // 同一内容なら書き込まずheadだけ進め、差分があれば同期取り込みとして適用する。
        // ここで例外にすると、その端末は同じ差分で永久に停止する（#588の実機NASで発生）。
        if (type === "work_receipt" && local && sameReceiptPayload(local, packet.entity)) {
          // 相手端末の側を選んだ競合の解決もここへ来る（受け手には中身が同じ）。書き換えずに競合を閉じる。
          // 閉じないと、画面の無いNAS replicaは自分で解決できず、状態がconflictのまま止まる（#688のレビュー）。
          this.setSyncHead(type, id, revisionId);
          this.db
            .prepare("DELETE FROM sync_conflicts WHERE entity_type = ? AND entity_id = ?")
            .run(type, id);
          return { status: "duplicate", entity: this.get(type, id, true) };
        }
        this.insertImported(type, packet.entity, "sync", local, {
          allowReceiptRevision: type === "work_receipt",
        });
        this.setSyncHead(type, id, revisionId);
        // 届いた版が写した記録の最初の版なら（版の ID が中身のハッシュと一致する）、控えに残す。
        // 差分の印には頼らない。写した端末のフォルダーが消えて別の端末が中継した差分にも印は無く、
        // 控えが無いと、後から届く同じ中身の最初の版を競合にしてしまう。
        if (isDerivedRootPacket(type, packet.entity, revisionId))
          this.rememberDerivedRoot(type, id, revisionId);
        this.db
          .prepare("DELETE FROM sync_conflicts WHERE entity_type = ? AND entity_id = ?")
          .run(type, id);
        return { status: "applied", type, entity: this.get(type, id, true) };
      }

      const existingConflict = this.db
        .prepare("SELECT * FROM sync_conflicts WHERE entity_type = ? AND entity_id = ?")
        .get(type, id);
      const existingIncomingRevision = existingConflict?.incoming_revision_id || "";
      const shouldAdvanceIncoming =
        !existingConflict || incomingParents.includes(existingIncomingRevision);
      if (shouldAdvanceIncoming) {
        const conflictId = existingConflict?.id || uuid();
        const timestamp = now();
        this.db
          .prepare(
            `
          INSERT INTO sync_conflicts(
            id, entity_type, entity_id, local_revision_id, incoming_revision_id,
            packet_json, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(entity_type, entity_id) DO UPDATE SET
            incoming_revision_id = excluded.incoming_revision_id,
            packet_json = excluded.packet_json,
            updated_at = excluded.updated_at
        `,
          )
          .run(
            conflictId,
            type,
            id,
            currentHead,
            revisionId,
            JSON.stringify(packet),
            existingConflict?.created_at || timestamp,
            timestamp,
          );
      }
      return { status: "conflict", type, entity: local };
    });
    return transaction();
  }

  listSyncConflicts() {
    return this.db
      .prepare("SELECT * FROM sync_conflicts ORDER BY updated_at DESC")
      .all()
      .map((row) => {
        const packet = JSON.parse(row.packet_json);
        return {
          id: row.id,
          entityType: row.entity_type,
          entityId: row.entity_id,
          localRevisionId: row.local_revision_id,
          incomingRevisionId: row.incoming_revision_id,
          local: this.get(row.entity_type, row.entity_id, true),
          incoming: packet.entity,
          incomingDeviceId: packet.deviceId,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      });
  }

  resolveSyncConflict(conflictId, choice) {
    if (!["local", "incoming"].includes(choice)) throw new Error("競合の解決方法が不正です。");
    const transaction = this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM sync_conflicts WHERE id = ?").get(conflictId);
      if (!row) throw new Error("解決対象の競合が見つかりません。");
      const packet = JSON.parse(row.packet_json);
      const local = this.get(row.entity_type, row.entity_id, true);
      const chosen = choice === "incoming" ? packet.entity : local;
      if (!chosen) throw new Error("競合を解決するデータがありません。");
      // 解決の結果は、どちらの端末も見たことのない版にする。競合した二つは同じ版の数を持つので、
      // 版を上げずに送ると、競合の前に読んだ版での照合（AIの変更・取り消し、画面の保存）が通り、
      // 本人が選んだ中身を黙って上書きする（#688のレビューで再現）。
      // 作業報告は手元では追記だけで、版で照合して書き換えることが無いので版を上げない。受け手には
      // 中身が同じに見え、書き換えずに競合だけを閉じる（applySyncPacket）ので、両端末の版もそろう。
      if (row.entity_type === "work_receipt") {
        if (choice === "incoming")
          this.insertImported(row.entity_type, chosen, "sync", local, {
            allowReceiptRevision: true,
          });
      } else {
        const versions = [local?.version, packet.entity?.version]
          .map(Number)
          .filter(Number.isFinite);
        this.insertImported(
          row.entity_type,
          { ...chosen, version: Math.max(0, ...versions) + 1 },
          "sync",
          local,
        );
      }
      const parents = [row.local_revision_id, row.incoming_revision_id].filter(Boolean);
      const resolution = this.enqueueSyncEntity(
        row.entity_type,
        this.get(row.entity_type, row.entity_id, true),
        parents,
      );
      this.db.prepare("DELETE FROM sync_conflicts WHERE id = ?").run(conflictId);
      return {
        type: row.entity_type,
        entity: this.get(row.entity_type, row.entity_id, true),
        revisionId: resolution.revisionId,
      };
    });
    return transaction();
  }
}

export { workspaceEntityTypes };
export const workspaceSchemaVersion = SCHEMA_VERSION;

/**
 * 自動バックアップの写しを読み取り専用で開き、Taskenの正本として読めるかを確かめる。
 * migrateは走らせない（写しを書き換えない）。workspaceId は世代の入れ替えで、
 * 別のWorkspace（作り直したDBなど）の写しで今の世代を消さないために使う。
 */
export function inspectWorkspaceBackup(filePath) {
  const copy = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const meta = (key) =>
      copy.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(key)?.value || "";
    const version = Number(meta("schema_version") || 0);
    if (version < 1 || version > SCHEMA_VERSION) {
      throw new Error("バックアップの形式を確認できませんでした。");
    }
    return {
      entityCount: copy.prepare("SELECT COUNT(*) AS count FROM entities").get().count,
      workspaceId: meta("workspace_id"),
    };
  } finally {
    copy.close();
  }
}

/**
 * 戻す用に写した控え（正本へ差し替える前の、誰も開いていないファイル）を確かめて整える。
 * - 壊れた写しを正本にしないよう、ページの整合を確かめる（quick_check）。
 * - 端末間同期を止める。控えは同期の通し番号ごと昔へ戻るので、写しの設定のまま起動して
 *   同期が走ると、公開済みの番号を別の中身で使い直しうる。同期の再開は本人が決める。
 * - 今のDBが直接の書き込みを一度だけ有効にした後なら（aiDirectWriteCarry）、印の無い写しへ印と今の
 *   設定の値を写す（#755 束10a）。写さないと、更新より前の控えから戻した次の起動でまた有効になり、
 *   本人が無効にした選択が消える。写しに印があれば、写しの値を尊重して触らない。
 * migrateは走らせない（差し替えの後、正本として開く時に走る）。
 * @param {string} filePath
 * @param {{ mark: string, enabled: boolean } | null} [aiDirectWriteCarry]
 */
export function prepareRestoredCopy(filePath, aiDirectWriteCarry = null) {
  const copy = new Database(filePath, { fileMustExist: true });
  try {
    copy.pragma("locking_mode = EXCLUSIVE");
    copy.pragma("journal_mode = DELETE");
    if (copy.pragma("quick_check", { simple: true }) !== "ok") {
      throw new Error("控えのファイルが壊れています。別の控えを選んでください。");
    }
    const syncWasEnabled =
      copy.prepare("SELECT value FROM workspace_meta WHERE key = 'shared_sync_enabled'").get()
        ?.value === "true";
    if (syncWasEnabled) {
      copy
        .prepare("UPDATE workspace_meta SET value = 'false' WHERE key = 'shared_sync_enabled'")
        .run();
    }
    if (
      aiDirectWriteCarry &&
      !copy.prepare("SELECT 1 FROM workspace_meta WHERE key = ?").get(AI_DIRECT_WRITE_DEFAULT_MARK)
    ) {
      const upsert = copy.prepare(
        "INSERT INTO workspace_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      copy.transaction(() => {
        upsert.run(AI_DIRECT_WRITE_DEFAULT_MARK, aiDirectWriteCarry.mark);
        upsert.run("ai_direct_write_enabled", aiDirectWriteCarry.enabled ? "true" : "false");
      })();
    }
    return {
      entityCount: copy.prepare("SELECT COUNT(*) AS count FROM entities").get().count,
      syncWasEnabled,
    };
  } finally {
    copy.close();
  }
}
