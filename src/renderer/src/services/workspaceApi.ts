import type {
  ActivityEventsQuery,
  Entity,
  EntityType,
  DocumentSaveRequest,
  SaveOperation,
  SaveOptions,
  Workspace,
} from "../../../shared/types/workspace";
import type {
  ArtifactFileImportRequest,
  MarkdownImageAttachmentRequest,
} from "../../../shared/attachments";
import type {
  AppUpdateCheckResult,
  SatelliteWindowStatePayload,
} from "../../../shared/ipc/contracts";
import type { RootRelativePathRef } from "../../../shared/rootRelativePath.mjs";
import type { CommandEnvelope } from "../../../shared/applicationCommand";
import type {
  MarkdownFileExportRequest,
  MarkdownPdfExportRequest,
} from "../../../shared/fileExport";
import type { SketchExportRequest } from "../../../shared/sketchExport";
import type {
  MermaidPowerPointPptxExportRequest,
  MermaidPowerPointSvgExportRequest,
  MermaidSvgClipboardRequest,
} from "../../../shared/mermaidPowerPoint";
import type {
  ImageClipboardRequest,
  SlideTimelineExportRequest,
} from "../../../shared/slideTimelineExport";
import { buildBootstrapWorkspace } from "../data/workspace.js";

function desktopApi() {
  if (!window.api) {
    throw new Error("TaskenはElectronデスクトップ版から起動してください。");
  }
  return window.api;
}

export const workspaceApi = {
  undoAiChange(changeId: string) {
    return desktopApi().entities.undoAiChange(changeId);
  },
  markAiItemSeen(type: "task" | "note" | "document", id: string) {
    return desktopApi().entities.markAiItemSeen(type, id);
  },
  markAiBatchSeen(commandId: string) {
    return desktopApi().entities.markAiBatchSeen(commandId);
  },
  openTaskCapture() {
    return desktopApi().openTaskCapture();
  },
  recordWorkLog(command: Parameters<Window["api"]["workLog"]["record"]>[0]) {
    return desktopApi().workLog.record(command);
  },
  load(): Promise<Workspace> {
    // 初回起動でもダミーデータは入れない。空のWorkspaceで開始する。
    return desktopApi().workspace.load();
  },
  getActivityCanonicalRootStatus() {
    return desktopApi().activity.getCanonicalRootStatus();
  },
  /** 来歴は workspace の読み込みに載らない。開いた範囲だけを読む（#755 束0b）。 */
  listActivityEvents(query: ActivityEventsQuery) {
    return desktopApi().activity.events(query);
  },
  openActivityCanonicalRef(ref: Record<string, unknown>) {
    return desktopApi().activity.openCanonicalRef(ref);
  },
  previewConversationContext(
    request: Parameters<Window["api"]["conversationContext"]["preview"]>[0],
  ) {
    return desktopApi().conversationContext.preview(request);
  },
  publishConversationContext(
    request: Parameters<Window["api"]["conversationContext"]["publish"]>[0],
  ) {
    return desktopApi().conversationContext.publish(request);
  },
  removeConversationContext(conversationId: string) {
    return desktopApi().conversationContext.remove({ conversationId });
  },
  // 明示的にサンプルデータを投入する（Settingsの操作からのみ呼ぶ）。
  // Repository側のbootstrapはDBが空のときだけ登録し、データがあれば現状をそのまま返す。
  loadSample(): Promise<Workspace> {
    return desktopApi().workspace.bootstrap(buildBootstrapWorkspace() as Workspace);
  },
  save(type: EntityType, entity: Entity, options: SaveOptions = {}) {
    if (type === "task") throw new Error("Taskの保存はApplication Command経由で実行してください。");
    return desktopApi().entities.save(type, entity, options);
  },
  saveDocument(request: DocumentSaveRequest) {
    return desktopApi().documents.save(request);
  },
  get(type: EntityType, id: string) {
    return desktopApi().entities.get(type, id);
  },
  saveMany(operations: SaveOperation[]) {
    if (operations.some((operation) => operation.type === "task")) {
      throw new Error("Taskの一括保存はApplication Command経由で実行してください。");
    }
    return desktopApi().entities.saveMany(operations);
  },
  remove(type: EntityType, id: string) {
    if (type === "task") throw new Error("Taskの削除はApplication Command経由で実行してください。");
    return desktopApi().entities.remove(type, id);
  },
  restore(type: EntityType, id: string) {
    return desktopApi().entities.restore(type, id);
  },
  executeCommand(envelope: CommandEnvelope) {
    return desktopApi().commands.execute(envelope);
  },
  executeCommands(envelopes: CommandEnvelope[]) {
    return desktopApi().commands.executeBatch(envelopes);
  },
  setPreference(key: string, value: unknown) {
    return desktopApi().preferences.set(key, value);
  },
  getPreference(key: string) {
    return desktopApi().preferences.get(key);
  },
  getViewPreferences() {
    return desktopApi().preferences.getView();
  },
  setViewPreference(id: string, scopeKey: string, value: unknown, schemaVersion: number) {
    return desktopApi().preferences.setView(id, scopeKey, value, schemaVersion);
  },
  onViewPreferenceChanged(callback: Parameters<Window["api"]["preferences"]["onViewChanged"]>[0]) {
    return desktopApi().preferences.onViewChanged(callback);
  },
  copyText(text: string) {
    return desktopApi().clipboard.writeText(text);
  },
  copyHtml(html: string, text: string) {
    return desktopApi().clipboard.writeHtml({ html, text });
  },
  copyImage(payload: ImageClipboardRequest) {
    return desktopApi().clipboard.writeImage(payload);
  },
  copySvg(payload: MermaidSvgClipboardRequest) {
    return desktopApi().clipboard.writeSvg(payload);
  },
  copyRecordCounts() {
    return desktopApi().clipboard.writeRecordCounts();
  },
  openPath(filePath: string | RootRelativePathRef) {
    return desktopApi().files.openPath(filePath);
  },
  showItemInFolder(filePath: string | RootRelativePathRef) {
    return desktopApi().files.showItemInFolder(filePath);
  },
  pathExists(filePath: string | RootRelativePathRef) {
    return desktopApi().files.pathExists(filePath);
  },
  readFilePreview(filePath: string | RootRelativePathRef) {
    return desktopApi().files.readPreview(filePath);
  },
  agentLogSetup() {
    return desktopApi().agentWorkLogs.setup();
  },
  canSyncAgentLogs() {
    return typeof window.api?.agentWorkLogs?.setup === "function";
  },
  probeAgentLogSource(
    service: import("../../../shared/agentLogSync").AgentLogService,
    path: string,
  ) {
    return desktopApi().agentWorkLogs.probe(service, path);
  },
  configureAgentLogSource(input: import("../../../shared/agentLogSync").AgentLogSourceConfig) {
    return desktopApi().agentWorkLogs.configure(input);
  },
  removeAgentLogSource(id: string) {
    return desktopApi().agentWorkLogs.remove(id);
  },
  setAgentLogBackground(enabled: boolean) {
    return desktopApi().agentWorkLogs.background(enabled);
  },
  syncAgentLogs() {
    return desktopApi().agentWorkLogs.sync();
  },
  cancelAgentLogSync() {
    return desktopApi().agentWorkLogs.cancel();
  },
  pathForFile(file: File) {
    return desktopApi().files.pathForFile(file);
  },
  chooseDirectory(title?: string, defaultPath?: string) {
    return desktopApi().dialogs.chooseDirectory(title, defaultPath);
  },
  taskenRootStatus() {
    return desktopApi().taskenRoot.status();
  },
  taskenRootOutsideNotice() {
    return desktopApi().taskenRoot.outsideNotice();
  },
  dismissTaskenRootOutsideNotice() {
    return desktopApi().taskenRoot.dismissOutsideNotice();
  },
  taskenViewStatus() {
    return desktopApi().taskenView.status();
  },
  taskenViewTakeOver() {
    return desktopApi().taskenView.takeOver();
  },
  taskenViewRebuild(options?: { overrideNewer?: boolean }) {
    return desktopApi().taskenView.rebuild(options);
  },
  chooseFiles(title?: string) {
    return desktopApi().dialogs.chooseFiles(title);
  },
  saveMarkdownImageAttachment(request: MarkdownImageAttachmentRequest) {
    return desktopApi().attachments.saveMarkdownImage(request);
  },
  importArtifactFiles(request: ArtifactFileImportRequest) {
    return desktopApi().attachments.importArtifactFiles(request);
  },
  readWebArtifactPreview(artifactId: string) {
    return desktopApi().artifacts.readWebPreview(artifactId);
  },
  feedLinkPreview(url: string) {
    return desktopApi().feedLinkPreview.fetchPreview({ url });
  },
  prepareAudioCapture(themeId?: string | null) {
    return desktopApi().mediaCapture.prepareAudio({ themeId });
  },
  listPreparedAudioCaptures() {
    return desktopApi().mediaCapture.listPreparedAudio();
  },
  commitAudioCapture(request: import("../../../shared/mediaCapture").AudioCaptureCommitRequest) {
    return desktopApi().mediaCapture.commitAudio(request);
  },
  cancelAudioCapture(sessionId: string) {
    return desktopApi().mediaCapture.cancelAudio({ sessionId });
  },
  prepareVideoImport(request: import("../../../shared/mediaCapture").VideoImportPrepareRequest) {
    return desktopApi().mediaCapture.prepareVideo(request);
  },
  listPreparedVideoImports() {
    return desktopApi().mediaCapture.listPreparedVideo();
  },
  commitVideoImport(request: import("../../../shared/mediaCapture").VideoImportCommitRequest) {
    return desktopApi().mediaCapture.commitVideo(request);
  },
  cancelVideoImport(sessionId: string) {
    return desktopApi().mediaCapture.cancelVideo({ sessionId });
  },
  openMediaArtifactExternal(artifactId: string) {
    return desktopApi().mediaCapture.openArtifactExternal({ artifactId });
  },
  inspectMediaArtifact(artifactId: string) {
    return desktopApi().mediaCapture.inspectArtifact({ artifactId });
  },
  reload() {
    return desktopApi().app.reload();
  },
  checkForUpdates(): Promise<AppUpdateCheckResult> {
    return desktopApi().app.checkForUpdates();
  },
  openReleasePage(url?: string) {
    return desktopApi().app.openReleasePage(url);
  },
  setTitleBarTheme(theme: "light" | "dark") {
    return desktopApi().app.setTitleBarTheme(theme);
  },
  getMcpBridgeInfo() {
    return desktopApi().app.getMcpBridgeInfo();
  },
  setMemoStickyTarget(memoId: string, target: boolean) {
    return desktopApi().app.setMemoStickyTarget({ memoId, target });
  },
  toggleMemoStickyTargetsVisibility() {
    return desktopApi().app.toggleMemoStickyTargetsVisibility();
  },
  setMemoStickyTheme(theme: "light" | "dark") {
    return desktopApi().app.setMemoStickyTheme({ theme });
  },
  getSatelliteWindowState() {
    return desktopApi().app.getSatelliteWindowState();
  },
  onSatelliteWindowStateChanged(callback: (state: SatelliteWindowStatePayload) => void) {
    return desktopApi().app.onSatelliteWindowStateChanged(callback);
  },
  onAppFlushRequested(callback: (request: { requestId: string; noteId?: string }) => void) {
    return desktopApi().app.onAppFlushRequested(callback);
  },
  ackAppFlush(requestId: string, ok: boolean) {
    return desktopApi().app.ackAppFlush(requestId, ok);
  },
  openNoteWindow(noteId: string) {
    return desktopApi().app.openNoteWindow(noteId);
  },
  listOpenNoteWindows() {
    return desktopApi().app.listOpenNoteWindows();
  },
  returnNoteWindowToMain() {
    return desktopApi().app.returnNoteWindowToMain();
  },
  openNoteWindowInMain(route?: string) {
    return desktopApi().app.openNoteWindowInMain(route);
  },
  onNoteWindowOpenChanged(callback: (noteIds: string[]) => void) {
    return desktopApi().app.onNoteWindowOpenChanged(callback);
  },
  onNoteWindowFlushRequested(callback: (request: { requestId: string; noteId?: string }) => void) {
    return desktopApi().app.onNoteWindowFlushRequested(callback);
  },
  ackNoteWindowFlush(requestId: string, ok: boolean) {
    return desktopApi().app.ackNoteWindowFlush(requestId, ok);
  },
  automaticSnapshotStatus() {
    return desktopApi().snapshots.automaticStatus();
  },
  configureAutomaticSnapshot(
    config: Parameters<Window["api"]["snapshots"]["configureAutomatic"]>[0],
  ) {
    return desktopApi().snapshots.configureAutomatic(config);
  },
  runAutomaticSnapshot() {
    return desktopApi().snapshots.runAutomatic();
  },
  listBackups() {
    return desktopApi().snapshots.listBackups();
  },
  chooseBackupFile() {
    return desktopApi().snapshots.chooseBackupFile();
  },
  previewBackup(token: string) {
    return desktopApi().snapshots.previewBackup(token);
  },
  restoreBackup(token: string) {
    return desktopApi().snapshots.restoreBackup(token);
  },
  lastRestore() {
    return desktopApi().snapshots.lastRestore();
  },
  dismissLastRestore() {
    return desktopApi().snapshots.dismissLastRestore();
  },
  sharedSyncStatus() {
    return desktopApi().sharedSync.status();
  },
  sharedSyncHandover(force: boolean) {
    return desktopApi().sharedSync.handover(force);
  },
  sharedSyncCancelHandover() {
    return desktopApi().sharedSync.cancelHandover();
  },
  /** つなぎ先の 1 枚（#840）。同期フォルダを読むので、画面を開いている間だけ呼ぶ。 */
  connectionsSnapshot() {
    return desktopApi().connections.snapshot();
  },
  configureSharedSync(directory: string) {
    return desktopApi().sharedSync.configure(directory);
  },
  disableSharedSync() {
    return desktopApi().sharedSync.disable();
  },
  runSharedSync() {
    return desktopApi().sharedSync.syncNow();
  },
  republishSharedSync() {
    return desktopApi().sharedSync.republish();
  },
  relocateSharedSync() {
    return desktopApi().sharedSync.relocate();
  },
  resolveSharedSyncConflict(conflictId: string, choice: "local" | "incoming") {
    return desktopApi().sharedSync.resolveConflict(conflictId, choice);
  },
  exportMarkdownFile(request: MarkdownFileExportRequest) {
    return desktopApi().exports.markdownFile(request);
  },
  exportMarkdownPdf(request: MarkdownPdfExportRequest) {
    return desktopApi().exports.markdownPdf(request);
  },
  exportSketch(request: SketchExportRequest) {
    return desktopApi().exports.sketch(request);
  },
  exportMaintenanceMarkdown() {
    return desktopApi().exports.maintenanceMarkdown();
  },
  exportSlideTimeline(request: SlideTimelineExportRequest) {
    return desktopApi().exports.slideTimeline(request);
  },
  exportMermaidSvg(request: MermaidPowerPointSvgExportRequest) {
    return desktopApi().exports.mermaidSvg(request);
  },
  exportMermaidPptx(request: MermaidPowerPointPptxExportRequest) {
    return desktopApi().exports.mermaidPptx(request);
  },
};
