import { entityTypes } from "../../shared/entityRegistry.mjs";
import { assertEntityType, validateEntity } from "./domain.mjs";

/** 差分の検査で拒否された失敗の code。文言ではなくこの code で「拒否」と「通信の失敗」を区別する。 */
export const SYNC_PACKET_REJECTED = "SYNC_PACKET_REJECTED";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 同期差分（tasken-sync-change）を取り込む前に、形と中身を確かめる。
 *
 * 端末どうしの契約は共有フォルダの差分で、各端末のSQLite schemaは端末の中だけのもの。
 * この版が別の端末の差分を読めるかどうかはここで決まる。Repositoryの取り込み
 * （applySyncPacket）と、NASのreplicaを入れ替える前の版ずれの検査
 * （src/main/headless/replicaCheck.ts）が同じ規則を使うため、ここ以外に検査を足さない。
 */
export function assertSyncPacket(packet, workspaceId) {
  try {
    checkSyncPacket(packet, workspaceId);
  } catch (error) {
    // 文言はそのまま保つ（replica-checkが理由として表示する）。code だけを足す。
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(message, { cause: error }), { code: SYNC_PACKET_REJECTED });
  }
}

/** 移行（#751 の PR 4）で中身を抜く種類。会話の記録と、それに付いた案・来歴・結び付け。 */
const RETIRABLE_ENTITY_TYPES = new Set([
  "agent_session",
  "ai_proposal",
  "change_event",
  "reference",
]);

/**
 * 空の差分（retired）か。移行で畳んだ記録の送信済みの差分は、行を消すと連番が欠けて受け手が止まるので、
 * 封筒（連番・change ID・端末・種類・ID）だけを残し、中身を抜いて `retired: true` を付ける（#751）。
 * 受け手は中身を何も書かずに受け、連番だけを進める。
 */
export function isRetiredSyncPacket(packet) {
  return isPlainObject(packet) && packet.retired === true;
}

/**
 * 差分の目印（#754 設計の確定 6・#841）。op_id は「端末 ID:端末内の連番」。端末の時刻には
 * 頼らない。同じ差分を何度読んでも同じ値になるので、本体の採番の重複を防ぐ鍵にもなる。
 * 前の版の端末が書いた差分には無い（その差分は目印の台帳に入らず、採番もされない）。
 */
export function syncOpId(deviceId, deviceSequence) {
  return `${deviceId}:${deviceSequence}`;
}

/** 差分の op_id。無い、または封筒の端末 ID・連番と食い違えば空。 */
export function syncOpIdOf(packet) {
  if (!isPlainObject(packet) || typeof packet.opId !== "string" || !packet.opId) return "";
  return packet.opId === syncOpId(packet.deviceId, packet.deviceSequence) ? packet.opId : "";
}

/** op_id を端末 ID と連番に分ける。形が違えば null。 */
export function parseSyncOpId(opId) {
  if (typeof opId !== "string") return null;
  const index = opId.lastIndexOf(":");
  if (index <= 0) return null;
  const deviceSequence = Number(opId.slice(index + 1));
  if (!Number.isSafeInteger(deviceSequence) || deviceSequence <= 0) return null;
  return { deviceId: opId.slice(0, index), deviceSequence };
}

/** 確定の知らせが台帳と食い違う（二重の採番）。同期を止める失敗の code。 */
export const SYNC_CONFIRMATION_MISMATCH = "SYNC_CONFIRMATION_MISMATCH";

export function syncConfirmationMismatch(message) {
  return Object.assign(new Error(message), { code: SYNC_CONFIRMATION_MISMATCH });
}

/** 空の差分に残す封筒の欄。これ以外（entity・relay など）は抜く。 */
export const RETIRED_ENVELOPE_FIELDS = Object.freeze([
  "format",
  "formatVersion",
  "workspaceId",
  "changeId",
  "revisionId",
  "parentRevisionIds",
  "deviceId",
  "deviceSequence",
  "entityType",
  "entityId",
  "createdAt",
  // 差分の目印（#841）。空にした後も、本体の採番と照合に使う。
  "opId",
  "baseSeq",
]);

/** 送信済みの差分を、空の差分（retired）にする。移行で畳む種類だけを受ける（#751）。 */
export function retiredSyncEnvelope(packet) {
  if (!isPlainObject(packet) || !RETIRABLE_ENTITY_TYPES.has(packet.entityType)) {
    throw new Error("空にできない同期差分です。");
  }
  const envelope = {};
  for (const field of RETIRED_ENVELOPE_FIELDS)
    if (packet[field] !== undefined && packet[field] !== null) envelope[field] = packet[field];
  envelope.retired = true;
  return envelope;
}

/**
 * この版が知らない種類の差分か。新しい種類の Entity を足すとき（#812 の本体の指定など）、
 * 知らない版の端末が受け手になる。知らない種類は中身を書かずに受け、連番だけを進める
 * （applySyncPacket が head だけを残す）。止めてしまうと、その端末からの差分が永久に
 * 取り込めなくなるため、空の差分（retired）と同じく「止まらない」側に倒す。
 * 形の検査は封筒だけに絞る：Entity があり、ID が封筒と一致すること。中身の規則は
 * その種類を知る版の仕事で、知らない版は中身に触らない。
 */
export function isUnknownEntityTypePacket(packet) {
  return (
    isPlainObject(packet) &&
    typeof packet.entityType === "string" &&
    packet.entityType !== "" &&
    !entityTypes.includes(/** @type {never} */ (packet.entityType))
  );
}

function checkSyncPacket(packet, workspaceId) {
  if (
    !isPlainObject(packet) ||
    packet.format !== "tasken-sync-change" ||
    packet.formatVersion !== 1
  ) {
    throw new Error("同期差分の形式が不正です。");
  }
  if (packet.workspaceId !== workspaceId) throw new Error("別のWorkspaceの同期差分です。");
  if (isRetiredSyncPacket(packet)) {
    // 中身を持たないことを確かめる。中身を持つ差分に印だけ付けて取り込みを飛ばすことはさせない。
    // 種類は、移行で畳む物の名前だけを並べる（登録で引かないので、後の版で登録から消えても止まらない）。
    // この受け方は移行より前に全端末へ入れるので、受ける種類を絞れるのは今だけ。
    if (
      packet.entity !== undefined ||
      !RETIRABLE_ENTITY_TYPES.has(packet.entityType) ||
      typeof packet.entityId !== "string" ||
      !packet.entityId
    ) {
      throw new Error("空の同期差分の形式が不正です。");
    }
    return;
  }
  if (isUnknownEntityTypePacket(packet)) {
    // 知らない種類は、中身の規則を確かめない（確かめようがない）。封筒の形だけを見る。
    if (
      !isPlainObject(packet.entity) ||
      String(packet.entity.id || "") !== String(packet.entityId || "")
    ) {
      throw new Error("同期差分のEntityが不正です。");
    }
    return;
  }
  assertEntityType(packet.entityType);
  if (
    !isPlainObject(packet.entity) ||
    String(packet.entity.id || "") !== String(packet.entityId || "")
  ) {
    throw new Error("同期差分のEntityが不正です。");
  }
  validateEntity(packet.entityType, packet.entity);
}
