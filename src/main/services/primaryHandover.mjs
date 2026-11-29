import fs from "node:fs";
import path from "node:path";

/**
 * 本体の引っ越し（#754 設計の確定 5・#843）で、旧本体と新本体が同期フォルダを通して受け渡す
 * ファイルの読み書き。手順そのものは SharedFolderSyncService が持つ。
 *
 * - 依頼（新本体が書く）: 同期フォルダの直下の tasken-handover.json
 *   { fromEpoch, toDeviceId, requestedAt }。「世代 fromEpoch の本体から、toDeviceId へ移りたい」。
 * - 用意（旧本体が書く）: 自分の端末のフォルダの handover-ready.json
 *   { fromEpoch, toDeviceId, lastSeq, readyAt }。「未確定を確定し、書き出し、控えを取り、採番を
 *   止めた。最後の確定の連番は lastSeq」。
 * どちらも、世代が進んだ後は読み捨てる（fromEpoch が今の世代と違えば無効）。
 */
export const HANDOVER_REQUEST_FILE = "tasken-handover.json";
export const HANDOVER_READY_FILE = "handover-ready.json";
const REQUEST_FORMAT = "tasken-primary-handover-request";
const READY_FORMAT = "tasken-primary-handover-ready";

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await fs.promises.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath, value) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fs.promises.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export async function readHandoverRequest(directory, workspaceId) {
  const value = await readJsonOrNull(path.join(directory, HANDOVER_REQUEST_FILE));
  if (
    value?.format !== REQUEST_FORMAT ||
    value?.formatVersion !== 1 ||
    value?.workspaceId !== workspaceId ||
    !positiveInteger(value?.fromEpoch) ||
    typeof value?.toDeviceId !== "string" ||
    !value.toDeviceId
  )
    return null;
  return {
    fromEpoch: value.fromEpoch,
    toDeviceId: value.toDeviceId,
    requestedAt: value.requestedAt,
  };
}

export function writeHandoverRequest(directory, { workspaceId, fromEpoch, toDeviceId }) {
  return writeJsonAtomic(path.join(directory, HANDOVER_REQUEST_FILE), {
    format: REQUEST_FORMAT,
    formatVersion: 1,
    workspaceId,
    fromEpoch,
    toDeviceId,
    requestedAt: new Date().toISOString(),
  });
}

export function removeHandoverRequest(directory) {
  return fs.promises.rm(path.join(directory, HANDOVER_REQUEST_FILE), { force: true });
}

export async function readHandoverReady(deviceDirectory, workspaceId) {
  const value = await readJsonOrNull(path.join(deviceDirectory, HANDOVER_READY_FILE));
  if (
    value?.format !== READY_FORMAT ||
    value?.formatVersion !== 1 ||
    value?.workspaceId !== workspaceId ||
    !positiveInteger(value?.fromEpoch) ||
    typeof value?.toDeviceId !== "string" ||
    !Number.isSafeInteger(value?.lastSeq) ||
    value.lastSeq < 0
  )
    return null;
  return {
    fromEpoch: value.fromEpoch,
    toDeviceId: value.toDeviceId,
    lastSeq: value.lastSeq,
    readyAt: value.readyAt,
  };
}

export function writeHandoverReady(
  deviceDirectory,
  { workspaceId, fromEpoch, toDeviceId, lastSeq },
) {
  return writeJsonAtomic(path.join(deviceDirectory, HANDOVER_READY_FILE), {
    format: READY_FORMAT,
    formatVersion: 1,
    workspaceId,
    fromEpoch,
    toDeviceId,
    lastSeq,
    readyAt: new Date().toISOString(),
  });
}

export function removeHandoverReady(deviceDirectory) {
  return fs.promises.rm(path.join(deviceDirectory, HANDOVER_READY_FILE), { force: true });
}

/**
 * 引っ越しの前の控えに、同期フォルダの受け渡しのファイルを写す（差分そのものは引っ越しで
 * 変わらないので写さない）。本体の指定・manifest・依頼・各端末の status.json と用意と確定の知らせ。
 * 戻す時に、どの世代の誰が何を知っていたかを見られるようにする。上書きはしない（新しい場所に写す）。
 * 同期ソフトが掴んでいる・オンライン専用で読めないファイルは飛ばす（DB の控えは取れているので、
 * 写しの 1 つのために引っ越しを止めない）。飛ばした数を返す。
 * @returns {Promise<number>}
 */
export async function copySyncControlFiles(directory, target, files) {
  let skipped = 0;
  const copy = async (relative) => {
    const source = path.join(directory, relative);
    try {
      const data = await fs.promises.readFile(source);
      const destination = path.join(target, relative);
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      await fs.promises.writeFile(destination, data, { flag: "wx" });
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "EEXIST") skipped += 1;
    }
  };
  for (const relative of files.root) await copy(relative);
  const devicesRoot = path.join(directory, "devices");
  let devices = [];
  try {
    devices = await fs.promises.readdir(devicesRoot, { withFileTypes: true });
  } catch {
    return skipped + 1;
  }
  for (const device of devices) {
    if (!device.isDirectory()) continue;
    for (const relative of files.device) await copy(path.join("devices", device.name, relative));
    const confirmationRelative = path.join("devices", device.name, files.confirmationDirectory);
    let names = [];
    try {
      names = await fs.promises.readdir(path.join(directory, confirmationRelative));
    } catch {
      continue;
    }
    for (const name of names) await copy(path.join(confirmationRelative, name));
  }
  return skipped;
}
