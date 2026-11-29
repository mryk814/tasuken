import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { currentSyncShape } from "../../shared/contracts/sync/aiItemPacketContract.mjs";
import { TASKEN_ROOT_SYNC_FOLDER } from "../../shared/taskenRoot.mjs";
import {
  countMarkdownImageAttachments,
  syncMarkdownImageAttachments,
  syncCaptureImageAttachments,
} from "./sharedFolderAttachments.mjs";
import {
  PRIMARY_DESIGNATION_FILE,
  readPrimaryDesignation,
  syncAuthority,
  syncConfirmationUpperBound,
  syncConfirmationValid,
  writePrimaryDesignation,
} from "./primaryDesignation.mjs";
import { peerSyncRuntimeProfile, syncRuntimeProfile } from "./syncRuntime.mjs";
import { connectionFreshness } from "../../shared/connectionFreshness.mjs";
import {
  HANDOVER_READY_FILE,
  HANDOVER_REQUEST_FILE,
  copySyncControlFiles,
  readHandoverReady,
  readHandoverRequest,
  removeHandoverReady,
  removeHandoverRequest,
  writeHandoverReady,
  writeHandoverRequest,
} from "./primaryHandover.mjs";

const MANIFEST_FILE = "tasken-sync.json";
const DEVICE_DIRECTORY = "devices";
/** 共有フォルダの差分のファイル名（<12桁の連番>-<change id>.json）。replica-checkも同じものを使う。 */
export const SYNC_PACKET_FILE_PATTERN = /^\d{12}-[0-9a-f-]+\.json$/i;
const SYNC_PACKET_WAITING = "SYNC_PACKET_WAITING";
const SYNC_SEQUENCE_ROLLBACK = "SYNC_SEQUENCE_ROLLBACK";
const SYNC_FOLDER_RELOCATED = "SYNC_FOLDER_RELOCATED";
/**
 * 同期フォルダの引っ越し（段 5・#813）に対応する版の印。status.json に出す。
 * 引っ越しの検証ゲートは、全端末の status.json にこの印があるかを見る。
 */
export const SYNC_RELOCATION_CAPABILITY = "sync-relocation";
// 引っ越しで自分の場所を切り替えた直後の数回は、中継差分（relayOrphanedChanges）を止める。
// 同期ソフトが運び終える前に「端末が消えた」と読み違えて中継差分を大量に積まないため（#803 2.1）。
const RELOCATION_RELAY_SUPPRESS_PASSES = 3;
// syncPacketContract（repositories）と同じ値。application層からinfrastructureを読まないよう文字列で比べる。
const SYNC_PACKET_REJECTED = "SYNC_PACKET_REJECTED";
// syncPacketContract と同じ値（本体の確定の知らせが台帳と食い違う＝二重の採番）。
const SYNC_CONFIRMATION_MISMATCH = "SYNC_CONFIRMATION_MISMATCH";
/** 本体が確定の知らせを書き出す、自分の端末のフォルダの下の場所（#841）。 */
export const SYNC_CONFIRMATION_DIRECTORY = "confirmations";
/** 確定の知らせのファイル名（<世代 6 桁>-<最初の連番 12 桁>-<最後の連番 12 桁>.json）。 */
export const SYNC_CONFIRMATION_FILE_PATTERN = /^(\d{6})-(\d{12})-(\d{12})\.json$/;
// 1 ファイルに入れる確定の数の上限。本体に決めた直後に溜まっていた分をまとめて振っても、
// 1 つのファイルが大きくなりすぎない（同期ソフトが運びやすい大きさにする）。
const SYNC_CONFIRMATION_CHUNK = 1000;
// 本体の引っ越し（#843）の依頼の期限。差し替えに来ない依頼で、旧本体の採番を止めたままにしない。
const HANDOVER_REQUEST_TTL_MS = 24 * 60 * 60_000;
const SYNC_INTERVAL_MS = 10_000;
/**
 * 各端末が自分のディレクトリへ置く公開の進み具合。差分ではないので連番のファイル名にしない。
 * 古い版は SYNC_PACKET_FILE_PATTERN に当たらないこのファイルを読み飛ばす。
 */
export const DEVICE_STATUS_FILE = "status.json";
// OneDrive経由の共有フォルダもあるため、進みが無いのに頻繁には書き直さない。
const DEVICE_STATUS_REWRITE_MS = 10 * 60_000;
const DEVICE_STATUS_RETRY_MS = 60_000;
// これより長く status.json が更新されていない端末は「Desktop」として数えない（使われなくなった端末）。
const DEVICE_ACTIVE_WINDOW_MS = 14 * 24 * 60 * 60_000;

// 同期フォルダはNAS(SMB)上にあることが多く、数千件のreaddirだけで1秒前後かかる。
// 同期FSは10秒ごとにMainのevent loopを止めて画面操作まで固まるため、
// 共有フォルダへの読み書きは必ず fs.promises で行う。
async function exists(filePath) {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(filePath) {
  return JSON.parse(await fs.promises.readFile(filePath, "utf8"));
}

async function writeJsonAtomic(filePath, value) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fs.promises.rename(temporaryPath, filePath);
  } catch (error) {
    // 置き換えに失敗した時（同期ソフトが掴んでいる EBUSY・読み取り専用の EPERM など）、
    // 書きかけの .tmp を同期フォルダに残さない。
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** 送信済みのファイルと手元の差分が食い違う（封筒が違う）。読めない・書けないとは分ける。 */
const SYNC_PUBLISHED_MISMATCH = "SYNC_PUBLISHED_MISMATCH";

function packetFileName(packet) {
  return `${String(packet.deviceSequence).padStart(12, "0")}-${packet.changeId}.json`;
}

async function publishPacket(filePath, packet, pending) {
  if (!(await exists(filePath))) {
    await writeJsonAtomic(filePath, packet);
    return true;
  }
  if (pending) {
    const existing = await readJson(filePath);
    // 参加前のWorkspace IDだけを持つ旧版の自端末ファイルを修復する。
    // 本文・Revision・連番が異なるファイルは上書きしない。
    if (
      existing.workspaceId !== packet.workspaceId &&
      isDeepStrictEqual({ ...existing, workspaceId: packet.workspaceId }, packet)
    ) {
      await writeJsonAtomic(filePath, packet);
      return true;
    }
    if (isDeepStrictEqual(existing, packet)) return false;
    // 移行（#751 PR 4）で中身を抜いた自端末の差分は、同じ差分のファイル（封筒が一致する物）に
    // だけ上書きする。共有フォルダからも中身を消して縮めるため。封筒の違うファイルは今までどおり止める。
    if (packet.retired === true && sameRetiredEnvelope(existing, packet)) {
      await writeJsonAtomic(filePath, packet);
      return true;
    }
    throw codedError(
      "送信済みの同期差分がローカル履歴と一致しません。同期フォルダを確認してください。",
      SYNC_PUBLISHED_MISMATCH,
    );
  }
  return false;
}

/**
 * 自端末の差分を 1 つ公開する。空の差分（#751 PR 4）で、もう置いてあるファイルを書き直す時だけ、
 * 読めない（OneDrive のオンライン専用・壊れたファイル）・置き換えられない（EPERM・EBUSY）失敗を
 * 止めずに後へ回す（deferred）。そのファイルは古い中身のまま有効な差分として残るので、受け手は
 * 困らない。行は未公開のまま残り、次の同期でやり直す。数万件の書き直しの 1 件で、取り込みを
 * 含む同期の全体を毎回止めないため。封筒の食い違いは今までどおり止める。
 */
async function publishOwnPacket(filePath, packet, pending, fileExists) {
  try {
    return { written: await publishPacket(filePath, packet, pending), deferred: null };
  } catch (error) {
    if (packet?.retired !== true || !fileExists || error?.code === SYNC_PUBLISHED_MISMATCH)
      throw error;
    return { written: false, deferred: error };
  }
}

/** 封筒（どの端末の何番目の差分で、どの記録の物か）が同じか。中身は比べない。 */
function sameRetiredEnvelope(existing, packet) {
  return (
    Boolean(existing) &&
    typeof existing === "object" &&
    ["changeId", "deviceSequence", "deviceId", "entityType", "entityId"].every(
      (field) => existing[field] === packet[field],
    )
  );
}

function codedError(message, code) {
  return Object.assign(new Error(message), { code });
}

/** 同期の失敗を、AIへ返す状態名に分ける。文言ではなく code で判定する。 */
function failureState(error) {
  switch (error?.code) {
    case SYNC_PACKET_REJECTED:
      return "blocked";
    case SYNC_SEQUENCE_ROLLBACK:
      return "blocked";
    case SYNC_FOLDER_RELOCATED:
      return "blocked";
    case SYNC_PACKET_WAITING:
      return "waiting_packet";
    case "SYNC_IMAGE_WAITING":
      return "waiting_image";
    default:
      return "io_error";
  }
}

function isDeviceStatus(value, deviceId) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    value.format === "tasken-device-status" &&
    value.formatVersion === 1 &&
    value.deviceId === deviceId &&
    // role は実行形態（desktop / headless）。前の版の replica は、その端末が新しい版に
    // なって書き直すまで「読めない status」として扱う（差分の連番から遅れを見る側に倒れる）。
    peerSyncRuntimeProfile(value.role) !== null &&
    Number.isInteger(value.publishedThrough) &&
    value.publishedThrough >= 0 &&
    typeof value.at === "string" &&
    Number.isFinite(Date.parse(value.at)) &&
    // 版が遅れうる実行形態（Desktop）は、取り込める差分の形を必ず出す。書き込みを断るかの判定に使う。
    (!peerSyncRuntimeProfile(value.role).publishesSyncShape ||
      (typeof value.syncShape === "string" && /^[0-9a-f]{64}$/.test(value.syncShape)))
  );
}

function syncErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function referencedMarkdownImageFiles(repository) {
  const fileNames = new Set();
  const pattern =
    /tasken-attachment:\/\/local\/([0-9a-f-]+\.(?:png|jpg|gif|webp|bmp))(?:\/|[)\s"'<>]|$)/gi;
  for (const type of ["note", "resource"]) {
    for (const entity of repository.list(type)) {
      const markdown = typeof entity.body_markdown === "string" ? entity.body_markdown : "";
      for (const match of markdown.matchAll(pattern)) fileNames.add(match[1]);
    }
  }
  return fileNames;
}

export class SharedFolderSyncService {
  constructor(
    repository,
    notifyWorkspaceChanged = () => {},
    attachmentDirectory = "",
    captureImageDirectory = "",
    options = {},
  ) {
    // 試験で時刻を差し替える。
    this.clock = options.now || (() => Date.now());
    // 実行形態（Desktop / Headless）の性質（#839）。業務の分岐には使わない（権限は authority()）。
    // 運用の違い（版の上がり方・設定の出どころ・SMB の負荷・案内の文言）だけを性質として読む。
    this.runtime = syncRuntimeProfile(options.runtime);
    // Workspace を引き継いだ後に呼ぶ（#809 の Tasken ルートの目印の書き換え）。失敗しても参加は止めない。
    this.onWorkspaceAdopted =
      typeof options.onWorkspaceAdopted === "function" ? options.onWorkspaceAdopted : () => {};
    // 信じてよい本体の指定先が変わった後に呼ぶ（#838）。
    // 本体の引っ越し（#843）の前の控えを作る。作った控えのファイルの場所、作れなければ null を返す。
    // 無い（渡されていない）時は引っ越しをしない（控えなしで本体を動かさない）。
    this.backupBeforeHandover =
      typeof options.backupBeforeHandover === "function" ? options.backupBeforeHandover : null;
    // 引っ越しの受け渡しの今の様子（同期の回の始めに読み直す派生の値）。
    this.handoverRequest = null;
    this.handoverFrozen = false;
    this.handoverWaiting = null;
    this.handoverError = null;
    // 旧本体として、どの依頼の控えをもう取ったか（同じ依頼で控えを積み増さない）。
    this.handoverBackupKey = null;
    this.onDesignationChanged =
      typeof options.onDesignationChanged === "function" ? options.onDesignationChanged : () => {};
    this.repository = repository;
    this.notifyWorkspaceChanged = notifyWorkspaceChanged;
    this.attachmentDirectory = attachmentDirectory;
    this.captureImageDirectory = captureImageDirectory;
    this.timer = null;
    this.running = null;
    this.queued = null;
    this.state = "off";
    this.attachmentStats = { published: 0, received: 0 };
    this.waitingFor = null;
    this.waitingImage = null;
    this.unconvertedWaitings = null;
    this.healStats = { republished: 0 };
    this.lastReportedError = null;
    this.checkedWorkspaceId = null;
    this.relayCheckedKey = null;
    // 引っ越しで場所を切り替えた直後、中継差分を止める残りの同期回数（#813）。
    this.relaySuppressPasses = 0;
    // 照合済み画像のstat署名。再起動で消えてよい派生キャッシュ。
    this.verifiedImages = new Map();
    // 以下は共有フォルダの読み書きを減らすための派生値。再起動で消えてよい。
    this.hasSynced = false;
    this.lastFailure = null;
    this.publishedStatus = null;
    // 公開済みの連番より古いDBを見つけて止めている間はtrue（assertOwnSequenceNotRolledBack）。
    this.sequenceRolledBack = false;
    this.lastStatusError = null;
    this.statusRetryAt = 0;
    // 端末ごとの「最後に読めた正しいstatus.json」。その回に読めなくても前の値で遅れを判定する。
    this.knownStatuses = new Map();
    this.deviceAsOf = new Map();
    this.freshness = { asOf: null, desktopSeenAt: null };
    this.countedDesktops = [];
    // 同期フォルダの本体の指定を、同期の回の始めに読んだ結果（#838）。保存しない派生値で、
    // 再起動で消えてよい。読む前は null（authority() は「まだ分からない」を返す）。
    this.designation = null;
    // この起動の間に見た一番新しい世代。古い写しに戻された指定を信じないために使う。
    this.highestEpochSeen = 0;
    // 確定の受け渡し（#841）を止めている理由と、前の知らせを待っている間の説明。記録の同期は止めない。
    this.confirmationError = null;
    this.confirmationWaiting = null;
    // 有効でない確定を外した時の、指定の世代の歴史（変わったらもう一度外す）。再起動で消えてよい。
    this.validatedHistoryKey = null;
    // 前の版の間の差分を足した時刻（10 分に 1 回）。
    this.backfilledAt = 0;
    // 本体を見張り始めた時刻（本体の status.json をまだ読めていない間の「停止」の判定に使う）。
    this.primaryWatchedSince = null;
  }

  /**
   * この端末の同期権限（本体か、それ以外か）。保存した印ではなく、同期を使っているかと、
   * 直近の回に読んだ同期フォルダの指定から、呼ばれるたびに決める（#838）。
   */
  authority() {
    return syncAuthority({
      syncEnabled: Boolean(this.repository.getPreference("sharedSyncEnabled")),
      designation: this.designation,
      deviceId: this.repository.deviceId,
      highestEpochSeen: this.highestEpochSeen,
    });
  }

  /**
   * 今信じてよい本体の指定先の端末 ID。同期を使っていない・未指定・読めない・古い世代なら空。
   */
  designatedPrimaryDeviceId() {
    const authority = this.authority();
    return authority.reason === "designated" || authority.reason === "other"
      ? authority.primaryDeviceId
      : "";
  }

  /**
   * 本体以外の端末が、本体の status.json だけを読んで最後に来た時刻を覚える（#842）。
   * 読めない回は前に読めた値を使う（置き直しの一瞬で止まったと見せない）。
   */
  async readPrimaryStatus(directory) {
    const authority = this.authority();
    if (authority.reason !== "other" || !authority.primaryDeviceId) return;
    const id = authority.primaryDeviceId;
    try {
      const value = await readJson(path.join(directory, DEVICE_DIRECTORY, id, DEVICE_STATUS_FILE));
      if (isDeviceStatus(value, id)) this.knownStatuses.set(id, value);
    } catch {
      // 本体のフォルダがまだ無い・置き直しの最中。前に読めた値で判断する。
    }
  }

  /**
   * 本体が止まっているか（#842）。本体以外の端末が、本体の status.json の時刻を、つなぎ先の 1 枚と
   * 同じ判定（本体は 30 分で応答なし）で見る。止まっている間も書き込みはふだんどおり受けて手元に
   * 反映し、差分を溜める。画面は「本体オフライン（未確定 N 件）」を小さく出すだけ。
   */
  primaryPresence() {
    const authority = this.authority();
    if (authority.reason !== "other" || !authority.primaryDeviceId) {
      this.primaryWatchedSince = null;
      return { primaryOffline: false, primaryLastSeenAt: "" };
    }
    const now = this.clock();
    this.primaryWatchedSince ??= now;
    const at = this.knownStatuses.get(authority.primaryDeviceId)?.at ?? null;
    // 起動してから一度も本体の status.json を読めていない間は、30 分見張るまで止まったと言わない
    // （最初の回に置き直しの最中で読めなかっただけで「停止」と出さない）。
    const lastSeenAt = at ?? new Date(this.primaryWatchedSince).toISOString();
    const freshness = connectionFreshness({ kind: "device", primary: true, lastSeenAt, now });
    return { primaryOffline: freshness.tone !== "ok", primaryLastSeenAt: at ?? "" };
  }

  /**
   * 本体の引っ越し（#754 設計の確定 5・#843）を、この端末を本体にするために始める。本人が押した時だけ。
   * - 本体が未指定：控えを取り、この端末を世代 1 の本体にする。
   * - 本体がほかの端末：控えを取り、依頼（tasken-handover.json）を置く。旧本体が同期の回で依頼を見て、
   *   未確定を確定・書き出し・控え・採番の停止をして用意を書く。この端末が旧本体の最後の連番まで
   *   途切れずに知った回に、世代を 1 つ進めた指定に差し替える（advanceHandover）。
   * - force（強制昇格）：旧本体を失った時。旧本体を待たず、控えを取り、この端末が途切れずに知って
   *   いる所を引き継ぎの連番にして、すぐに差し替える。旧本体が戻っても、大きい世代を見て降格し、
   *   引き継ぎより上に振っていた連番は全端末で外れる（#841）。
   * 世代は巻き戻さない。差し替えの後に戻したい時は、戻したい端末でもう一度これを行う（世代が進む）。
   */
  async requestPrimaryHandover({ force = false } = {}) {
    await this.running?.catch(() => {});
    const directory = this.syncDirectoryOrThrow();
    await this.refreshDesignation(directory);
    const authority = this.authority();
    if (authority.reason === "designated") throw new Error("この端末はもう本体です。");
    if (authority.reason !== "undesignated" && authority.reason !== "other") {
      throw new Error("同期フォルダの本体の指定を読めないため、引っ越しを止めました。");
    }
    const workspaceId = this.repository.workspaceId;
    const me = this.repository.deviceId;
    if (authority.reason === "undesignated") {
      await this.takeHandoverBackup(directory, "first");
      await writePrimaryDesignation(directory, { workspaceId, primaryDeviceId: me, epoch: 1 });
    } else if (force) {
      const history = this.designation?.history ?? [];
      const gap = this.previousRangeGap(history);
      if (gap) {
        throw new Error(
          `前の世代 ${gap.epoch} の確定（連番 ${gap.from}〜${gap.to}）がまだ届いていないため、強制昇格を止めました。`,
        );
      }
      await this.takeHandoverBackup(directory, "forced");
      await writePrimaryDesignation(directory, {
        workspaceId,
        primaryDeviceId: me,
        epoch: authority.epoch + 1,
        handoverSeq: this.repository.syncContiguousConfirmedSeq(authority.handoverSeq),
      });
      await removeHandoverRequest(directory).catch(() => {});
    } else {
      await this.takeHandoverBackup(directory, "requested");
      await writeHandoverRequest(directory, {
        workspaceId,
        fromEpoch: authority.epoch,
        toDeviceId: me,
      });
    }
    return this.syncNow();
  }

  /**
   * 差し替えの前なら、引っ越しの依頼を取りやめる（旧本体は採番を再開する）。依頼した端末が壊れて
   * 二度と来ない時にも抜けられるよう、どの端末（旧本体を含む）からでも取りやめられる。
   */
  async cancelPrimaryHandover() {
    await this.running?.catch(() => {});
    const directory = this.syncDirectoryOrThrow();
    const request = await readHandoverRequest(directory, this.repository.workspaceId);
    if (!request) throw new Error("取りやめられる引っ越しの依頼がありません。");
    await removeHandoverRequest(directory);
    return this.syncNow();
  }

  syncDirectoryOrThrow() {
    if (!this.repository.getPreference("sharedSyncEnabled")) {
      throw new Error("端末間同期が有効になっていません。");
    }
    const directory = String(this.repository.getPreference("sharedSyncDirectory") || "");
    if (!directory) throw new Error("同期フォルダが設定されていません。");
    return directory;
  }

  /**
   * 引っ越しの前の控え（記録の DB と、同期フォルダの受け渡しのファイル）。作れなければ引っ越しを
   * 止める（控えなしで本体を動かさない）。
   */
  async takeHandoverBackup(directory, stage) {
    if (!this.backupBeforeHandover) {
      throw new Error("控えを作れないため、本体の引っ越しを止めました。");
    }
    const backupPath = await this.backupBeforeHandover({ stage });
    if (!backupPath) throw new Error("控えを作れなかったため、本体の引っ越しを止めました。");
    const skipped = await copySyncControlFiles(directory, `${backupPath}.sync-control`, {
      root: [PRIMARY_DESIGNATION_FILE, MANIFEST_FILE, HANDOVER_REQUEST_FILE],
      device: [DEVICE_STATUS_FILE, HANDOVER_READY_FILE],
      confirmationDirectory: SYNC_CONFIRMATION_DIRECTORY,
    });
    if (skipped)
      console.warn(`[tasken-sync] 引っ越しの控えに写せなかった受け渡しのファイル: ${skipped} 件`);
    return backupPath;
  }

  /** 引っ越しの依頼と、旧本体として採番を止めているかを読み直す（同期の回の始め）。 */
  async refreshHandover(directory) {
    const authority = this.authority();
    const request = await readHandoverRequest(directory, this.repository.workspaceId);
    this.handoverRequest = request && request.fromEpoch === authority.epoch ? request : null;
    this.handoverFrozen = false;
    if (authority.reason === "designated" && this.handoverRequest) {
      const ready = await readHandoverReady(
        this.ownDeviceDirectory(directory),
        this.repository.workspaceId,
      );
      this.handoverFrozen =
        Boolean(ready) &&
        ready.fromEpoch === this.handoverRequest.fromEpoch &&
        ready.toDeviceId === this.handoverRequest.toDeviceId;
    }
  }

  ownDeviceDirectory(directory) {
    return path.join(directory, DEVICE_DIRECTORY, this.repository.deviceId);
  }

  /**
   * 引っ越しを一歩進める（同期の回の確定の受け渡しの後）。
   * - 旧本体：依頼があり、未確定が無く、全部書き出してあれば、控えを取り、最後の連番を用意に書いて
   *   採番を止める。依頼が取り下げられた・世代が進んだら、用意を消して採番を戻す。
   * - 依頼した端末：旧本体の用意があり、その最後の連番まで途切れずに知ったら、世代を 1 つ進めた
   *   指定（引き継ぎの連番＝用意の最後の連番）に一時ファイルから名前を変えて差し替え、依頼を消す。
   */
  async advanceHandover(directory) {
    this.handoverWaiting = null;
    try {
      const authority = this.authority();
      const me = this.repository.deviceId;
      const workspaceId = this.repository.workspaceId;
      const request = this.handoverRequest;
      const ownDirectory = this.ownDeviceDirectory(directory);
      if (authority.reason === "designated") {
        if (!request) {
          // 依頼が無い（取り下げ・差し替え済み）のに用意が残っていれば消す（採番を戻す）。
          if (await readHandoverReady(ownDirectory, workspaceId))
            await removeHandoverReady(ownDirectory);
          this.handoverError = null;
          return;
        }
        // 依頼したまま差し替えに来ない端末（壊れた・参加し直して ID が変わった）のために、依頼は
        // 24 時間で捨てる。旧本体は採番を再開する。
        const requestedAt = Date.parse(request.requestedAt ?? "");
        if (Number.isFinite(requestedAt) && this.clock() - requestedAt > HANDOVER_REQUEST_TTL_MS) {
          await removeHandoverRequest(directory);
          await removeHandoverReady(ownDirectory);
          this.handoverRequest = null;
          this.handoverFrozen = false;
          this.handoverError = null;
          return;
        }
        if (this.handoverFrozen) return;
        if (this.confirmationError) {
          this.handoverWaiting = `確定の受け渡しが止まっているため、引っ越しの用意ができません（${this.confirmationError}）。`;
          return;
        }
        if (this.confirmationWaiting) {
          this.handoverWaiting = `引っ越しの用意の前に、確定の知らせを待っています（${this.confirmationWaiting}）。`;
          return;
        }
        // 競合の候補として保留している差分は、本人が選ぶまで確定しないので待たない（新しい本体が
        // 引き継いで、選ばれた後に確定する）。
        const unconfirmed =
          this.repository.syncPendingConfirmationCount() -
          this.repository.syncHeldForConflictCount();
        const unpublished = this.repository.unpublishedSyncConfirmations(me).length;
        if (unconfirmed > 0 || unpublished > 0) {
          this.handoverWaiting = "引っ越しの前に、未確定の差分を確定して書き出しています。";
          return;
        }
        // 控えは依頼ごとに 1 回だけ取る（用意を書けずに次の回へ回っても、控えを積み増さない）。
        const backupKey = `${request.fromEpoch}:${request.toDeviceId}:${request.requestedAt ?? ""}`;
        if (this.handoverBackupKey !== backupKey) {
          await this.takeHandoverBackup(directory, "old-primary");
          this.handoverBackupKey = backupKey;
        }
        await writeHandoverReady(ownDirectory, {
          workspaceId,
          fromEpoch: authority.epoch,
          toDeviceId: request.toDeviceId,
          lastSeq: Math.max(
            this.repository.syncEpochMaxSeq(authority.epoch),
            authority.handoverSeq,
          ),
        });
        this.handoverFrozen = true;
        this.handoverError = null;
        return;
      }
      // 用意が残っていれば消す（降格した旧本体）。
      if (await readHandoverReady(ownDirectory, workspaceId))
        await removeHandoverReady(ownDirectory);
      if (authority.reason !== "other" || request?.toDeviceId !== me) {
        this.handoverError = null;
        return;
      }
      const ready = await readHandoverReady(
        path.join(directory, DEVICE_DIRECTORY, authority.primaryDeviceId),
        workspaceId,
      );
      if (!ready || ready.fromEpoch !== authority.epoch || ready.toDeviceId !== me) {
        this.handoverWaiting = "本体の引っ越しの用意（今の本体が確定を止める）を待っています。";
        return;
      }
      const history = this.designation?.history ?? [];
      const known = this.repository.syncContiguousConfirmedSeq(authority.handoverSeq);
      if (this.previousRangeGap(history) || known < ready.lastSeq) {
        this.handoverWaiting = `今の本体の確定（連番 ${ready.lastSeq} まで）の到着を待っています。`;
        return;
      }
      await writePrimaryDesignation(directory, {
        workspaceId,
        primaryDeviceId: me,
        epoch: authority.epoch + 1,
        handoverSeq: ready.lastSeq,
      });
      await removeHandoverRequest(directory).catch(() => {});
      await this.refreshDesignation(directory);
      this.handoverError = null;
    } catch (error) {
      const message = syncErrorMessage(error);
      if (message !== this.handoverError)
        console.error(`[tasken-sync] 本体の引っ越しを進められませんでした: ${message}`);
      this.handoverError = message;
    }
  }

  /** 画面に出す引っ越しの様子。 */
  handoverStatus() {
    const request = this.handoverRequest;
    const me = this.repository.deviceId;
    let state = "none";
    if (this.handoverFrozen) state = "frozen";
    else if (request?.toDeviceId === me) state = "requested";
    else if (request) state = "requested-by-other";
    return {
      state,
      toDeviceId: request?.toDeviceId ?? "",
      waiting: this.handoverWaiting ?? "",
      error: this.handoverError ?? "",
    };
  }

  /** 本体として、競合の候補の確定を保留している数。本体以外は 0（数えない）。 */
  heldForConflictCount() {
    return this.authority().reason === "designated"
      ? this.repository.syncHeldForConflictCount()
      : 0;
  }

  /** 同期フォルダの本体の指定を読み直し、authority() の元にする。 */
  async refreshDesignation(directory) {
    const designation = await readPrimaryDesignation(directory, this.repository.workspaceId);
    this.setDesignation(designation);
    // 判定（superseded）より後で世代を進める。今回の値そのものは古くない。
    const authority = this.authority();
    if (designation.state === "valid" && authority.reason !== "superseded") {
      this.highestEpochSeen = Math.max(this.highestEpochSeen, designation.epoch);
    }
    return authority;
  }

  /**
   * 判定の元を差し替え、指定先が変わったら知らせる。起動の直後は指定がまだ分からず、
   * View の起動時の作り直しなど、指定で決まる処理が飛ぶので、分かった時に呼び直してもらう。
   */
  setDesignation(designation) {
    const before = this.designatedPrimaryDeviceId();
    this.designation = designation;
    if (this.designatedPrimaryDeviceId() === before) return;
    try {
      this.onDesignationChanged();
    } catch (error) {
      console.warn(
        `[tasken-sync] 本体の指定の変化の後の処理に失敗しました: ${syncErrorMessage(error)}`,
      );
    }
  }

  /** 別の同期フォルダ・Workspace に移る時、前の場所で読んだ指定と世代を持ち越さない。 */
  forgetDesignation() {
    this.highestEpochSeen = 0;
    this.setDesignation(null);
  }

  start() {
    if (this.timer) return;
    if (this.repository.getPreference("sharedSyncEnabled")) {
      void this.syncNow().catch((error) => this.reportSyncError(error));
    }
    this.timer = setInterval(() => {
      if (this.repository.getPreference("sharedSyncEnabled")) {
        void this.syncNow().catch((error) => this.reportSyncError(error));
      }
    }, SYNC_INTERVAL_MS);
  }

  /** 実行中の同期はawait境界で進行中のまま残るため、DBを閉じる側は戻り値を待つ。 */
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    return this.running
      ? this.running.then(
          () => {},
          () => {},
        )
      : Promise.resolve();
  }

  /**
   * 定期同期の失敗を1回だけ出す。10秒ごとの再試行でログを溢れさせず、
   * 黙って止まったまま気づけない状態（#588の実機NAS）を作らない。
   */
  reportSyncError(error) {
    const message = syncErrorMessage(error);
    if (message === this.lastReportedError) return;
    this.lastReportedError = message;
    console.error(`[tasken-sync] ${message}`);
  }

  manifestPath(directory) {
    return path.join(directory, MANIFEST_FILE);
  }

  async readManifest(directory) {
    const manifestPath = this.manifestPath(directory);
    if (!(await exists(manifestPath))) return null;
    const manifest = await readJson(manifestPath);
    if (
      manifest?.format !== "tasken-shared-folder-sync" ||
      manifest?.formatVersion !== 1 ||
      typeof manifest?.workspaceId !== "string"
    ) {
      throw new Error(
        "選択したフォルダのTasken同期設定が壊れています。別のフォルダを選んでください。",
      );
    }
    return manifest;
  }

  /**
   * 引っ越しの道しるべ（formatVersion: 2 ＋ relocatedTo）を読む。厳密な readManifest と違い、
   * 壊れた・対象外の manifest では例外にせず null を返す（呼び出し側が従来の検査に進む）。
   */
  async readRelocationManifest(directory) {
    try {
      const manifest = await readJson(this.manifestPath(directory));
      if (manifest?.format !== "tasken-shared-folder-sync" || manifest?.formatVersion !== 2)
        return null;
      const relocatedTo = manifest.relocatedTo;
      if (
        !relocatedTo ||
        typeof relocatedTo.relativePath !== "string" ||
        !relocatedTo.relativePath ||
        typeof relocatedTo.workspaceId !== "string" ||
        !relocatedTo.workspaceId
      )
        return null;
      return {
        relativePath: relocatedTo.relativePath,
        workspaceId: relocatedTo.workspaceId,
      };
    } catch {
      return null;
    }
  }

  /**
   * 道しるべに従って自分の同期先を新しい場所へ切り替える。切り替えは次の 2 つがそろった時だけ
   * （#803 2.1）。そろわなければ null を返し、呼び出し側が同期を止めて本人に選ばせる。
   * - 相対パスで解いた先の manifest の workspaceId が自分のものと同じ。
   * - 古い場所の devices/* にあった端末のフォルダと status.json が、新しい場所にすべて届いている。
   */
  async followRelocation(oldDirectory, relocation) {
    if (relocation.workspaceId !== this.repository.workspaceId) return null;
    const newDirectory = path.resolve(oldDirectory, relocation.relativePath);
    if (newDirectory === oldDirectory) return null;
    let manifest = null;
    try {
      manifest = await this.readManifest(newDirectory);
    } catch {
      return null;
    }
    if (!manifest || manifest.workspaceId !== this.repository.workspaceId) return null;
    const oldDevicesRoot = path.join(oldDirectory, DEVICE_DIRECTORY);
    if (await exists(oldDevicesRoot)) {
      for (const entry of await fs.promises.readdir(oldDevicesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const deviceDirectory = path.join(newDirectory, DEVICE_DIRECTORY, entry.name);
        if (!(await exists(deviceDirectory))) return null;
        if (!(await exists(path.join(deviceDirectory, DEVICE_STATUS_FILE)))) return null;
      }
    }
    this.repository.setPreference("sharedSyncDirectory", newDirectory);
    this.relaySuppressPasses = RELOCATION_RELAY_SUPPRESS_PASSES;
    return newDirectory;
  }

  /** 道しるべがあるのに従えなかった時に止めるための失敗。送信待ちは手元に残る。 */
  relocatedError() {
    return codedError(
      "同期フォルダが移りましたが、新しい場所を確かめられませんでした。同期を止めています。" +
        "「保存と同期」の端末間同期で新しい場所（Tasken ルートの Sync/）を選んでください。" +
        "送信待ちの変更はこの端末に残っています。",
      SYNC_FOLDER_RELOCATED,
    );
  }

  async configure(directoryValue) {
    let directory = typeof directoryValue === "string" ? path.resolve(directoryValue) : "";
    if (!directory) throw new Error("同期フォルダを選択してください。");
    // 非同期化で定期同期と交互に進みうる。旧設定の同期が終わってから切り替える。
    await this.running?.catch(() => {});
    await fs.promises.mkdir(directory, { recursive: true });
    // 引っ越し済みのフォルダを選んだら、道しるべに従って新しい場所で参加する。
    const relocation = await this.readRelocationManifest(directory);
    if (relocation) {
      const followed = await this.followRelocation(directory, relocation);
      if (!followed) throw this.relocatedError();
      directory = followed;
    }
    // 選び直した同期フォルダ（別の場所・別の Workspace もありうる）で、前に読んだ指定と世代を使わない。
    this.forgetDesignation();
    let manifest = await this.readManifest(directory);
    if (!manifest) {
      manifest = {
        format: "tasken-shared-folder-sync",
        formatVersion: 1,
        workspaceId: this.repository.workspaceId,
        createdAt: new Date().toISOString(),
      };
      await writeJsonAtomic(this.manifestPath(directory), manifest);
      // 同期フォルダを作った端末を、最初の本体にする（世代 1）。既にある同期フォルダへ
      // 参加する端末は書かない（2 台が同時に自分を指定し合わないため）。指定の無い既存の
      // 同期フォルダは、本人が本体を決めるまで「未指定」のまま、今までどおり同期する。
      // manifest だけが消えたフォルダに前の指定が残っていたら、それを正として上書きしない。
      // 指定を書けなくても参加は止めない（未指定のまま同期し、本体の扱いは「未指定」と出る）。
      try {
        if ((await readPrimaryDesignation(directory, manifest.workspaceId)).state === "absent") {
          await writePrimaryDesignation(directory, {
            workspaceId: manifest.workspaceId,
            primaryDeviceId: this.repository.deviceId,
            epoch: 1,
          });
        }
      } catch (error) {
        console.warn(`[tasken-sync] 本体の指定を書けませんでした: ${syncErrorMessage(error)}`);
      }
    } else if (manifest.workspaceId !== this.repository.workspaceId) {
      const previousWorkspaceId = this.repository.workspaceId;
      this.repository.adoptSyncWorkspace(manifest.workspaceId);
      try {
        this.onWorkspaceAdopted(previousWorkspaceId, manifest.workspaceId);
      } catch (error) {
        console.warn(
          `[tasken-sync] Workspace の引き継ぎ後の処理に失敗しました: ${syncErrorMessage(error)}`,
        );
      }
    }
    this.repository.setPreference("sharedSyncDirectory", directory);
    this.repository.setPreference("sharedSyncEnabled", true);
    this.repository.setPreference("sharedSyncLastError", "");
    this.repository.ensureSyncBaseline();
    return this.syncNow();
  }

  disable() {
    this.repository.setPreference("sharedSyncEnabled", false);
    this.state = "off";
    this.forgetDesignation();
    return this.status();
  }

  status() {
    const enabled = Boolean(this.repository.getPreference("sharedSyncEnabled"));
    return {
      enabled,
      directory: String(this.repository.getPreference("sharedSyncDirectory") || ""),
      workspaceId: this.repository.workspaceId,
      deviceId: this.repository.deviceId,
      state: enabled ? (this.state === "off" ? "idle" : this.state) : "off",
      lastSyncedAt: String(this.repository.getPreference("sharedSyncLastAt") || ""),
      lastError: String(this.repository.getPreference("sharedSyncLastError") || ""),
      pendingCount: this.repository.syncPendingCount(),
      conflictCount: this.repository.syncConflictCount(),
      conflicts: this.repository.listSyncConflicts(),
      markdownImageCount: countMarkdownImageAttachments(this.attachmentDirectory),
      lastMarkdownImagesPublished: this.attachmentStats.published,
      lastMarkdownImagesReceived: this.attachmentStats.received,
      waitingFor: this.waitingFor,
      waitingImage: this.waitingImage,
      lastAutoRepublished: this.healStats.republished,
      unconvertedWaitings: this.unconvertedWaitings,
      unconfirmedCount: this.repository.syncUnconfirmedCount(),
      confirmationError: this.confirmationError ?? "",
      confirmationWaiting: this.confirmationWaiting ?? "",
      heldForConflictCount: this.heldForConflictCount(),
      ...this.primaryPresence(),
      handover: this.handoverStatus(),
      authority: this.authority(),
    };
  }

  /**
   * まだ Task に写していない待ちの数と理由（#755 束7）。写す処理（Main の起動）が置き、設定の
   * 同期の欄が読む。写せたら null。同期の状態の口に足すだけで、ここでは数えない。
   */
  reportUnconvertedWaitings(value) {
    this.unconvertedWaitings = value && value.count > 0 ? value : null;
  }

  async syncNow() {
    if (this.running) {
      // 走っている回は、呼ばれる前に保存された変更をもう公開し終えているかもしれない。
      // その回を待つだけだと、呼び出し側が「同期した」と思った変更が共有フォルダに出ないので、
      // 終わった後にもう一回だけ回す（重ねて呼ばれても、待ちの回は一つにまとめる）。
      this.queued ??= this.running
        .catch(() => {})
        .then(() => {
          this.queued = null;
          return this.syncNow();
        });
      return this.queued;
    }
    this.running = this.runSync().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async runSync() {
    if (!this.repository.getPreference("sharedSyncEnabled")) return this.status();
    let directory = String(this.repository.getPreference("sharedSyncDirectory") || "");
    if (!directory) throw new Error("同期フォルダが設定されていません。");
    this.state = "syncing";
    let designationRead = false;
    try {
      // 同期フォルダの引っ越し（段 5）の道しるべがあれば、先に従う。従えなければ、
      // 古い場所へ黙って書き続けずに止めて知らせる（送信待ちは手元に残る）。
      const relocation = await this.readRelocationManifest(directory);
      if (relocation) {
        const followed = await this.followRelocation(directory, relocation);
        if (!followed) throw this.relocatedError();
        directory = followed;
      }
      // status.jsonの`at`。ensureSyncBaseline（まだ送信キューに無い記録をこの回で入れる）や
      // 画像の同期より前に取る。後ろで取ると、その間に確定した変更の時刻が`at`より前なのに
      // 連番は publishedThrough より後になり、「at より前の変更は全部入っている」が偽になる。
      const passStartedAt = this.clock();
      this.waitingFor = null;
      this.waitingImage = null;
      const manifest = await this.readManifest(directory);
      if (!manifest) throw new Error("同期フォルダのTasken設定が見つかりません。");
      if (manifest.workspaceId !== this.repository.workspaceId) {
        throw new Error("選択した同期フォルダは別のWorkspace用です。");
      }
      // 本体かどうかを、この回の始めに同期フォルダの指定から決め直す（#838）。
      await this.refreshDesignation(directory);
      // 本体が止まっているか（#842）を知るために、本体の status.json だけを読む（1 ファイル）。
      await this.readPrimaryStatus(directory);
      // 本体の引っ越し（#843）の依頼と、旧本体として採番を止めているかを、採番の前に読み直す。
      await this.refreshHandover(directory);
      designationRead = true;
      this.repository.ensureSyncBaseline();
      const attachments = await syncMarkdownImageAttachments({
        sharedDirectory: directory,
        localDirectory: this.attachmentDirectory,
        deviceId: this.repository.deviceId,
        publishFileNames: referencedMarkdownImageFiles(this.repository),
        verified: this.verifiedImages,
      });
      this.attachmentStats = {
        published: attachments.published,
        received: attachments.received,
      };
      const publishedThrough = await this.publishPending(directory);
      await this.publishDeviceStatus(directory, publishedThrough, passStartedAt);
      // 取り込みが途中で失敗しても鮮度は出せるよう、取り込みとは別に読んでおく。
      const deviceScan = this.runtime.tracksPeerFreshness
        ? await this.scanDevices(directory)
        : null;
      const incoming = await this.receiveChanges(directory).finally(async () => {
        this.updateFreshness(deviceScan);
        // 差分の目印（#841）。取り込みがどこかの端末の欠けで止まった回も、そこまでの分を確定する
        // （一台の欠けで全員の確定を止めない）。失敗しても投げない（記録の同期を止めない）。
        await this.exchangeConfirmations(directory);
        // 本体の引っ越し（#843）を一歩進める。失敗しても投げない（記録の同期を止めない）。
        await this.advanceHandover(directory);
      });
      // Database changes are already committed, even if a photo arrives later.
      if (incoming.applied || incoming.conflicts || attachments.received)
        this.notifyWorkspaceChanged();
      const photoManifests = new Map();
      for (const type of ["capture_entry", "task"]) {
        for (const entity of this.repository.list(type)) {
          for (const image of Array.isArray(entity.images) ? entity.images : []) {
            const previous = photoManifests.get(image.file_name);
            if (previous && JSON.stringify(previous) !== JSON.stringify(image))
              throw new Error("写真の同期manifestが競合しています。");
            photoManifests.set(image.file_name, image);
          }
        }
      }
      await syncCaptureImageAttachments({
        sharedDirectory: directory,
        localDirectory: this.captureImageDirectory,
        deviceId: this.repository.deviceId,
        photoManifests,
        onReceived: () => this.notifyWorkspaceChanged(),
        verified: this.verifiedImages,
      });
      const timestamp = new Date().toISOString();
      this.repository.setPreference("sharedSyncLastAt", timestamp);
      this.repository.setPreference("sharedSyncLastError", "");
      this.lastReportedError = null;
      this.hasSynced = true;
      this.lastFailure = null;
      this.state = this.repository.syncConflictCount() ? "conflict" : "idle";
      return this.status();
    } catch (error) {
      // 指定を読む前に失敗した回（同期フォルダが読めない・外れた等）は、前の回の判定を
      // 持ち越さない。読めない間に本体として振る舞い続けないため（unknown に倒す）。
      if (!designationRead) this.setDesignation(null);
      this.state = "error";
      this.lastFailure = failureState(error);
      if (error && error.code === "SYNC_IMAGE_WAITING") {
        this.waitingImage = error.details ?? null;
      }
      this.repository.setPreference("sharedSyncLastError", syncErrorMessage(error));
      throw error;
    }
  }

  async publishPending(directory) {
    if (this.checkedWorkspaceId !== this.repository.workspaceId) {
      this.repository.repairSyncWorkspacePackets();
      this.checkedWorkspaceId = this.repository.workspaceId;
    }
    const deviceDirectory = path.join(directory, DEVICE_DIRECTORY, this.repository.deviceId);
    await fs.promises.mkdir(deviceDirectory, { recursive: true });
    // 引っ越しで切り替えた直後の数回は中継を止める（#803 2.1）。
    if (this.relaySuppressPasses > 0) {
      this.relaySuppressPasses -= 1;
    } else {
      await this.relayOrphanedChanges(directory);
    }
    const present = new Set(
      (await fs.promises.readdir(deviceDirectory)).filter((name) => name.endsWith(".json")),
    );
    let republished = 0;
    let publishedThrough = 0;
    const deferred = [];
    const headers = this.repository.syncPacketHeaders();
    this.assertOwnSequenceNotRolledBack(present, headers);
    for (const header of headers) {
      const fileName = packetFileName({
        deviceSequence: header.deviceSequence,
        changeId: header.changeId,
      });
      if (!present.has(fileName) || !header.published) {
        const entry = this.repository.syncPacket(header.changeId);
        const filePath = path.join(deviceDirectory, packetFileName(entry.packet));
        const result = await publishOwnPacket(
          filePath,
          entry.packet,
          !header.published,
          present.has(path.basename(filePath)),
        );
        present.add(path.basename(filePath));
        if (result.written) republished += 1;
        if (result.deferred) {
          // ファイルは古い中身のまま残っている（連番は埋まっている）。未公開のまま次の回へ回す。
          deferred.push(result.deferred);
          publishedThrough = Math.max(publishedThrough, header.deviceSequence);
          continue;
        }
      }
      if (!header.published) this.repository.markSyncPublished(header.changeId);
      publishedThrough = Math.max(publishedThrough, header.deviceSequence);
    }
    this.healStats = { republished };
    this.reportDeferredRetiredRewrites(deferred);
    return publishedThrough;
  }

  /**
   * 後へ回した空の差分の書き直しを 1 行で出す（数と code。パスは出さない）。10 秒ごとの同期で
   * 同じ数を出し続けないよう、数が変わった時だけ出す。
   */
  reportDeferredRetiredRewrites(deferred) {
    const previous = this.deferredRetiredRewrites || 0;
    this.deferredRetiredRewrites = deferred.length;
    if (!deferred.length || deferred.length === previous) return;
    const codes = [...new Set(deferred.map((error) => String(error?.code || error?.name || "")))];
    console.warn(
      `[shared-folder-sync] 空の差分の書き直しを次の回へ回した: count=${deferred.length} codes=${codes.join(",")}`,
    );
  }

  /**
   * 自端末のDBが古い写しに戻されていないかを、公開の前に確かめる。
   * 共有フォルダに、自端末のDBが知らない差分（連番が先、または同じ連番で別のchange ID）が
   * 既にあるなら、DBは公開した後の状態より古い。そのまま続けると、同じ連番を別の内容で使い直し、
   * 受信した端末は「その連番は取り込み済み」として新しい変更を黙って読み飛ばす。
   * 公開も取り込みも止め、本人が新しい写しから戻すまで進めない（blocked）。
   */
  assertOwnSequenceNotRolledBack(presentFileNames, headers) {
    this.sequenceRolledBack = false;
    const localSequence = this.repository.syncDeviceSequence();
    const known = new Map(headers.map((header) => [header.changeId, header.deviceSequence]));
    for (const name of presentFileNames) {
      if (!SYNC_PACKET_FILE_PATTERN.test(name)) continue;
      const sequence = Number(name.slice(0, 12));
      const changeId = name.slice(13, -".json".length);
      if (sequence > localSequence || known.get(changeId) !== sequence) {
        this.sequenceRolledBack = true;
        throw codedError(
          "この端末のDBが、共有フォルダに公開済みの状態より古くなっています（古いバックアップへ戻した可能性）。" +
            "続けると連番が重なり、他の端末へ変更が届かなくなるため、公開を止めました。" +
            this.runtime.rollbackRecovery,
          SYNC_SEQUENCE_ROLLBACK,
        );
      }
    }
  }

  /**
   * 自端末の公開の進み（devices/<id>/status.json）。他端末はこれと自分のカーソルを比べて、
   * 「この端末の変更がどの時刻まで入っているか」を知る。進んだときと、前回から一定時間たったときだけ書く。
   */
  async publishDeviceStatus(directory, publishedThrough, at) {
    const now = this.clock();
    const previous = this.publishedStatus;
    // 書けない状態が続くとき（OneDrive等が掴んでいる）に、10秒ごとに叩かない。
    if (now < this.statusRetryAt) return;
    // 本体が保留している競合の候補の数（#842）が変わった時も書き直す（Desktop のつなぎ先に出す）。
    const heldForConflict = this.heldForConflictCount();
    if (
      previous &&
      previous.publishedThrough === publishedThrough &&
      previous.heldForConflict === heldForConflict &&
      now - previous.writtenAt < DEVICE_STATUS_REWRITE_MS
    )
      return;
    const filePath = path.join(
      directory,
      DEVICE_DIRECTORY,
      this.repository.deviceId,
      DEVICE_STATUS_FILE,
    );
    const temporaryPath = `${filePath}.${process.pid}.${now}.tmp`;
    const opIdsSince = this.repository.syncOpIdsSince();
    const value = {
      format: "tasken-device-status",
      formatVersion: 1,
      deviceId: this.repository.deviceId,
      role: this.runtime.runtime,
      publishedThrough,
      at: new Date(at).toISOString(),
      // この版の Desktop が取り込める AI 作成の差分の形。replica はこれより後に
      // desktop_first の印があると書き込みを断る。replica 自身は取り込む側ではないので付けない。
      ...(this.runtime.publishesSyncShape ? { syncShape: currentSyncShape } : {}),
      // 同期フォルダの引っ越し（段 5）に対応する版の印。引っ越しの検証ゲートが全端末分を見る。
      ...(this.runtime.relocatableFromApp ? { capabilities: [SYNC_RELOCATION_CAPABILITY] } : {}),
      // 差分の目印（#841）を持つ最初の連番。本体が、前の版の間に取り込んで台帳に無い差分を足す境目。
      ...(opIdsSince ? { opIdsSince } : {}),
      ...(heldForConflict ? { heldForConflict } : {}),
    };
    try {
      await fs.promises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
      await fs.promises.rename(temporaryPath, filePath);
      this.publishedStatus = { publishedThrough, heldForConflict, writtenAt: now };
      this.statusRetryAt = 0;
    } catch (error) {
      this.statusRetryAt = now + DEVICE_STATUS_RETRY_MS;
      // 差分と違い、このファイルは同じ名前へ何度も置き直す。Windowsでは OneDrive やウイルス対策が
      // 掴んでいると上書きの rename が EPERM/EBUSY で失敗する。鮮度は補助の情報なので、
      // ここで差分の同期まで止めない。publishedStatus を進めず、次の同期でもう一度書く。
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
      // 同期が成功するとreportSyncErrorの重複抑止が戻るため、こちらは別に一度だけ出す。
      // 文言は一時ファイル名（時刻入り）を含んで毎回変わるので、codeで同じ失敗かを見る。
      const key = error?.code || syncErrorMessage(error);
      if (key !== this.lastStatusError)
        console.error(`[tasken-sync] status.json を書けませんでした: ${syncErrorMessage(error)}`);
      this.lastStatusError = key;
      return;
    }
    this.lastStatusError = null;
  }

  /**
   * 他端末のディレクトリを見て、status.jsonを読み直す。読めた正しいものは端末ごとに覚える。
   * 一度も読めていない端末（旧版・壊れた・書き込みが失敗し続ける）だけ、差分の連番を調べる。
   * 共有フォルダのdevices自体が読めなければ null（前の鮮度を保つ）。
   */
  async scanDevices(directory) {
    try {
      const devicesRoot = path.join(directory, DEVICE_DIRECTORY);
      if (!(await exists(devicesRoot))) return { ids: [], packetMax: new Map() };
      const ids = [];
      const packetMax = new Map();
      for (const entry of await fs.promises.readdir(devicesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === this.repository.deviceId) continue;
        ids.push(entry.name);
        try {
          const value = await readJson(path.join(devicesRoot, entry.name, DEVICE_STATUS_FILE));
          if (isDeviceStatus(value, entry.name)) this.knownStatuses.set(entry.name, value);
        } catch {
          // 古い版の端末にはない。壊れていても差分の取り込みには影響させない。
        }
        if (this.knownStatuses.has(entry.name)) continue;
        try {
          const names = await fs.promises.readdir(path.join(devicesRoot, entry.name));
          packetMax.set(
            entry.name,
            names
              .filter((name) => SYNC_PACKET_FILE_PATTERN.test(name))
              .reduce((max, name) => Math.max(max, Number(name.slice(0, 12))), 0),
          );
        } catch {
          // 読めない端末は遅れを判定できない。取り込み側の失敗として扱われる。
        }
      }
      return { ids, packetMax };
    } catch {
      return null;
    }
  }

  /**
   * as_of は「この時刻より前に確定したDesktopの変更は全部入っている」でなければならない。
   * そのため、追いついていないDesktopや、遅れているかもしれない端末を数え落とさない。
   * 端末ごとの追いついた時刻は、カーソルが公開の進みに届いた時のstatusの`at`を保つ
   * （その時刻までの変更が入っているのは、後で遅れても真のまま）。
   */
  updateFreshness(scan) {
    if (!scan) return;
    const horizon = this.clock() - DEVICE_ACTIVE_WINDOW_MS;
    let unknownBehind = false;
    const counted = [];
    for (const id of scan.ids) {
      const cursor = this.repository.syncCursor(id);
      const status = this.knownStatuses.get(id);
      if (!status) {
        if ((scan.packetMax.get(id) ?? 0) > cursor) unknownBehind = true;
        continue;
      }
      // replicaが出すstatusは数えない（replicaはDesktopの変更の出どころではない）。
      if (!peerSyncRuntimeProfile(status.role)?.countedAsDesktopPeer) continue;
      if (cursor >= status.publishedThrough) this.deviceAsOf.set(id, status.at);
      if (Date.parse(status.at) >= horizon || cursor < status.publishedThrough)
        counted.push(status);
    }
    const asOfs = counted.map((status) => this.deviceAsOf.get(status.deviceId) ?? null);
    const times = (values) => values.map((value) => Date.parse(value));
    this.countedDesktops = counted;
    this.freshness = {
      asOf:
        unknownBehind || counted.length === 0 || asOfs.includes(null)
          ? null
          : new Date(Math.min(...times(asOfs))).toISOString(),
      desktopSeenAt: counted.length
        ? new Date(Math.max(...times(counted.map((status) => status.at)))).toISOString()
        : null,
    };
  }

  /**
   * ほかの端末が公開した変更を、この端末が全部取り込み終えているか（#755 束7。待ちを Task に
   * 写す前の確かめ）。先に写した端末の Task を受け取る前に写すと、中身の違う写しが二重にできうる。
   * - 同期を使っていなければ true（相手がいない）。
   * - 使っていれば、その場で 1 回同期し、それが失敗せず（待ち・止まり・古い写しへの戻りが無い）、
   *   知っている全端末（replica を含む）のカーソルが、その端末の status.json の publishedThrough
   *   （status.json が無い古い版の端末は、置いてある差分の最後の連番）に届いている時だけ true。
   * 共有フォルダの同期ソフトがまだ運んでいない status.json は見えないので、それより先は保証しない
   * （中身の違う写しは、同期で競合として本人に見せる。derivedRecords.mjs）。
   */
  async caughtUpForDerivedWrites() {
    if (!this.repository.getPreference("sharedSyncEnabled")) return true;
    const directory = String(this.repository.getPreference("sharedSyncDirectory") || "");
    if (!directory) return false;
    try {
      await this.syncNow();
    } catch {
      return false;
    }
    if (!this.hasSynced || this.lastFailure || this.waitingFor || this.sequenceRolledBack)
      return false;
    const scan = await this.scanDevices(directory);
    if (!scan) return false;
    for (const id of scan.ids) {
      const status = this.knownStatuses.get(id);
      const published = status ? status.publishedThrough : (scan.packetMax.get(id) ?? 0);
      if (this.repository.syncCursor(id) < published) return false;
    }
    return true;
  }

  /**
   * つなぎ先の 1 枚（#840）に出す、同期フォルダに参加している端末の一覧（自分を含む）。
   * 本人が画面を開いている間だけ呼ばれる（10 秒ごとの同期では他の端末の status.json を読まない
   * Desktop の約束を崩さないため、ここで都度読む）。同期を使っていなければ空。
   * receivedThrough はこの端末がその端末の差分をどこまで取り込んだか（自分の行は公開の進み）。
   */
  async peerDevices() {
    if (!this.repository.getPreference("sharedSyncEnabled")) return [];
    const directory = String(this.repository.getPreference("sharedSyncDirectory") || "");
    if (!directory) return [];
    const devicesRoot = path.join(directory, DEVICE_DIRECTORY);
    let entries = [];
    try {
      entries = await fs.promises.readdir(devicesRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const rows = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const deviceId = entry.name;
      let status = null;
      try {
        const value = await readJson(path.join(devicesRoot, deviceId, DEVICE_STATUS_FILE));
        if (isDeviceStatus(value, deviceId)) {
          status = value;
          this.knownStatuses.set(deviceId, value);
        }
      } catch {
        // 置き直しの最中・同期ソフトが掴んでいる間は読めない。最後に読めた値で補う
        // （一度読めないだけで本体を「停止」に見せない）。無ければ時刻の分からない端末として出す。
      }
      status ??= this.knownStatuses.get(deviceId) ?? null;
      const self = deviceId === this.repository.deviceId;
      rows.push({
        deviceId,
        self,
        runtime: status?.role ?? null,
        publishedThrough: status?.publishedThrough ?? null,
        at: status?.at ?? null,
        receivedThrough: self ? null : this.repository.syncCursor(deviceId),
        heldForConflict: self
          ? this.heldForConflictCount()
          : Number.isSafeInteger(status?.heldForConflict)
            ? status.heldForConflict
            : 0,
      });
    }
    return rows.sort(
      (a, b) => Number(b.self) - Number(a.self) || a.deviceId.localeCompare(b.deviceId),
    );
  }

  /**
   * 差分の目印（#754 設計の確定 6・#841）の受け渡し。同期の回の取り込みの後に呼ぶ。
   *
   * 確定の連番が有効かは、本体の指定の世代の歴史（tasken-primary.json の history）だけで決める
   * （syncConfirmationValid）。世代 e の確定は（e の始まり, 次の世代の始まり］の範囲で、その世代の
   * 本体が振った物だけが有効。全端末が同じ指定から同じ答えを出すので、知らせが届く順や、降格に
   * 気づく前の旧本体の書き出しによらず、台帳がそろう。
   *
   * 1. 歴史が変わったら、有効でない確定を未確定に戻す（書き出し済みでも）。本体でなくなっていたら、
   *    振ったのに書き出していない連番も戻す。
   * 2. 確定の知らせ（各端末の confirmations/。自分の物も含む）を、端末ごとにファイル名の順に読む。
   *    自分の物も読むのは、DB を控えから戻した本体が、書き出し済みの連番を取り戻してから振るため。
   *    範囲の始まりから途切れずに知っている連番の次より先から始まるファイルは、前が届くまで待つ。
   *    食い違い（同じ差分に別の連番・同じ連番に別の差分）は、その端末の知らせだけを止める。
   * 3. この端末が本体なら、前の版の間に取り込んだ差分を台帳に足し、未確定に連番を振り、書き出す。
   * 指定が分からない間（未指定・読めない・古い世代）は何もしない。
   *
   * 確定は記録の中身を変えない上乗せの値なので、ここの失敗では記録の同期を止めない。止めた理由は
   * confirmationError、前のファイルを待っている間は confirmationWaiting に出し、次の回に試す。
   */
  async exchangeConfirmations(directory) {
    const problems = [];
    const waiting = [];
    try {
      const authority = this.authority();
      if (authority.reason !== "designated" && authority.reason !== "other") return;
      const history = this.designation?.history ?? [];
      const historyKey = JSON.stringify(history);
      if (historyKey !== this.validatedHistoryKey) {
        this.repository.invalidateSyncConfirmations((row) => syncConfirmationValid(history, row));
        this.validatedHistoryKey = historyKey;
        // 本体が替わった・世代が進んだ直後は、前の版の間の差分の足し込みを待たせない。
        this.backfilledAt = 0;
      }
      if (!authority.primary)
        this.repository.revertUnpublishedSyncConfirmations(this.repository.deviceId);
      await this.readConfirmations(directory, authority, history, problems, waiting);
      if (authority.primary) {
        await this.backfillPeerOps(directory);
        // 前の世代の範囲を途切れずに知るまでは振らない。前の本体の知らせが同期ソフトで遅れている
        // 間に振ると、同じ差分に前の世代の有効な連番と別の連番を付けてしまう（全員が食い違う）。
        const gap = this.previousRangeGap(history);
        if (this.handoverFrozen) {
          // 引っ越しの用意を書いた旧本体は、新しい本体に移るまで振らない（最後の連番を動かさない）。
          waiting.push("本体の引っ越しの途中なので、新しい本体に移るまで確定を止めています。");
        } else if (gap) {
          waiting.push(
            `本体として振る前に、前の世代 ${gap.epoch} の確定（連番 ${gap.from}〜${gap.to}）の到着を待っています。`,
          );
        } else {
          this.repository.confirmPendingSyncOps({
            epoch: authority.epoch,
            primaryDeviceId: this.repository.deviceId,
            startAfter: authority.handoverSeq,
          });
        }
        await this.publishConfirmations(directory);
      }
    } catch (error) {
      problems.push(syncErrorMessage(error));
    } finally {
      const message = problems.join(" ");
      if (message && message !== this.confirmationError)
        console.error(`[tasken-sync] 確定の受け渡しを一部止めました: ${message}`);
      this.confirmationError = message || null;
      this.confirmationWaiting = waiting.join(" ") || null;
    }
  }

  async readConfirmations(directory, authority, history, problems, waiting) {
    const devicesRoot = path.join(directory, DEVICE_DIRECTORY);
    let entries = [];
    try {
      entries = await fs.promises.readdir(devicesRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const sources = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const confirmationDirectory = path.join(devicesRoot, entry.name, SYNC_CONFIRMATION_DIRECTORY);
      try {
        const names = (await fs.promises.readdir(confirmationDirectory))
          .filter((name) => SYNC_CONFIRMATION_FILE_PATTERN.test(name))
          .sort();
        if (names.length) {
          sources.push({
            source: entry.name,
            confirmationDirectory,
            names,
            readThrough: this.repository.syncConfirmationsReadThrough(entry.name),
            stopped: false,
            waitingFor: null,
          });
        }
      } catch {
        // 知らせを書いたことの無い端末。
      }
    }
    // 前の世代の本体の知らせを、次の世代の知らせが待つことは無い（範囲ごとに数える）が、同じ世代の
    // 中で端末をまたぐことも無いので、1 周で足りる。進みがあれば念のためもう 1 周だけ回す。
    for (let pass = 0; pass < 2; pass += 1) {
      let progressed = false;
      for (const item of sources) {
        if (item.stopped) continue;
        try {
          if (await this.readConfirmationSource(item, authority, history)) progressed = true;
        } catch (error) {
          // その端末の知らせだけを止める。ほかの端末の知らせと本体の採番は続ける。
          item.stopped = true;
          problems.push(syncErrorMessage(error));
        }
      }
      if (!progressed) break;
    }
    for (const item of sources) {
      if (!item.stopped && item.waitingFor)
        waiting.push(
          `${item.source.slice(0, 8)} の確定の知らせ（連番 ${item.waitingFor} から）の到着を待っています。`,
        );
    }
  }

  /** 1 つの端末の知らせを、読める所まで読む。1 つでも読んだら true。 */
  async readConfirmationSource(item, authority, history) {
    const { source, confirmationDirectory, names } = item;
    const own = source === this.repository.deviceId;
    let progressed = false;
    item.waitingFor = null;
    for (const name of names) {
      if (name <= item.readThrough) continue;
      const match = SYNC_CONFIRMATION_FILE_PATTERN.exec(name);
      const epoch = Number(match[1]);
      const first = Number(match[2]);
      // 今の指定より新しい世代の知らせは、その指定を読めてから受ける。
      if (epoch > authority.epoch) break;
      const entry = history.find((candidate) => candidate.epoch === epoch);
      const upper = syncConfirmationUpperBound(history, epoch);
      // 歴史に無い世代・その世代の本体でない端末・範囲より上だけのファイルは、読まずに越える。
      if (!entry || entry.primaryDeviceId !== source || upper === null || first > upper) {
        this.markConfirmationsRead(item, name);
        continue;
      }
      // 範囲の始まりから途切れた先で始まるファイルは、前のファイルが届くまで待つ（先に読むと、
      // 読んだ位置が進んで、後から届いた前のファイルを二度と読まない）。
      const contiguous = this.repository.syncContiguousConfirmedSeq(entry.startAfter);
      if (first > contiguous + 1) {
        item.waitingFor = contiguous + 1;
        break;
      }
      let value;
      try {
        value = await readJson(path.join(confirmationDirectory, name));
      } catch {
        // 同期ソフトがまだ運び終えていない。次の回に読む。
        item.waitingFor = first;
        break;
      }
      if (
        value?.format !== "tasken-sync-confirmations" ||
        value?.formatVersion !== 1 ||
        value?.workspaceId !== this.repository.workspaceId ||
        value?.primaryDeviceId !== source ||
        value?.epoch !== epoch ||
        !Array.isArray(value?.entries)
      ) {
        throw codedError(
          `${source.slice(0, 8)} の確定の知らせ ${name} の形が不正です。`,
          SYNC_CONFIRMATION_MISMATCH,
        );
      }
      this.repository.applySyncConfirmations(value.entries, {
        epoch,
        primaryDeviceId: source,
        isValid: (seq) => syncConfirmationValid(history, { epoch, source, seq }),
        own,
      });
      this.markConfirmationsRead(item, name);
      progressed = true;
    }
    return progressed;
  }

  /**
   * 前の世代の範囲のうち、この端末が途切れずに知らない所（無ければ null）。世代 e の範囲は
   * （e の startAfter, 次の世代の startAfter］で、引き継ぎ（#843）はその上端を、新しい本体が
   * 途切れずに知っている所にする決まり。
   */
  previousRangeGap(history) {
    for (let index = 0; index + 1 < history.length; index += 1) {
      const start = history[index].startAfter;
      const end = history[index + 1].startAfter;
      if (end <= start) continue;
      const known = this.repository.syncContiguousConfirmedSeq(start);
      if (known < end) return { epoch: history[index].epoch, from: known + 1, to: end };
    }
    return null;
  }

  markConfirmationsRead(item, name) {
    this.repository.setSyncConfirmationsReadThrough(item.source, name);
    item.readThrough = name;
  }

  /**
   * 本体として、ほかの端末の差分のうち、目印を持つのに台帳に無い物（本体が前の版で動いていた
   * 間に取り込んだ物）を足す。範囲は、その端末が status.json に出す目印の始まり（opIdsSince）
   * から、この端末が取り込んだ所まで。他の端末の status.json を読むので、10 分に 1 回だけにする
   * （Desktop が本体の時も、10 秒ごとに SMB を読まない約束を保つ）。
   */
  async backfillPeerOps(directory) {
    const now = this.clock();
    if (this.backfilledAt && now - this.backfilledAt < DEVICE_STATUS_REWRITE_MS) return;
    const scan = await this.scanDevices(directory);
    if (!scan) return;
    this.backfilledAt = now;
    for (const id of scan.ids) {
      const since = this.knownStatuses.get(id)?.opIdsSince;
      if (!Number.isSafeInteger(since) || since < 1) continue;
      this.repository.ensureSyncOpsRange(id, since, this.repository.syncCursor(id));
    }
  }

  async publishConfirmations(directory) {
    const pending = this.repository.unpublishedSyncConfirmations(this.repository.deviceId);
    if (!pending.length) return;
    const confirmationDirectory = path.join(
      directory,
      DEVICE_DIRECTORY,
      this.repository.deviceId,
      SYNC_CONFIRMATION_DIRECTORY,
    );
    let rest = pending;
    while (rest.length) {
      // 1 つのファイルは同じ世代だけ（世代はファイル名の頭で、読む側が世代で選ぶ）。
      const epoch = rest[0].epoch;
      let size = 0;
      while (size < rest.length && size < SYNC_CONFIRMATION_CHUNK && rest[size].epoch === epoch)
        size += 1;
      const sameEpoch = rest.slice(0, size);
      rest = rest.slice(size);
      const first = sameEpoch[0].seq;
      const last = sameEpoch[sameEpoch.length - 1].seq;
      const name = `${String(epoch).padStart(6, "0")}-${String(first).padStart(12, "0")}-${String(last).padStart(12, "0")}.json`;
      await writeJsonAtomic(path.join(confirmationDirectory, name), {
        format: "tasken-sync-confirmations",
        formatVersion: 1,
        workspaceId: this.repository.workspaceId,
        primaryDeviceId: this.repository.deviceId,
        epoch,
        entries: sameEpoch.map((row) => ({ opId: row.opId, seq: row.seq })),
      });
      this.repository.markSyncConfirmationsPublished(sameEpoch.map((row) => row.opId));
    }
  }

  /** DBが公開済みの状態より古いと分かり、公開を止めている間はtrue。新しい書き込みも受けない方がよい。 */
  isPublishBlocked() {
    return this.sequenceRolledBack;
  }

  /**
   * replica が数えている Desktop の status（同期のたびに計算した値）。共有フォルダは読まない。
   * 書き込みを断るかの判定に使う。
   */
  desktopStatuses() {
    return this.countedDesktops;
  }

  /**
   * 読み取り側のAIへ返す、同期の状態と鮮度。要求のたびに共有フォルダを読まないよう、
   * 同期のたびに計算した値を返すだけにする。端末ID・パス・エラー文は含めない。
   */
  sourceStatus(node = "replica") {
    let state;
    if (!this.repository.getPreference("sharedSyncEnabled")) state = "off";
    else if (this.lastFailure) state = this.lastFailure;
    else if (!this.hasSynced) state = "starting";
    else state = this.repository.syncConflictCount() > 0 ? "conflict" : "ok";
    return {
      node,
      state,
      as_of: this.freshness.asOf,
      desktop_seen_at: this.freshness.desktopSeenAt,
    };
  }

  /**
   * 作成端末のディレクトリが消えた記録を中継する。全Entityの走査になるため、
   * 共有フォルダ内の端末ディレクトリの顔ぶれが変わったときだけ確認する。
   */
  async relayOrphanedChanges(directory) {
    const deviceIds = (
      await fs.promises.readdir(path.join(directory, DEVICE_DIRECTORY), { withFileTypes: true })
    )
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const key = JSON.stringify([this.repository.workspaceId, deviceIds]);
    if (key === this.relayCheckedKey) return 0;
    const relayed = this.repository.enqueueOrphanSyncRelays(new Set(deviceIds));
    this.relayCheckedKey = key;
    return relayed;
  }

  async republishMissing(directoryValue) {
    const directory =
      typeof directoryValue === "string" && directoryValue
        ? path.resolve(directoryValue)
        : String(this.repository.getPreference("sharedSyncDirectory") || "");
    if (!directory) throw new Error("同期フォルダが設定されていません。");
    const manifest = await this.readManifest(directory);
    if (!manifest) throw new Error("同期フォルダのTasken設定が見つかりません。");
    if (manifest.workspaceId !== this.repository.workspaceId) {
      throw new Error("選択した同期フォルダは別のWorkspace用です。");
    }
    this.repository.repairSyncWorkspacePackets();
    const deviceDirectory = path.join(directory, DEVICE_DIRECTORY, this.repository.deviceId);
    await fs.promises.mkdir(deviceDirectory, { recursive: true });
    // 古い控えへ戻したDBが、同期を切ったまま作った差分を、公開済みと同じ連番で書き足さないよう、
    // 自動の公開（publishPending）と同じく、中継や書き出しの前に確かめる。
    this.assertOwnSequenceNotRolledBack(
      new Set(
        (await fs.promises.readdir(deviceDirectory)).filter((name) => name.endsWith(".json")),
      ),
      this.repository.syncPacketHeaders(),
    );
    this.relayCheckedKey = null;
    await this.relayOrphanedChanges(directory);
    let republished = 0;
    const deferred = [];
    const present = new Set(await fs.promises.readdir(deviceDirectory));
    for (const entry of this.repository.allSyncPackets()) {
      const fileName = packetFileName(entry.packet);
      const filePath = path.join(deviceDirectory, fileName);
      const result = await publishOwnPacket(filePath, entry.packet, true, present.has(fileName));
      if (result.written) republished += 1;
      if (result.deferred) {
        deferred.push(result.deferred);
        continue;
      }
      this.repository.markSyncPublished(entry.changeId);
    }
    this.reportDeferredRetiredRewrites(deferred);
    return { republished, status: this.status() };
  }

  /**
   * 引っ越しの検証ゲート（#803 2.1 の 1）。古い同期フォルダにいる全端末の status.json を見る。
   * - replica（NAS）がいれば止める。replica の同期先は TASKEN_SYNC_DIRECTORY で決まるため、
   *   変更には本人の確認が要る。
   * - 「移せる版」の印が無い端末（status.json が無い・古い版）がいれば、その端末を名指しして止める。
   * 自端末は、この版そのものが動いているので印ありとして扱う。
   */
  async relocationBlockers(directory) {
    const blockers = { replica: [], unready: [] };
    const devicesRoot = path.join(directory, DEVICE_DIRECTORY);
    if (!(await exists(devicesRoot))) return blockers;
    for (const entry of await fs.promises.readdir(devicesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const deviceId = entry.name;
      let status = null;
      try {
        const value = await readJson(path.join(devicesRoot, deviceId, DEVICE_STATUS_FILE));
        if (isDeviceStatus(value, deviceId)) status = value;
      } catch {
        // 無い・壊れている端末は「印が無い」として扱う。
      }
      if (status && !peerSyncRuntimeProfile(status.role)?.relocatableFromApp) {
        blockers.replica.push(deviceId);
        continue;
      }
      if (deviceId === this.repository.deviceId) continue;
      const ready =
        status &&
        Array.isArray(status.capabilities) &&
        status.capabilities.includes(SYNC_RELOCATION_CAPABILITY);
      if (!ready) blockers.unready.push(deviceId);
    }
    return blockers;
  }

  /**
   * tasken-sync.json と devices/** を移し先へ写し、ファイルごとに大きさと SHA-256 で照合する。
   * 既に同じ内容があれば写さない。途中の一時ファイル（*.tmp）は写さない。
   */
  async copySyncTree(source, target) {
    let copied = 0;
    const copyFile = async (sourcePath, targetPath) => {
      const data = await fs.promises.readFile(sourcePath);
      const hash = createHash("sha256").update(data).digest("hex");
      try {
        const existing = await fs.promises.readFile(targetPath);
        if (
          existing.length === data.length &&
          createHash("sha256").update(existing).digest("hex") === hash
        )
          return;
      } catch {
        // 無ければ写す。
      }
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      const temporaryPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(temporaryPath, data);
      await fs.promises.rename(temporaryPath, targetPath);
      const verified = await fs.promises.readFile(targetPath);
      if (
        verified.length !== data.length ||
        createHash("sha256").update(verified).digest("hex") !== hash
      ) {
        throw new Error(`同期フォルダの写しを照合できませんでした: ${path.basename(sourcePath)}`);
      }
      copied += 1;
    };
    await copyFile(this.manifestPath(source), this.manifestPath(target));
    // 本体の指定（#838）も一緒に移す。無ければ移さない（未指定のまま）。
    // 移し先に同じか新しい世代の指定があれば、世代を巻き戻さないよう上書きしない。
    const workspaceId = this.repository.workspaceId;
    const sourceDesignation = await readPrimaryDesignation(source, workspaceId);
    const targetDesignation = await readPrimaryDesignation(target, workspaceId);
    if (
      sourceDesignation.state === "valid" &&
      !(targetDesignation.state === "valid" && targetDesignation.epoch >= sourceDesignation.epoch)
    ) {
      await copyFile(
        path.join(source, PRIMARY_DESIGNATION_FILE),
        path.join(target, PRIMARY_DESIGNATION_FILE),
      );
    }
    const walk = async (sourceDirectory, relative) => {
      for (const entry of await fs.promises.readdir(sourceDirectory, { withFileTypes: true })) {
        const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(path.join(sourceDirectory, entry.name), entryRelative);
        } else if (entry.isFile() && !entry.name.endsWith(".tmp")) {
          await copyFile(
            path.join(sourceDirectory, entry.name),
            path.join(target, DEVICE_DIRECTORY, entryRelative),
          );
        }
      }
    };
    const devicesRoot = path.join(source, DEVICE_DIRECTORY);
    if (await exists(devicesRoot)) await walk(devicesRoot, "");
    return copied;
  }

  /**
   * 同期フォルダを Tasken ルートの Sync/ へ移す手続き（段 5・#803 2.1）。本人が押した時だけ動く。
   * 古い場所は消さない。写しは 2 回行い、1 回目の最中に古い場所へ書かれた差分も 2 回目で拾う。
   * それでも間に合わなかった自端末の差分は、切り替え後の同期の書き戻しで新しい場所へ届く。
   * hooks.afterCopyPass は試験の差し込み口（写している間の書き込みを再現する）。
   */
  async relocateSyncFolder(hooks = {}) {
    await this.running?.catch(() => {});
    if (!this.runtime.relocatableFromApp) {
      throw new Error(
        "NAS replica の同期フォルダは TASKEN_SYNC_DIRECTORY で決まるため、ここからは移せません。本人に確認してください。",
      );
    }
    if (!this.repository.getPreference("sharedSyncEnabled")) {
      throw new Error("端末間同期が有効になっていません。");
    }
    const configuredDirectory = String(this.repository.getPreference("sharedSyncDirectory") || "");
    if (!configuredDirectory) {
      throw new Error("同期フォルダが設定されていません。");
    }
    const oldDirectory = path.resolve(configuredDirectory);
    const root = String(this.repository.getPreference("artifactDirectory") || "");
    if (!root) {
      throw new Error(
        "Tasken ルートが未設定です。先に「保存と同期」で Tasken ルートを設定してください。",
      );
    }
    const newDirectory = path.join(path.resolve(root), TASKEN_ROOT_SYNC_FOLDER);
    if (newDirectory === oldDirectory) {
      throw new Error("同期フォルダは既に Tasken ルートの Sync/ にあります。");
    }
    const manifest = await this.readManifest(oldDirectory);
    if (!manifest) throw new Error("同期フォルダのTasken設定が見つかりません。");
    if (manifest.workspaceId !== this.repository.workspaceId) {
      throw new Error("選択した同期フォルダは別のWorkspace用です。");
    }
    if (await exists(this.manifestPath(newDirectory))) {
      const targetManifest = await this.readManifest(newDirectory).catch(() => null);
      if (!targetManifest || targetManifest.workspaceId !== this.repository.workspaceId) {
        throw new Error("移す先の Sync/ に、別のWorkspaceの同期フォルダがあります。");
      }
    }
    // 本体の引っ越し（#843）の途中は移さない。依頼（tasken-handover.json）は写しの対象外なので、
    // 移すと依頼が消え、採番を止めた旧本体と依頼した端末が新しい場所で食い違う。
    // 世代が進んで読み捨てになった古い依頼では止めない（残っていても害が無く、止め続けないため）。
    const pendingHandover = await readHandoverRequest(oldDirectory, this.repository.workspaceId);
    if (pendingHandover) {
      const designation = await readPrimaryDesignation(oldDirectory, this.repository.workspaceId);
      if (designation.state !== "valid" || pendingHandover.fromEpoch >= designation.epoch) {
        throw new Error(
          "本体の引っ越しの途中のため止めました。引っ越しを終えるか、設定の「つなぎ先」で依頼を取りやめてから移してください。",
        );
      }
    }
    // ゲートの前に、自端末の status.json をこの版の印つきで出し直す。
    this.publishedStatus = null;
    this.statusRetryAt = 0;
    const ownThrough = this.repository
      .syncPacketHeaders()
      .reduce((max, header) => Math.max(max, header.deviceSequence), 0);
    await this.publishDeviceStatus(oldDirectory, ownThrough, this.clock());
    const blockers = await this.relocationBlockers(oldDirectory);
    if (blockers.replica.length) {
      throw new Error(
        `NAS replica（${blockers.replica.join(", ")}）が参加しているため止めました。` +
          "replica の同期先を変えるには TASKEN_SYNC_DIRECTORY の変更が要るので、本人に確認してからにしてください。",
      );
    }
    if (blockers.unready.length) {
      throw new Error(
        `次の端末に「移せる版」の印が無いため止めました: ${blockers.unready.join(", ")}。` +
          "全端末の Tasken を新しい版にしてから実行してください。",
      );
    }
    let copiedFiles = await this.copySyncTree(oldDirectory, newDirectory);
    if (typeof hooks.afterCopyPass === "function") await hooks.afterCopyPass();
    copiedFiles += await this.copySyncTree(oldDirectory, newDirectory);
    // 古い場所に道しるべを付ける。古い版の端末は formatVersion !== 1 を「壊れています」で
    // 止めるので、黙って古い場所に書き続けることが無い。
    await writeJsonAtomic(this.manifestPath(oldDirectory), {
      format: "tasken-shared-folder-sync",
      formatVersion: 2,
      workspaceId: manifest.workspaceId,
      createdAt: manifest.createdAt,
      relocatedAt: new Date().toISOString(),
      relocatedTo: {
        relativePath: path.relative(oldDirectory, newDirectory),
        workspaceId: manifest.workspaceId,
      },
    });
    // 自分を切り替える。切り替え後の同期で、自端末の欠けた差分は新しい場所へ書き戻される。
    this.repository.setPreference("sharedSyncDirectory", newDirectory);
    this.relaySuppressPasses = RELOCATION_RELAY_SUPPRESS_PASSES;
    const status = await this.syncNow();
    return { from: oldDirectory, to: newDirectory, copiedFiles, status };
  }

  async receiveChanges(directory) {
    const devicesRoot = path.join(directory, DEVICE_DIRECTORY);
    if (!(await exists(devicesRoot))) return { applied: 0, conflicts: 0 };
    let applied = 0;
    let conflicts = 0;
    const deviceDirectories = (await fs.promises.readdir(devicesRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name !== this.repository.deviceId)
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const deviceEntry of deviceDirectories) {
      const deviceId = deviceEntry.name;
      let cursor = this.repository.syncCursor(deviceId);
      const files = (await fs.promises.readdir(path.join(devicesRoot, deviceId)))
        .filter((name) => SYNC_PACKET_FILE_PATTERN.test(name))
        .sort();
      for (const fileName of files) {
        const sequence = Number(fileName.slice(0, 12));
        if (!Number.isFinite(sequence) || sequence <= cursor) continue;
        if (sequence !== cursor + 1) {
          this.waitingFor = { deviceId, sequence: cursor + 1 };
          throw codedError(
            `${deviceId} の同期差分 ${String(cursor + 1).padStart(12, "0")} を待っています。共有フォルダの同期完了後に再試行します。解消しない場合は送信側の端末で差分の再公開を実行してください。`,
            SYNC_PACKET_WAITING,
          );
        }
        let packet = null;
        try {
          packet = await readJson(path.join(devicesRoot, deviceId, fileName));
        } catch {
          this.waitingFor = { deviceId, sequence };
          throw codedError(
            `${deviceId} の同期差分 ${String(sequence).padStart(12, "0")} の到着を待っています。共有フォルダの同期完了後に再試行します。解消しない場合は送信側の端末で差分の再公開を実行してください。`,
            SYNC_PACKET_WAITING,
          );
        }
        if (packet.deviceId !== deviceId || Number(packet.deviceSequence) !== sequence) {
          throw codedError(`同期差分 ${fileName} の端末情報が一致しません。`, SYNC_PACKET_REJECTED);
        }
        let result;
        try {
          result = this.repository.applySyncPacket(packet);
        } catch (error) {
          // codeを持たない失敗は、この版では取り込めない差分（検査や保存規則の違反）。
          // SQLITE_BUSYなどcodeのある失敗は通信・DBの失敗なのでそのまま投げる。
          if (error?.code) throw error;
          throw Object.assign(new Error(syncErrorMessage(error), { cause: error }), {
            code: SYNC_PACKET_REJECTED,
          });
        }
        // 取り込んだ差分を目印の台帳に入れる（カーソルを進める前。落ちても読み直しで入る）。
        this.repository.recordSyncOp(packet);
        this.repository.setSyncCursor(deviceId, sequence);
        cursor = sequence;
        if (result.status === "applied") applied += 1;
        if (result.status === "conflict") conflicts += 1;
      }
    }
    return { applied, conflicts };
  }

  resolveConflict(conflictId, choice) {
    const result = this.repository.resolveSyncConflict(conflictId, choice);
    this.state = this.repository.syncConflictCount() ? "conflict" : "idle";
    this.notifyWorkspaceChanged();
    void this.syncNow().catch(() => {});
    return { result, status: this.status() };
  }
}

export const sharedFolderSyncManifestFile = MANIFEST_FILE;
export const sharedFolderSyncDeviceDirectory = DEVICE_DIRECTORY;
