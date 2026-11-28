import { createHash } from "node:crypto";
import fs from "node:fs";

import {
  agentWorkCardFromSession,
  listAgentWorkCards,
  type AgentWorkCard,
} from "../../shared/agentWorkCard.ts";
import {
  AGENT_WORK_RECORD_LIMITS,
  isTerminalLocation,
  normalizeAgentClientKind,
  normalizeAgentWorkRecord,
} from "../../shared/contracts/task/public.ts";

/**
 * 古い AI の作業ログ（会話 = agent_session）を、新しい記録（agent_work_record）へ一度だけ畳む（#751 PR 4）。
 *
 * - 畳んだ記録の中身は、画面が今その会話を読んでいるカード（listAgentWorkCards）と同じ。
 *   ID は会話の ID（カードの読み手は「移行で畳んだ記録は会話と同じ ID」を前提にしている）。
 *   根拠は folded、書き手は migration。中身は会話（と、その結び付け・Task の Theme）だけから決め、
 *   端末や時刻を混ぜない。版の ID も会話の ID だけから決める（foldedRecordRevisionId）ので、
 *   2 台が同じ会話を別々に畳んでも同じ版になり、同期では重複として 1 件に収まる。
 * - 画面に出ていない会話は畳まない。記録が範囲を覆っていて画面が隠している会話（covered）と、
 *   始まりの時刻が読めずカードにならない会話（unfoldable）は、畳まずに退かせる（控えにだけ残る）。
 * - 本人が消した会話は、消した印の付いた記録として畳む（画面には出ない）。消した会話を捨てると、
 *   ログの拾い上げ（同じ会話の記録を、消した物も含めて見る）が、同じ会話をもう一度拾ってしまう。
 * - 同じ ID の記録が、消した物も含めて既にあれば畳まない（先に畳んだ端末の記録が届いている）。
 *   会話はそれでも退かせる。古い版の端末から後で届いた会話も、次の起動で同じように扱う。
 * - 畳んだ後、会話・会話の案（payload_type = agent_sessions）・それらの来歴・会話の結び付けを
 *   手元から消し、送信済みの差分は中身を抜いた封筒にする（WorkspaceDatabase.foldAgentSessions）。
 *   ファイルを縮める VACUUM は、次の起動で窓を出す前に一度だけ行う（compactIfRequested）。
 * - 走らせる前に DB の控えを取り（待ちの変換と同じ道）、同期がほかの端末に追いついている時だけ
 *   走らせる。控えが取れなければ何もせず、次の起動でやり直す。退かせる物が無ければ控えも取らない。
 * - 画面の無い NAS の replica では呼ばない（Desktop の起動だけ）。
 */

type RecordLike = Record<string, unknown>;

export interface AgentSessionFoldSource {
  /** WorkspaceDatabase.list と同じ形。includeDeleted を省くと、削除した記録を除く。 */
  list(type: string, includeDeleted?: boolean): RecordLike[];
  /** WorkspaceDatabase.get と同じ形。 */
  get(type: string, id: string, includeDeleted?: boolean): RecordLike | null;
}

export interface FoldedAgentWorkRecord {
  entity: RecordLike;
  /** 更新の時刻。会話の updated_at（端末の時計で決めない）。 */
  operationAt: string;
  revisionId: string;
}

export interface AgentSessionRetirementTargets {
  agent_session: string[];
  ai_proposal: string[];
  change_event: string[];
  reference: string[];
}

export interface AgentSessionFoldCounts {
  folded: number;
  folded_deleted: number;
  existing: number;
  covered: number;
  unfoldable: number;
  retired: Record<keyof AgentSessionRetirementTargets, number>;
  outbox_retired: number;
}

export interface AgentSessionFoldRepository extends AgentSessionFoldSource {
  agentSessionRetirementTargets(): AgentSessionRetirementTargets;
  foldAgentSessions(records: FoldedAgentWorkRecord[]): {
    folded: number;
    retired: Record<keyof AgentSessionRetirementTargets, number>;
    outbox_retired: number;
  };
  readRetiredExportMark(name: typeof BACKUP_MARK): string | null;
  markRetiredExportDone(name: typeof BACKUP_MARK, value: string): void;
}

export type AgentSessionFoldResult =
  | { state: "nothing" | "error" }
  | { state: "not_caught_up" | "backup_failed"; pending: number }
  | ({ state: "done" } & AgentSessionFoldCounts);

const BACKUP_MARK = "agent_session_fold_backup";
export const FOLDED_RECORD_WRITER = "migration";
/** 結果の文が無い会話の要約。古い hooks の受け口（foldSession）と同じ文。 */
const MISSING_SUMMARY = "回答の記録がありません。";

/**
 * 畳んだ記録の版の ID。会話の ID だけから決まる（端末や時刻を混ぜない）。形も入力も変えないこと
 * （変えると、先に畳んだ端末と後から畳む端末で版がそろわず、競合になる）。
 */
export function foldedRecordRevisionId(recordId: string): string {
  const hash = createHash("sha256").update(`agent-work-fold-v1\0${recordId}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function iso(value: string): string {
  return new Date(Date.parse(value)).toISOString();
}

function timestamp(value: unknown): string {
  const candidate = text(value);
  return candidate && Number.isFinite(Date.parse(candidate)) ? candidate : "";
}

/**
 * 会話の ID を記録の欄に収める。古い hooks の受け口（foldSession）と同じ直し方：長すぎる ID は
 * 頭とハッシュ、端末の場所の形の ID はハッシュだけにする（場所を記録に残さない）。
 */
function foldableSourceSession(value: string | null): string | null {
  const id = text(value);
  if (!id) return null;
  const local = isTerminalLocation(id);
  if (!local && id.length <= AGENT_WORK_RECORD_LIMITS.sourceSession) return id;
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 32);
  return local ? `session:${hash}` : `${id.slice(0, 120)}:${hash}`;
}

/** 結び付けの ID の並び。端末で並びが変わらないよう並べ、記録の上限（5 件）に切る。 */
function ids(values: readonly string[]): string[] {
  return [...new Set(values.map(text).filter((id) => id && id.length <= 200))]
    .sort()
    .slice(0, AGENT_WORK_RECORD_LIMITS.ids);
}

/**
 * カード 1 枚 → 記録の中身。記録の欄の決まりに合わない所だけを直す（画面の中身は変えない）:
 * 時刻は ISO の形にそろえ、AI の種類は表記をそろえ、端末の場所の形の「変えた物」は名前を捨てて
 * 数（changed_more）にだけ残し、結果の文が無ければ決まった文を置く。
 */
export function foldedRecordFromCard(card: AgentWorkCard, session: RecordLike): RecordLike {
  const changed = card.changed.filter((item) => !isTerminalLocation(item));
  const createdAt = timestamp(session.created_at);
  return {
    id: card.id,
    started_at: card.started_at ? iso(card.started_at) : null,
    ended_at: iso(card.ended_at),
    client_kind:
      normalizeAgentClientKind(card.client_kind).slice(0, AGENT_WORK_RECORD_LIMITS.label) ||
      "other",
    client_label: card.client_label,
    model_label: card.model_label,
    source_session_id: foldableSourceSession(card.source_session_id),
    theme_ids: ids(card.theme_ids),
    task_ids: ids(card.task_ids),
    repository_context_ids: ids(card.repository_context_ids),
    intent: card.intent,
    summary: card.summary || MISSING_SUMMARY,
    changed,
    changed_more: card.changed_more + (card.changed.length - changed.length),
    verified: card.verified,
    remaining: card.remaining,
    status: card.status,
    notice: null,
    basis: "folded",
    written_by: FOLDED_RECORD_WRITER,
    request_fingerprint: null,
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(session.deleted_at ? { deleted_at: session.deleted_at } : {}),
    source: "migration",
  };
}

export interface AgentSessionFoldPlan {
  records: FoldedAgentWorkRecord[];
  sessions: number;
  existing: number;
  covered: number;
  unfoldable: number;
}

/**
 * 畳む記録の一覧。会話の読み替え（listAgentWorkCards）を、画面と同じ材料（消していない
 * Theme の結び付け・作業場所・Task）で通す。消した会話は、消していない物として同じ読み替えを
 * 通してから、消した印を付ける。並びは ID の順（控えの署名とログの数を安定させるため）。
 */
export function planAgentSessionFold(source: AgentSessionFoldSource): AgentSessionFoldPlan {
  const sessions = source.list("agent_session", true);
  const shared = {
    references: source.list("reference"),
    working_copies: source.list("working_copy"),
    tasks: source.list("task"),
  };
  const shown = new Map<string, AgentWorkCard>();
  for (const card of listAgentWorkCards({
    ...shared,
    records: source.list("agent_work_record", true),
    sessions: sessions.filter((session) => !session.deleted_at),
  }))
    if (card.origin === "session") shown.set(card.id, card);
  for (const card of listAgentWorkCards({
    ...shared,
    sessions: sessions
      .filter((session) => session.deleted_at)
      .map((session) => ({ ...session, deleted_at: null })),
  }))
    shown.set(card.id, card);

  const plan: AgentSessionFoldPlan = {
    records: [],
    sessions: sessions.length,
    existing: 0,
    covered: 0,
    unfoldable: 0,
  };
  for (const session of [...sessions].sort((left, right) =>
    text(left.id).localeCompare(text(right.id)),
  )) {
    const id = text(session.id);
    if (!id) continue;
    if (source.get("agent_work_record", id, true)) {
      plan.existing += 1;
      continue;
    }
    const card = shown.get(id);
    if (!card) {
      // カードにならない（始まりが読めない）会話と、記録が覆っていて画面が隠している会話。
      if (agentWorkCardFromSession({ ...session, deleted_at: null })) plan.covered += 1;
      else plan.unfoldable += 1;
      continue;
    }
    const entity = foldedRecordFromCard(card, session);
    try {
      normalizeAgentWorkRecord(entity);
    } catch {
      plan.unfoldable += 1;
      continue;
    }
    plan.records.push({
      entity,
      operationAt: timestamp(session.updated_at) || text(entity.ended_at),
      revisionId: foldedRecordRevisionId(id),
    });
  }
  return plan;
}

function targetCount(targets: AgentSessionRetirementTargets): number {
  return (
    targets.agent_session.length +
    targets.ai_proposal.length +
    targets.change_event.length +
    targets.reference.length
  );
}

/** 退かせる物の組。同じ組なら、前に取った控えを使い回す。 */
function targetSignature(targets: AgentSessionRetirementTargets): string {
  const keys = (Object.keys(targets) as (keyof AgentSessionRetirementTargets)[]).flatMap((type) =>
    targets[type].map((id) => `${type}:${id}`),
  );
  return createHash("sha256").update(keys.sort().join("\0")).digest("hex");
}

function readBackupMark(raw: string | null): { signature: string; path: string } | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { signature?: unknown; path?: unknown };
    return typeof value.signature === "string" && typeof value.path === "string"
      ? { signature: value.signature, path: value.path }
      : null;
  } catch {
    return null;
  }
}

/**
 * 起動の後に呼ぶ。退かせる物があれば、同期が追いついているかを確かめ、控えを取り、畳んで退かせる
 * （1 つの transaction）。失敗は起動を止めない。ログには数と code だけを出し、要約や題名は出さない。
 */
export async function runAgentSessionFoldOnce(input: {
  repository: AgentSessionFoldRepository;
  /** 畳む前の DB の控え。作れたらファイルの場所、作れなければ null。 */
  backup: () => Promise<string | null>;
  /** 同期がほかの端末に追いついているか。省くと追いついているとみなす（同期の無い試験）。 */
  isCaughtUp?: () => Promise<boolean>;
  backupExists?: (filePath: string) => boolean;
  log?: (level: "info" | "warn", message: string) => void;
}): Promise<AgentSessionFoldResult> {
  const {
    repository,
    log = () => {},
    backupExists = (filePath) => fs.existsSync(filePath),
  } = input;
  try {
    let targets = repository.agentSessionRetirementTargets();
    if (targetCount(targets) === 0) return { state: "nothing" };
    if (input.isCaughtUp) {
      let caughtUp = false;
      try {
        caughtUp = await input.isCaughtUp();
      } catch {
        caughtUp = false;
      }
      if (!caughtUp) {
        log(
          "info",
          `同期が追いつくまで AI の作業ログを畳まない: sessions=${targets.agent_session.length}`,
        );
        return { state: "not_caught_up", pending: targets.agent_session.length };
      }
      targets = repository.agentSessionRetirementTargets();
      if (targetCount(targets) === 0) return { state: "nothing" };
    }
    const signature = targetSignature(targets);
    const mark = readBackupMark(repository.readRetiredExportMark(BACKUP_MARK));
    if (!(mark && mark.signature === signature && backupExists(mark.path))) {
      let backupPath: string | null = null;
      try {
        backupPath = await input.backup();
      } catch {
        backupPath = null;
      }
      if (!backupPath) {
        log(
          "warn",
          `AI の作業ログを畳む前の控えが取れなかったので畳まない: sessions=${targets.agent_session.length}`,
        );
        return { state: "backup_failed", pending: targets.agent_session.length };
      }
      repository.markRetiredExportDone(
        BACKUP_MARK,
        JSON.stringify({ signature, path: backupPath }),
      );
    }
    // 控えを取っている間に同期で届いた記録を見直す。ここから書き終えるまでは同期の await を挟まない。
    const plan = planAgentSessionFold(repository);
    const written = repository.foldAgentSessions(plan.records);
    const counts: AgentSessionFoldCounts = {
      folded: written.folded,
      folded_deleted: plan.records.filter((record) => record.entity.deleted_at).length,
      existing: plan.existing + (plan.records.length - written.folded),
      covered: plan.covered,
      unfoldable: plan.unfoldable,
      retired: written.retired,
      outbox_retired: written.outbox_retired,
    };
    log(
      "info",
      `AI の作業ログを畳んだ: folded=${counts.folded} folded_deleted=${counts.folded_deleted} existing=${counts.existing} covered=${counts.covered} unfoldable=${counts.unfoldable} retired_sessions=${counts.retired.agent_session} retired_proposals=${counts.retired.ai_proposal} retired_events=${counts.retired.change_event} retired_references=${counts.retired.reference} outbox_retired=${counts.outbox_retired}`,
    );
    return { state: "done", ...counts };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    log("warn", `AI の作業ログを畳めなかった${code ? `: ${String(code)}` : ""}`);
    return { state: "error" };
  }
}
