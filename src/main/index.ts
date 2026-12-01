import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  net,
  dialog,
  session as electronSession,
  shell,
} from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { registerIpc } from "./ipc/registerIpc";
import { registerMobileGatewayIpc } from "./ipc/registerMobileGatewayIpc";
import {
  createMobileFeedWriter,
  createMobileRoutineWriter,
  createMobileWorkLogWriter,
} from "./composition/taskenCoreRuntime.ts";
import { retireKeyFiles } from "./services/retiredKeyFiles";
import { registerAttachmentProtocol, registerAttachmentScheme } from "./attachmentProtocol";
import { registerMediaProtocol, registerMediaScheme } from "./mediaProtocol";
import { registerWebArtifactProtocol, registerWebArtifactScheme } from "./webArtifactProtocol";
import { getAppIconPath, migrateLegacyUserDataIfNeeded } from "./platformPaths";
import {
  createQuickCaptureController,
  type QuickCaptureController,
} from "./quickCaptureController";
import { createReminderController, type ReminderController } from "./reminderController";
import {
  createSatelliteWindowRegistry,
  type SatelliteWindowRegistry,
} from "./satelliteWindowRegistry";
import { createMemoStickyController, type MemoStickyController } from "./memoStickyController";
import { createNoteWindowController, type NoteWindowController } from "./noteWindowController";
import { createTrayController, type TrayController } from "./trayController";
import {
  TaskenDesktopComposition,
  applyMcpPackageSmokeUserData,
  readMcpPackageSmokeLaunchOptions,
  runMcpPackageSmokeVerifyOnly,
} from "./composition/taskenDesktopComposition.ts";
import {
  WorkspaceDatabase,
  inspectWorkspaceBackup,
  prepareRestoredCopy,
} from "./repositories/workspaceRepository.mjs";
import { WorkspaceService } from "./services/workspaceService";
import { AiProposalAcceptanceService } from "./services/aiProposalAcceptanceService";
import { SharedFolderSyncService } from "./services/sharedFolderSync.mjs";
import { TaskenRootService } from "./services/taskenRoot.mjs";
import { TaskenViewService } from "./services/taskenView.mjs";
import {
  createDesktopGitWorklogService,
  type GitWorklogService,
} from "./services/gitWorklogService";
import { DocumentFileStore } from "./services/documentFileStore";
import { runRetiredExportsOnce } from "./services/retiredExports";
import { runWaitingConversionOnce, unconvertedWaitingsFrom } from "./services/waitingRetirement";
import { runPlanNodeConversionOnce } from "./services/planNodeRetirement";
import {
  runPathRelativizationOnce,
  type PathRelativizationRepository,
} from "./services/pathRelativization";
import {
  runAgentSessionFoldOnce,
  type AgentSessionFoldRepository,
} from "./services/agentSessionFold";
import { runRetiredOutputCleanupOnce } from "./services/retiredOutputCleanup.mjs";
import { AutomaticSnapshotBackupService } from "./services/automaticSnapshotBackup";
import { applyPendingRestore, cancelStagedRestore } from "./services/workspaceRestore";
import { WorkspaceRestoreController } from "./services/workspaceRestoreController";
import { applyEmbeddedAiRetirementMigration } from "./services/embeddedAiRetirementMigration";
import { acquireSmokeClipboardLock } from "./smokeClipboardLock.mjs";
import type { Entity } from "../shared/types/workspace";
import { MediaCaptureService } from "./services/mediaCaptureService";
import { FeedLinkPreviewService } from "./services/feedLinkPreviewService";
import { commandNotificationPayloads } from "./rendererMediaProjection";
import { configureMainLog, logMain } from "./log";
import {
  installMainPerformanceDiagnostics,
  setPerformanceDiagnosticsWriter,
} from "./services/performanceDiagnostics";
import type { CommandReceipt } from "../shared/applicationCommand";
import {
  IPC,
  type SatelliteWindowStatePayload,
  type WorkspaceChangePayload,
} from "../shared/ipc/contracts";
import { DIRECT_SHORTCUT_DEFINITIONS } from "../shared/globalShortcuts";
import { TASK_CONTRACT_SCHEMA_VERSION } from "../shared/contracts/task/public";

const isSmokeTest = process.argv.includes("--smoke-test");
const mcpPackageSmoke = readMcpPackageSmokeLaunchOptions(process.argv, process.env);
const smokeRunArgument = process.argv.find((argument) => argument.startsWith("--smoke-run-id="));
const smokeRunId =
  smokeRunArgument?.slice("--smoke-run-id=".length).replace(/[^a-zA-Z0-9_-]/g, "_") ||
  String(process.pid);
const smokeResultArgument = process.argv.find((argument) =>
  argument.startsWith("--smoke-result-path="),
);
const smokeResultPath = path.resolve(
  smokeResultArgument?.slice("--smoke-result-path=".length) ||
    path.join(os.tmpdir(), `tasken-smoke-${smokeRunId}-result.json`),
);
const isSmokeRestartCheck = process.argv.includes("--smoke-restart-check");
const isPackagedSmokeRequired = process.argv.includes("--smoke-require-packaged");
const smokeMediaArtifactArgument = process.argv.find((argument) =>
  argument.startsWith("--smoke-media-artifact-id="),
);
const smokeMediaArtifactId =
  smokeMediaArtifactArgument?.slice("--smoke-media-artifact-id=".length) || "";
const smokeImportedVideoArtifactArgument = process.argv.find((argument) =>
  argument.startsWith("--smoke-imported-video-artifact-id="),
);
const smokeImportedVideoArtifactId =
  smokeImportedVideoArtifactArgument?.slice("--smoke-imported-video-artifact-id=".length) || "";
const smokeVideoOwnerArgument = process.argv.find((argument) =>
  argument.startsWith("--smoke-video-owner-id="),
);
const smokeVideoOwnerId = smokeVideoOwnerArgument?.slice("--smoke-video-owner-id=".length) || "";
const APP_NAME = "Tasken";
const MAIN_WINDOW_DEFAULT_WIDTH = 1760;
const MAIN_WINDOW_DEFAULT_HEIGHT = 1024;
let desktopComposition: TaskenDesktopComposition | null = null;
let workspaceRepository: InstanceType<typeof WorkspaceDatabase>;
let trayController: TrayController | null = null;
let quickCaptureController: QuickCaptureController | null = null;
let reminderController: ReminderController | null = null;
let satelliteWindows: SatelliteWindowRegistry | null = null;
let memoStickyController: MemoStickyController | null = null;
let noteWindowController: NoteWindowController | null = null;
let sharedFolderSyncService: SharedFolderSyncService | null = null;
let taskenViewService: TaskenViewService | null = null;
let gitWorklogService: GitWorklogService | null = null;
let automaticSnapshotBackup: AutomaticSnapshotBackupService | null = null;
let agentLogSyncService: WorkspaceService | null = null;
// 起動直後の画面表示とworkspace:loadの邪魔をしないよう、自動バックアップは少し遅らせて裏で写す。
const AUTOMATIC_BACKUP_STARTUP_DELAY_MS = 30_000;
// 前の版の AI Pack・日別 Context の出力の片付け（#755 束2）。起動の直後の読み込みと競らせない。
const RETIRED_OUTPUT_CLEANUP_STARTUP_DELAY_MS = 20_000;
// 待ちを Task に写す（#755 束7）のを、同期が追いつくまで確かめ直す間隔と回数（合わせて 1 時間）。
const WAITING_CONVERSION_RETRY_MS = 5 * 60_000;
const WAITING_CONVERSION_RETRIES = 12;
// 前の版が残した録音・録画の確定（#755 束4）。chunk のつなぎと hash があるので、最初の表示の後に回す。
const LEFTOVER_RECORDINGS_STARTUP_DELAY_MS = 10_000;
let smokeMediaCaptureService: MediaCaptureService | null = null;
let smokeVideoSourcePath = "";
let lastSmokeStage = "startup";
const smokeTrace: string[] = [];
let pendingSmokeQuitResult: Record<string, unknown> | null = null;
let smokeQuitWatchdog: ReturnType<typeof setTimeout> | null = null;
/** 終了の smoke で、開いたまま app.quit する付箋の窓。 */
let smokeQuitStickyWindow: BrowserWindow | null = null;
const readyMainWindows = new WeakSet<BrowserWindow>();
let appQuitApproved = false;
/** 「控えから戻す」の準備が済み、終了して起動し直すところ。終了できなければ準備を取りやめる。 */
let restoreRelaunchPending = false;
let appFlushPending = false;
const pendingAppFlushes = new Map<
  string,
  {
    senderId: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (ok: boolean) => void;
  }
>();
registerAttachmentScheme();
registerMediaScheme();
registerWebArtifactScheme();

function requestRendererFlush(window: BrowserWindow, noteId?: string): Promise<boolean> {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return Promise.resolve(true);
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const pending = pendingAppFlushes.get(requestId);
      if (!pending) return;
      pendingAppFlushes.delete(requestId);
      resolve(false);
    }, 10_000);
    pendingAppFlushes.set(requestId, { senderId: window.webContents.id, timer, resolve });
    try {
      window.webContents.send(IPC.appFlushRequested, { requestId, noteId });
    } catch {
      pendingAppFlushes.delete(requestId);
      clearTimeout(timer);
      resolve(false);
    }
  });
}

ipcMain.handle(IPC.appFlushAck, (event, payload: unknown) => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const value = payload as Record<string, unknown>;
  if (typeof value.requestId !== "string" || typeof value.ok !== "boolean") return false;
  const pending = pendingAppFlushes.get(value.requestId);
  if (!pending || pending.senderId !== event.sender.id) return false;
  pendingAppFlushes.delete(value.requestId);
  clearTimeout(pending.timer);
  pending.resolve(value.ok);
  return true;
});

function openAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (!["https:", "http:", "mailto:"].includes(parsed.protocol)) return false;
    void shell.openExternal(parsed.toString());
    return true;
  } catch {
    return false;
  }
}

function showMainContextMenu(window: BrowserWindow, params: Electron.ContextMenuParams): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(quickCaptureController?.menuItems() || []),
  ];
  if (params.isEditable) {
    template.push(
      { type: "separator" },
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    );
  } else if (params.selectionText) {
    template.push({ type: "separator" }, { role: "copy" });
  }
  Menu.buildFromTemplate(template).popup({ window });
}

/**
 * 既定メニューの Ctrl+R（再読み込み）を外し、Markdown Editorの置換へ譲る（#286）。
 * 再読み込みは Ctrl+Shift+R、開発者ツールは F12 の開発者向け操作として残す。
 */
function applyApplicationMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "編集",
        submenu: [
          { role: "undo", label: "元に戻す" },
          { role: "redo", label: "やり直す" },
          { type: "separator" },
          { role: "cut", label: "切り取り" },
          { role: "copy", label: "コピー" },
          { role: "paste", label: "貼り付け" },
          { role: "selectAll", label: "すべて選択" },
        ],
      },
      {
        label: "表示",
        submenu: [
          { role: "forceReload", accelerator: "CmdOrCtrl+Shift+R", label: "再読み込み" },
          { role: "toggleDevTools", accelerator: "F12", label: "開発者ツール" },
          { type: "separator" },
          { role: "resetZoom", label: "拡大率をリセット" },
          { role: "zoomIn", label: "拡大" },
          { role: "zoomOut", label: "縮小" },
          { type: "separator" },
          { role: "togglefullscreen", label: "全画面表示" },
        ],
      },
    ]),
  );
}

/**
 * 本体ウィンドウ以外の補助ウィンドウか。
 * 補助ウィンドウを増やすたびに各所の除外条件へ書き足すと漏れるので、判定はここだけに置く。
 * 切り離しウィンドウ（#290 / #298）は registry へ問い合わせる。
 */
function isAuxiliaryWindow(win: BrowserWindow): boolean {
  if (win === quickCaptureController?.getWindow()) return true;
  return satelliteWindows?.has(win) === true;
}

/** 開いている付箋の一覧を本体へ配る。本体側で「付箋表示中」を区別するために使う（#298）。 */
function notifyMemoStickyWindowsChanged(): void {
  const openMemoIds = memoStickyController?.visibleMemoIds() || [];
  const stickyMemoIds = memoStickyController?.stickyMemoIds() || [];
  const alwaysOnTopMemoIds = memoStickyController?.alwaysOnTopMemoIds() || [];
  const openNoteIds = noteWindowController?.openNoteIds() || [];
  const state: SatelliteWindowStatePayload = {
    openMemoIds,
    stickyMemoIds,
    alwaysOnTopMemoIds,
  };
  for (const win of BrowserWindow.getAllWindows()) {
    if (isAuxiliaryWindow(win) || win.isDestroyed() || win.webContents.isLoading()) continue;
    win.webContents.send(IPC.noteWindowOpenChanged, openNoteIds);
    win.webContents.send(IPC.satelliteWindowState, state);
  }
}

function notifyMainWindowRefresh(change?: WorkspaceChangePayload): void {
  // 保存・受信のあとは View の作り直しも依頼する（#811）。30 秒静かになってから、
  // 2 分に 1 回までという間隔の制御はサービス側が持つ。書き手でなければ何もしない。
  taskenViewService?.requestGenerate();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isAuxiliaryWindow(win) && !win.isDestroyed()) {
      win.webContents.send(IPC.workspaceChanged, change);
    }
  }
  // 切り離したウィンドウも同じ正本を見ているので、同じ変更を配る（#290）。
  satelliteWindows?.broadcast(IPC.workspaceChanged, change);
}

function notifyCommandApplied(
  input: CommandReceipt | CommandReceipt[],
  senderId: number,
  options: { senderReceivesAll?: boolean } = {},
): void {
  const receipts = (Array.isArray(input) ? input : [input]).filter(
    (receipt) =>
      receipt.status !== "no_change" &&
      !(receipt as CommandReceipt & { replayed?: boolean }).replayed,
  );
  if (!receipts.length) return;
  // ローカルの編集の確定（Command の経路）も View の作り直しの契機にする（#851）。
  // 間隔の制御と書き手の判定はサービス側が持つ。
  taskenViewService?.requestGenerate();
  const entityChanges = receipts.flatMap((receipt) => receipt.changes);
  const eventChanges = receipts.flatMap(
    (receipt) =>
      receipt.eventChanges ||
      receipt.events
        .map((eventId) => workspaceRepository?.get("change_event", eventId, true))
        .filter((event): event is Entity => Boolean(event))
        .map((event) => ({ type: "change_event" as const, entity: event })),
  );
  const payloads = commandNotificationPayloads(
    entityChanges,
    eventChanges,
    options.senderReceivesAll === true,
  );
  const changes = payloads.other.entities;
  if (!changes.length) return;
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || isAuxiliaryWindow(win)) continue;
    const delta =
      win.webContents.id === senderId ? payloads.sender.entities : payloads.other.entities;
    if (delta.length) win.webContents.send(IPC.workspaceChanged, { entities: delta });
  }
  // Satellite windows do not issue the main command IPC, so they can always
  // receive the delta.
  satelliteWindows?.broadcast(IPC.workspaceChanged, payloads.satellite);
}

function findMainWindow(): BrowserWindow | null {
  return (
    BrowserWindow.getAllWindows().find((win) => !isAuxiliaryWindow(win) && !win.isDestroyed()) ||
    null
  );
}

function rendererWindowsForAppFlush(): BrowserWindow[] {
  const windows: BrowserWindow[] = [];
  const main = findMainWindow();
  if (main) windows.push(main);
  for (const noteId of noteWindowController?.openNoteIds() || []) {
    const noteWindow = satelliteWindows?.get({ kind: "note", entityId: noteId });
    if (noteWindow && !windows.includes(noteWindow)) windows.push(noteWindow);
  }
  for (const memoId of memoStickyController?.windowMemoIds() || []) {
    const memoWindow = satelliteWindows?.get({ kind: "memo", entityId: memoId });
    if (memoWindow && !windows.includes(memoWindow)) windows.push(memoWindow);
  }
  return windows;
}

function showMainWindow(): BrowserWindow {
  const win = findMainWindow() || createWindow();
  const reveal = () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  if (readyMainWindows.has(win)) {
    reveal();
  } else {
    win.once("ready-to-show", reveal);
  }
  return win;
}

/** 本体を前面に出し、Taskの詳細を開く（リマインダーの通知から）。 */
function openTaskDetail(taskId: string): void {
  if (!workspaceRepository?.get("task", taskId)) return;
  const mainWindow = showMainWindow();
  const send = () => {
    setTimeout(() => {
      if (!mainWindow.isDestroyed())
        mainWindow.webContents.send(IPC.workspaceOpenTaskDetail, taskId);
    }, 150);
  };
  if (mainWindow.webContents.isLoading()) mainWindow.webContents.once("did-finish-load", send);
  else send();
}

interface SmokeCreatedResult {
  title: string;
  rootReady: boolean;
  smokeTaskId: string;
  smokeTaskTitle: string;
  saved: boolean;
  markdownSaved: boolean;
  markdownPreviewRendered: boolean;
  markdownFrontmatterRendered: boolean;
  markdownMathRendered: boolean;
  markdownImageRendered: boolean;
  notesPanePreviewRendered: boolean;
  notesPaneMathRendered: boolean;
  notesLiveEditSaved: boolean;
  notesMarkdownPasteRendered: boolean;
  notesEditPreviewAligned: boolean;
  notesEditReopened: boolean;
  notesMermaidRenderedInEdit: boolean;
  notesCodeBlockFullWidth: boolean;
  notesFootnoteEditPreviewAligned: boolean;
  rawCopyNotified: boolean;
  themeMode: string;
  clipboardWritten: boolean;
  sketchClipboardWritten: boolean;
  sketchClipboardPasted: boolean;
  sketchCreatedAndOpened: boolean;
  /** AI共通metadata（#294）の保存・検証。 */
  aiMetadataPersisted: boolean;
  aiMetadataRejectedInvalid: boolean;
  stickyAutosaveSaved?: boolean;
  stickyImeSaved?: boolean;
  stickyResizePreserved?: boolean;
  stickyNativeCloseFlushed?: boolean;
  /** リマインダーの通知のクリックと同じ openTaskDetail で、本体のドロワーにTaskが開いた。 */
  reminderTaskDetailOpened?: boolean;
  audioArtifactId?: string;
  audioMetadataLoaded?: boolean;
  audioRangeVerified?: boolean;
  importedVideoArtifactId?: string;
  importedVideoMetadataLoaded?: boolean;
  importedVideoCanPlay?: boolean;
  importedVideoSeeked?: boolean;
  importedVideoVolumePreserved?: boolean;
  importedVideoRangeVerified?: boolean;
  appIsPackaged?: boolean;
}

interface SmokeReloadResult {
  persisted: boolean;
  markdownPersisted: boolean;
  markdownThemeLinked: boolean;
  markdownFrontmatterPersisted: boolean;
  markdownLiveEditPersisted: boolean;
  markdownPastePersisted: boolean;
  themeMode: string;
  aiTaskMetadataPersisted: boolean;
  settingsReloadRestored: boolean;
}

function recordSmoke(stage: string, details: Record<string, unknown> = {}): void {
  if (!isSmokeTest) return;
  lastSmokeStage = stage;
  smokeTrace.push(stage);
  if (smokeTrace.length > 40) smokeTrace.shift();
  fs.mkdirSync(path.dirname(smokeResultPath), { recursive: true });
  fs.writeFileSync(
    smokeResultPath,
    JSON.stringify({ stage, argv: process.argv, ...details }, null, 2),
  );
}

/**
 * 切り離し窓（付箋）を開いたまま app.quit し、will-quit までにその窓が閉じるかを見る。
 * 付箋の close は isAppQuitApproved で通す作りなので、これが崩れると窓が終了を止める。
 * 以前は Tasken Root の窓で同じことを見ていた（#755 で Root を外した）。
 */
async function completeInitialSmokeViaAppQuit(
  result: Record<string, unknown>,
  stickyMemoId: string,
): Promise<void> {
  if (!memoStickyController || !satelliteWindows)
    throw new Error("sticky memo controller is not ready before app quit");
  if (!memoStickyController.open(stickyMemoId))
    throw new Error("sticky memo window did not reopen before app quit");
  const stickyWindow = satelliteWindows.get({ kind: "memo", entityId: stickyMemoId });
  if (!stickyWindow) throw new Error("sticky memo window was not registered before app quit");
  // 読み込み中の窓は終了前の flush に応えられず、終了が止まるので、本文が出るまで待つ。
  if (stickyWindow.webContents.isLoading()) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("sticky memo quit load timeout")), 30_000);
      stickyWindow.webContents.once("did-finish-load", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  const stickyReady = (await stickyWindow.webContents.executeJavaScript(`
    (async () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let attempt = 0; attempt < 300; attempt += 1) {
        if (document.querySelector("#text")?.value === "first\\n日本語 close-flush") return true;
        await delay(100);
      }
      return false;
    })()
  `)) as boolean;
  if (!stickyReady || stickyWindow.isDestroyed() || !stickyWindow.isVisible()) {
    throw new Error("sticky memo window did not open before app quit");
  }
  smokeQuitStickyWindow = stickyWindow;
  pendingSmokeQuitResult = { ...result, stickyQuitOpened: true };
  recordSmoke("quit-started", pendingSmokeQuitResult);
  smokeQuitWatchdog = setTimeout(() => {
    if (!pendingSmokeQuitResult) return;
    recordSmoke("quit-timeout", {
      ...pendingSmokeQuitResult,
      previousStage: lastSmokeStage,
      trace: [...smokeTrace],
    });
    app.exit(1);
  }, 30_000);
  app.quit();
}

function tinyPcmWav(): Buffer {
  const sampleCount = 800;
  const dataBytes = sampleCount * 2;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(36 + dataBytes, 4);
  bytes.write("WAVE", 8);
  bytes.write("fmt ", 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(dataBytes, 40);
  return bytes;
}

function tinyVp8Webm(): Buffer {
  // 16x16 / 0.52sの無音VP8。smoke専用fixtureで、production IPCへraw bytes/pathは公開しない。
  return Buffer.from(
    "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAJmEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggJQ7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNTkuMjcuMTAwV0GNTGF2ZjU5LjI3LjEwMESJiECCwAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYiPMq35J8Igz5yBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgibCBELqBEJqBAhJUw2f9c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY1OS4yNy4xMDBzc9djwItjxYiPMq35J8Igz2fIoUWjh0VOQ09ERVJEh5RMYXZjNTkuMzcuMTAwIGxpYnZweGfIokWjiERVUkFUSU9ORIeUMDA6MDA6MDAuNjAwMDAwMDAwAAAfQ7Z1QKrngQCjo4EAAIAQAgCdASoQABAAAEcIhYWImYSIAgIADA1gAP7/q1CAo5iBAGQAsQEABRCsABgAMD/0DAAAAP72uQCjmIEAyACxAQAFEKwAGAAwP/QMAAAA/va5AKOYgQEsALEBAAUQrAAYADA/9AwAAAD+9rkAo5iBAZAAsQEABRCsABgAMD/0DAAAAP72uQCjmIEB9ACxAQAFEKwAGAAwP/QMAAAA/va5ABxTu2uRu4+zgQC3iveBAfGCAaDwgQM=",
    "base64",
  );
}

async function verifySmokeMediaRange(artifactId: string): Promise<boolean> {
  const response = await net.fetch(`tasken-media://artifact/${encodeURIComponent(artifactId)}`, {
    headers: { Range: "bytes=0-43" },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  return (
    response.status === 206 &&
    response.headers.get("content-range")?.startsWith("bytes 0-43/") === true &&
    bytes.length === 44 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WAVE"
  );
}

async function verifySmokeVideoRange(artifactId: string): Promise<boolean> {
  const response = await net.fetch(`tasken-media://artifact/${encodeURIComponent(artifactId)}`, {
    headers: { Range: "bytes=0-31" },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  // WebMはEBML header、MP4はftyp box。画面録画はMP4既定になった（#388）。
  const isWebm = bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  const isMp4 = bytes.subarray(4, 8).toString("ascii") === "ftyp";
  return (
    response.status === 206 &&
    response.headers.get("content-range")?.startsWith("bytes 0-31/") === true &&
    bytes.length === 32 &&
    (isWebm || isMp4)
  );
}

app.disableHardwareAcceleration();
if (process.platform === "win32") app.setAppUserModelId("jp.personal.tasken");
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("disable-gpu-compositing");
app.commandLine.appendSwitch("disable-gpu-sandbox");
app.commandLine.appendSwitch("in-process-gpu");
// Chromium EditContext は Windows 日本語 IME の候補位置がずれる事例がある（CodeMirror 等でも無効化が定石）。
// 従来の contenteditable キャレット基準に戻す。
app.commandLine.appendSwitch("disable-blink-features", "EditContext");
app.commandLine.appendSwitch("disable-features", "EditContext");

if (
  !applyMcpPackageSmokeUserData(mcpPackageSmoke, app.isPackaged, (userDataPath) =>
    app.setPath("userData", userDataPath),
  ) &&
  isSmokeTest
) {
  const smokeUserDataPath = path.join(app.getPath("temp"), `tasken-smoke-${smokeRunId}-userData`);
  app.setPath("userData", smokeUserDataPath);
  recordSmoke("main-started");
  setTimeout(() => {
    const previousStage = lastSmokeStage;
    recordSmoke("timeout", { previousStage, trace: [...smokeTrace] });
    app.exit(1);
  }, 180000);
}

async function runSmokeTest(window: BrowserWindow): Promise<void> {
  recordSmoke("renderer-loaded");
  const testTitle = `デスクトップ動作確認 ${Date.now()}`;
  const markdownTitle = `Markdown動作確認 ${Date.now()}`;
  const footnoteTitle = `脚注動作確認 ${Date.now()}`;
  const smokeTaskTitle = `Task動作確認 ${Date.now()}`;
  const smokeTaskId = randomUUID();
  const smokeThemeId = `smoke-theme-${Date.now()}`;
  const markdownBody = `---
theme: smoke
type: report
---
# Markdown Preview
- 箇条書き
本文中の式 $a^2 + b^2 = c^2$ を確認します。

$$
E = mc^2
$$

![Smoke Image](__SMOKE_IMAGE_URL__)

\`\`\`
code block
\`\`\`

\`\`\`mermaid
flowchart LR
  Edit --> Preview
\`\`\``;
  const footnoteBody = `# Footnote Preview

本文の根拠[^smoke]。

[^smoke]: Smoke脚注本文。

## 続き

編集前の本文。`;
  recordSmoke("core-start");
  const created = (await window.webContents.executeJavaScript(`
    (async () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__taskenSmokeDiagnostics = { rendererErrors: [] };
      window.addEventListener("error", (event) => {
        window.__taskenSmokeDiagnostics.rendererErrors.push({
          kind: "error",
          message: event.message,
          filename: event.filename,
          line: event.lineno,
          column: event.colno,
        });
      });
      window.addEventListener("unhandledrejection", (event) => {
        window.__taskenSmokeDiagnostics.rendererErrors.push({
          kind: "unhandledrejection",
          message: String(event.reason?.stack || event.reason || "unknown rejection"),
        });
      });
      const setInputValue = (element, value) => {
        const setter = Object.getOwnPropertyDescriptor(element.constructor.prototype, "value")?.set
          || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
          || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(element, value);
        else element.value = value;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      };
      const waitFor = async (finder, label, attempts = 50) => {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const target = finder();
          if (target) return target;
          await delay(100);
        }
        throw new Error(label + " が見つかりません。画面: " + document.body.innerText.slice(0, 1000));
      };
      const waitForButton = async (label) => waitFor(() => {
        return [...document.querySelectorAll("button")].find((button) => {
          const firstLabel = button.querySelector("span")?.textContent?.trim();
          return firstLabel === label || button.textContent.trim() === label;
        });
      }, label + " ボタン");
      // Notesの作成は一つのprimary actionへ集約した（#313）。filterの種別buttonと取り違えない。
      const clickCreateNote = async () => {
        const button = await waitFor(
          () => document.querySelector(".notes-page .note-create-primary"),
          "Note作成ボタン",
        );
        button.click();
      };
      const clickPaneButton = (pane, label) => {
        const button = [...pane.querySelectorAll("button")].find((candidate) => candidate.textContent.trim() === label);
        if (!button) throw new Error(label + " ボタンがNotesパネル内に見つかりません。");
        button.click();
        return button;
      };
      const selectNoteRow = async (title) => {
        const row = await waitFor(
          () => [...document.querySelectorAll(".note-row-main")].find((button) => button.textContent.includes(title)),
          "Note行 " + title,
        );
        row.click();
        await delay(120);
        return row;
      };
      const setNoteBodyRaw = async (body) => {
        const notesPane = document.querySelector(".note-preview-panel");
        if (!notesPane) throw new Error("Notes中央パネルが見つかりません");
        clickPaneButton(notesPane, "Raw");
        await delay(80);
        const rawArea = notesPane.querySelector("textarea.note-main-editor-raw");
        if (!rawArea) throw new Error("Raw編集エリアが見つかりません");
        setInputValue(rawArea, body);
        await delay(40);
        return notesPane;
      };
      const mermaidDiagnostics = () => ({
        activeElement: document.activeElement?.outerHTML?.slice(0, 300) || "",
        visibilityState: document.visibilityState,
        hidden: document.hidden,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        notePane: Boolean(document.querySelector(".note-preview-panel")),
        mermaidBlocks: [...document.querySelectorAll(".note-mermaid-code-block")].map((block) => ({
          className: block.className,
          text: block.textContent?.slice(0, 300) || "",
          svgCount: block.querySelectorAll(".md-mermaid-svg svg").length,
          errorText: block.querySelector(".md-mermaid-error")?.textContent || "",
          rect: (() => {
            const rect = block.getBoundingClientRect();
            return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height };
          })(),
          html: block.innerHTML.slice(0, 1200),
        })),
        markdownBlocks: [...document.querySelectorAll("[data-mermaid='true']")].map((block) => ({
          className: block.className,
          text: block.textContent?.slice(0, 300) || "",
          svgCount: block.querySelectorAll(".md-mermaid-svg svg").length,
          errorText: block.querySelector(".md-mermaid-error")?.textContent || "",
        })),
        rendererErrors: window.__taskenSmokeDiagnostics.rendererErrors,
      });

      // Note 作成: ドロワーはタイトル等のメタのみ。本文は中央エリアが正本。
      (await waitForButton("ノート")).click();
      await waitFor(() => document.querySelector(".notes-page"), "Notes page");
      await clickCreateNote();
      await delay(100);

      const form = await waitFor(() => document.querySelector(".drawer-form"), "メモ入力フォーム");
      const title = form.querySelector('input[name="title"]');
      if (!title) throw new Error("メモ入力フォームにタイトル欄がありません");
      setInputValue(title, ${JSON.stringify(testTitle)});
      form.requestSubmit();
      await delay(200);

      await selectNoteRow(${JSON.stringify(testTitle)});
      await setNoteBodyRaw("Electron内で入力と保存を確認しました。");
      clickPaneButton(document.querySelector(".note-preview-panel"), "保存");
      await delay(200);

      await window.api.entities.save("theme", { id: ${JSON.stringify(smokeThemeId)}, name: "Smoke Theme", code: "SMOKE", status: "active" });
      const smokeImage = await window.api.attachments.saveMarkdownImage({
        fileName: "smoke.png",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
      });
      const markdownContent = ${JSON.stringify(markdownBody)}.replace("__SMOKE_IMAGE_URL__", smokeImage.url);

      // Markdown 確認用 Note を作成（本文は中央 Raw で投入）
      await clickCreateNote();
      await delay(100);
      const markdownForm = await waitFor(() => document.querySelector(".drawer-form"), "Markdown入力フォーム");
      const markdownTitleInput = markdownForm.querySelector('input[name="title"]');
      const markdownTheme = markdownForm.querySelector('input[name="theme_id"]');
      if (!markdownTitleInput || !markdownTheme) throw new Error("Markdown入力フォームの項目が見つかりません");
      setInputValue(markdownTitleInput, ${JSON.stringify(markdownTitle)});
      // Theme保存のworkspace change通知を待って、実際の共通ThemeSelectを操作する。
      // hidden inputへの直接fallbackはproduct pathを検証しないため持たない。
      const smokeThemeChip = await waitFor(
        () => [...markdownForm.querySelectorAll(".theme-chip")]
          .find((candidate) => candidate.textContent?.trim() === "Smoke Theme"),
        "Smoke Theme chip",
      );
      smokeThemeChip.click();
      markdownForm.requestSubmit();
      await delay(220);

      await selectNoteRow(${JSON.stringify(markdownTitle)});
      let notesPane = await setNoteBodyRaw(markdownContent);
      clickPaneButton(notesPane, "保存");
      await delay(200);

      // Preview で Markdown 描画を確認
      clickPaneButton(notesPane, "Preview");
      await delay(120);
      const preview = notesPane.querySelector(".note-main-preview.markdown-preview") || notesPane.querySelector(".markdown-preview");
      const markdownPreviewRendered = Boolean(
        preview?.querySelector("h1")?.textContent?.includes("Markdown Preview")
        && preview?.querySelector("li")?.textContent?.includes("箇条書き")
        && [...(preview?.querySelectorAll("code") || [])].some((code) => code.textContent?.includes("code block"))
      );
      const markdownFrontmatterRendered = Boolean(preview?.querySelector(".md-frontmatter")?.textContent?.includes("type: report"));
      const markdownMathRendered = Boolean(
        preview?.querySelector(".md-math-inline")?.textContent?.includes("a^2")
        && preview?.querySelector(".md-math-block")?.textContent?.includes("E = mc^2")
      );
      const smokePreviewImage = preview?.querySelector('.md-image img[alt="Smoke Image"]');
      if (smokePreviewImage && !smokePreviewImage.complete) {
        // 確かめたいのは「読み込めたか」であって速さではないので、固定の秒数で諦めず
        // load / error の完了を待つ。error の時は理由を持って落ちる。全体の上限は
        // runner（scripts/run-electron-smoke.mjs）に一つだけある（#748）。
        await new Promise((resolve, reject) => {
          smokePreviewImage.addEventListener("load", resolve, { once: true });
          smokePreviewImage.addEventListener("error", () => reject(new Error("Smoke Image の読み込みが error で終わった")), { once: true });
        });
      }
      const markdownImageRendered = Boolean(
        smokePreviewImage?.getAttribute("src")?.startsWith("tasken-attachment://")
        && smokePreviewImage?.naturalWidth > 0
      );

      // Edit（Live Preview）面での追記・貼り付け
      clickPaneButton(notesPane, "Edit");
      const liveEditable = await waitFor(
        () => document.querySelector(".note-preview-panel .note-mdx-content[contenteditable='true']"),
        "Live Preview編集面",
        40,
      );
      notesPane = liveEditable.closest(".note-preview-panel");
      if (!notesPane) throw new Error("Live Preview編集面の親パネルが見つかりません。");
      const notesPanePreviewRendered = Boolean(
        notesPane?.querySelector("h2")?.textContent?.includes(${JSON.stringify(markdownTitle)})
        && (notesPane?.querySelector(".note-live-editor h1")?.textContent?.includes("Markdown Preview")
          || liveEditable?.querySelector("h1")?.textContent?.includes("Markdown Preview"))
        && notesPane?.querySelector(".document-publish-panel")
      );
      const notesPaneMathRendered = Boolean(
        notesPane?.querySelector(".note-editor-math-inline")
        && notesPane?.querySelector(".note-editor-math-block")
      );
      const mermaidPreviewTarget = notesPane?.querySelector(".note-mermaid-preview .md-mermaid-block")
        || notesPane?.querySelector(".note-mermaid-preview-frame");
      const scrollableAncestor = (() => {
        let current = mermaidPreviewTarget?.parentElement || null;
        while (current && current !== document.body) {
          const style = getComputedStyle(current);
          if (/(auto|scroll|overlay)/.test(style.overflowY) && current.scrollHeight > current.clientHeight) return current;
          current = current.parentElement;
        }
        return document.scrollingElement;
      })();
      if (mermaidPreviewTarget && scrollableAncestor && scrollableAncestor !== document.scrollingElement) {
        const targetRect = mermaidPreviewTarget.getBoundingClientRect();
        const ancestorRect = scrollableAncestor.getBoundingClientRect();
        scrollableAncestor.scrollTop += targetRect.top - ancestorRect.top - (scrollableAncestor.clientHeight - targetRect.height) / 2;
      }
      mermaidPreviewTarget?.scrollIntoView({ block: "center", inline: "nearest" });
      if (mermaidPreviewTarget instanceof HTMLElement) {
        mermaidPreviewTarget.tabIndex = -1;
        mermaidPreviewTarget.focus({ preventScroll: true });
      }
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      let mermaidPreviewInEdit;
      try {
        mermaidPreviewInEdit = await waitFor(
          () => notesPane?.querySelector(".note-mermaid-code-block.is-preview .md-mermaid-svg svg"),
          "Edit面のMermaid Preview",
          80,
        );
      } catch (error) {
        const diagnostics = mermaidDiagnostics();
        console.error("Mermaid smoke diagnostics: " + JSON.stringify(diagnostics));
        throw new Error(String(error) + " diagnostics=" + JSON.stringify(diagnostics));
      }
      const notesMermaidRenderedInEdit = Boolean(mermaidPreviewInEdit);
      mermaidPreviewInEdit.closest(".note-mermaid-preview-frame")?.click();
      const mermaidCodeEditor = await waitFor(
        () => notesPane?.querySelector(".note-mermaid-code-block.is-editing .cm-editor"),
        "Mermaidコード編集面",
        80,
      );
      const notesCodeBlockFullWidth = mermaidCodeEditor.getBoundingClientRect().width >= liveEditable.getBoundingClientRect().width * 0.8;

      liveEditable.focus();
      let liveTextNode = null;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const walker = document.createTreeWalker(liveEditable, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
          if (node.nodeValue?.includes("本文中")) {
            liveTextNode = node;
            break;
          }
          node = walker.nextNode();
        }
        if (liveTextNode) break;
        await delay(100);
      }
      if (!liveTextNode) throw new Error("Live Preview編集対象の本文が見つかりません。表示: " + liveEditable.textContent?.slice(0, 500));
      const selection = window.getSelection();
      const range = document.createRange();
      range.setStart(liveTextNode, liveTextNode.nodeValue?.length || 0);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand("insertText", false, " Live edit smoke");
      await delay(80);
      const pasteData = new DataTransfer();
      pasteData.setData("text/plain", "\\n\\n## Pasted Markdown Heading\\n\\n**Pasted Bold Text**\\n");
      const pasteEvent = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", { value: pasteData });
      liveEditable.dispatchEvent(pasteEvent);
      const pastedMarkdown = await waitFor(() => {
        const editor = notesPane?.querySelector(".note-live-editor");
        return editor && [...editor.querySelectorAll("h2")].some((heading) => heading.textContent?.includes("Pasted Markdown Heading")) && [...editor.querySelectorAll("strong")].some((bold) => bold.textContent?.includes("Pasted Bold Text")) ? editor : null;
      }, "貼り付けMarkdown描画", 40);
      const notesLiveEditRendered = Boolean(notesPane?.querySelector(".note-live-editor")?.textContent?.includes("Live edit smoke"));
      const notesMarkdownPasteRendered = Boolean(pastedMarkdown);
      const editStructure = {
        h1: liveEditable.querySelector("h1")?.textContent?.trim() || "",
        h2: liveEditable.querySelector("h2")?.textContent?.trim() || "",
        strong: liveEditable.querySelector("strong")?.textContent?.trim() || "",
        list: liveEditable.querySelector("li")?.textContent?.trim() || "",
      };
      const saveDraftButton = [...(notesPane?.querySelectorAll(".note-preview-actions button") || [])].find((button) => button.textContent.trim() === "保存");
      saveDraftButton?.click();
      const savedNotesPane = await waitFor(
        () => {
          const currentNotesPane = document.querySelector(".note-preview-panel");
          return currentNotesPane?.querySelector(".note-draft-state")?.textContent?.includes("保存しました")
            ? currentNotesPane
            : null;
        },
        "Live Preview保存状態",
        40,
      );
      notesPane = savedNotesPane;
      const notesLiveEditSaved = notesLiveEditRendered && Boolean(savedNotesPane);
      clickPaneButton(notesPane, "Preview");
      await delay(180);
      const editedPreview = notesPane.querySelector(".note-main-preview.markdown-preview");
      const previewStructure = {
        h1: editedPreview?.querySelector("h1")?.textContent?.trim() || "",
        h2: editedPreview?.querySelector("h2")?.textContent?.trim() || "",
        strong: editedPreview?.querySelector("strong")?.textContent?.trim() || "",
        list: editedPreview?.querySelector("li")?.textContent?.trim() || "",
      };
      const notesEditPreviewAligned = Object.keys(editStructure).every((key) => editStructure[key] === previewStructure[key])
        && Boolean(editedPreview?.textContent?.includes("Live edit smoke"));
      clickPaneButton(notesPane, "Edit");
      await delay(180);
      const notesEditReopened = Boolean(notesPane.querySelector(".note-mdx-content[contenteditable='true']")?.textContent?.includes("Live edit smoke"));

      // 脚注MarkdownをEditで更新し、Previewへ切り替えて脚注表示と保存値を確認する。
      await clickCreateNote();
      await delay(100);
      const footnoteForm = await waitFor(() => document.querySelector(".drawer-form"), "脚注Note入力フォーム");
      const footnoteTitleInput = footnoteForm.querySelector('input[name="title"]');
      if (!footnoteTitleInput) throw new Error("脚注Note入力フォームにタイトル欄がありません");
      setInputValue(footnoteTitleInput, ${JSON.stringify(footnoteTitle)});
      footnoteForm.requestSubmit();
      await delay(220);
      await selectNoteRow(${JSON.stringify(footnoteTitle)});
      notesPane = await setNoteBodyRaw(${JSON.stringify(footnoteBody)});
      clickPaneButton(notesPane, "保存");
      await delay(180);
      clickPaneButton(notesPane, "Edit");
      await delay(160);
      const footnoteEditor = await waitFor(
        () => notesPane?.querySelector("textarea.note-editor-footnotes"),
        "脚注Markdown編集面",
      );
      setInputValue(footnoteEditor, ${JSON.stringify(footnoteBody)} + "\\n\\nEdit脚注入力確認。");
      await delay(100);
      clickPaneButton(notesPane, "保存");
      await delay(180);
      clickPaneButton(notesPane, "Preview");
      await delay(160);
      const footnotePreview = notesPane.querySelector(".note-main-preview");
      const notesFootnoteEditPreviewAligned = Boolean(
        footnotePreview?.querySelector(".md-footnote-ref")
        && footnotePreview?.querySelector(".md-footnotes")?.textContent?.includes("Smoke脚注本文")
        && footnotePreview?.textContent?.includes("Edit脚注入力確認")
      );
      await window.api.preferences.set("themeMode", "dark");
      const now = new Date();
      const today = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      ].join("-");
      // AI共通metadata（#294）: 保存 → 再読込まで正本データで確認する。
      await window.api.entities.save("theme", {
        id: ${JSON.stringify(smokeThemeId)},
        name: "Smoke Theme",
        code: "SMOKE",
        status: "active"
      });
      const smokeTaskReceipt = await window.api.task.create({
        schemaVersion: ${TASK_CONTRACT_SCHEMA_VERSION}, command_id: crypto.randomUUID(), name: "CreateTask",
        payload: { task: {
          id: ${JSON.stringify(smokeTaskId)},
          title: ${JSON.stringify(smokeTaskTitle)},
          project_id: ${JSON.stringify(smokeThemeId)},
          state: "todo",
          priority: "high",
          checklist_items: [{ id: "mini-1", title: "smoke", done: false, sort_order: 0 }],
          ai_summary: "Taskの動作確認",
          ai_summary_authority: "user_confirmed",
          ai_freshness: "current",
          ai_authority: "user_confirmed",
          ai_source_refs: [{ kind: "canonical_document", locator: "smoke.md", storage_root_id: "smoke-root" }]
        } },
        actor: { kind: "user", id: "electron-smoke" },
        source: "desktop",
        issued_at: new Date().toISOString(),
      });
      if (!smokeTaskReceipt.ok || !smokeTaskReceipt.value.task)
        throw new Error(smokeTaskReceipt.ok ? "Task capability returned no task" : smokeTaskReceipt.error.message);
      const smokeTaskVersion = smokeTaskReceipt.value.task.version;
      let aiMetadataRejectedInvalid = false;
      try {
        await window.api.commands.execute({
          commandId: crypto.randomUUID(),
          name: "UpdateTask",
          payload: { task: {
            id: ${JSON.stringify(smokeTaskId)},
            title: ${JSON.stringify(smokeTaskTitle)},
            state: "todo",
            ai_authority: "guessed"
          } },
          actor: { kind: "user", id: "electron-smoke" },
          source: "main_ui",
          expectedVersions: [{ type: "task", id: ${JSON.stringify(smokeTaskId)}, version: smokeTaskVersion }],
          issuedAt: new Date().toISOString(),
        });
      } catch {
        aiMetadataRejectedInvalid = true;
      }
      const reloadedWorkspace = await window.api.workspace.load();
      const reloadedSmokeTask = (reloadedWorkspace.tasks || []).find((task) => task.id === ${JSON.stringify(smokeTaskId)});
      const aiMetadataPersisted = reloadedSmokeTask?.ai_summary === "Taskの動作確認"
        && reloadedSmokeTask?.ai_freshness === "current"
        && reloadedSmokeTask?.ai_source_refs?.[0]?.storage_root_id === "smoke-root";
      await window.api.entities.save("schedule", {
        id: crypto.randomUUID(),
        owner_type: "task",
        owner_id: ${JSON.stringify(smokeTaskId)},
        start_date: today,
        end_date: today,
        date_kind: "point",
        confidence: "fixed",
        granularity: "day"
      }, { source: "smoke" });

      const themeMode = await window.api.preferences.get("themeMode");
      const savedBeforeSettingsRoute = [...document.querySelectorAll("button")].some((button) => button.textContent.includes(${JSON.stringify(testTitle)}));
      const markdownSavedBeforeSettingsRoute = [...document.querySelectorAll("button")].some((button) => button.textContent.includes(${JSON.stringify(markdownTitle)}));

      // Sketchの作成は保存だけでなく、実在する編集routeへ到達して初めて成立する。
      location.hash = "sketch";
      const sketchLibrary = await waitFor(() => document.querySelector(".sketch-library-page"), "Sketch一覧");
      const createSketchButton = [...sketchLibrary.querySelectorAll("button")]
        .find((button) => button.textContent.trim().includes("新しい手書き"));
      if (!createSketchButton) throw new Error("新しい手書きボタンがありません");
      createSketchButton.click();
      const sketchEditor = await waitFor(() => document.querySelector(".sketch-page"), "作成したSketchの編集面");
      const sketchCreatedAndOpened = location.hash === "#sketch-editor"
        && Boolean(sketchEditor.querySelector(".sketch-canvas-area"));
      location.hash = "notes";
      await waitFor(() => document.querySelector(".note-preview-panel"), "Notesプレビューへの復帰");

      return {
        title: document.title,
        rootReady: Boolean(document.querySelector("#root > *")),
        smokeTaskId: ${JSON.stringify(smokeTaskId)},
        smokeTaskTitle: ${JSON.stringify(smokeTaskTitle)},
        saved: savedBeforeSettingsRoute,
        markdownSaved: markdownSavedBeforeSettingsRoute,
        markdownPreviewRendered,
        markdownFrontmatterRendered,
        markdownMathRendered,
        markdownImageRendered,
        notesPanePreviewRendered,
        notesPaneMathRendered,
        notesLiveEditSaved,
        notesMarkdownPasteRendered,
        notesEditPreviewAligned,
        notesEditReopened,
        notesMermaidRenderedInEdit,
        notesCodeBlockFullWidth,
        notesFootnoteEditPreviewAligned,
        rawCopyNotified: false,
        themeMode,
        clipboardWritten: false,
        sketchClipboardWritten: false,
        sketchCreatedAndOpened,
        aiMetadataPersisted,
        aiMetadataRejectedInvalid,
      };
    })()
  `)) as SmokeCreatedResult;

  // #376: actual detached renderer -> preload -> IPC -> transaction -> native close handshake.
  if (!workspaceRepository || !memoStickyController || !satelliteWindows) {
    throw new Error("sticky memo smoke boundary is unavailable");
  }
  const stickySmokeId = randomUUID();
  workspaceRepository.save(
    "capture_entry",
    {
      id: stickySmokeId,
      title: "Sticky smoke",
      text: "initial",
      kind: "micro_memo",
      content_type: "text",
      captured_at: new Date().toISOString(),
      state: "untriaged",
    },
    { source: "smoke" },
  );
  if (!memoStickyController.open(stickySmokeId))
    throw new Error("sticky memo smoke window did not open");
  const stickyWindow = satelliteWindows.get({ kind: "memo", entityId: stickySmokeId });
  if (!stickyWindow) throw new Error("sticky memo smoke window was not registered");
  if (stickyWindow.webContents.isLoading()) {
    await new Promise<void>((resolve, reject) => {
      // 確かめたいのは「読み込めたか」であって速さではないので、固定の秒数で諦めず
      // did-finish-load / did-fail-load の完了を待つ。失敗の時は理由（コードと説明）を
      // 持って落ちる。全体の上限は runner（scripts/run-electron-smoke.mjs）に一つだけ
      // ある（#748。固定の秒数で落ちた記録は FAILURES.md の 2026-11-14 の項）。
      stickyWindow.webContents.once("did-finish-load", () => resolve());
      stickyWindow.webContents.once(
        "did-fail-load",
        (_event, errorCode, errorDescription, validatedURL) => {
          reject(
            new Error(
              `sticky memo smoke load failed: ${errorCode} ${errorDescription} (${validatedURL})`,
            ),
          );
        },
      );
    });
  }
  const stickyEdit = (await stickyWindow.webContents.executeJavaScript(`
    (async () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const textarea = document.querySelector("#text");
      if (!(textarea instanceof HTMLTextAreaElement)) throw new Error("sticky textarea is unavailable");
      for (let attempt = 0; attempt < 50 && textarea.value !== "initial"; attempt += 1) await delay(50);
      textarea.focus();
      textarea.value = "first";
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "first" }));
      textarea.value += "\\n";
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertLineBreak", data: null }));
      window.dispatchEvent(new Event("blur"));
      let afterEnter = null;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        afterEnter = await window.memoStickyApi.load();
        if (afterEnter?.text === "first\\n") break;
        await delay(50);
      }
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      textarea.value += "日本語";
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data: "日本語", isComposing: true }));
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }));
      let afterIme = null;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        afterIme = await window.memoStickyApi.load();
        if (afterIme?.text === "first\\n日本語") break;
        await delay(50);
      }
      return { enter: afterEnter?.text === "first\\n", ime: afterIme?.text === "first\\n日本語" };
    })()
  `)) as { enter: boolean; ime: boolean };
  stickyWindow.setBounds({ ...stickyWindow.getBounds(), width: 340, height: 280 }, false);
  const stickyResizePreserved = (await stickyWindow.webContents.executeJavaScript(`
    document.querySelector("#text")?.value === "first\\n日本語"
  `)) as boolean;
  await stickyWindow.webContents.executeJavaScript(`
    (() => {
      const textarea = document.querySelector("#text");
      textarea.value += " close-flush";
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: " close-flush" }));
    })()
  `);
  stickyWindow.close();
  for (let attempt = 0; attempt < 100 && !stickyWindow.isDestroyed(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const stickyPersisted = workspaceRepository.get(
    "capture_entry",
    stickySmokeId,
    true,
  ) as Entity | null;
  created.stickyAutosaveSaved = stickyEdit.enter;
  created.stickyImeSaved = stickyEdit.ime;
  created.stickyResizePreserved = stickyResizePreserved;
  created.stickyNativeCloseFlushed =
    stickyWindow.isDestroyed() && stickyPersisted?.text === "first\n日本語 close-flush";

  if (!smokeMediaCaptureService || !smokeVideoSourcePath)
    throw new Error("smoke video Main fixture is unavailable");
  smokeMediaCaptureService.prepareVideoFile(smokeVideoSourcePath, {
    storageMode: "managed",
    sourceType: "task",
    sourceId: smokeTaskId,
  });

  const videoSmoke = (await window.webContents.executeJavaScript(`
    (async () => {
      const pending = await window.api.mediaCapture.listPreparedVideo();
      if (pending.length !== 1 || pending[0].status !== "ready") throw new Error("prepared video session was not listed");
      const prepared = pending[0];
      const readMetadata = (src) => new Promise((resolve, reject) => {
        const video = document.createElement("video");
        const timer = setTimeout(() => reject(new Error("video metadata timeout")), 15000);
        video.preload = "metadata";
        video.onloadedmetadata = () => {
          clearTimeout(timer);
          resolve({ durationMs: Math.round(video.duration * 1000), widthPx: video.videoWidth, heightPx: video.videoHeight });
        };
        video.onerror = () => { clearTimeout(timer); reject(new Error("video metadata failed")); };
        video.src = src;
      });
      const metadata = await readMetadata(prepared.mediaUrl);
      const committed = await window.api.mediaCapture.commitVideo({ sessionId: prepared.sessionId, ...metadata });
      const artifact = await window.api.entities.get("artifact", committed.artifactId);
      if (!artifact || artifact.media_kind !== "video" || artifact.mime_type !== "video/webm"
        || Object.hasOwn(artifact, "capture_method")
        || artifact.duration_ms !== metadata.durationMs || artifact.width_px !== metadata.widthPx || artifact.height_px !== metadata.heightPx) {
        throw new Error("committed video Artifact metadata mismatch");
      }
      if (JSON.stringify(artifact).match(/stored_path|original_path|target|sourcePath/)) throw new Error("video Artifact leaked a path to Renderer");
      const playback = await new Promise((resolve, reject) => {
        const video = document.createElement("video");
        const timer = setTimeout(() => reject(new Error("video canplay/seek timeout")), 15000);
        let canPlay = false;
        let seekRequested = false;
        const fail = () => { clearTimeout(timer); reject(new Error("video playback failed")); };
        video.muted = true;
        video.volume = 0.25;
        video.preload = "auto";
        video.oncanplay = async () => {
          if (seekRequested) return;
          seekRequested = true;
          try {
            await video.play();
            canPlay = !video.paused;
            video.pause();
            video.currentTime = Math.min(0.25, video.duration / 2);
          } catch (error) { fail(); }
        };
        video.onseeked = () => {
          clearTimeout(timer);
          resolve({ canPlay, seeked: video.currentTime > 0, volumePreserved: Math.abs(video.volume - 0.25) < 0.001 });
        };
        video.onerror = fail;
        video.src = "tasken-media://artifact/" + encodeURIComponent(artifact.id);
      });
      return {
        artifactId: committed.artifactId,
        metadataLoaded: metadata.durationMs >= 550 && metadata.durationMs <= 650 && metadata.widthPx === 16 && metadata.heightPx === 16,
        canPlay: playback.canPlay,
        seeked: playback.seeked,
        volumePreserved: playback.volumePreserved,
      };
    })()
  `)) as {
    artifactId: string;
    metadataLoaded: boolean;
    canPlay: boolean;
    seeked: boolean;
    volumePreserved: boolean;
  };
  created.importedVideoArtifactId = videoSmoke.artifactId;
  created.importedVideoMetadataLoaded = videoSmoke.metadataLoaded;
  created.importedVideoCanPlay = videoSmoke.canPlay;
  created.importedVideoSeeked = videoSmoke.seeked;
  created.importedVideoVolumePreserved = videoSmoke.volumePreserved;
  created.importedVideoRangeVerified = await verifySmokeVideoRange(videoSmoke.artifactId);
  created.appIsPackaged = app.isPackaged;
  if (!created.importedVideoRangeVerified) throw new Error("imported video range request failed");

  const audioSmoke = (await window.webContents.executeJavaScript(`
    (async () => {
      const pending = await window.api.mediaCapture.listPreparedAudio();
      if (pending.length !== 1 || pending[0].status !== "ready") throw new Error("prepared audio session was not listed");
      const prepared = pending[0];
      const durationMs = await new Promise((resolve, reject) => {
        const audio = new Audio();
        const timer = setTimeout(() => reject(new Error("audio metadata timeout")), 15000);
        audio.preload = "metadata";
        audio.onloadedmetadata = () => { clearTimeout(timer); resolve(Math.round(audio.duration * 1000)); };
        audio.onerror = () => { clearTimeout(timer); reject(new Error("audio metadata failed")); };
        audio.src = prepared.mediaUrl;
      });
      const committed = await window.api.mediaCapture.commitAudio({ sessionId: prepared.sessionId, durationMs });
      const artifact = await window.api.entities.get("artifact", committed.artifactId);
      if (!artifact || artifact.media_kind !== "audio" || artifact.mime_type !== "audio/wav" || artifact.duration_ms !== durationMs) {
        throw new Error("committed audio Artifact metadata mismatch");
      }
      const serialized = JSON.stringify(artifact);
      if (serialized.includes("stored_path") || serialized.includes("original_path") || serialized.includes("target")) {
        throw new Error("audio Artifact leaked a path to Renderer");
      }
      return {
        artifactId: committed.artifactId,
        metadataLoaded: durationMs >= 90 && durationMs <= 110,
      };
    })()
  `)) as {
    artifactId: string;
    metadataLoaded: boolean;
  };
  created.audioArtifactId = audioSmoke.artifactId;
  created.audioMetadataLoaded = audioSmoke.metadataLoaded;
  created.audioRangeVerified = await verifySmokeMediaRange(audioSmoke.artifactId);

  const releaseSmokeClipboardLock = await acquireSmokeClipboardLock({ runId: smokeRunId });
  try {
    recordSmoke("clipboard-start");
    const clipboardPhase = (await window.webContents.executeJavaScript(`
      (async () => {
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const notesPane = document.querySelector(".note-preview-panel");
        const documentMenu = [...(notesPane?.querySelectorAll("button") || [])]
          .find((button) => button.textContent.trim() === "この文書");
        if (!documentMenu) throw new Error("この文書 menuボタンがNotesパネル内に見つかりません。");
        documentMenu.click();
        await delay(160);
        const copyBodyItem = [...(notesPane?.querySelectorAll(".toolbar-menu-list button") || [])]
          .find((button) => button.textContent.trim() === "本文をすべてコピー");
        if (!copyBodyItem) throw new Error("本文をすべてコピー が「この文書」menuに見つかりません。");
        copyBodyItem.click();
        await delay(160);
        const rawCopyNotified = document.body.innerText.includes("本文をコピーしました。");
        const clipboardWritten = await window.api.clipboard.writeText("Tasken smoke test");
        const canvas = document.createElement("canvas");
        canvas.width = 8;
        canvas.height = 8;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Sketch clipboard smoke canvas is unavailable.");
        context.fillStyle = "#8a2f3b";
        context.fillRect(0, 0, 8, 8);
        const sketchClipboardWritten = await window.api.clipboard.writeImage({ dataUrl: canvas.toDataURL("image/png") });
        const target = document.createElement("div");
        target.id = "sketch-clipboard-smoke-target";
        target.contentEditable = "true";
        target.style.position = "fixed";
        target.style.left = "-10000px";
        document.body.append(target);
        target.focus();
        return { rawCopyNotified, clipboardWritten, sketchClipboardWritten };
      })()
    `)) as { rawCopyNotified: boolean; clipboardWritten: boolean; sketchClipboardWritten: boolean };
    created.rawCopyNotified = clipboardPhase.rawCopyNotified;
    created.clipboardWritten = clipboardPhase.clipboardWritten;
    created.sketchClipboardWritten = clipboardPhase.sketchClipboardWritten;
    window.webContents.paste();
    await new Promise((resolve) => setTimeout(resolve, 100));
    created.sketchClipboardPasted = (await window.webContents.executeJavaScript(`
      (() => {
        const target = document.querySelector("#sketch-clipboard-smoke-target");
        const pasted = Boolean(target?.querySelector("img"));
        target?.remove();
        return pasted;
      })()
    `)) as boolean;
    recordSmoke("clipboard-complete", {
      sketchClipboardWritten: created.sketchClipboardWritten,
      sketchClipboardPasted: created.sketchClipboardPasted,
    });
  } finally {
    releaseSmokeClipboardLock();
  }
  // リマインダーの通知のクリックが使う入口を、そのまま通す。Today Mini を外す前（#755）は
  // 小窓の openTask を経由してこの判定をしていた。
  openTaskDetail(smokeTaskId);
  created.reminderTaskDetailOpened = (await window.webContents.executeJavaScript(`
    (async () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const drawer = document.querySelector(".drawer-form");
        const title = drawer?.querySelector('input[name="title"]');
        if (title?.value === ${JSON.stringify(smokeTaskTitle)}) return true;
        await delay(100);
      }
      return false;
    })()
  `)) as boolean;
  recordSmoke("markdown-edit-complete");

  window.show();
  window.focus();
  window.webContents.focus();
  const settingsNavigation = (await window.webContents.executeJavaScript(`
    (async () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const waitFor = async (finder, label, attempts = 50) => {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const target = finder();
          if (target) return target;
          await delay(100);
        }
        throw new Error(label + " が見つかりません。画面: " + document.body.innerText.slice(0, 1000));
      };
      const activeCategory = (label) => [...document.querySelectorAll(".settings-category-nav button")]
        .find((button) => button.getAttribute("aria-current") === "page" && button.querySelector("strong")?.textContent?.trim() === label);
      const storageIsActive = () => window.location.hash === "#settings/storage" && Boolean(activeCategory("Storage & Files"));
      window.location.hash = "settings/storage";
      await waitFor(storageIsActive, "Settings Storage deep link");
      const appearanceButton = [...document.querySelectorAll(".settings-category-nav button")]
        .find((button) => button.querySelector("strong")?.textContent?.trim() === "Appearance");
      if (!appearanceButton) throw new Error("Appearance category button が見つかりません。");
      appearanceButton.focus();
      return {
        storageDeepLink: storageIsActive(),
        categoryButtonFocused: document.activeElement === appearanceButton,
      };
    })()
  `)) as {
    storageDeepLink: boolean;
    categoryButtonFocused: boolean;
  };
  const nativeFocusBeforeKey = (await window.webContents.executeJavaScript(`
    (() => {
      const target = [...document.querySelectorAll(".settings-category-nav button")]
        .find((button) => button.querySelector("strong")?.textContent?.trim() === "Appearance");
      window.__taskenSmokeInputTrusted = false;
      window.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && event.isTrusted) window.__taskenSmokeInputTrusted = true;
      });
      target?.focus();
      return { focused: document.activeElement === target };
    })()
  `)) as {
    focused: boolean;
  };
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "ENTER" });
  window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "ENTER" });
  const settingsKeyboard = (await window.webContents.executeJavaScript(`
    (async () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const appearanceIsActive = () => window.location.hash === "#settings/appearance"
        && Boolean([...document.querySelectorAll(".settings-category-nav button")]
          .find((button) => button.getAttribute("aria-current") === "page" && button.querySelector("strong")?.textContent?.trim() === "Appearance"));
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (appearanceIsActive()) break;
        await delay(100);
      }
      return {
        appearanceIsActive: appearanceIsActive(),
        inputTrusted: Boolean(window.__taskenSmokeInputTrusted),
      };
    })()
  `)) as {
    appearanceIsActive: boolean;
    inputTrusted: boolean;
  };
  const settingsHistory = (await window.webContents.executeJavaScript(`
    (async () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const waitFor = async (finder, label, attempts = 50) => {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const target = finder();
          if (target) return target;
          await delay(100);
        }
        throw new Error(label + " が見つかりません。画面: " + document.body.innerText.slice(0, 1000));
      };
      const storageIsActive = () => window.location.hash === "#settings/storage"
        && Boolean([...document.querySelectorAll(".settings-category-nav button")]
          .find((button) => button.getAttribute("aria-current") === "page" && button.querySelector("strong")?.textContent?.trim() === "Storage & Files"));
      history.back();
      await waitFor(storageIsActive, "Settings history.back Storage restore");
      return { storageRestored: storageIsActive() };
    })()
  `)) as { storageRestored: boolean };
  recordSmoke("settings-complete");
  const settingsStorageBeforeReload = settingsHistory.storageRestored;

  window.webContents.once("did-finish-load", async () => {
    try {
      const afterReload = (await window.webContents.executeJavaScript(`
        Promise.all([
          window.api.entities.list("note"),
          window.api.preferences.get("themeMode"),
          window.api.entities.list("task"),
        ]).then(async ([notes, themeMode, tasks]) => {
          const markdown = notes.find((note) => note.title === ${JSON.stringify(markdownTitle)});
          const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const settingsReloadRestored = await (async () => {
            for (let attempt = 0; attempt < 50; attempt += 1) {
              const restored = window.location.hash === "#settings/storage"
                && [...document.querySelectorAll(".settings-category-nav button")]
                  .some((button) => button.getAttribute("aria-current") === "page" && button.querySelector("strong")?.textContent?.trim() === "Storage & Files");
              if (restored) return true;
              await delay(100);
            }
            return false;
          })();
          return ({
          persisted: notes.some((note) => note.title === ${JSON.stringify(testTitle)}),
          markdownPersisted: Boolean(markdown?.body_markdown?.includes("Markdown Preview")),
          // Smoke Theme chipの選択値がcanonical Noteへ届くことを厳密に確認する。
          markdownThemeLinked: markdown?.project_id === ${JSON.stringify(smokeThemeId)},
          markdownFrontmatterPersisted: Boolean(markdown?.body_markdown?.includes("type: report")),
          markdownLiveEditPersisted: Boolean(markdown?.body_markdown?.includes("Live edit smoke")),
          markdownPastePersisted: Boolean(markdown?.body_markdown?.includes("## Pasted Markdown Heading") && markdown?.body_markdown?.includes("**Pasted Bold Text**")),
          themeMode,
          aiTaskMetadataPersisted: Boolean(
            tasks.find((task) => task.id === ${JSON.stringify(smokeTaskId)})?.ai_summary === "Taskの動作確認"
          ),
          settingsReloadRestored,
        });
        })
      `)) as SmokeReloadResult;
      const result = {
        ...created,
        persistedAfterReload: afterReload.persisted,
        markdownPersistedAfterReload: afterReload.markdownPersisted,
        markdownThemeLinkedAfterReload: afterReload.markdownThemeLinked,
        markdownFrontmatterPersistedAfterReload: afterReload.markdownFrontmatterPersisted,
        markdownLiveEditPersistedAfterReload: afterReload.markdownLiveEditPersisted,
        markdownPastePersistedAfterReload: afterReload.markdownPastePersisted,
        themeModeAfterReload: afterReload.themeMode,
        aiMetadataPersistedAfterReload: afterReload.aiTaskMetadataPersisted,
        settingsDeepLink: settingsNavigation.storageDeepLink,
        settingsKeyboardFocus:
          settingsNavigation.categoryButtonFocused && nativeFocusBeforeKey.focused,
        settingsKeyboardTransition: settingsKeyboard.appearanceIsActive,
        settingsHistoryBackRestored: settingsHistory.storageRestored,
        settingsReloadRestored: afterReload.settingsReloadRestored,
        settingsKeyboardInputTrusted: settingsKeyboard.inputTrusted,
        settingsStorageBeforeReload,
      };
      console.log(JSON.stringify(result));
      const passed = Boolean(
        result.persistedAfterReload &&
        result.markdownPersistedAfterReload &&
        result.markdownThemeLinkedAfterReload &&
        result.markdownFrontmatterPersistedAfterReload &&
        result.markdownLiveEditPersistedAfterReload &&
        result.markdownPastePersistedAfterReload &&
        result.saved &&
        result.markdownSaved &&
        result.markdownPreviewRendered &&
        result.markdownFrontmatterRendered &&
        result.markdownMathRendered &&
        result.markdownImageRendered &&
        result.notesPanePreviewRendered &&
        result.notesPaneMathRendered &&
        result.notesLiveEditSaved &&
        result.notesMarkdownPasteRendered &&
        result.notesEditPreviewAligned &&
        result.notesEditReopened &&
        result.notesMermaidRenderedInEdit &&
        result.notesCodeBlockFullWidth &&
        result.notesFootnoteEditPreviewAligned &&
        result.rawCopyNotified &&
        result.rootReady &&
        result.clipboardWritten &&
        result.sketchClipboardWritten &&
        result.sketchClipboardPasted &&
        result.sketchCreatedAndOpened &&
        result.stickyAutosaveSaved &&
        result.stickyImeSaved &&
        result.stickyResizePreserved &&
        result.stickyNativeCloseFlushed &&
        result.reminderTaskDetailOpened &&
        result.themeMode === "dark" &&
        result.themeModeAfterReload === "dark" &&
        result.aiMetadataPersisted &&
        result.aiMetadataRejectedInvalid &&
        result.aiMetadataPersistedAfterReload &&
        result.settingsDeepLink &&
        result.settingsKeyboardFocus &&
        result.settingsKeyboardInputTrusted &&
        result.settingsKeyboardTransition &&
        result.settingsHistoryBackRestored &&
        result.settingsStorageBeforeReload &&
        result.settingsReloadRestored &&
        result.audioMetadataLoaded &&
        result.audioRangeVerified &&
        result.importedVideoMetadataLoaded &&
        result.importedVideoCanPlay &&
        result.importedVideoSeeked &&
        result.importedVideoVolumePreserved &&
        result.importedVideoRangeVerified &&
        (!isPackagedSmokeRequired || result.appIsPackaged),
      );
      if (!passed) {
        recordSmoke("failed", result);
        app.exit(1);
        return;
      }
      await completeInitialSmokeViaAppQuit(result, stickySmokeId);
    } catch (error) {
      console.error(error);
      recordSmoke("reload-check-failed", { error: String(error) });
      app.exit(1);
    }
  });
  recordSmoke("reload-start");
  window.reload();
}

async function runSmokeRestartTest(window: BrowserWindow): Promise<void> {
  recordSmoke("restart-renderer-loaded", {
    audioArtifactId: smokeMediaArtifactId,
    importedVideoArtifactId: smokeImportedVideoArtifactId,
    smokeTaskId: smokeVideoOwnerId,
    appIsPackaged: app.isPackaged,
  });
  const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (
    !idPattern.test(smokeMediaArtifactId) ||
    !idPattern.test(smokeImportedVideoArtifactId) ||
    !idPattern.test(smokeVideoOwnerId)
  ) {
    throw new Error("restart Media Artifact IDs are invalid");
  }
  const renderer = (await window.webContents.executeJavaScript(`
    (async () => {
      const artifact = await window.api.entities.get("artifact", ${JSON.stringify(smokeMediaArtifactId)});
      if (!artifact || artifact.media_kind !== "audio" || artifact.mime_type !== "audio/wav") throw new Error("restarted imported audio Artifact missing");
      if (JSON.stringify(artifact).includes("stored_path")) throw new Error("restarted audio Artifact leaked path");
      const playable = await new Promise((resolve, reject) => {
        const audio = new Audio();
        const timer = setTimeout(() => reject(new Error("restart audio playback timeout")), 15000);
        const done = () => {
          if (audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
          clearTimeout(timer);
          resolve(audio.duration > 0);
        };
        audio.preload = "auto";
        audio.onloadedmetadata = done;
        audio.oncanplay = done;
        audio.onerror = () => { clearTimeout(timer); reject(new Error("restart audio playback failed")); };
        audio.src = "tasken-media://artifact/" + encodeURIComponent(artifact.id);
      });
      const videoOwner = await window.api.entities.get("task", ${JSON.stringify(smokeVideoOwnerId)});
      if (!videoOwner || videoOwner.id !== ${JSON.stringify(smokeVideoOwnerId)}) throw new Error("restarted video owner missing");
      const verifyVideo = async (artifactId, label, expectedCaptureMethod, allowedMimeTypes) => {
        const videoArtifact = await window.api.entities.get("artifact", artifactId);
        if (!videoArtifact || videoArtifact.media_kind !== "video" || !allowedMimeTypes.includes(videoArtifact.mime_type)) throw new Error("restarted " + label + " Artifact missing");
        if (expectedCaptureMethod === null ? Object.hasOwn(videoArtifact, "capture_method") : videoArtifact.capture_method !== expectedCaptureMethod) {
          throw new Error("restarted " + label + " provenance mismatch");
        }
        if (JSON.stringify(videoArtifact).match(/stored_path|original_path|target|sourcePath/)) throw new Error("restarted " + label + " Artifact leaked path");
        if (videoArtifact.source_type !== "task" || videoArtifact.source_id !== ${JSON.stringify(smokeVideoOwnerId)} || videoOwner.id !== videoArtifact.source_id) {
          throw new Error("restarted " + label + " owner backlink mismatch");
        }
        const playback = await new Promise((resolve, reject) => {
          const video = document.createElement("video");
          const timer = setTimeout(() => reject(new Error("restart " + label + " playback timeout")), 15000);
          let canPlay = false;
          let seekRequested = false;
          video.muted = true;
          video.preload = "auto";
          video.oncanplay = async () => {
            if (seekRequested) return;
            seekRequested = true;
            try {
              await video.play();
              canPlay = !video.paused;
              video.pause();
              video.currentTime = Math.min(0.25, video.duration / 2);
            } catch (error) { clearTimeout(timer); reject(error); }
          };
          video.onseeked = () => { clearTimeout(timer); resolve({ canPlay, seeked: video.currentTime > 0, metadata: video.videoWidth > 0 && video.videoHeight > 0 }); };
          video.onerror = () => { clearTimeout(timer); reject(new Error("restart " + label + " playback failed")); };
          video.src = "tasken-media://artifact/" + encodeURIComponent(videoArtifact.id);
        });
        return { artifactId: videoArtifact.id, ownerLinked: true, ...playback };
      };
      const importedVideo = await verifyVideo(${JSON.stringify(smokeImportedVideoArtifactId)}, "imported video", null, ["video/webm"]);
      return { artifactId: artifact.id, playable, importedVideo };
    })()
  `)) as {
    artifactId: string;
    playable: boolean;
    importedVideo: {
      artifactId: string;
      ownerLinked: boolean;
      canPlay: boolean;
      seeked: boolean;
      metadata: boolean;
    };
  };
  const rangeVerified = await verifySmokeMediaRange(renderer.artifactId);
  const importedVideoRangeVerified = await verifySmokeVideoRange(renderer.importedVideo.artifactId);
  const passed =
    renderer.playable &&
    rangeVerified &&
    renderer.importedVideo.canPlay &&
    renderer.importedVideo.seeked &&
    renderer.importedVideo.metadata &&
    renderer.importedVideo.ownerLinked &&
    importedVideoRangeVerified &&
    (!isPackagedSmokeRequired || app.isPackaged);
  recordSmoke(passed ? "passed" : "failed", {
    audioArtifactId: renderer.artifactId,
    playable: renderer.playable,
    rangeVerified,
    importedVideoArtifactId: renderer.importedVideo.artifactId,
    importedVideoCanPlay: renderer.importedVideo.canPlay,
    importedVideoSeeked: renderer.importedVideo.seeked,
    importedVideoMetadataLoaded: renderer.importedVideo.metadata,
    importedVideoRangeVerified,
    importedVideoOwnerLinked: renderer.importedVideo.ownerLinked,
    smokeTaskId: smokeVideoOwnerId,
    appIsPackaged: app.isPackaged,
  });
  app.exit(passed ? 0 : 1);
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: MAIN_WINDOW_DEFAULT_WIDTH,
    height: MAIN_WINDOW_DEFAULT_HEIGHT,
    minWidth: 980,
    minHeight: 680,
    show: false,
    backgroundColor: "#ECE2DF",
    title: APP_NAME,
    icon: getAppIconPath(),
    autoHideMenuBar: true,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#FBF8F6",
      symbolColor: "#3D3532",
      height: 40,
    },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // 元は範囲録画のために入れた設定。録る側を外した（#755 束4）時に、最小化中の
      // 画面側のタイマー（下書きの保存など）の動きを変えないよう、そのまま残した。
      backgroundThrottling: false,
      // TODO: sandbox:true currently prevents window.api/window.researchDesk from being exposed.
      // Keep the verified contextIsolation/nodeIntegration boundary until the preload bridge is migrated.
      sandbox: false,
      preload: path.join(__dirname, "../preload/index.mjs"),
    },
  });

  if (isSmokeTest) {
    // Show the smoke-only window before the renderer starts so IntersectionObserver
    // observes the same visible lazy path as production without stealing focus.
    window.setOpacity(0);
    window.showInactive();
  }

  window.once("ready-to-show", () => {
    readyMainWindows.add(window);
    if (!isSmokeTest) window.show();
  });
  window.webContents.once("did-finish-load", () => {
    if (isSmokeTest) {
      const smokeRun = isSmokeRestartCheck ? runSmokeRestartTest(window) : runSmokeTest(window);
      smokeRun.catch(async (error: unknown) => {
        let diagnostics: unknown = null;
        try {
          diagnostics = await window.webContents.executeJavaScript(`
            (() => ({
              url: location.href,
              title: document.title,
              notePane: Boolean(document.querySelector(".note-preview-panel")),
              mermaidBlocks: [...document.querySelectorAll(".note-mermaid-code-block")].map((block) => ({
                className: block.className,
                text: block.textContent?.slice(0, 300) || "",
                svgCount: block.querySelectorAll(".md-mermaid-svg svg").length,
                errorText: block.querySelector(".md-mermaid-error")?.textContent || "",
                html: block.innerHTML.slice(0, 1200),
              })),
              rendererErrors: window.__taskenSmokeDiagnostics?.rendererErrors || [],
            }))()
          `);
        } catch (diagnosticError) {
          diagnostics = { captureError: String(diagnosticError) };
        }
        const failure = { error: String(error), diagnostics };
        console.error("Electron smoke failure: " + JSON.stringify(failure));
        recordSmoke("failed", failure);
        app.exit(1);
      });
    }
  });
  window.webContents.on("console-message", ({ level, message, lineNumber: line, sourceId }) => {
    if (!isSmokeTest) return;
    if (
      level !== "warning" &&
      level !== "error" &&
      !/mermaid|markdown|unhandled|exception/i.test(message)
    )
      return;
    const entry = { level, message, line, sourceId };
    recordSmoke("renderer-console", entry);
    console.error("Renderer console: " + JSON.stringify(entry));
  });
  window.webContents.on("did-fail-load", (_event, code, description) => {
    recordSmoke("load-failed", { code, description });
    if (isSmokeTest) app.exit(1);
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    recordSmoke("renderer-gone", { ...details });
    if (isSmokeTest) app.exit(1);
  });
  window.webContents.on("context-menu", (_event, params) => {
    showMainContextMenu(window, params);
  });
  let closeFlushPending = false;
  let closeApproved = false;
  window.on("close", (event) => {
    if (closeApproved || appQuitApproved) return;
    event.preventDefault();
    if (closeFlushPending) return;
    closeFlushPending = true;
    void requestRendererFlush(window).then((ok) => {
      closeFlushPending = false;
      if (!ok) {
        console.warn(
          "Main windowの終了前flushが完了しなかったため、ウィンドウを開いたままにします。",
        );
        return;
      }
      closeApproved = true;
      if (!window.isDestroyed()) window.close();
    });
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(path.join(__dirname, "../renderer/index.html"));
  }

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (!openAllowedExternalUrl(url)) {
      console.warn(`Blocked external URL: ${url}`);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault();
      if (!openAllowedExternalUrl(url)) {
        console.warn(`Blocked navigation URL: ${url}`);
      }
    }
  });
  return window;
}

/**
 * 前の版が確定しないまま残した録音・録画を、添付として確定する（#755 束4）。
 * 起動を待たせないよう窓を出した後で回し、この起動で作られた session には触らない。
 * どの session で例外が出ても起動は止めない。ログへは数と理由の code だけを出す。
 */
function commitLeftoverRecordingsAfterStartup(
  mediaCapture: MediaCaptureService,
  createdBefore: string,
): void {
  try {
    const result = mediaCapture.commitLeftoverRecordings({ createdBefore });
    if (!result.committed && !result.kept.length) return;
    logMain(
      "info",
      "media-capture:leftover-recordings",
      `committed=${result.committed} kept=${result.kept.length} codes=${[
        ...new Set(result.kept),
      ].join(",")}`,
    );
    if (result.committed) notifyMainWindowRefresh();
  } catch (error) {
    logMain(
      "warn",
      "media-capture:leftover-recordings",
      `failed code=${error instanceof Error ? error.name : "unknown"}`,
    );
  }
}

/**
 * 録音・録画を外した（#755 束4）ので、マイク・カメラと画面の取得の許可はどこにも要らない。
 * 求められても断る。それ以外の許可の扱いは今までどおり（Electron の既定）にする。
 */
function denyMediaCapturePermissions(): void {
  const denied = new Set(["media", "display-capture"]);
  electronSession.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) =>
    callback(!denied.has(permission)),
  );
  electronSession.defaultSession.setPermissionCheckHandler(
    (_webContents, permission) => !denied.has(permission),
  );
}

async function startDesktopApp(): Promise<void> {
  await app.whenReady();
  if (mcpPackageSmoke.enabled && mcpPackageSmoke.verifyOnly) {
    // 下の起動処理より前で終える。理由はrunMcpPackageSmokeVerifyOnlyのコメント。
    runMcpPackageSmokeVerifyOnly(
      () => new WorkspaceDatabase(path.join(app.getPath("userData"), "research-desk.sqlite")),
      mcpPackageSmoke,
    );
    app.exit(0);
    return;
  }
  denyMediaCapturePermissions();
  migrateLegacyUserDataIfNeeded();
  applyEmbeddedAiRetirementMigration(app.getPath("userData"));
  configureMainLog(app.getPath("userData"));
  // 切った機能（#755 束9b の入力の AI 整理と ChatGPT、束5 の外部カレンダー）の接続の鍵を消す。
  // ログにはファイル名と code だけを出す。
  for (const { file, code } of retireKeyFiles(app.getPath("userData")).failed)
    logMain("warn", "retired-keys", `could not remove ${file} (${code})`);
  setPerformanceDiagnosticsWriter((line) => logMain("info", "performance", line));
  installMainPerformanceDiagnostics();
  registerAttachmentProtocol();
  // 「控えから戻す」の準備が済んでいれば、DBを開く前に差し替える（workspaceRestore.ts）。
  // 結果は設定の画面と起動時の知らせで本人に見せる。
  const pendingRestore = applyPendingRestore({
    userDataPath: app.getPath("userData"),
    inspect: (filePath) => inspectWorkspaceBackup(filePath),
    log: (level, message, error) => logMain(level, "workspace-restore", message, error),
  });
  if (pendingRestore?.status === "halted") {
    // 正本が元の名前に無い。このまま開くと空のDBを作って本人に書かせてしまうので、起動しない。
    dialog.showErrorBox("Taskenを起動できません", pendingRestore.error);
    app.exit(1);
    return;
  }
  workspaceRepository = new WorkspaceDatabase(
    path.join(app.getPath("userData"), "research-desk.sqlite"),
  );
  // 前の起動で古い AI の作業ログを畳んで退かせていれば（#751 PR 4）、窓を出す前に一度だけファイルを
  // 縮める。VACUUM は数秒〜十数秒 Main を止めるので、畳んだ起動の途中では行わない。
  const compaction = workspaceRepository.compactIfRequested();
  if (compaction?.state === "done")
    logMain(
      "info",
      "compaction",
      `compacted: before=${compaction.before} after=${compaction.after} ms=${compaction.ms}`,
    );
  else if (compaction)
    logMain(
      "warn",
      "compaction",
      `could not compact: before=${compaction.before} attempts=${compaction.attempts} code=${compaction.code}`,
    );
  // AIがTaskを動かす道は直接の書き込みだけになった（#755 束10a）。この版の最初の起動で一度だけ
  // 設定を有効にする。Coreは要求のたびに設定を読むので、Coreの起動より前でなくてもよいが、先に済ませる。
  if (workspaceRepository.enableAiDirectWriteOnce())
    logMain("info", "ai-direct-write", "enabled once on upgrade (#755 bundle 10a)");
  const composition = (desktopComposition = new TaskenDesktopComposition({
    workLogWriter: createMobileWorkLogWriter(
      {
        adoptWorkLogOrganization: (command, actor) =>
          workspaceService.adoptWorkLogOrganization(command, actor),
        recordWorkLog: (command, actor) => workspaceService.recordWorkLog(command, actor),
        changeWorkLogLifecycle: (command, actor) =>
          workspaceService.changeWorkLogLifecycle(command, actor),
      },
      () => notifyMainWindowRefresh(),
    ),
    // Androidからの反応・返信。Desktopの画面と同じEntity保存（feed_reaction / feed_reply）を使う。
    feedWriter: createMobileFeedWriter(workspaceRepository, (change) =>
      notifyMainWindowRefresh(change as never),
    ),
    // Androidからの続けることの記録（#454）。Desktopの記録と同じEntity保存を使う。
    routineWriter: createMobileRoutineWriter(workspaceRepository, (change) =>
      notifyMainWindowRefresh(change as never),
    ),
    userDataPath: app.getPath("userData"),
    persistence: workspaceRepository,
    mcpPackageSmoke,
    onCoreCommandCommitted: (receipt) => notifyCommandApplied(receipt, -1),
    onAgentWorkCommitted: () => notifyMainWindowRefresh(),
    onProposalCommitted: (proposals) =>
      notifyMainWindowRefresh({
        entities: proposals.map((proposal) => ({
          type: "ai_proposal",
          entity: { ...proposal },
        })),
      }),
  }));
  const applicationCommands = composition.applicationCommands;
  let smokeAudioSourcePath = "";
  if (isSmokeTest && !isSmokeRestartCheck) {
    const managedDirectory = path.join(app.getPath("userData"), "smoke-managed-artifacts");
    workspaceRepository.setPreference("artifactDirectory", managedDirectory);
    smokeAudioSourcePath = path.join(app.getPath("userData"), "smoke-audio.wav");
    fs.writeFileSync(smokeAudioSourcePath, tinyPcmWav(), { flag: "wx" });
    smokeVideoSourcePath = path.join(app.getPath("userData"), "smoke-video.webm");
    fs.writeFileSync(smokeVideoSourcePath, tinyVp8Webm(), { flag: "wx" });
  }
  const workspaceService: WorkspaceService = new WorkspaceService(
    workspaceRepository,
    app.getPath("userData"),
    undefined,
    composition.createCoreClient(),
  );
  const aiTaskChanges = composition.enableAiWrites({
    workspace: workspaceService,
    onCreated: () => notifyMainWindowRefresh(),
    onCommitted: (receipt) => notifyCommandApplied(receipt, -1),
  });
  await composition.start();
  const backupDatabase = workspaceRepository;
  automaticSnapshotBackup = new AutomaticSnapshotBackupService({
    database: {
      entityCount: () => backupDatabase.entityCount(),
      userEntityCount: () => backupDatabase.userEntityCount(),
      workspaceId: () => backupDatabase.workspaceId,
      backupTo: (filePath, shouldAbort) => backupDatabase.backupTo(filePath, shouldAbort),
      inspectBackup: (filePath) => inspectWorkspaceBackup(filePath),
    },
    defaultDirectory: path.join(app.getPath("userData"), "Backups"),
    // 既定の保存先は Tasken ルートの Backups/{端末}/（#846）。ルートは Settings で変わるので毎回読む。
    taskenRoot: () => ({
      root: String(backupDatabase.getPreference("artifactDirectory") || ""),
      deviceId: backupDatabase.deviceId,
    }),
    attachmentDirectory: path.join(app.getPath("userData"), "attachments"),
    enabled: workspaceRepository.getPreference("automaticSnapshotBackupEnabled") !== false,
    directory: String(workspaceRepository.getPreference("automaticSnapshotBackupDirectory") || ""),
    generations: Number(workspaceRepository.getPreference("automaticSnapshotBackupGenerations")),
    log: (level, message, error) => logMain(level, "automatic-snapshot", message, error),
  });
  const backupService = automaticSnapshotBackup;
  const workspaceRestore = new WorkspaceRestoreController({
    userDataPath: app.getPath("userData"),
    backupDirectory: () => backupService.status().directory,
    previousBackupDirectories: () => backupService.previousDirectories(),
    database: {
      entityCount: () => backupDatabase.entityCount(),
      userEntityCount: () => backupDatabase.userEntityCount(),
      workspaceId: () => backupDatabase.workspaceId,
      syncEnabled: () => backupDatabase.getPreference("sharedSyncEnabled") === true,
      backupTo: (filePath, shouldAbort) => backupDatabase.backupTo(filePath, shouldAbort),
    },
    inspect: (filePath) => inspectWorkspaceBackup(filePath),
    // 一度だけの有効化の印と今の値を、戻す写しへ持ち越す（#755 束10a）。
    prepare: (filePath) =>
      prepareRestoredCopy(filePath, backupDatabase.readAiDirectWriteDefaultCarry()),
    chooseFile: async (defaultDirectory) => {
      const result = await dialog.showOpenDialog({
        title: "戻す控えを選ぶ",
        defaultPath: defaultDirectory,
        properties: ["openFile"],
        filters: [{ name: "Taskenの控え", extensions: ["sqlite"] }],
      });
      return result.canceled ? "" : result.filePaths[0] || "";
    },
    flush: async () =>
      (
        await Promise.all(
          rendererWindowsForAppFlush().map((window) => requestRendererFlush(window)),
        )
      ).every(Boolean),
    relaunch: () => {
      restoreRelaunchPending = true;
      app.quit();
    },
  });
  registerWebArtifactProtocol(workspaceService);
  // 登録した保存先のログから、静かになった会話を1件ずつ拾う（#751）。書く口はCoreのAIの作業の入口。
  workspaceService.initializeAgentLogSync(
    () => notifyMainWindowRefresh(),
    (request) => composition.pickUpAgentWork(request),
  );
  agentLogSyncService = workspaceService;
  const mediaCapture = new MediaCaptureService({
    userDataPath: app.getPath("userData"),
    repository: workspaceRepository,
    commands: applicationCommands,
    resolveManagedDirectory: (themeId) => workspaceService.resolveManagedArtifactDirectory(themeId),
    resolveArtifactPath: (artifact) =>
      workspaceService.resolveArtifactFilePath(artifact as Record<string, unknown>),
    openPath: (filePath) => shell.openPath(filePath),
  });
  smokeMediaCaptureService = isSmokeTest ? mediaCapture : null;
  const mediaRecovery = mediaCapture.recoverPending();
  if (mediaRecovery.recovered || mediaRecovery.pending) {
    console.info(
      `Media Capture recovery: recovered=${mediaRecovery.recovered}, pending=${mediaRecovery.pending}`,
    );
  }
  // この時刻より前に作られた session だけを、窓を出した後で確定する（#755 束4）。
  const leftoverRecordingsCreatedBefore = new Date().toISOString();
  if (smokeAudioSourcePath) mediaCapture.prepareFile(smokeAudioSourcePath, null);
  registerMediaProtocol(mediaCapture);
  // Tasken ルートの目印（#809）。ルートが決まっていて目印が無ければ、起動のたびに置き直す。
  // 書けなくても起動は止めず、理由は Settings に出す。
  const taskenRoot = new TaskenRootService({
    repository: workspaceRepository,
    backupDirectory: () => backupService.status().directory,
    log: (level, message) => logMain(level, "tasken-root", message),
  });
  taskenRoot.ensureMarker();
  // 段 2（#810）の知らせ。この版の最初の起動で知らせることが無ければ、ここで済ませる。
  taskenRoot.settleOutsideRootNotice();
  // View（現在形の射影）の書き手（#811）。起動時に 1 回作り、保存・受信のたびに
  // notifyMainWindowRefresh から作り直しを依頼される。書き手でなければ何も書かない。
  const documentFileStore = new DocumentFileStore(app.getPath("userData"));
  const taskenView = new TaskenViewService({
    repository: workspaceRepository,
    readDocumentHtml: (document) =>
      documentFileStore.read(typeof document.filename === "string" ? document.filename : ""),
    log: (level, message) => logMain(level, "tasken-view", message),
    // 本体の指定の正本は同期フォルダの tasken-primary.json（#838）。同期の回ごとに読み直した値を引く。
    designatedPrimaryDeviceId: () => sharedFolderSyncService?.designatedPrimaryDeviceId() ?? "",
  });
  taskenViewService = taskenView;
  taskenView.start();
  // git 作業ログの射影（#835）。プロファイルの下の派生キャッシュで、起動の少し後に裏で最新化する。
  const gitWorklog = createDesktopGitWorklogService({
    userDataPath: app.getPath("userData"),
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    execPath: process.execPath,
    log: (level, message) => logMain(level, "git-worklog", message),
    // 同期フォルダの {root}/Logs/git へも書き出す（#854）。書くのは View の書き手の端末だけ。
    exportTarget: () => ({ root: taskenView.root(), writer: taskenView.activeWriter() }),
  });
  gitWorklogService = gitWorklog;
  gitWorklog.start();
  sharedFolderSyncService = new SharedFolderSyncService(
    workspaceRepository,
    notifyMainWindowRefresh,
    path.join(app.getPath("userData"), "attachments", "markdown-images"),
    path.join(app.getPath("userData"), "attachments", "capture-images"),
    {
      onWorkspaceAdopted: (previousWorkspaceId: string, workspaceId: string) =>
        taskenRoot.workspaceAdopted(previousWorkspaceId, workspaceId),
      onDesignationChanged: () => taskenView.designationChanged(),
      // 本体の引っ越し（#843）の前の控え。自動の控えと同じ保存先に別名で作る（世代の入れ替えに入らない）。
      backupBeforeHandover: async () =>
        (await automaticSnapshotBackup?.createHandoverCopy()) ?? null,
    },
  );
  // Feedの外部リンクPreview。派生キャッシュなので正本DBには触れず、
  // サムネイルだけを他の添付と同じ userData/attachments 配下へ置く。
  const feedLinkPreview = new FeedLinkPreviewService(app.getPath("userData"));
  registerIpc(
    workspaceRepository,
    workspaceService,
    automaticSnapshotBackup,
    workspaceRestore,
    sharedFolderSyncService,
    applicationCommands,
    composition.taskCapability,
    mediaCapture,
    feedLinkPreview,
    // 差分があればそのまま配り、全体再読込は受け側の判断に残す。
    (_types, change) => notifyMainWindowRefresh(change),
    notifyCommandApplied,
    aiTaskChanges,
    taskenRoot,
    taskenView,
    gitWorklog,
  );
  registerMobileGatewayIpc(composition.mobileGateway);
  // 切り離しウィンドウの共通基盤（#290）。位置・サイズは端末ごとの見え方なので
  // 正本DBではなくuserData配下のJSONへ置き、別端末へ同期させない。
  satelliteWindows = createSatelliteWindowRegistry({
    stateFilePath: path.join(app.getPath("userData"), "satellite-windows.json"),
    getAppIconPath,
    // 付箋の開閉を本体の一覧へ即時反映する（#298）。
    onChanged: () => notifyMemoStickyWindowsChanged(),
    resolvePageUrl: (page) =>
      process.env.ELECTRON_RENDERER_URL
        ? { url: `${process.env.ELECTRON_RENDERER_URL}/${page}.html` }
        : { file: path.join(__dirname, `../renderer/${page}.html`) },
  });
  ipcMain.handle(
    IPC.satelliteWindowState,
    () =>
      ({
        openMemoIds: memoStickyController?.visibleMemoIds() || [],
        stickyMemoIds: memoStickyController?.stickyMemoIds() || [],
        alwaysOnTopMemoIds: memoStickyController?.alwaysOnTopMemoIds() || [],
      }) satisfies SatelliteWindowStatePayload,
  );
  memoStickyController = createMemoStickyController({
    repository: workspaceRepository,
    satelliteWindows,
    showMainWindow,
    notifyWorkspaceChanged: notifyMainWindowRefresh,
    notifyStickyStateChanged: notifyMemoStickyWindowsChanged,
    requestRendererFlush,
    isAppQuitApproved: () => appQuitApproved,
  });
  memoStickyController.registerIpc();
  noteWindowController = createNoteWindowController({
    repository: workspaceRepository,
    satelliteWindows,
    showMainWindow,
    isAppQuitApproved: () => appQuitApproved,
  });
  noteWindowController.registerIpc();
  quickCaptureController = createQuickCaptureController({
    showMainWindow,
    isMainSender: (senderId) => findMainWindow()?.webContents.id === senderId,
    repository: workspaceRepository,
    notifyWorkspaceChanged: notifyMainWindowRefresh,
    notifyCommandApplied,
    executeCommand: (envelope) => applicationCommands.execute(envelope),
    executeCommands: (envelopes) => applicationCommands.executeBatch(envelopes),
  });
  quickCaptureController.registerIpc();
  reminderController = createReminderController({
    repository: workspaceRepository,
    getAppIconPath,
    openTask: openTaskDetail,
    showMainWindow: () => {
      showMainWindow();
    },
  });
  trayController = createTrayController({
    appName: APP_NAME,
    getAppIconPath,
    quickCaptureMenuItems: () => quickCaptureController?.menuItems() || [],
    showQuickCapture: () => quickCaptureController?.show("feed"),
    showMainWindow: () => {
      showMainWindow();
    },
  });
  recordSmoke("app-ready");
  applyApplicationMenu();
  createWindow();

  if (!isSmokeTest) {
    setTimeout(
      () => commitLeftoverRecordingsAfterStartup(mediaCapture, leftoverRecordingsCreatedBefore),
      LEFTOVER_RECORDINGS_STARTUP_DELAY_MS,
    ).unref?.();
    setTimeout(
      () => void automaticSnapshotBackup?.run("startup"),
      AUTOMATIC_BACKUP_STARTUP_DELAY_MS,
    ).unref?.();
    // 配布した版だけで走らせる。開発中の起動（npm run dev・bench:desktop・audit）は本物の DB や
    // その写しを開くことがあり、Theme の storage_root は本物の同期先を指したままなので、
    // 本物の AI Pack を本物のごみ箱へ移してしまう。
    if (app.isPackaged) {
      const cleanupRepository = workspaceRepository;
      setTimeout(
        () =>
          void runRetiredOutputCleanupOnce({
            repository: cleanupRepository,
            trash: (filePath) => shell.trashItem(filePath),
            log: (level, message) => logMain(level, "retired-output-cleanup", message),
          }),
        RETIRED_OUTPUT_CLEANUP_STARTUP_DELAY_MS,
      ).unref?.();
    }
    // 切った機能の記録の控え（#755 の決まり 4。Knowledge・文字起こし・保存した絞り込み・待ち）。
    // 配布した版と、検証用の場所を指定した開発中の起動（TASKEN_DEV_USER_DATA_DIR）だけで走らせる。
    // 場所を指定しない開発中の起動や bench は本物の DB やその写しを開くことがあり、同期ルートは
    // 本物を指したままなので、そこへは書かず、済んだ印も付けない（配布した版が最初の起動で書き出す）。
    // 検証用の起動でも、DB の同期ルートの設定は本物の写しでありうるので、userData だけに書く。
    // 待ちを Task に写す（#755 束7）のも同じ起動だけで、書き出しの前に行う。写す前に DB の控えを取る。
    if (app.isPackaged || process.env.TASKEN_DEV_USER_DATA_DIR) {
      const exportRepository = workspaceRepository;
      const exportBackup = automaticSnapshotBackup;
      const exportSync = sharedFolderSyncService;
      // 同期される記録の中のパスをルート相対にする（#803 段 6・#814）。待ちの変換と同じ
      // 起動・同じ控え・同じ追いつき判定で走らせる。変換はこの端末のルートで始まる記録
      // だけが対象で、物理ファイルは動かさない。
      const pathRelativizationRepository: PathRelativizationRepository = {
        list: (type) => exportRepository.list(type) as Record<string, unknown>[],
        get: (type, id, includeDeleted) =>
          exportRepository.get(type, id, includeDeleted) as Record<string, unknown> | null,
        syncHead: (type, id) => exportRepository.syncHead(type, id),
        rootDirectory: () => String(exportRepository.readPreference("artifactDirectory") || ""),
        applyPathRelativization: (type, entity, fixedRevisionId) =>
          exportRepository.applyPathRelativization(type, entity, fixedRevisionId) as Record<
            string,
            unknown
          > | null,
        readRetiredExportMark: (name) => exportRepository.readRetiredExportMark(name),
        markRetiredExportDone: (name, value) => exportRepository.markRetiredExportDone(name, value),
      };
      const agentSessionFoldRepository: AgentSessionFoldRepository = {
        list: (type, includeDeleted) =>
          exportRepository.list(type, includeDeleted) as Record<string, unknown>[],
        get: (type, id, includeDeleted) =>
          exportRepository.get(type, id, includeDeleted) as Record<string, unknown> | null,
        agentSessionRetirementTargets: () => exportRepository.agentSessionRetirementTargets(),
        foldAgentSessions: (records, targets) =>
          exportRepository.foldAgentSessions(records, targets),
        readRetiredExportMark: (name) => exportRepository.readRetiredExportMark(name),
        markRetiredExportDone: (name, value) => exportRepository.markRetiredExportDone(name, value),
      };
      // 同期がほかの端末に追いついていなければ写さず、5 分ごとに 1 時間まで確かめ直す
      // （その後は次の起動）。書き出しは毎回、写した後（写さなかった時も）に流す。
      const convertWaitingsThenExport = async (attempt: number) => {
        const result = await runWaitingConversionOnce({
          repository: exportRepository,
          backup: async () => (exportBackup ? exportBackup.createRetirementCopy() : null),
          isCaughtUp: async () => (exportSync ? exportSync.caughtUpForDerivedWrites() : true),
          log: (level, message) => logMain(level, "retired-waiting", message),
        });
        // 写していない待ちが残る時は、設定の同期の欄に数と理由を出す（黙って画面から消さない）。
        exportSync?.reportUnconvertedWaitings(unconvertedWaitingsFrom(result));
        // 工程表の plan_node / plan_dependency を Task (task_kind: period | milestone) へ写す（#883）。
        const planNodeResult = await runPlanNodeConversionOnce({
          repository: exportRepository,
          backup: async () => (exportBackup ? exportBackup.createRetirementCopy() : null),
          isCaughtUp: async () => (exportSync ? exportSync.caughtUpForDerivedWrites() : true),
          log: (level, message) => logMain(level, "retired-plan-node", message),
        });
        runRetiredExportsOnce({
          repository: exportRepository,
          userDataDirectory: app.getPath("userData"),
          syncRoot: app.isPackaged
            ? String(exportRepository.readPreference("artifactDirectory") || "")
            : null,
          log: (level, message) => logMain(level, "retired-export", message),
        });
        const relativization = await runPathRelativizationOnce({
          repository: pathRelativizationRepository,
          backup: async () => (exportBackup ? exportBackup.createRetirementCopy() : null),
          isCaughtUp: async () => (exportSync ? exportSync.caughtUpForDerivedWrites() : true),
          log: (level, message) => logMain(level, "path-relativization", message),
        });
        // 古い AI の作業ログを新しい記録へ畳み、会話とその案・来歴を退かせる（#751 PR 4）。
        // 同じ起動・同じ控え・同じ追いつき判定で走らせる。ファイルは次の起動で縮める。
        const fold = await runAgentSessionFoldOnce({
          repository: agentSessionFoldRepository,
          backup: async () => (exportBackup ? exportBackup.createRetirementCopy() : null),
          isCaughtUp: async () => (exportSync ? exportSync.caughtUpForDerivedWrites() : true),
          log: (level, message) => logMain(level, "agent-session-fold", message),
        });
        if (
          (result.state === "not_caught_up" ||
            planNodeResult.state === "not_caught_up" ||
            relativization.state === "not_caught_up" ||
            fold.state === "not_caught_up") &&
          attempt < WAITING_CONVERSION_RETRIES
        )
          setTimeout(
            () => void convertWaitingsThenExport(attempt + 1),
            WAITING_CONVERSION_RETRY_MS,
          ).unref?.();
      };
      setTimeout(
        () => void convertWaitingsThenExport(0),
        RETIRED_OUTPUT_CLEANUP_STARTUP_DELAY_MS,
      ).unref?.();
    }
    sharedFolderSyncService.start();
    trayController.setup();
    reminderController.start();
    const directHandlers: Record<(typeof DIRECT_SHORTCUT_DEFINITIONS)[number]["id"], () => void> = {
      "quick-capture": () => quickCaptureController?.show("feed"),
      "today-task": () => quickCaptureController?.show("today-task"),
      "done-task": () => quickCaptureController?.show("done-task"),
      "micro-memo": () => quickCaptureController?.show("micro-memo"),
    };
    for (const definition of DIRECT_SHORTCUT_DEFINITIONS) {
      globalShortcut.register(definition.accelerator, directHandlers[definition.id]);
    }
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  console.warn("Tasken is already running. Reusing the existing application instance.");
  app.quit();
} else {
  app.on("second-instance", () => {
    if (app.isReady()) showMainWindow();
  });
  void startDesktopApp().catch(async (error: unknown) => {
    await desktopComposition?.stopSafely((stopError) =>
      logMain("warn", "tasken-core", "起動失敗後にloopback hostを停止できませんでした", stopError),
    );
    desktopComposition = null;
    console.error("Tasken failed to start.", error);
    recordSmoke("startup-failed", { error: String(error) });
    app.exit(1);
  });
}

app.on("window-all-closed", () => {
  // トレイ常駐中はメインウィンドウを閉じてもアプリを終了しない
  if (process.platform === "darwin") return;
  if (trayController?.isActive()) return;
  app.quit();
});

app.on("before-quit", (event) => {
  if (appQuitApproved) {
    sharedFolderSyncService?.stop();
    agentLogSyncService?.stopAgentLogSync();
    gitWorklogService?.stop();
    return;
  }
  event.preventDefault();
  if (appFlushPending) return;
  appFlushPending = true;
  void Promise.all(rendererWindowsForAppFlush().map((window) => requestRendererFlush(window))).then(
    async (results) => {
      appFlushPending = false;
      if (results.some((ok) => !ok)) {
        console.warn("終了前flushが完了しなかったため、アプリを終了しませんでした。");
        // 終了しないまま使い続けると、次の起動で、戻す前の控えより後の変更ごと差し替わる。
        if (restoreRelaunchPending) {
          restoreRelaunchPending = false;
          cancelStagedRestore(app.getPath("userData"));
        }
        return;
      }
      await desktopComposition?.stopSafely((error) =>
        logMain("warn", "tasken-core", "loopback hostを停止できませんでした", error),
      );
      desktopComposition = null;
      // 作成途中のバックアップは止めて一時ファイルを片付ける（数百MBの作りかけを残さない）。
      await automaticSnapshotBackup?.cancel();
      appQuitApproved = true;
      // portable版は展開先のexeで動いているので、起動し直す先は元のexeにする。
      // TASKEN_NO_RELAUNCH は画面の確認用（確認の台本が自分で起動し直す）。
      if (restoreRelaunchPending && process.env.TASKEN_NO_RELAUNCH !== "1") {
        app.relaunch(
          process.env.PORTABLE_EXECUTABLE_FILE
            ? { execPath: process.env.PORTABLE_EXECUTABLE_FILE }
            : undefined,
        );
      }
      app.quit();
    },
  );
});

app.on("will-quit", () => {
  reminderController?.stop();
  globalShortcut.unregisterAll();
  if (smokeQuitWatchdog) {
    clearTimeout(smokeQuitWatchdog);
    smokeQuitWatchdog = null;
  }
  if (pendingSmokeQuitResult) {
    const result = pendingSmokeQuitResult;
    pendingSmokeQuitResult = null;
    // will-quit まで届き、開いていた付箋の窓が閉じ終えていれば、終了の経路が詰まらずに通った。
    const stickyQuitClosed = smokeQuitStickyWindow?.isDestroyed() === true;
    smokeQuitStickyWindow = null;
    recordSmoke(stickyQuitClosed ? "restart-ready" : "quit-failed", {
      ...result,
      stickyQuitClosed,
    });
  }
});
