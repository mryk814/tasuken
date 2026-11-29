import fs from "node:fs";
import path from "node:path";

/**
 * 本体の指定（#754 設計の確定 1・#838）。
 *
 * 正本は同期フォルダの直下の 1 ファイルだけにする。中身は本体の端末 ID と世代番号（epoch）。
 * 各端末は「自分が本体か」をどこにも保存せず、起動時と同期の回の始めに、このファイルの
 * primaryDeviceId と自分の端末 ID をその場で比べる。保存しないので、本体を引っ越した後に
 * オフラインだった旧本体が戻っても、最初の回で自分が本体でないと分かる（二重の採番が起きない）。
 * ホスト名・NAS かどうか・画面の有無は判定に混ぜない（実行形態と同期権限は別の軸。#839）。
 *
 * tasken-sync.json とは別のファイルにする。こちらが壊れても、本体が分からなくなるだけで、
 * 差分の同期そのものは止めない。
 */
export const PRIMARY_DESIGNATION_FILE = "tasken-primary.json";
const FORMAT = "tasken-primary-designation";
const FORMAT_VERSION = 1;

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * 同期フォルダの本体の指定を読む。
 * - absent: ファイルが無い（まだ誰も本体に指定されていない）。
 * - valid: primaryDeviceId と epoch。
 * - invalid: 形が壊れている、または別の Workspace の物。
 * - unreadable: 読めない（同期ソフトが掴んでいる・オンライン専用で中身が来ていない等）。
 * handoverSeq は、この世代の本体が引き継いだ確定の連番の最大（#843 の引っ越しが書く。世代 1 は 0）。
 * 新しい本体はこれより上から振り、前の世代の本体がこれより上に振った知らせは受けない。
 * @returns {Promise<{ state: "absent" | "invalid" | "unreadable" } | { state: "valid", primaryDeviceId: string, epoch: number, handoverSeq: number }>}
 */
export async function readPrimaryDesignation(directory, workspaceId) {
  let text;
  try {
    text = await fs.promises.readFile(path.join(directory, PRIMARY_DESIGNATION_FILE), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { state: "absent" };
    return { state: "unreadable" };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "invalid" };
  }
  if (
    !value ||
    typeof value !== "object" ||
    value.format !== FORMAT ||
    value.formatVersion !== FORMAT_VERSION ||
    value.workspaceId !== workspaceId ||
    typeof value.primaryDeviceId !== "string" ||
    !value.primaryDeviceId ||
    !isPositiveInteger(value.epoch) ||
    (value.handoverSeq !== undefined &&
      !(Number.isSafeInteger(value.handoverSeq) && value.handoverSeq >= 0))
  ) {
    return { state: "invalid" };
  }
  return {
    state: "valid",
    primaryDeviceId: value.primaryDeviceId,
    epoch: value.epoch,
    handoverSeq: value.handoverSeq ?? 0,
  };
}

/**
 * 本体の指定を書く。一時ファイルに書いてから名前を変えて差し替える（途中の形を他の端末に見せない）。
 * 世代は巻き戻さない：今あるファイルの epoch 以下では書かない。
 */
export async function writePrimaryDesignation(
  directory,
  { workspaceId, primaryDeviceId, epoch, handoverSeq = 0 },
) {
  if (typeof primaryDeviceId !== "string" || !primaryDeviceId) {
    throw new Error("本体にする端末を指定してください。");
  }
  if (!isPositiveInteger(epoch)) throw new Error("本体の指定の世代番号が不正です。");
  if (!Number.isSafeInteger(handoverSeq) || handoverSeq < 0) {
    throw new Error("本体の指定の引き継ぎの連番が不正です。");
  }
  const current = await readPrimaryDesignation(directory, workspaceId);
  if (current.state === "unreadable") {
    throw new Error("同期フォルダの本体の指定を読めないため、書き換えを止めました。");
  }
  if (current.state === "valid" && current.epoch >= epoch) {
    throw new Error(
      `本体の指定は世代 ${current.epoch} まで進んでいます。世代 ${epoch} では書き換えません。`,
    );
  }
  const filePath = path.join(directory, PRIMARY_DESIGNATION_FILE);
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const value = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    workspaceId,
    primaryDeviceId,
    epoch,
    handoverSeq,
  };
  try {
    await fs.promises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fs.promises.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
  return { state: "valid", primaryDeviceId, epoch, handoverSeq };
}

/**
 * この端末の同期権限を、その場で決める（保存しない）。
 * - standalone: 同期を使っていない。相手がいないので、この端末が自分の記録の本体。
 * - designated: 同期フォルダの指定がこの端末。
 * - other: 同期フォルダの指定が別の端末。
 * - undesignated: まだ誰も指定されていない。
 * - unknown: 指定が読めない・壊れている。本体と決められないので本体として振る舞わない。
 * - superseded: この回に読めた指定の世代が、前に見た世代より古い（古い写しに戻された）。
 *   古い世代は信じない（世代を巻き戻さない）。
 * @param {{ syncEnabled: boolean, designation: { state: string, primaryDeviceId?: string, epoch?: number } | null, deviceId: string, highestEpochSeen?: number }} input
 */
export function syncAuthority({ syncEnabled, designation, deviceId, highestEpochSeen = 0 }) {
  const none = { primaryDeviceId: "", epoch: 0, handoverSeq: 0 };
  if (!syncEnabled) return { primary: true, reason: "standalone", ...none };
  if (!designation || designation.state === "unreadable" || designation.state === "invalid") {
    return { primary: false, reason: "unknown", ...none };
  }
  if (designation.state === "absent") {
    return { primary: false, reason: "undesignated", ...none };
  }
  const { primaryDeviceId = "", epoch = 0, handoverSeq = 0 } = designation;
  if (epoch < highestEpochSeen) {
    // 古い世代の指定先は信じないので出さない（表などで古い本体を本体として見せない）。
    return { primary: false, reason: "superseded", primaryDeviceId: "", epoch, handoverSeq: 0 };
  }
  const primary = Boolean(deviceId) && primaryDeviceId === deviceId;
  return {
    primary,
    reason: primary ? "designated" : "other",
    primaryDeviceId,
    epoch,
    handoverSeq,
  };
}
