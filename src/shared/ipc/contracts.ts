export interface CapturedTaskFocusRequest {
  requestId: string;
  taskId: string;
}
export interface CapturedTaskSubmission {
  id: string;
  issuedAt: string;
}
import type {
  Entity,
  EntityType,
  DocumentSaveRequest,
  SaveOperation,
  SaveOptions,
  Workspace,
  WorkspaceMeta,
} from "../types/workspace";
import type { ActivityEventsQuery, CanonicalRootStatusMap } from "../types/workspace";
import type {
  MemoStickyColor,
  MemoStickyTargetRequest,
  MemoStickyThemeRequest,
} from "../memoPresentation";
import type {
  ArtifactFileImportRequest,
  ArtifactFileImportResult,
  MarkdownImageAttachmentRequest,
  MarkdownImageAttachmentResult,
} from "../attachments";
import type {
  MarkdownFileExportRequest,
  MarkdownFileExportResult,
  MarkdownPdfExportRequest,
  MarkdownPdfExportResult,
} from "../fileExport";
import type { SketchExportRequest, SketchExportResult } from "../sketchExport";
import type {
  MermaidPowerPointPptxExportRequest,
  MermaidPowerPointPptxExportResult,
  MermaidPowerPointSvgExportRequest,
  MermaidPowerPointSvgExportResult,
  MermaidSvgClipboardRequest,
  MermaidSvgClipboardResult,
} from "../mermaidPowerPoint";
import type {
  ImageClipboardRequest,
  SlideTimelineExportRequest,
  SlideTimelineExportResult,
} from "../slideTimelineExport";
import type { WebArtifactExecutionPolicy } from "../webArtifact.mjs";
import type { RootRelativePathRef } from "../rootRelativePath.mjs";
import type {
  GitWorklogCheckoutErrorCode,
  GitWorklogCheckoutRequest,
  GitWorklogCommit,
  GitWorklogFetchItemResult,
  GitWorklogManifest,
  GitWorklogRepoBranches,
} from "../gitWorklogTypes.ts";
import type { CommandEnvelope, CommandReceipt } from "../applicationCommand";
import type {
  AudioCaptureCancelRequest,
  AudioCaptureCommitRequest,
  AudioCaptureCommitResult,
  AudioCapturePrepareRequest,
  AudioCapturePrepareResult,
  AudioCapturePrepared,
  MediaArtifactInspection,
  MediaArtifactOpenRequest,
  VideoImportCommitRequest,
  VideoImportCommitResult,
  VideoImportPrepareRequest,
  VideoImportPrepareResult,
  VideoImportPrepared,
} from "../mediaCapture";
import { LEGACY_TASK_IPC_CHANNELS } from "../compatibility/taskIpc.ts";
import type { TaskCapability } from "../contracts/task/public.ts";
import type {
  MobileGatewayDiagnostics,
  MobileGatewayDevice,
  MobileGatewayPairingTicket,
} from "../mobileGatewayIpc.ts";

export const IPC = {
  workspaceLoad: "workspace:load",
  agentLogSetup: "agent-log:setup",
  agentLogProbe: "agent-log:probe",
  agentLogConfigure: "agent-log:configure",
  agentLogRemove: "agent-log:remove",
  agentLogBackground: "agent-log:background",
  agentLogSync: "agent-log:sync",
  agentLogCancel: "agent-log:cancel",
  workspaceBootstrap: "workspace:bootstrap",
  workspaceMeta: "workspace:meta",
  mobileGatewayDiagnostics: "mobile-gateway:diagnostics",
  mobileGatewayIssuePairing: "mobile-gateway:issue-pairing",
  mobileGatewayCancelPairing: "mobile-gateway:cancel-pairing",
  mobileGatewayRevokeDevice: "mobile-gateway:revoke-device",
  taskCommand: LEGACY_TASK_IPC_CHANNELS.command,
  taskQuery: LEGACY_TASK_IPC_CHANNELS.query,
  taskChanged: LEGACY_TASK_IPC_CHANNELS.changed,
  activityCanonicalRootStatus: "activity:canonical-root-status",
  activityEvents: "activity:events",
  activityOpenCanonicalRef: "activity:open-canonical-ref",
  preferenceGet: "preference:get",
  preferenceSet: "preference:set",
  viewPreferenceGet: "view-preference:get",
  viewPreferenceSet: "view-preference:set",
  viewPreferenceChanged: "view-preference:changed",
  clipboardWriteText: "clipboard:write-text",
  clipboardWriteHtml: "clipboard:write-html",
  clipboardWriteImage: "clipboard:write-image",
  clipboardWriteSvg: "clipboard:write-svg",
  clipboardWriteRecordCounts: "clipboard:write-record-counts",
  fileOpen: "file:open",
  fileShowInFolder: "file:show-in-folder",
  filePathExists: "file:path-exists",
  fileReadPreview: "file:read-preview",
  dialogChooseDirectory: "dialog:choose-directory",
  dialogChooseFiles: "dialog:choose-files",
  markdownImageSave: "markdown-image:save",
  artifactFilesImport: "artifact:files-import",
  artifactWebPreview: "artifact:web-preview",
  feedLinkPreview: "feed:link-preview",
  audioCapturePrepare: "audio-capture:prepare",
  audioCaptureListPrepared: "audio-capture:list-prepared",
  audioCaptureCommit: "audio-capture:commit",
  audioCaptureCancel: "audio-capture:cancel",
  videoImportPrepare: "video-import:prepare",
  videoImportListPrepared: "video-import:list-prepared",
  videoImportCommit: "video-import:commit",
  videoImportCancel: "video-import:cancel",
  mediaArtifactOpenExternal: "media-artifact:open-external",
  mediaArtifactInspect: "media-artifact:inspect",
  appReload: "app:reload",
  appUpdateCheck: "app:update-check",
  appReleasePageOpen: "app:release-page-open",
  appTitleBarTheme: "app:titlebar-theme",
  appFlushRequested: "app:flush-requested",
  appFlushAck: "app:flush-ack",
  appPerformanceDiagnosticsEnabled: "app:performance-diagnostics-enabled",
  appPerformanceReport: "app:performance-report",
  mcpBridgeInfo: "mcp:bridge-info",
  memoStickyLoad: "memo-sticky:load",
  memoStickyCreate: "memo-sticky:create",
  memoStickySave: "memo-sticky:save",
  memoStickyCopy: "memo-sticky:copy",
  memoStickyClose: "memo-sticky:close",
  memoStickyMinimize: "memo-sticky:minimize",
  memoStickySetTarget: "memo-sticky:set-target",
  memoStickySetColor: "memo-sticky:set-color",
  memoStickySetTheme: "memo-sticky:set-theme",
  memoStickyThemeChanged: "memo-sticky:theme-changed",
  memoStickyToggleTargetsVisibility: "memo-sticky:toggle-targets-visibility",
  memoStickySetAlwaysOnTop: "memo-sticky:set-always-on-top",
  memoStickyIsAlwaysOnTop: "memo-sticky:is-always-on-top",
  memoStickyOpenInMain: "memo-sticky:open-in-main",
  memoStickyArchive: "memo-sticky:archive",
  memoStickyDelete: "memo-sticky:delete",
  satelliteWindowState: "satellite-window:state",
  entityList: "entity:list",
  entityGet: "entity:get",
  entitySave: "entity:save",
  entitySaveMany: "entity:save-many",
  aiItemSeen: "ai-item:seen",
  aiBatchSeen: "ai-batch:seen",
  aiDirectUndo: "ai-direct:undo",
  documentSave: "document:save",
  workLogRecord: "work-log:record",
  entityRemove: "entity:remove",
  entityRestore: "entity:restore",
  automaticSnapshotStatus: "automatic-snapshot:status",
  automaticSnapshotConfigure: "automatic-snapshot:configure",
  automaticSnapshotRun: "automatic-snapshot:run",
  backupList: "backup:list",
  backupChooseFile: "backup:choose-file",
  backupPreview: "backup:preview",
  backupRestore: "backup:restore",
  backupLastRestore: "backup:last-restore",
  backupDismissLastRestore: "backup:dismiss-last-restore",
  taskenRootStatus: "tasken-root:status",
  taskenRootOutsideNotice: "tasken-root:outside-notice",
  taskenRootDismissOutsideNotice: "tasken-root:dismiss-outside-notice",
  taskenViewStatus: "tasken-view:status",
  taskenViewTakeOver: "tasken-view:take-over",
  taskenViewRebuild: "tasken-view:rebuild",
  gitWorklogRead: "git-worklog:read",
  gitWorklogStatus: "git-worklog:status",
  gitWorklogUpdate: "git-worklog:update",
  gitWorklogFetch: "git-worklog:fetch",
  gitWorklogListBranches: "git-worklog:list-branches",
  gitWorklogCheckout: "git-worklog:checkout",
  gitWorklogReadConfig: "git-worklog:read-config",
  gitWorklogWriteConfig: "git-worklog:write-config",
  gitWorklogChanged: "git-worklog:changed",
  sharedSyncStatus: "shared-sync:status",
  sharedSyncConfigure: "shared-sync:configure",
  sharedSyncDisable: "shared-sync:disable",
  sharedSyncNow: "shared-sync:now",
  sharedSyncRepublish: "shared-sync:republish",
  sharedSyncRelocate: "shared-sync:relocate",
  sharedSyncResolve: "shared-sync:resolve",
  connectionsSnapshot: "connections:snapshot",
  sharedSyncHandover: "shared-sync:handover",
  sharedSyncCancelHandover: "shared-sync:cancel-handover",
  markdownFileExport: "markdown-file:export",
  markdownPdfExport: "markdown-pdf:export",
  sketchExport: "sketch:export",
  maintenanceMarkdownExport: "maintenance:export-markdown",
  slideTimelineExport: "slide-timeline:export",
  mermaidSvgExport: "mermaid:svg-export",
  mermaidPptxExport: "mermaid:pptx-export",
  applicationCommand: "application:command",
  applicationCommandBatch: "application:command-batch",
  conversationContextPreview: "conversation-context:preview",
  conversationContextPublish: "conversation-context:publish",
  conversationContextRemove: "conversation-context:remove",
  workspaceChanged: "workspace:changed",
  quickCaptureSave: "quick-capture:save",
  quickCaptureFocus: "quick-capture:focus",
  capturedTaskFocusOpen: "workspace:captured-task-focus-open",
  capturedTaskFocusResult: "workspace:captured-task-focus-result",
  quickCapturePreviewDue: "quick-capture:preview-due",
  quickCaptureOpenTask: "quick-capture:open-task",
  quickCaptureExternalPrompt: "quick-capture:external-prompt",
  quickCaptureExternalImport: "quick-capture:external-import",
  quickCaptureResize: "quick-capture:resize",
  quickCaptureHide: "quick-capture:hide",
  quickCaptureShown: "quick-capture:shown",
  quickCaptureHidden: "quick-capture:hidden",
  quickCaptureTheme: "quick-capture:theme",
  quickCaptureThemes: "quick-capture:themes",
  noteWindowOpen: "note-window:open",
  noteWindowListOpen: "note-window:list-open",
  noteWindowReturnToMain: "note-window:return-to-main",
  noteWindowOpenInMain: "note-window:open-in-main",
  noteWindowClose: "note-window:close",
  noteWindowFlushRequested: "note-window:flush-requested",
  noteWindowFlushAck: "note-window:flush-ack",
  noteWindowOpenChanged: "note-window:open-changed",
  workspaceOpenNote: "workspace:open-note",
  workspaceOpenMemo: "workspace:open-memo",
  workspaceNavigate: "workspace:navigate",
  workspaceOpenTaskDetail: "workspace:open-task-detail",
} as const;

export interface WorkspaceChangePayload {
  type?: EntityType;
  entity?: Entity;
  entities?: Array<{ type: EntityType; entity: Entity }>;
  canonical_root_status?: CanonicalRootStatusMap;
  /** 付箋autosaveのresponseより先に届く自己通知をrequestへ束縛する。 */
  memoStickySave?: MemoStickySaveSource;
}

export interface RendererFlushRequest {
  requestId: string;
  noteId?: string;
}

/** 固定kindと数値だけ。操作内容や画面の文字列は載せない（#481）。 */
export interface RendererPerformanceReport {
  kind: "long_task" | "event_loop_lag";
  duration_ms: number;
  heap_used_mb?: number;
}

export interface RendererFlushAck {
  requestId: string;
  ok: boolean;
}

export interface ViewPreferenceEnvelope {
  schemaVersion: 1;
  revision: number;
  values: Record<string, { schemaVersion: number; value: unknown }>;
}

export interface ViewPreferenceChange {
  id: string;
  scopeKey: string;
  schemaVersion: number;
  value: unknown;
  revision: number;
}

export interface SatelliteWindowStatePayload {
  openMemoIds: string[];
  stickyMemoIds: string[];
  alwaysOnTopMemoIds: string[];
}

export interface AppUpdateCheckResult {
  status: "available" | "current" | "error";
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseUrl: string;
  publishedAt?: string;
  error?: string;
}

export type McpCoreWriteProfile =
  "full" | "proposals" | "read-only" | "partial" | "create-only" | "unknown";

/**
 * 本人が設定（AI & Context）で、ローカルのAI（Claude Codeなど）に直接の書き込みを許したか。
 * 既定は無効。Desktop Coreは要求のたびにこの値を読む（切り替えてもCoreを作り直さない）。
 */
export const AI_DIRECT_WRITE_PREFERENCE = "aiDirectWriteEnabled";

export interface McpBridgeInfo {
  command: string;
  args: string[];
  configJson: string;
  pendingProposalCount: number;
  transport: "stdio-core";
  packaged: boolean;
  coreStatus: "available" | "unavailable" | "unknown";
  coreApiVersion?: string;
  coreCapabilityCount?: number;
  /** Coreの書き込み公開範囲。Core停止時は unknown。 */
  coreWriteProfile?: McpCoreWriteProfile;
  coreErrorCode?: string;
  coreErrorMessage?: string;
  coreNextAction?: string;
  latestProposalId?: string;
  latestProposalAt?: string;
}

export function createMcpBridgeInfo(input: {
  args: string[];
  pendingProposalCount: number;
  packaged: boolean;
  coreStatus?: McpBridgeInfo["coreStatus"];
  coreApiVersion?: string;
  coreCapabilityCount?: number;
  coreWriteProfile?: McpCoreWriteProfile;
  coreErrorCode?: string;
  coreErrorMessage?: string;
  coreNextAction?: string;
  latestProposalId?: string;
  latestProposalAt?: string;
}): McpBridgeInfo {
  const command = "node";
  const server = {
    command,
    args: input.args,
    // Packaged settings must not inherit a development profile from the AI client.
    // An empty override keeps the config portable and lets each Windows account
    // resolve its own default `%APPDATA%/tasken` profile.
    ...(input.packaged ? { env: { TASKEN_USER_DATA_DIR: "" } } : {}),
  };
  return {
    command,
    args: [...input.args],
    configJson: JSON.stringify({ mcpServers: { tasken: server } }, null, 2),
    pendingProposalCount: input.pendingProposalCount,
    transport: "stdio-core",
    packaged: input.packaged,
    coreStatus: input.coreStatus || "unknown",
    ...(input.coreApiVersion ? { coreApiVersion: input.coreApiVersion } : {}),
    ...(input.coreCapabilityCount === undefined
      ? {}
      : { coreCapabilityCount: input.coreCapabilityCount }),
    ...(input.coreWriteProfile ? { coreWriteProfile: input.coreWriteProfile } : {}),
    ...(input.coreErrorCode ? { coreErrorCode: input.coreErrorCode } : {}),
    ...(input.coreErrorMessage ? { coreErrorMessage: input.coreErrorMessage } : {}),
    ...(input.coreNextAction ? { coreNextAction: input.coreNextAction } : {}),
    ...(input.latestProposalId ? { latestProposalId: input.latestProposalId } : {}),
    ...(input.latestProposalAt ? { latestProposalAt: input.latestProposalAt } : {}),
  };
}

export async function copyMcpBridgeConfig(
  copyText: (text: string) => Promise<boolean>,
  info: McpBridgeInfo,
): Promise<void> {
  await copyText(info.configJson);
}

export type ConversationContextScope = "full" | "selected_turns";

export interface ConversationContextPreviewRequest {
  conversationId: string;
  scope?: ConversationContextScope;
  selectedMessageIndexes?: number[];
}

export interface ConversationContextPreviewResult {
  conversationId: string;
  themeId: string;
  storageRootId: string;
  relativePath: string;
  plannedPublishedAt: string;
  scope: ConversationContextScope;
  selectedMessageIndexes: number[];
  messageCount: number;
  sourceMessageCount: number;
  publicationState: string;
  dirty: boolean;
  allowed: boolean;
  locationStatus: string;
  content: string;
  contentHash: string;
  sourceRevision: string;
  exclusions: Array<{ kind: string; message_index: number; role: string }>;
  warnings: string[];
  blockingReasons: string[];
  sourceUrl: string;
  theme: { id: string; title: string };
  summary: string;
  freshness: string;
  authority: string;
}

export interface ConversationContextPublishRequest extends ConversationContextPreviewRequest {
  scope: ConversationContextScope;
  selectedMessageIndexes: number[];
  expectedContentHash: string;
  plannedPublishedAt: string;
}

export interface ConversationContextPublishResult {
  conversationId: string;
  themeId: string;
  publicationState: string;
  dirty: boolean;
  written: boolean;
  contentHash?: string;
  error?: string;
  warning?: string;
}

export interface ConversationContextRemoveRequest {
  conversationId: string;
}

export interface ConversationContextRemoveResult {
  conversationId: string;
  themeId: string;
  publicationState: string;
  removed: boolean;
  warning?: string;
}

export interface SharedSyncConflict {
  id: string;
  entityType: EntityType;
  entityId: string;
  localRevisionId: string;
  incomingRevisionId: string;
  local: Entity;
  incoming: Entity;
  incomingDeviceId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedSyncStatus {
  enabled: boolean;
  directory: string;
  workspaceId: string;
  deviceId: string;
  state: "off" | "idle" | "syncing" | "conflict" | "error";
  lastSyncedAt: string;
  lastError: string;
  pendingCount: number;
  conflictCount: number;
  conflicts: SharedSyncConflict[];
  markdownImageCount: number;
  lastMarkdownImagesPublished: number;
  lastMarkdownImagesReceived: number;
  waitingFor: { deviceId: string; sequence: number } | null;
  waitingImage: { deviceId: string; fileName: string } | null;
  lastAutoRepublished: number;
  /**
   * まだ Task に写していない待ち（#755 束7）。写せていない時だけ数と理由を持ち、無ければ null。
   * sync_behind: 同期がほかの端末に追いついていない。backup_failed: 写す前の控えを作れなかった。
   * write_failed: 書けなかった（次の起動でやり直す）。
   */
  unconvertedWaitings: UnconvertedWaitings | null;
  /** この端末が作った差分のうち、本体の確定（連番）がまだ届いていない数（#841）。 */
  unconfirmedCount: number;
  /** 確定の受け渡しを止めている理由（知らせの食い違い・読み書きの失敗）。無ければ空。記録の同期は続く。 */
  confirmationError: string;
  /** 前の確定の知らせが届くのを待っている間の説明（同期ソフトが運び終えるまで）。無ければ空。 */
  confirmationWaiting: string;
  /** 本体として、競合の候補（本人の選択待ちの記録への差分）の確定を保留している数（#842）。 */
  heldForConflictCount: number;
  /** 本体が止まっているか（本体以外の端末から、本体の status.json が 30 分来ていない。#842）。 */
  primaryOffline: boolean;
  /** 本体の status.json の時刻（最後に来た時刻）。本体でない端末だけ。分からなければ空。 */
  primaryLastSeenAt: string;
  /** 本体の引っ越し（#843）の様子。 */
  handover: SharedSyncHandover;
  /** この端末の同期権限（#838）。同期フォルダの本体の指定と自分の端末 ID を、その場で比べた結果。 */
  authority: SyncAuthority;
}

/**
 * standalone: 同期を使っていない（自分が本体）。designated: 指定がこの端末。other: 指定が別の端末。
 * undesignated: まだ誰も指定されていない。unknown: 指定が読めない・壊れている。
 * superseded: 前に見たより古い世代の指定に戻された（信じない）。
 */
export interface SyncAuthority {
  primary: boolean;
  reason: "standalone" | "designated" | "other" | "undesignated" | "unknown" | "superseded";
  /** 指定されている本体の端末 ID。分からなければ空。 */
  primaryDeviceId: string;
  /** 本体の指定の世代番号。指定が無ければ 0。 */
  epoch: number;
  /** この世代の本体が引き継いだ確定の連番の最大（#841・#843）。無ければ 0。 */
  handoverSeq: number;
}

/** 同期フォルダに参加している端末（自分を含む。#840）。status.json が読めない端末は null の欄がある。 */
export interface SyncPeerDevice {
  deviceId: string;
  self: boolean;
  /** status.json の role（実行形態）。読めなければ null。 */
  runtime: "desktop" | "headless" | null;
  /** その端末が公開した最後の連番。 */
  publishedThrough: number | null;
  /** その端末の status.json の時刻（最後に来た時刻）。 */
  at: string | null;
  /** この端末がその端末の差分をどこまで取り込んだか。自分の行は null。 */
  receivedThrough: number | null;
  /** その端末が本体として、競合の候補の確定を保留している数（#842）。 */
  heldForConflict: number;
}

/** AI の作業を書いた AI ごとの、最後に書いた時刻と件数（#840）。 */
export interface AgentWorkWriterSummary {
  clientKind: string;
  writtenBy: string;
  clientLabel: string | null;
  lastAt: string;
  count: number;
}

export interface ConnectionsSnapshot {
  peers: SyncPeerDevice[];
  aiWriters: AgentWorkWriterSummary[];
}

/**
 * none: 引っ越しの途中ではない。requested: この端末が依頼して、今の本体の用意と確定を待っている。
 * requested-by-other: ほかの端末への引っ越しの途中。frozen: この端末（今の本体）が用意を書き、
 * 新しい本体に移るまで確定を止めている。
 */
export interface SharedSyncHandover {
  state: "none" | "requested" | "requested-by-other" | "frozen";
  toDeviceId: string;
  /** 何を待っているか。無ければ空。 */
  waiting: string;
  /** 進められない理由。無ければ空。 */
  error: string;
}

export interface UnconvertedWaitings {
  count: number;
  reason: "sync_behind" | "backup_failed" | "write_failed";
}

/** Tasken ルートの性質（#809）。端末ごとに判定し、本人が直せる。 */
export type TaskenRootKind = "cloud" | "nas" | "local";

/** Settings の保存先の節に出す、View（現在形の射影）の状態（#811）。 */
export interface TaskenViewStatus {
  root: string;
  kind: TaskenRootKind | null;
  /** Settings の「この端末で View を書く」（端末ごとの設定）。本体の指定による既定を含む実効値。 */
  writerEnabled: boolean;
  deviceId: string;
  /** 本体に指定されている端末（同期される記録、#812）。指定が無ければ空。 */
  designatedDeviceId: string;
  /** この端末が本体に指定されているか。 */
  isDesignatedDevice: boolean;
  /** 台帳の書き手。まだ誰も書いていなければ空。 */
  writerDeviceId: string;
  /**
   * no-root: ルート未設定。disabled: この端末で書く設定が無い。
   * self: この端末が書き手。other: 別の端末が書き手。none: 書き手がまだいない。
   * invalid: 台帳が読めない（自動では書かない。引き継ぐ・作り直すで書き直せる）。
   */
  writerState: "no-root" | "disabled" | "self" | "other" | "none" | "invalid";
  lastGeneratedAt: string;
  fileCount: number;
  /**
   * 書き手が次に作り直すときの片付け（書き出しと同じ計算、#850）。remove は書き手が
   * 作った物と同期の競合の複製、move は見知らぬファイル（evacuationDirectory へ退避）。
   */
  cleanup: Array<{ path: string; action: "remove" | "move" }>;
  /** View がリンク（symlink・junction）なので片付けをしない。 */
  viewLinked: boolean;
  /** 見知らぬファイルの退避先（{root}/Inbox/View から退避。その下に日付のフォルダ）。 */
  evacuationDirectory: string;
  /** 最近退避したファイル（to は root からの相対）。新しい順。 */
  recentlyMoved: Array<{ from: string; to: string; at: string }>;
  /** 今の View を最後に書いた端末（index.md の publisher_device、#851）。無い・読めなければ空。 */
  publisherDeviceId: string;
  /**
   * この起動での最後の書き出し。status は written / unchanged のほか、
   * foreign-newer（別の端末がより新しい到達点で書いていたので止めた、#851）・
   * index-unreadable（index.md を読めないので止めた）・other-writer・not-enabled など。
   */
  lastRun: {
    at: string;
    reason: string;
    status: string;
    written: number;
    deleted: number;
    moved?: number;
    failures?: number;
    /** 書き手でない端末からの補い（今すぐ書き出す）。 */
    standIn?: boolean;
    viewLinked?: boolean;
    blockedBy?: TaskenViewBlockedBy;
    error?: string;
  } | null;
}

/** フェイルセーフで止めた相手（#851）。ahead は相手の連番がこちらより進んでいる端末。 */
export interface TaskenViewBlockedBy {
  publisherDevice: string;
  ahead: Array<{ deviceId: string; theirs: number; ours: number }>;
}

/** View の生成 1 回の結果（引き継ぎ・作り直しの応答）。 */
export interface TaskenViewRunResult {
  status: string;
  written: string[];
  deleted: string[];
  moved: Array<{ from: string; to: string }>;
  /** 片付けで消せなかった・移せなかったファイル（作り直しは止めない）。 */
  failures: Array<{ path: string; action: string; error: string }>;
  viewLinked?: boolean;
  blockedBy?: TaskenViewBlockedBy;
  error?: string;
}

/**
 * git 作業ログの対象リポ 1 件（#835）。プロファイルごとの設定ファイルに書く。
 * hostKind と baseUrl は空なら remote の URL から推定する（読み取り器の決まり）。
 */
export interface GitWorklogRepoEntry {
  /** clone の場所（絶対パス）。 */
  path: string;
  name: string | null;
  /** unknown はリンクを作らない指定。 */
  hostKind: "github" | "gitlab" | "unknown" | null;
  baseUrl: string | null;
  /**
   * 同期フォルダの {root}/Logs/git にも書き出す（#854）。既定は出さない（コミットには仕事の事情がそのまま入る）。
   * 設定ファイルでは true のときだけ書く。
   */
  syncExport: boolean;
}

export interface GitWorklogConfig {
  /** 対象期間（日）。空なら既定の 90 日。 */
  windowDays: number | null;
  repos: GitWorklogRepoEntry[];
}

export interface GitWorklogConfigState {
  configPath: string;
  /** 設定ファイルがまだ無い（登録していない）なら false。 */
  exists: boolean;
  config: GitWorklogConfig;
  /** 設定ファイルを読めないときの理由。config は空になる。 */
  error: string | null;
}

// 射影の形（manifest・コミット）は src/shared/gitWorklogTypes.ts が持つ（画面と書き出しの共通の読み方が
// shared から使うため。shared は ipc に依存できない）。IPC の呼び手はここから使える。
export type {
  GitWorklogBranchEntry,
  GitWorklogCheckoutErrorCode,
  GitWorklogCheckoutRequest,
  GitWorklogCommit,
  GitWorklogFetchItemResult,
  GitWorklogManifest,
  GitWorklogManifestRepo,
  GitWorklogReference,
  GitWorklogRepoBranches,
  GitWorklogWorktreeState,
} from "../gitWorklogTypes.ts";

/**
 * View が読む射影（#835）。更新の最中に読むと、更新の前の射影が返る（updating=true）。
 * empty: まだ作っていない／キャッシュを消した。unsupported-schema: 本体の知らない版の射影。
 * invalid: manifest を読めない。どれも例外にせず、ここに出す。
 */
export interface GitWorklogProjection {
  state: "empty" | "ready" | "unsupported-schema" | "invalid";
  updating: boolean;
  manifest: GitWorklogManifest | null;
  /** 全リポのコミット。作者日時の新しい順。 */
  commits: GitWorklogCommit[];
  /** 読めなかった行の数（壊れた行は飛ばして残りを返す）。 */
  skippedLines: number;
}

/** 全部を作り直した理由。manual: 本人の強制、schema: 版数の不一致、window: 対象期間を広げた。 */
export type GitWorklogFullRegeneration = "manual" | "schema" | "window";

export interface GitWorklogTargetRun {
  targetId: string;
  outcome: "ok" | "failed" | "skipped";
  fullRegeneration: GitWorklogFullRegeneration | null;
  /** 読み取り器の要約（CLI が標準出力に出す 1 行）。 */
  summary: {
    repos: number;
    ok: number;
    failed: number;
    generated: number;
    skipped: number;
    duplicates: number;
    commits: number;
  } | null;
  /**
   * not-configured: 設定ファイルが無い。reader-unavailable: 読み取り器を起動できない。
   * config-invalid: 設定ファイルが不正。timeout: 時間の上限を超えた。
   * schema-unsupported: 本体の知らない版を書いた。failed: その他。
   */
  errorCode: string | null;
  error: string | null;
}

/**
 * 同期フォルダへの書き出し（#854）の 1 回。
 * off: 出すリポが無い。no-root: Tasken ルートが無い。not-writer: この端末は View の書き手でない。
 */
export interface GitWorklogExportRun {
  state: "off" | "no-root" | "not-writer" | "ok" | "failed";
  /** {root}/Logs/git。ルートが無ければ null。 */
  directory: string | null;
  /** 書いたファイルの数（変わらなかったファイルは数えない）。 */
  written: number;
  /** 書き出したリポの数。 */
  repos: number;
  error: string | null;
  finishedAt: string;
}

export interface GitWorklogRun {
  reason: string;
  startedAt: string;
  finishedAt: string;
  targets: GitWorklogTargetRun[];
  /** 同期フォルダへの書き出し。書き出しを持たない組み立て（試験など）では null。 */
  export: GitWorklogExportRun | null;
}

export interface GitWorklogStatus {
  /** 設定ファイルがあり、リポが 1 件以上ある。 */
  configured: boolean;
  running: boolean;
  configPath: string;
  /** View が読む置き場。 */
  viewTarget: { id: string; outDir: string };
  lastRun: GitWorklogRun | null;
  /** 同期フォルダへの書き出しの行き先と、この端末が書くか（View の書き手か）。書き出しを持たなければ null。 */
  exportTarget: { directory: string | null; writer: boolean } | null;
}

/** fetch 実行＋射影更新の結果（#885）。 */
export interface GitWorklogFetchResult {
  results: GitWorklogFetchItemResult[];
  status: GitWorklogStatus;
}

/** ブランチ切り替えの結果（#885）。危険な状態や失敗時は ok=false で理由を返す。 */
export interface GitWorklogCheckoutResult {
  ok: boolean;
  repoPath: string;
  /** 切り替え後にいるローカルブランチ名（失敗時は null）。 */
  branch: string | null;
  errorCode: GitWorklogCheckoutErrorCode | null;
  error: string | null;
  /** 成功後に射影を更新した状態（失敗時は null）。 */
  status: GitWorklogStatus | null;
}

/** Settings の保存先の節に出す、ルート 1 つと、ルートの外にある場所の一覧（#809）。 */
export interface TaskenRootStatus {
  root: string;
  kindPreference: "auto" | TaskenRootKind;
  detectedKind: TaskenRootKind | null;
  kind: TaskenRootKind | null;
  marker: {
    /** none: ルート未設定。unchecked: 同期に参加する前なので照らしていない。 */
    state: "none" | "ok" | "missing" | "invalid" | "mismatch" | "unchecked";
    workspaceId: string;
    /** 目印を書けなかったときの理由。 */
    error: string;
  };
  exceptions: Array<{
    kind: "sync" | "theme" | "activity" | "backup";
    path: string;
    themeId?: string;
    themeName?: string;
  }>;
  /** ルートが空で同期フォルダだけある端末への候補（同期フォルダの親）。 */
  candidate: string | null;
  /** 同期フォルダを選ぶダイアログの初期位置（{root}/Sync）。 */
  syncDefaultPath: string | null;
  /**
   * 端末間同期の場所（#844）。root: {root}/Sync を使用中。legacy: 旧同期フォルダ（個別の指定）を
   * 使用中。root_default: まだ始めていない（始めるなら {root}/Sync）。needs_root: ルートも同期も未設定。
   */
  sync: {
    path: string;
    source: "root" | "legacy" | "root_default" | "needs_root";
    enabled: boolean;
  };
}

/**
 * この版の最初の起動で一度だけ出す知らせ（#810）。新しい保存に使わなくなったルートの外の指定
 * （storage_root を持つ Theme と、日誌の個別指定）の一覧。ファイルは動かしていない。
 */
export interface TaskenRootOutsideNotice {
  entries: Array<{
    kind: "theme" | "activity";
    path: string;
    themeId?: string;
    themeName?: string;
  }>;
}

export interface SharedSyncRepublishResult {
  republished: number;
  status: SharedSyncStatus;
}

/** 同期フォルダの引っ越し（段 5・#813）の結果。古い場所は消さずに残る。 */
export interface SharedSyncRelocateResult {
  from: string;
  to: string;
  copiedFiles: number;
  status: SharedSyncStatus;
}

export interface AutomaticSnapshotBackupConfig {
  enabled: boolean;
  directory: string;
  generations: number;
}

export interface AutomaticSnapshotBackupStatus extends AutomaticSnapshotBackupConfig {
  /**
   * directory（今の保存先）の決まり方（#846）。explicit は本人が選んだ場所、root は Tasken ルートの
   * Backups/{端末}/、app_data はアプリのデータ内（ルートが無い・見えないとき）。
   */
  directorySource: "explicit" | "root" | "app_data";
  lastAttemptAt: string;
  lastSuccessAt: string;
  latestFilePath: string;
  backupCount: number;
  lastError: string;
  skippedReason: string;
}

/** 保存先にある控え1つ。場所はMainが持ち、Rendererは札（token）で指す。 */
export interface WorkspaceBackupEntry {
  token: string;
  fileName: string;
  createdAt: string;
  sizeBytes: number;
  /**
   * auto: 自動または「控えを今すぐ作る」。before-restore: 戻す前に自動で作った控え。
   * retirement: 切った機能の記録（待ち）を Task に写す前に作った控え（#755 束7）。
   */
  kind: "auto" | "before-restore" | "retirement";
}

export interface WorkspaceBackupList {
  directory: string;
  backups: WorkspaceBackupEntry[];
}

/** 戻す前に本人へ見せる、控えの中身と今の比較。 */
export interface WorkspaceRestorePreview {
  token: string;
  filePath: string;
  createdAt: string;
  sizeBytes: number;
  entityCount: number;
  currentEntityCount: number;
  /** 別の作業台（作り直したDBや別の端末）の控えなら false。 */
  sameWorkspace: boolean;
  /** 控えの隣に画像と写真の写しがあるか。 */
  attachmentsInBackup: boolean;
  /** 今、端末間同期が有効か。戻すと止まる。 */
  syncEnabled: boolean;
}

export type WorkspaceRestoreChoice =
  { canceled: true } | { canceled: false; preview: WorkspaceRestorePreview };

/** 前回の「控えから戻す」の結果。起動し直した後に本人へ見せる。 */
export interface WorkspaceRestoreOutcome {
  status: "restored" | "failed";
  at: string;
  sourcePath: string;
  entityCount: number;
  /** 戻す前のDBの控え。空の作業台から戻した時は ""。 */
  previousBackupPath: string;
  /**
   * 戻す直前まで使っていたDB（userData の research-desk.before-restore-….sqlite）。
   * 準備の後の書き込みも入っている。Taskenは消さない。戻せなかった時は ""。
   */
  setAsidePath: string;
  syncStopped: boolean;
  attachmentsRestored: number;
  attachmentsInBackup: boolean;
  /** 失敗の理由（本人向け）。失敗した時、データは戻す前のまま。 */
  error: string;
}

/** アプリ内ビューア用のローカルファイル読み取り結果。 */
export type FilePreviewReadResult =
  | { ok: true; kind: "image"; dataUrl: string; mimeType: string; filePath: string }
  | { ok: true; kind: "text"; text: string; mimeType: string; filePath: string }
  | { ok: false; error: string };

/** Web Artifact専用。RendererへOS pathを返さず、Artifact IDで本文だけを読む。 */
export type WebArtifactPreviewResult =
  | { ok: true; url: string; mimeType: "text/html"; executionPolicy: WebArtifactExecutionPolicy }
  | { ok: false; error: string };

/** Feedの外部リンクPreview。Mainが取得した派生キャッシュで、正本データではない。 */
export interface FeedLinkPreviewRequest {
  url: string;
}

/** 画像は`attachments/link-previews`配下のファイル名だけを返し、OS pathは渡さない。 */
export interface FeedLinkPreview {
  url: string;
  title: string;
  description: string;
  siteName: string;
  imageFileName: string | null;
}

export type FeedLinkPreviewResult =
  { ok: true; preview: FeedLinkPreview } | { ok: false; reason: string };

export interface ResearchDeskApi {
  openTaskCapture(mode?: "today-task" | "feed"): Promise<void>;
  workspace: {
    load(): Promise<Workspace>;
    bootstrap(legacy: Workspace): Promise<Workspace>;
    getMeta(): Promise<WorkspaceMeta>;
  };
  agentWorkLogs: {
    setup(): Promise<import("../agentLogSync").AgentLogSetup>;
    probe(
      service: import("../agentLogSync").AgentLogService,
      path: string,
    ): Promise<import("../agentLogSync").AgentLogProbe>;
    configure(
      input: import("../agentLogSync").AgentLogSourceConfig,
    ): Promise<import("../agentLogSync").AgentLogSyncStatus>;
    remove(id: string): Promise<import("../agentLogSync").AgentLogSyncStatus>;
    background(enabled: boolean): Promise<import("../agentLogSync").AgentLogSyncStatus>;
    sync(): Promise<import("../agentLogSync").AgentLogSyncStatus>;
    cancel(): Promise<import("../agentLogSync").AgentLogSyncStatus>;
  };
  mobileGateway: {
    diagnostics(): Promise<MobileGatewayDiagnostics>;
    issuePairing(): Promise<MobileGatewayPairingTicket>;
    cancelPairing(): Promise<boolean>;
    revokeDevice(deviceId: string): Promise<MobileGatewayDevice | null>;
  };
  task: TaskCapability;
  activity: {
    getCanonicalRootStatus(): Promise<CanonicalRootStatusMap>;
    /** 来歴を範囲で読む。workspace.load() は来歴を載せない（#755 束0b）。 */
    events(query: ActivityEventsQuery): Promise<Entity[]>;
    openCanonicalRef(ref: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
  };
  conversationContext: {
    preview(request: ConversationContextPreviewRequest): Promise<ConversationContextPreviewResult>;
    publish(request: ConversationContextPublishRequest): Promise<ConversationContextPublishResult>;
    remove(request: ConversationContextRemoveRequest): Promise<ConversationContextRemoveResult>;
  };
  preferences: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<boolean>;
    getView(): Promise<ViewPreferenceEnvelope>;
    setView(
      id: string,
      scopeKey: string,
      value: unknown,
      schemaVersion: number,
    ): Promise<ViewPreferenceChange>;
    onViewChanged(callback: (change: ViewPreferenceChange) => void): () => void;
  };
  clipboard: {
    writeText(text: string): Promise<boolean>;
    writeHtml(payload: { html: string; text: string }): Promise<boolean>;
    writeImage(payload: ImageClipboardRequest): Promise<boolean>;
    writeSvg(payload: MermaidSvgClipboardRequest): Promise<MermaidSvgClipboardResult>;
    writeRecordCounts(): Promise<boolean>;
  };
  files: {
    // filePath は絶対パスのほかに、ルート相対の参照（#814）も受けられる。
    openPath(filePath: string | RootRelativePathRef): Promise<{ ok: boolean; error?: string }>;
    showItemInFolder(
      filePath: string | RootRelativePathRef,
    ): Promise<{ ok: boolean; error?: string }>;
    pathExists(
      filePath: string | RootRelativePathRef,
    ): Promise<{ exists: boolean; kind: "url" | "path"; error?: string }>;
    /** アプリ内ビューア用。ローカル画像は data URL、Markdown/テキストは本文を返す。 */
    readPreview(filePath: string | RootRelativePathRef): Promise<FilePreviewReadResult>;
    // DOMのFileからOSパスを取り出す（Preloadのelectron.webUtils経由。同期）。
    pathForFile(file: File): string;
  };
  dialogs: {
    chooseDirectory(
      title?: string,
      defaultPath?: string,
    ): Promise<{ canceled: boolean; path?: string }>;
    chooseFiles(
      title?: string,
    ): Promise<{ canceled: boolean; files?: Array<{ path: string; name: string }> }>;
  };
  attachments: {
    saveMarkdownImage(
      request: MarkdownImageAttachmentRequest,
    ): Promise<MarkdownImageAttachmentResult>;
    importArtifactFiles(request: ArtifactFileImportRequest): Promise<ArtifactFileImportResult>;
  };
  artifacts: {
    readWebPreview(artifactId: string): Promise<WebArtifactPreviewResult>;
  };
  feedLinkPreview: {
    fetchPreview(request: FeedLinkPreviewRequest): Promise<FeedLinkPreviewResult>;
  };
  mediaCapture: {
    prepareAudio(request: AudioCapturePrepareRequest): Promise<AudioCapturePrepareResult>;
    listPreparedAudio(): Promise<AudioCapturePrepared[]>;
    commitAudio(request: AudioCaptureCommitRequest): Promise<AudioCaptureCommitResult>;
    cancelAudio(request: AudioCaptureCancelRequest): Promise<boolean>;
    prepareVideo(request: VideoImportPrepareRequest): Promise<VideoImportPrepareResult>;
    listPreparedVideo(): Promise<VideoImportPrepared[]>;
    commitVideo(request: VideoImportCommitRequest): Promise<VideoImportCommitResult>;
    cancelVideo(request: AudioCaptureCancelRequest): Promise<boolean>;
    openArtifactExternal(
      request: MediaArtifactOpenRequest,
    ): Promise<{ ok: boolean; error?: string }>;
    inspectArtifact(request: MediaArtifactOpenRequest): Promise<MediaArtifactInspection>;
  };
  app: {
    reload(): Promise<boolean>;
    checkForUpdates(): Promise<AppUpdateCheckResult>;
    openReleasePage(url?: string): Promise<boolean>;
    setTitleBarTheme(theme: "light" | "dark"): Promise<boolean>;
    onAppFlushRequested(callback: (request: RendererFlushRequest) => void): () => void;
    ackAppFlush(requestId: string, ok: boolean): Promise<boolean>;
    performanceDiagnosticsEnabled(): Promise<boolean>;
    reportPerformance(report: RendererPerformanceReport): void;
    getMcpBridgeInfo(): Promise<McpBridgeInfo>;
    /** A=付箋表示対象をdesired stateで保存し、B=window表示をMainで調停する（#377）。 */
    setMemoStickyTarget(request: MemoStickyTargetRequest): Promise<MemoStickyTargetResult>;
    toggleMemoStickyTargetsVisibility(): Promise<MemoStickyVisibilityResult>;
    setMemoStickyTheme(request: MemoStickyThemeRequest): Promise<boolean>;
    getSatelliteWindowState(): Promise<SatelliteWindowStatePayload>;
    onSatelliteWindowStateChanged(
      callback: (state: SatelliteWindowStatePayload) => void,
    ): () => void;
    /** Noteを別ウィンドウで開く。既に開いていれば前面へ出す（#290）。 */
    openNoteWindow(noteId: string): Promise<boolean>;
    listOpenNoteWindows(): Promise<string[]>;
    /** 切り離しウィンドウを閉じ、本体で同じNoteを開き直す。 */
    returnNoteWindowToMain(): Promise<boolean>;
    /** 切り離しウィンドウは閉じずに本体を前面へ出す。 */
    openNoteWindowInMain(route?: string): Promise<boolean>;
    onNoteWindowOpenChanged(callback: (noteIds: string[]) => void): () => void;
    onNoteWindowFlushRequested(callback: (request: RendererFlushRequest) => void): () => void;
    ackNoteWindowFlush(requestId: string, ok: boolean): Promise<boolean>;
    onOpenNote(callback: (noteId: string) => void): () => void;
    onOpenMemo(callback: (memoId: string) => void): () => void;
    onNavigate(callback: (route: string) => void): () => void;
    onWorkspaceChanged(callback: (change?: WorkspaceChangePayload) => void): () => void;
    onOpenTaskDetail(callback: (taskId: string) => void): () => void;
    onCapturedTaskFocus(callback: (request: CapturedTaskFocusRequest) => void): () => void;
    ackCapturedTaskFocus(requestId: string, ok: boolean): Promise<void>;
  };
  entities: {
    markAiItemSeen(type: "task" | "note" | "document", id: string): Promise<Entity>;
    markAiBatchSeen(
      commandId: string,
    ): Promise<{ updatedCount: number; seenAt: string; updatedIds: string[] }>;
    /** AIの直接変更・直接作成を、本人が画面から取り消す（#703・#882）。 */
    undoAiChange(changeId: string): Promise<{
      undone: Array<{
        change_id: string;
        undo_change_id: string;
        task_id?: string;
        note_id?: string;
        document_id?: string;
      }>;
      stopped: { change_id: string; code: string; message: string } | null;
    }>;
    list(type: EntityType, includeDeleted?: boolean): Promise<Entity[]>;
    get(type: EntityType, id: string): Promise<Entity | null>;
    save(type: EntityType, entity: Entity, options?: SaveOptions): Promise<Entity>;
    saveMany(operations: SaveOperation[]): Promise<Entity[]>;
    remove(type: EntityType, id: string): Promise<Entity>;
    restore(type: EntityType, id: string): Promise<Entity>;
  };
  workLog: {
    record(
      command: import("../workLog").RecordWorkLogCommand,
    ): Promise<import("../workLog").WorkLogReceipt>;
  };
  documents: {
    /** Note / Report本文の保存とcanonical Markdown更新を同じuse caseで行う。 */
    save(request: DocumentSaveRequest): Promise<Entity>;
  };
  commands: {
    execute(envelope: CommandEnvelope): Promise<CommandReceipt>;
    executeBatch(envelopes: CommandEnvelope[]): Promise<CommandReceipt[]>;
  };
  snapshots: {
    automaticStatus(): Promise<AutomaticSnapshotBackupStatus>;
    configureAutomatic(
      config: AutomaticSnapshotBackupConfig,
    ): Promise<AutomaticSnapshotBackupStatus>;
    runAutomatic(): Promise<AutomaticSnapshotBackupStatus>;
    listBackups(): Promise<WorkspaceBackupList>;
    chooseBackupFile(): Promise<WorkspaceRestoreChoice>;
    previewBackup(token: string): Promise<WorkspaceRestorePreview>;
    /** 今のデータを控え、戻す準備をして、起動し直す。 */
    restoreBackup(token: string): Promise<void>;
    lastRestore(): Promise<WorkspaceRestoreOutcome | null>;
    dismissLastRestore(): Promise<void>;
  };
  taskenRoot: {
    status(): Promise<TaskenRootStatus>;
    outsideNotice(): Promise<TaskenRootOutsideNotice | null>;
    dismissOutsideNotice(): Promise<void>;
  };
  taskenView: {
    status(): Promise<TaskenViewStatus>;
    takeOver(): Promise<TaskenViewRunResult>;
    /** overrideNewer は、本人が「上書きする」を選んだときだけ（index.md のフェイルセーフを飛ばす）。 */
    rebuild(options?: { overrideNewer?: boolean }): Promise<TaskenViewRunResult>;
  };
  /** git 作業ログ（#835）。読むのは今ある射影、更新は裏で走り、終わると onChanged が呼ばれる。 */
  gitWorklog: {
    read(): Promise<GitWorklogProjection>;
    status(): Promise<GitWorklogStatus>;
    /** 更新する（変わったリポだけ）。force は全部を作り直す。走っている最中なら同じ更新に相乗りする。 */
    update(options?: { force?: boolean }): Promise<GitWorklogStatus>;
    /** リモートを fetch してから射影を更新する（#885）。repoPath を省くと対象リポすべて。 */
    fetch(options?: { repoPath?: string }): Promise<GitWorklogFetchResult>;
    /** リポ 1 件のローカル・リモートブランチ一覧と作業ツリー安全状態を返す（#885）。 */
    listBranches(repoPath: string): Promise<GitWorklogRepoBranches>;
    /** 安全な状態のときだけブランチを切り替えて射影を更新する（#885）。 */
    checkout(request: GitWorklogCheckoutRequest): Promise<GitWorklogCheckoutResult>;
    readConfig(): Promise<GitWorklogConfigState>;
    /** 対象リポの設定を書き、裏で更新を始める。 */
    writeConfig(config: GitWorklogConfig): Promise<GitWorklogConfigState>;
    onChanged(callback: (status: GitWorklogStatus) => void): () => void;
  };
  sharedSync: {
    status(): Promise<SharedSyncStatus>;
    configure(directory: string): Promise<SharedSyncStatus>;
    disable(): Promise<SharedSyncStatus>;
    syncNow(): Promise<SharedSyncStatus>;
    republish(): Promise<SharedSyncRepublishResult>;
    relocate(): Promise<SharedSyncRelocateResult>;
    /** この端末を本体にする（#843）。force は旧本体を待たない強制昇格。 */
    handover(force: boolean): Promise<SharedSyncStatus>;
    /** 差し替えの前なら、この端末が出した引っ越しの依頼を取り下げる。 */
    cancelHandover(): Promise<SharedSyncStatus>;
    resolveConflict(
      conflictId: string,
      choice: "local" | "incoming",
    ): Promise<{
      result: { type: EntityType; entity: Entity; revisionId: string };
      status: SharedSyncStatus;
    }>;
  };
  connections: {
    /** つなぎ先の 1 枚（#840）に要る、ほかの口に無い値。画面を開いている間だけ呼ぶ。 */
    snapshot(): Promise<ConnectionsSnapshot>;
  };
  exports: {
    markdownFile(request: MarkdownFileExportRequest): Promise<MarkdownFileExportResult>;
    markdownPdf(request: MarkdownPdfExportRequest): Promise<MarkdownPdfExportResult>;
    sketch(request: SketchExportRequest): Promise<SketchExportResult>;
    /** 手入れを 1 件ずつ Markdown に書き出す（#755 束9b）。フォルダーは本人が選ぶ。 */
    maintenanceMarkdown(): Promise<import("../fileExport").MaintenanceMarkdownExportResult>;
    slideTimeline(request: SlideTimelineExportRequest): Promise<SlideTimelineExportResult>;
    mermaidSvg(
      request: MermaidPowerPointSvgExportRequest,
    ): Promise<MermaidPowerPointSvgExportResult>;
    mermaidPptx(
      request: MermaidPowerPointPptxExportRequest,
    ): Promise<MermaidPowerPointPptxExportResult>;
  };
}

/** デスクトップ付箋として浮かせたMemoの内容（#298）。正本は capture_entry。 */
export interface MemoStickyContent {
  id: string;
  title: string;
  text: string;
  url: string;
  capturedAt: string;
  version: number;
  target: boolean;
  color: MemoStickyColor;
  theme: "light" | "dark";
}

export interface MemoStickyCreateResult {
  status: "created" | "not_found" | "flush_failed";
  content: MemoStickyContent | null;
}

export interface MemoStickyTargetResult {
  status: "applied" | "not_found" | "flush_failed";
  target: boolean;
  visible: boolean;
  content: MemoStickyContent | null;
}

export interface MemoStickyVisibilityResult {
  status: "shown" | "hidden" | "empty" | "flush_failed";
  targetCount: number;
  visibleCount: number;
}

export interface MemoStickyColorResult {
  status: "applied" | "not_found" | "flush_failed";
  content: MemoStickyContent | null;
}

export interface MemoStickySaveRequest {
  text: string;
  editRevision: number;
  expectedVersion: number;
  saveRequestId: string;
}

export interface MemoStickySaveSource {
  kind: "memo_sticky_save";
  saveRequestId: string;
  editRevision: number;
}

export type MemoStickySaveResult = {
  status: "saved" | "conflict";
  editRevision: number;
  saveRequestId: string;
  content: MemoStickyContent;
};
