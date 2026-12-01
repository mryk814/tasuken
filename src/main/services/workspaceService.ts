import { normalizeWorkLogCommand, type WorkLogReceipt } from "../../shared/workLog";
import {
  normalizeWorkLogCompanion,
  planWorkLog,
  planWorkLogOrganization,
  workLogOrganizationFingerprint,
  type WorkLogCompanion,
} from "./workLogCommand";
import {
  adoptWorkLogOrganizationSchema,
  type AdoptWorkLogOrganizationCommand,
} from "../../shared/workLogOrganization.ts";
import {
  normalizeWorkLogLifecycleCommand,
  workLogLifecycleFingerprint,
  workLogLifecycleEvent,
  type WorkLogLifecycleCommit,
} from "./workLogCommand";
import type { WorkLogLifecycleCommand, WorkLogLifecycleReceipt } from "../../shared/workLog";
import { ApplicationCommandError } from "../../shared/applicationCommand.ts";
import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  nativeImage,
  shell,
  type WebContents,
} from "electron";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AgentLogSync, agentLogCandidates } from "./agentLogSync";
import type {
  AgentLogSourceConfig,
  AgentLogService,
  AgentLogSetup,
} from "../../shared/agentLogSync";

import type {
  ArtifactFileImportRequest,
  ArtifactFileImportResult,
  ArtifactProposalMaterializeRequest,
  ArtifactProposalMaterializeResult,
  ImportedArtifactFile,
  MarkdownImageAttachmentRequest,
  MarkdownImageAttachmentResult,
} from "../../shared/attachments";
import type {
  MaintenanceMarkdownExportResult,
  MarkdownFileExportRequest,
  MarkdownFileExportResult,
  MarkdownPdfExportRequest,
  MarkdownPdfExportResult,
} from "../../shared/fileExport";
import { buildMaintenanceExport, writeMaintenanceMarkdownFiles } from "./maintenanceExport";
import type {
  AppUpdateCheckResult,
  ConversationContextPreviewResult,
  ConversationContextPublishResult,
  ConversationContextRemoveResult,
  FilePreviewReadResult,
  WebArtifactPreviewResult,
  McpBridgeInfo,
} from "../../shared/ipc/contracts";
import { createMcpBridgeInfo } from "../../shared/ipc/contracts";
import { coreWriteProfile } from "../../shared/contracts/core/public.mjs";
import type { SketchExportRequest, SketchExportResult } from "../../shared/sketchExport";
import {
  validateMermaidPptxDiagram,
  validateOfficeSvg,
  type MermaidPowerPointPptxExportRequest,
  type MermaidPowerPointPptxExportResult,
  type MermaidPowerPointSvgExportRequest,
  type MermaidPowerPointSvgExportResult,
  type MermaidSvgClipboardRequest,
  type MermaidSvgClipboardResult,
} from "../../shared/mermaidPowerPoint";
import type {
  ImageClipboardRequest,
  SlideTimelineExportRequest,
  SlideTimelineExportResult,
} from "../../shared/slideTimelineExport";
import type {
  ActivityEventsQuery,
  CanonicalNoteAiCompanion,
  CanonicalNoteCommitCompanion,
  DocumentSaveReferenceCompanion,
  DocumentSaveRequest,
  SaveOperation,
  SaveOptions,
} from "../../shared/types/workspace";
import { referenceTargetEntityTypes } from "../../shared/entityRegistry.mjs";
import { normalizeReferenceAssertion } from "../../shared/relationAssertion.mjs";
import { reconcileStableLinkAssertions } from "../../shared/stableLinks.mjs";
import { changeEventsForCommand } from "../../shared/activityEvent.mjs";
import { formatRecordCountsMarkdown, type RecordCountRow } from "./recordCounts.mjs";
import {
  CONVERSATION_CONTEXT_PUBLICATION_SCHEMA,
  CONVERSATION_CONTEXT_ROOT_ID,
  buildConversationContextPlan,
  conversationContextPathParts,
  legacyConversationContextRootId,
  normalizeConversationContextPublication,
  type ConversationContextPlan,
} from "../../shared/conversationContext.mjs";
import {
  buildCanonicalMarkdownContent,
  canonicalMarkdownBindingFromProperties,
  canonicalMarkdownBindingRef,
  markdownSignature,
  normalizeCanonicalMarkdownBinding,
  planCanonicalMarkdownWrite,
  withCanonicalMarkdownBinding,
} from "../../shared/canonicalMarkdown.mjs";
import { resolveRootRelativePath } from "../../shared/rootRelativePath.mjs";
import { validateArtifactProposal } from "../../shared/proposalMedia.mjs";
import { THEME_FOLDER_MANIFEST, buildThemeFolderManifest } from "../../shared/storageResolver.mjs";
import { TASKEN_ROOT_FOLDERS } from "../../shared/taskenRootLayout.mjs";
import { canonicalThemeId, PERSONAL_DEFAULT_THEME_ID } from "../../shared/themeRef.mjs";
import {
  buildActivityRootRegistry,
  publicActivityRootStatus,
} from "../../shared/activityRootRegistry.mjs";
import { resolveActivityCanonicalLocalPath } from "./activityCanonicalResolver.mjs";
import {
  artifactFileTypeOf,
  artifactMimeTypeOf,
  resolveThemeContentDirectoryParts,
  resolveUniqueArtifactFileName,
} from "./artifactStorage.mjs";
import { prepareMarkdownHtmlForPdf } from "./markdownPdfImages.mjs";
import {
  createNativeImageDecoder,
  ProposalMarkdownImageStore,
  type ProposalMarkdownImageDecoder,
} from "./proposalMarkdownImages";
import { DocumentFileStore } from "./documentFileStore";
import { writeAtomicTextFile } from "./atomicText.mjs";
import { bufferSignature } from "./canonicalHash.mjs";
import {
  assertConfiguredCanonicalPath,
  assertExplicitCanonicalPath,
  assertGeneratedCanonicalPath,
  isForeignAbsolutePath,
} from "./canonicalPath.mjs";
import { buildMermaidPptxBuffer } from "./mermaidPowerPointService";
import { discoverThemeFolderLocation, ensureThemeFolderLocation } from "./themeFolderLocation.mjs";
import { rejectGenericAudioArtifact, rejectGenericVideoArtifact } from "../mediaCapturePersistence";
import { artifactOpenTarget, artifactStoredPathRef } from "../../shared/artifactLinks.mjs";
import {
  isWebArtifact,
  normalizeWebArtifactExecutionPolicy,
  webArtifactPreviewUrl,
} from "../../shared/webArtifact.mjs";
import { logMain } from "../log";
import { measureMainPerformance } from "./performanceDiagnostics";

/**
 * Theme保存先を解決できない理由ごとに、次の操作まで書く。
 * 「Settingsを確認してください」だけでは何を直すのか分からない（#383）。
 */
function themeStorageResolutionMessage(status: string, reason: string): string {
  if (status === "needs_root")
    return "Theme保存先が未設定です。Settingsで同期ストレージを選択してください。";
  if (status === "root_unavailable")
    return "Theme保存先のフォルダへアクセスできません。同期が完了しているか、フォルダが移動・削除されていないか確認してください。";
  if (reason === "duplicate_theme_manifest")
    return "同じThemeのフォルダが保存先に複数あります。片方を移動または削除してから、もう一度保存してください。";
  if (reason === "theme_manifest_mismatch")
    return "Theme保存先に指定したフォルダを別のThemeが使っています。Settingsでこのthemeの保存先を別フォルダへ変えるか、指定を外して共通の同期先を使ってください。";
  if (reason === "theme_manifest_invalid")
    return "Theme保存先の識別ファイルを読めません。フォルダの内容を確認するか、保存先を選び直してください。";
  return "Theme保存先を確認できませんでした。Settingsで保存先を選び直してください。";
}
import {
  completeConversationContextOperation,
  inspectConversationContextFile,
  listConversationContextOperations,
  publishConversationContextFile,
  removeConversationContextFile,
} from "./conversationContextPublisher.mjs";

const MARKDOWN_IMAGE_MAX_BYTES = 12 * 1024 * 1024;
/** アプリ内ビューア用。インフォグラフィック等の大きめ画像も許容する。 */
const PREVIEW_IMAGE_MAX_BYTES = 40 * 1024 * 1024;
const PREVIEW_TEXT_MAX_BYTES = 5 * 1024 * 1024;
// Documentはアセット埋め込みで最大24MiB＋base64化の膨らみを見込む（#789）。
const DOCUMENT_PREVIEW_MAX_BYTES = 40 * 1024 * 1024;
const FOREIGN_CANONICAL_PATH =
  "MarkdownのファイルはほかのOSの端末の場所にあります。この端末ではTaskenにだけ保存し、ファイルはその端末で保存したときに更新します。";
const RELEASES_API_URL = "https://api.github.com/repos/mryk814/tasuken/releases/latest";
const RELEASES_PAGE_URL = "https://github.com/mryk814/tasuken/releases/latest";
const IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
};
const PREVIEW_IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};
const PREVIEW_TEXT_EXT_MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
};

interface GitHubLatestRelease {
  tag_name?: string;
  name?: string;
  html_url?: string;
  published_at?: string;
}

interface WorkspaceRepository {
  getMeta(): { workspaceId: string };
  remove(type: string, id: string): Record<string, unknown> | null;
  restore(type: string, id: string): Record<string, unknown> | null;
  loadWorkspace(includeDeleted?: boolean, options?: { withoutChangeEvents?: boolean }): unknown;
  listChangeEventsForDates(range: { from: string; to: string }): Array<Record<string, unknown>>;
  listChangeEventsForSessions(sessionIds: string[]): Array<Record<string, unknown>>;
  save(type: string, entity: unknown, options?: unknown): Record<string, unknown>;
  saveMany(
    operations: Array<{ action: "save"; type: string; entity: unknown; options?: unknown }>,
  ): Array<Record<string, unknown>>;
  getPreference(key: string): unknown;
  setPreference(key: string, value: unknown): unknown;
  countRecordsByType(): RecordCountRow[];
  get(type: string, id: string, includeDeleted?: boolean): Record<string, unknown> | null;
  list(type: string, includeDeleted?: boolean): Array<Record<string, unknown>>;
  runTransaction<T>(
    callback: (repository: {
      save(type: string, entity: unknown, options?: unknown): Record<string, unknown>;
      remove(type: string, id: string): Record<string, unknown> | null;
    }) => T,
  ): T;
}

interface CanonicalFileSnapshot {
  exists: boolean;
  content: string;
  signature: string;
  size: number | null;
  mtimeMs: number | null;
  error?: string;
}

interface NoteDeletionReceipt {
  noteId: string;
  filePath: string;
  content: string;
  signature: string;
  pending: boolean;
}

interface CanonicalTarget {
  filePath: string;
  directory: string;
  rootIdentity: string;
  configuredRoot: boolean;
}

interface CanonicalRecoveryReceipt {
  operationId: string;
  noteId: string;
  entity: Record<string, unknown>;
  filePath: string;
  content: string;
  binding: Record<string, unknown>;
  operationAt?: string;
  baseRevision?: number;
  bodySignature?: string;
  companions?: DocumentSaveReferenceCompanion[];
  noteAiCompanion?: CanonicalNoteCommitCompanion;
  workLogCompanion?: WorkLogCompanion;
}

type CanonicalSaveOptions = SaveOptions & { __canonicalOperationAt?: string };

function safeExportFileName(value: string, extension: "md" | "pdf"): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  const fileName = (cleaned || "tasken-log").slice(0, 120);
  return fileName.toLowerCase().endsWith(`.${extension}`) ? fileName : `${fileName}.${extension}`;
}

function safeMarkdownFileName(value: string): string {
  return safeExportFileName(value, "md");
}

function safePdfFileName(value: string): string {
  return safeExportFileName(value, "pdf");
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parsedRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return objectValue(value);
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return {};
  }
}

function normalizeCanonicalNoteAiCompanion(
  value: unknown,
  noteId: string,
): CanonicalNoteCommitCompanion | null {
  if (value === undefined || value === null) return null;
  const companion = objectValue(value);
  if (companion.schema === "tasken-note-creation-companion/v1") {
    const event = objectValue(companion.event);
    const metadata = objectValue(event.metadata);
    const after = parsedRecord(event.after_json);
    const origin = objectValue(after.ai_creation);
    // task_id指定時だけ同伴するNote→Taskの紐づけ。Note本体と同じ作法で、
    // 参照とその作成イベントの対応までをここで確かめる（復旧時の再生でも同じ検証を通る）。
    const taskLink = objectValue(companion.taskLink);
    const linkReference = objectValue(taskLink.reference);
    const linkEvent = objectValue(taskLink.event);
    const linkAfter = parsedRecord(linkEvent.after_json);
    const taskLinkValid =
      companion.taskLink == null ||
      (typeof linkReference.id === "string" &&
        linkReference.id.length > 0 &&
        linkReference.source_type === "note" &&
        linkReference.source_id === noteId &&
        linkReference.target_type === "task" &&
        typeof linkReference.target_id === "string" &&
        linkReference.target_id.length > 0 &&
        linkReference.relation_type === "related_to" &&
        linkEvent.entity_id === linkReference.id &&
        linkEvent.entity_type === "reference" &&
        linkEvent.record_type === "reference" &&
        linkEvent.command_name === "CreateAiItem" &&
        linkEvent.command_id === companion.commandId &&
        typeof linkEvent.command_fingerprint === "string" &&
        Boolean(linkEvent.command_fingerprint) &&
        linkEvent.actor_kind === "ai_agent" &&
        linkEvent.before_json === "null" &&
        linkAfter.id === linkReference.id);
    if (
      companion.noteId !== noteId ||
      event.entity_id !== noteId ||
      event.entity_type !== "note" ||
      event.record_type !== "note" ||
      event.command_name !== "CreateAiItem" ||
      event.command_id !== companion.commandId ||
      typeof event.command_fingerprint !== "string" ||
      !event.command_fingerprint ||
      event.actor_kind !== "ai_agent" ||
      event.before_json !== "null" ||
      after.id !== noteId ||
      origin.schema !== "tasken-ai-creation/v1" ||
      origin.command_id !== companion.commandId ||
      JSON.stringify(metadata.ai_creation) !== JSON.stringify(after.ai_creation) ||
      !taskLinkValid
    )
      throw new Error("canonical Note creation companionが不正です。");
    return companion as unknown as CanonicalNoteCommitCompanion;
  }
  if (companion.schema === "tasken-note-edit-companion/v1") {
    const event = objectValue(companion.event);
    const before = parsedRecord(event.before_json);
    const after = parsedRecord(event.after_json);
    if (
      companion.noteId !== noteId ||
      event.entity_id !== noteId ||
      event.entity_type !== "note" ||
      event.record_type !== "note" ||
      event.command_name !== "EditAiNote" ||
      event.command_id !== companion.commandId ||
      typeof event.command_fingerprint !== "string" ||
      !event.command_fingerprint ||
      !["ai_agent", "user"].includes(String(event.actor_kind || "")) ||
      before.id !== noteId ||
      after.id !== noteId
    )
      throw new Error("canonical Note edit companionが不正です。");
    return companion as unknown as CanonicalNoteCommitCompanion;
  }
  const proposal = objectValue(companion.proposal);
  const event = objectValue(companion.event);
  const metadata = objectValue(event.metadata);
  const marker = objectValue(metadata.note_ai_command_marker);
  const proposalPayload = parsedRecord(proposal.payload);
  const proposalNotes = Array.isArray(proposalPayload.notes)
    ? proposalPayload.notes.map(objectValue)
    : [];
  const proposalRequest = objectValue(proposal.request);
  const proposalTarget = objectValue(proposalRequest.target);
  const proposalNote = proposalNotes[0] || {};
  const isCreate = proposalNote.action === "create";
  // Pre-Core Note edit proposals did not persist an explicit action. Their
  // target identity remains authoritative during recovery.
  const isEdit = proposalNote.action === "merge" || proposalNote.target_id === noteId;
  const before = parsedRecord(event.before_json);
  const after = parsedRecord(event.after_json);
  const commandId = typeof companion.commandId === "string" ? companion.commandId : "";
  const proposalId = typeof proposal.id === "string" ? proposal.id : "";
  const valid =
    companion.schema === "tasken-note-ai-companion/v1" &&
    companion.noteId === noteId &&
    commandId.length > 0 &&
    proposalId.length > 0 &&
    proposal.payload_type === "notes" &&
    ["accepted", "partially_accepted"].includes(String(proposal.status || "")) &&
    proposalNotes.length === 1 &&
    ((isCreate && !proposalNote.target_id && !proposalTarget.type && !proposalTarget.id) ||
      (isEdit &&
        proposalNote.target_id === noteId &&
        proposalTarget.type === "note" &&
        proposalTarget.id === noteId)) &&
    typeof event.id === "string" &&
    event.id.length > 0 &&
    event.entity_type === "note" &&
    event.record_type === "note" &&
    event.entity_id === noteId &&
    event.command_id === commandId &&
    event.command_name === "ApplyAiProposal" &&
    typeof event.command_fingerprint === "string" &&
    event.command_fingerprint.length > 0 &&
    ((isCreate && !before.id) || (isEdit && before.id === noteId)) &&
    after.id === noteId &&
    marker.schema === "tasken-note-ai-command-marker/v1" &&
    marker.commandId === commandId &&
    marker.commandFingerprint === event.command_fingerprint &&
    marker.noteId === noteId &&
    marker.proposalId === proposalId &&
    Number.isInteger(marker.noteVersion) &&
    Number(marker.noteVersion) > 0 &&
    Number.isInteger(marker.proposalVersion) &&
    Number(marker.proposalVersion) > 0;
  if (!valid)
    throw new Error("canonical Note AI companionが不正です。復旧データを適用せず隔離します。");
  return {
    schema: "tasken-note-ai-companion/v1",
    noteId,
    commandId,
    proposal: proposal as CanonicalNoteAiCompanion["proposal"],
    event: event as CanonicalNoteAiCompanion["event"],
  };
}

function canonicalNoteAiOperations(
  companion: CanonicalNoteCommitCompanion | null,
): SaveOperation[] {
  if (!companion) return [];
  if (companion.schema === "tasken-note-creation-companion/v1") {
    const operations: SaveOperation[] = [
      { action: "save", type: "change_event", entity: companion.event },
    ];
    if (companion.taskLink)
      operations.push(
        { action: "save", type: "reference", entity: companion.taskLink.reference },
        { action: "save", type: "change_event", entity: companion.taskLink.event },
      );
    return operations;
  }
  if (companion.schema === "tasken-note-edit-companion/v1") {
    return [{ action: "save", type: "change_event", entity: companion.event }];
  }
  return [
    { action: "save", type: "ai_proposal", entity: companion.proposal },
    { action: "save", type: "change_event", entity: companion.event },
  ];
}

function sameStableLinkAssertion(
  existing: Record<string, unknown> | undefined,
  desired: Record<string, unknown>,
): boolean {
  if (!existing || existing.deleted_at) return false;
  try {
    const pick = (value: Record<string, unknown>) => {
      const assertion = normalizeReferenceAssertion(value, { legacyRead: true });
      return {
        subject: assertion.subject,
        predicate: assertion.predicate,
        object: assertion.object,
        layer: assertion.layer,
        status: assertion.status,
        origin: assertion.origin,
        evidence_refs: assertion.evidence_refs,
        legacy_evidence_refs: assertion.legacy_evidence_refs || [],
        confidence: assertion.confidence,
        metadata: assertion.metadata,
        recorded_at: assertion.recorded_at,
        superseded_by_assertion_id: assertion.superseded_by_assertion_id,
      };
    };
    return JSON.stringify(pick(existing)) === JSON.stringify(pick(desired));
  } catch {
    return false;
  }
}

function normalizeDocumentSaveCompanions(
  value: unknown,
  noteId: string,
): DocumentSaveReferenceCompanion[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 4) {
    throw new Error(
      "文書保存のcompanionが不正です。画面を再読み込みして、もう一度試してください。",
    );
  }
  const targetTypes = new Set<string>(referenceTargetEntityTypes);
  return value.map((entry) => {
    const operation = objectValue(entry);
    const entity = objectValue(operation.entity);
    const options = objectValue(operation.options);
    const id = typeof entity.id === "string" ? entity.id.trim() : "";
    const sourceId = typeof entity.source_id === "string" ? entity.source_id.trim() : "";
    const targetType = typeof entity.target_type === "string" ? entity.target_type.trim() : "";
    const targetId = typeof entity.target_id === "string" ? entity.target_id.trim() : "";
    if (operation.action !== "save" || operation.type !== "reference" || !id) {
      throw new Error(
        "文書保存には型付きReferenceだけを同伴できます。画面を再読み込みして、もう一度試してください。",
      );
    }
    if (entity.source_type !== "note" || sourceId !== noteId) {
      throw new Error(
        "文書保存のReference sourceが対象Noteと一致しません。対象Noteを開き直して再試行してください。",
      );
    }
    if (!targetTypes.has(targetType) || !targetId) {
      throw new Error(
        "文書保存のReference targetが不正です。参照元を開き直して再試行してください。",
      );
    }
    if (entity.relation_type !== "derived_from") {
      throw new Error("文書保存のReference predicateはderived_fromだけを利用できます。");
    }
    const createdAt = typeof entity.created_at === "string" ? entity.created_at.trim() : "";
    if (createdAt && Number.isNaN(Date.parse(createdAt))) {
      throw new Error(
        "文書保存のReference作成日時が不正です。画面を再読み込みして、もう一度試してください。",
      );
    }
    return {
      action: "save",
      type: "reference",
      entity: {
        id,
        source_type: "note",
        source_id: sourceId,
        target_type: targetType as DocumentSaveReferenceCompanion["entity"]["target_type"],
        target_id: targetId,
        relation_type: "derived_from",
        ...(typeof entity.note === "string" ? { note: entity.note } : {}),
        ...(createdAt ? { created_at: createdAt } : {}),
      },
      options: {
        ...(typeof options.source === "string" && options.source.trim()
          ? { source: options.source.trim() }
          : {}),
        ...(typeof options.reason === "string" && options.reason.trim()
          ? { reason: options.reason.trim() }
          : {}),
      },
    };
  });
}

/**
 * フォルダを選ぶダイアログの初期位置（#809 の同期フォルダの {root}/Sync など）。
 * まだ無い場所は作らず、いちばん近い既存の親で開く。何も無ければ OS の既定に任せる。
 */
function existingDefaultPath(value: unknown): { defaultPath?: string } {
  if (typeof value !== "string" || !value.trim() || !path.isAbsolute(value)) return {};
  let candidate = path.resolve(value);
  for (;;) {
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
      return { defaultPath: candidate };
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return {};
    candidate = parent;
  }
}

/** 会話の AI Context の公開先が Tasken ルートの sync の参照か（#810。違えば前の版の theme:<id>）。 */
function conversationContextRootBound(
  binding: { storage_root_id?: string | null } | null | undefined,
): boolean {
  return binding?.storage_root_id === CONVERSATION_CONTEXT_ROOT_ID;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeDocumentSaveRequest(value: unknown): DocumentSaveRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("文書保存のrequestが不正です。画面を再読み込みして、もう一度試してください。");
  }
  const request = value as Record<string, unknown>;
  const entity = objectValue(request.entity);
  const snapshot = objectValue(request.snapshot);
  const owner = objectValue(snapshot.owner);
  const entityId = typeof owner.entityId === "string" ? owner.entityId.trim() : "";
  if (owner.recordType !== "note" || !entityId) {
    throw new Error("文書保存のownerが不正です。対象Noteを開き直して再試行してください。");
  }
  if (typeof entity.id !== "string" || entity.id !== entityId) {
    throw new Error(
      "文書保存のownerとEntityが一致しません。古い編集画面を閉じて再試行してください。",
    );
  }
  if (typeof snapshot.body !== "string") {
    throw new Error(
      "文書保存の本文snapshotがありません。編集内容を保持したまま再試行してください。",
    );
  }
  const expectedRevision = snapshot.expectedRevision;
  if (
    typeof expectedRevision !== "number" ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    throw new Error(
      "文書保存のexpected revisionが不正です。対象Noteを開き直して再試行してください。",
    );
  }
  if (String(entity.body_markdown ?? "") !== snapshot.body) {
    throw new Error(
      "文書保存の本文snapshotとEntityが一致しません。古い編集画面を閉じて再試行してください。",
    );
  }
  return {
    entity: entity as DocumentSaveRequest["entity"],
    snapshot: {
      owner: { recordType: "note", entityId },
      body: snapshot.body,
      expectedRevision,
    },
    options: objectValue(request.options) as SaveOptions,
    companions: normalizeDocumentSaveCompanions(request.companions, entityId),
  };
}

function normalizeMarkdownFileExportRequest(value: unknown): MarkdownFileExportRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Markdown出力の内容が不正です。画面を再読み込みして、もう一度試してください。");
  }
  const record = value as Record<string, unknown>;
  const title = typeof record.title === "string" ? record.title : "";
  const content = typeof record.content === "string" ? record.content : "";
  if (!content.trim()) throw new Error("書き出す内容がありません。");
  return {
    title,
    content,
    directory: typeof record.directory === "string" ? record.directory : null,
    chooseDirectory: Boolean(record.chooseDirectory),
    fileName: typeof record.fileName === "string" ? record.fileName : null,
    themeId:
      typeof record.themeId === "string" && record.themeId.trim() ? record.themeId.trim() : null,
  };
}

function normalizeMarkdownPdfExportRequest(value: unknown): MarkdownPdfExportRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("PDF出力の内容が不正です。画面を再読み込みして、もう一度試してください。");
  }
  const record = value as Record<string, unknown>;
  const title = typeof record.title === "string" ? record.title : "";
  const html = typeof record.html === "string" ? record.html : "";
  if (!html.trim()) throw new Error("PDFに出力する内容がありません。");
  return {
    title,
    html,
    directory: typeof record.directory === "string" ? record.directory : null,
    chooseDirectory: Boolean(record.chooseDirectory),
    fileName: typeof record.fileName === "string" ? record.fileName : null,
    themeId:
      typeof record.themeId === "string" && record.themeId.trim() ? record.themeId.trim() : null,
  };
}

function parseVersion(value: string): number[] {
  const normalized = value.trim().replace(/^v/i, "");
  const [core] = normalized.split("-");
  return core
    .split(".")
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0));
}

function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const length = Math.max(left.length, right.length, 3);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function safeReleaseUrl(value: unknown): string {
  if (typeof value !== "string") return RELEASES_PAGE_URL;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return RELEASES_PAGE_URL;
    if (!parsed.pathname.startsWith("/mryk814/tasuken/releases")) return RELEASES_PAGE_URL;
    return parsed.toString();
  } catch {
    return RELEASES_PAGE_URL;
  }
}

function safeAttachmentName(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || "image").slice(0, 80);
}

function normalizeArtifactFileImportRequest(value: unknown): ArtifactFileImportRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("添付するファイルの情報が不正です。もう一度ファイルをドラッグしてください。");
  }
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.files) || !record.files.length) {
    throw new Error("添付するファイルがありません。ファイルをドラッグしてください。");
  }
  const files = record.files.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("添付するファイルの情報が不正です。もう一度ファイルをドラッグしてください。");
    }
    const fileRecord = entry as Record<string, unknown>;
    const filePath = typeof fileRecord.path === "string" ? fileRecord.path.trim() : "";
    if (!filePath) {
      throw new Error(
        "ファイルの場所を取得できませんでした。エクスプローラーからファイルをドラッグしてください。",
      );
    }
    return {
      path: filePath,
      name:
        typeof fileRecord.name === "string" && fileRecord.name.trim()
          ? fileRecord.name.trim()
          : undefined,
    };
  });
  const themeId =
    typeof record.themeId === "string" && record.themeId.trim() ? record.themeId.trim() : null;
  return { files, themeId };
}

function normalizeMarkdownImageAttachment(value: unknown): MarkdownImageAttachmentRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("画像の形式が不正です。画像をコピーし直して、もう一度貼り付けてください。");
  }
  const record = value as Record<string, unknown>;
  const fileName = typeof record.fileName === "string" ? record.fileName : "image";
  const mimeType = typeof record.mimeType === "string" ? record.mimeType.toLowerCase() : "";
  const dataUrl = typeof record.dataUrl === "string" ? record.dataUrl : "";
  if (!IMAGE_MIME_EXTENSIONS[mimeType]) {
    throw new Error("対応していない画像形式です。PNG、JPEG、GIF、WebP、BMPを貼り付けてください。");
  }
  if (!dataUrl.startsWith(`data:${mimeType};base64,`)) {
    throw new Error(
      "画像データを読み取れませんでした。コピーし直して、もう一度貼り付けてください。",
    );
  }
  return { fileName, mimeType, dataUrl };
}

export class WorkspaceService {
  private readonly canonicalRecoveryPath: string;
  private readonly canonicalRecoveryWarningPath: string;
  private readonly conversationContextRecoveryDirectory: string;
  private readonly proposalMarkdownImages: ProposalMarkdownImageStore;
  private readonly documentFiles: DocumentFileStore;
  private readonly taskenCoreClient?: {
    inspect(): Promise<{ api_version: string; capabilities: string[] }>;
  };
  constructor(
    private readonly repository: WorkspaceRepository,
    private readonly userDataPath: string,
    private readonly now: () => string = () => new Date().toISOString(),
    taskenCoreClient?: {
      inspect(): Promise<{ api_version: string; capabilities: string[] }>;
    },
    proposalMarkdownImageDecoder: ProposalMarkdownImageDecoder = createNativeImageDecoder(
      nativeImage,
    ),
  ) {
    this.proposalMarkdownImages = new ProposalMarkdownImageStore(
      userDataPath,
      proposalMarkdownImageDecoder,
    );
    this.documentFiles = new DocumentFileStore(userDataPath);
    this.canonicalRecoveryPath = path.join(userDataPath, "canonical-markdown-recovery.json");
    this.canonicalRecoveryWarningPath = path.join(
      userDataPath,
      "canonical-markdown-recovery-warning.json",
    );
    this.conversationContextRecoveryDirectory = path.join(
      userDataPath,
      "conversation-context-recovery",
    );
    this.taskenCoreClient = taskenCoreClient;
  }

  loadWorkspace(includeDeleted = false, options: { withoutChangeEvents?: boolean } = {}): unknown {
    return measureMainPerformance("workspace_load", () => {
      this.recoverNoteDeletions();
      this.recoverConversationContextReceipts();
      this.recoverCanonicalMarkdownReceipts();
      this.migrateCanonicalMarkdownBindings();
      return this.repository.loadWorkspace(includeDeleted, options);
    });
  }

  /**
   * 画面が開いた範囲の来歴（#755 束0b）。workspace:load は来歴を載せないので、日誌・Activity・
   * AI作業の行・スライドのTimelineは、ここで日付の範囲かSessionを絞って読む。
   */
  listActivityEvents(query: ActivityEventsQuery): Array<Record<string, unknown>> {
    if (!query || typeof query !== "object" || Array.isArray(query))
      throw new Error("来歴を読む範囲が不正です。");
    if ("sessionIds" in query) {
      if (!Array.isArray(query.sessionIds) || query.sessionIds.length > 100)
        throw new Error("来歴を読むSessionの指定が不正です。");
      return this.repository.listChangeEventsForSessions(query.sessionIds);
    }
    return this.repository.listChangeEventsForDates({ from: query.from, to: query.to });
  }

  private noteDeletionPath(id: string): string {
    return path.join(this.userDataPath, "deleted-note-files", `${encodeURIComponent(id)}.json`);
  }

  private readNoteDeletion(id: string): NoteDeletionReceipt | null {
    const receiptPath = this.noteDeletionPath(id);
    if (!fs.existsSync(receiptPath)) return null;
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as NoteDeletionReceipt;
    const note = this.repository.get("note", id, true);
    const binding =
      note &&
      canonicalMarkdownBindingFromProperties(objectValue(note.properties_json), { noteId: id });
    if (
      receipt.noteId !== id ||
      typeof receipt.content !== "string" ||
      typeof receipt.pending !== "boolean" ||
      !binding ||
      typeof receipt.filePath !== "string" ||
      !this.sameFileSystemPath(this.canonicalBindingFilePath(binding), receipt.filePath) ||
      bufferSignature(Buffer.from(receipt.content, "base64")) !== receipt.signature ||
      binding.file_signature !== receipt.signature
    )
      throw new Error(
        "Noteの削除復旧記録が現在のMarkdownと一致しません。保存先と復旧記録を確認してください。",
      );
    assertExplicitCanonicalPath(receipt.filePath);
    return receipt;
  }

  private writeNoteDeletion(receipt: NoteDeletionReceipt): void {
    const receiptPath = this.noteDeletionPath(receipt.noteId);
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    this.writeAtomicText(receiptPath, JSON.stringify(receipt), randomUUID());
  }

  private restoreNoteFile(receipt: NoteDeletionReceipt): void {
    assertExplicitCanonicalPath(receipt.filePath);
    if (fs.existsSync(receipt.filePath)) {
      if (bufferSignature(fs.readFileSync(receipt.filePath)) !== receipt.signature) {
        throw new Error(
          "Noteの保存先に別の内容のファイルがあります。ファイルを移動してから復元してください。",
        );
      }
      return;
    }
    // The configured folder must still exist: an unavailable sync drive is not a new root.
    fs.writeFileSync(receipt.filePath, Buffer.from(receipt.content, "base64"), { flag: "wx" });
  }

  private removeNoteFile(receipt: NoteDeletionReceipt): void {
    assertExplicitCanonicalPath(receipt.filePath);
    if (!fs.existsSync(receipt.filePath)) return;
    if (bufferSignature(fs.readFileSync(receipt.filePath)) !== receipt.signature) {
      throw new Error(
        "NoteのMarkdownが外部で変更されています。内容を確認して再保存してから削除してください。",
      );
    }
    fs.unlinkSync(receipt.filePath);
  }

  private recoverNoteDeletions(targetId?: string): void {
    const directory = path.dirname(this.noteDeletionPath("placeholder"));
    if (!fs.existsSync(directory)) return;
    const names = targetId
      ? [path.basename(this.noteDeletionPath(targetId))]
      : fs.readdirSync(directory);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      if (!fs.existsSync(path.join(directory, name))) continue;
      try {
        const stored = JSON.parse(
          fs.readFileSync(path.join(directory, name), "utf8"),
        ) as NoteDeletionReceipt;
        if (!stored.pending) continue;
        const id = decodeURIComponent(name.slice(0, -5));
        const receipt = this.readNoteDeletion(id);
        if (!receipt?.pending) continue;
        const note = this.repository.get("note", id, true);
        if (note?.deleted_at) {
          this.removeNoteFile(receipt);
          this.writeNoteDeletion({ ...receipt, pending: false });
        } else {
          this.restoreNoteFile(receipt);
          fs.unlinkSync(this.noteDeletionPath(id));
        }
      } catch (error) {
        // Offline roots, collisions and damaged receipts must not prevent other
        // records from loading. Explicit retry of this Note reports the failure.
        if (targetId) throw error;
        console.warn(`Noteの削除・復元を自動復旧できませんでした。${errorText(error)}`);
      }
    }
  }

  private commitWorkLogLifecycle(
    id: string,
    commit: WorkLogLifecycleCommit,
  ): Record<string, unknown> | null {
    return this.repository.runTransaction((transaction) => {
      const note =
        commit.status === "no_change"
          ? this.repository.get("note", id, true)
          : commit.command.name === "DeleteWorkLog"
            ? transaction.remove("note", id)
            : this.repository.restore("note", id);
      if (!note) throw new ApplicationCommandError("NOT_FOUND", "作業記録が見つかりません。");
      transaction.save("change_event", workLogLifecycleEvent(commit, note, this.now()));
      return note;
    });
  }

  changeWorkLogLifecycle(
    value: WorkLogLifecycleCommand,
    actor: { kind: "user"; id: string },
  ): WorkLogLifecycleReceipt {
    const command = normalizeWorkLogLifecycleCommand(value);
    const fingerprint = workLogLifecycleFingerprint(command, actor);
    const previous: Record<string, unknown> | undefined = changeEventsForCommand(
      this.repository,
      command.commandId,
    )[0];
    if (previous) {
      if (previous.command_fingerprint !== fingerprint || previous.command_name !== command.name)
        throw new ApplicationCommandError(
          "COMMAND_ID_REUSED",
          "同じCommand IDの内容が異なります。",
        );
      const marker = objectValue(parsedRecord(previous.metadata).work_log_lifecycle);
      const receipt = objectValue(marker.receipt);
      if (
        marker.schema !== "tasken-work-log-lifecycle/v1" ||
        receipt.commandId !== command.commandId ||
        receipt.noteId !== command.noteId
      )
        throw new ApplicationCommandError(
          "COMMAND_ID_REUSED",
          "作業記録のCommand receiptを確認できません。",
        );
      return receipt as unknown as WorkLogLifecycleReceipt;
    }
    this.recoverNoteDeletions(command.noteId);
    const note = this.repository.get("note", command.noteId, true);
    if (
      !note ||
      objectValue(objectValue(note.properties_json).work_log).schema !== "tasken-work-log/v1"
    )
      throw new ApplicationCommandError("NOT_FOUND", "作業記録が見つかりません。");
    const noChange = Boolean(note.deleted_at) === (command.name === "DeleteWorkLog");
    if (!noChange && Number(note.version) !== command.expectedVersion)
      throw new ApplicationCommandError(
        "CONFLICT",
        "作業記録が更新されています。再読み込みしてください。",
      );
    const commit: WorkLogLifecycleCommit = {
      command,
      actor,
      fingerprint,
      before: note,
      status: noChange ? "no_change" : "applied",
    };
    const saved = noChange
      ? this.commitWorkLogLifecycle(command.noteId, commit)
      : command.name === "DeleteWorkLog"
        ? this.removeEntity("note", command.noteId, commit)
        : this.restoreEntity("note", command.noteId, commit);
    if (!saved) throw new ApplicationCommandError("NOT_FOUND", "作業記録が見つかりません。");
    return {
      commandId: command.commandId,
      noteId: command.noteId,
      noteVersion: Number(saved.version),
      status: commit.status,
    };
  }

  removeEntity(
    type: string,
    id: string,
    workLogCommit?: WorkLogLifecycleCommit,
  ): Record<string, unknown> | null {
    if (type !== "note") return this.repository.remove(type, id);
    this.recoverNoteDeletions(id);
    const note = this.repository.get(type, id, true);
    if (!note || note.deleted_at) return note;
    const binding = canonicalMarkdownBindingFromProperties(objectValue(note.properties_json), {
      noteId: id,
    });
    // 別の OS の端末が結び付けたファイル（#810）は、この端末では触れない。保存と同じく
    // DB の側だけ消し（取り消せる）、ファイルはそのままにする。復旧記録も作らないので、
    // 戻すときも DB の側だけ戻る。ルート相対の結び付け（#814）はこの端末のルートで
    // 引き直した先を対象にし、引き直せなければ同じく DB の側だけ消す。
    const canonicalPath = this.canonicalBindingFilePath(binding);
    if (!binding || !canonicalPath || isForeignAbsolutePath(canonicalPath))
      return workLogCommit
        ? this.commitWorkLogLifecycle(id, workLogCommit)
        : this.repository.remove(type, id);
    assertExplicitCanonicalPath(canonicalPath);
    if (!fs.existsSync(canonicalPath)) {
      // A file already deleted outside Tasken needs no further cleanup. Preserve
      // that absence on Undo; an unavailable folder must still report an error.
      const directory = path.dirname(canonicalPath);
      if (fs.existsSync(directory) && fs.statSync(directory).isDirectory()) {
        return workLogCommit
          ? this.commitWorkLogLifecycle(id, workLogCommit)
          : this.repository.remove(type, id);
      }
      throw new Error(
        "NoteのMarkdownが見つかりません。保存先の接続とファイルを確認してから削除してください。",
      );
    }
    const content = fs.readFileSync(canonicalPath);
    const signature = bufferSignature(content);
    if (!binding.file_signature || signature !== binding.file_signature) {
      throw new Error(
        "NoteのMarkdownが外部で変更されています。内容を確認して再保存してから削除してください。",
      );
    }
    const sharedOwner = this.repository.list("note").some((other) => {
      if (other.id === id) return false;
      const otherBinding = canonicalMarkdownBindingFromProperties(
        objectValue(other.properties_json),
        { noteId: String(other.id) },
      );
      const otherPath = this.canonicalBindingFilePath(otherBinding);
      return Boolean(otherPath && this.sameFileSystemPath(otherPath, canonicalPath));
    });
    if (sharedOwner)
      throw new Error(
        "同じMarkdownに別のNoteも接続しています。保存先を分けてから削除してください。",
      );
    const receipt: NoteDeletionReceipt = {
      noteId: id,
      filePath: canonicalPath,
      content: content.toString("base64"),
      signature,
      pending: true,
    };
    this.writeNoteDeletion(receipt);
    let removed: Record<string, unknown> | null;
    try {
      this.removeNoteFile(receipt);
      removed = workLogCommit
        ? this.commitWorkLogLifecycle(id, workLogCommit)
        : this.repository.remove(type, id);
    } catch (error) {
      // SQLite is the commit point. A crash or failed compensation retains the receipt.
      this.recoverNoteDeletions();
      throw error;
    }
    try {
      this.writeNoteDeletion({ ...receipt, pending: false });
    } catch (error) {
      console.warn(`Noteは削除済みです。復旧記録の更新を次回再試行します。${errorText(error)}`);
    }
    return removed;
  }

  private sameFileSystemPath(left: string, right: string): boolean {
    const normalize = (value: string): string => {
      const resolved = path.resolve(value);
      return process.platform === "win32" ? resolved.toLocaleLowerCase() : resolved;
    };
    return normalize(left) === normalize(right);
  }

  /** Human-only IPC action; records recognition without changing authority or origin. */
  markAiItemSeen(type: "task" | "note" | "document", id: string): Record<string, unknown> {
    if (type !== "task" && type !== "note" && type !== "document")
      throw new Error("Task/Note/Documentだけを確認できます。");
    const current = this.repository.get(type, id);
    if (!current || objectValue(current.ai_creation).schema !== "tasken-ai-creation/v1")
      throw new Error("AI作成の項目が見つかりません。");
    if (current.ai_seen_at) return current;
    const entity = { ...current, ai_seen_at: this.now() };
    if (type === "note")
      return this.saveCanonicalNote({
        entity,
        snapshot: {
          owner: { recordType: "note", entityId: id },
          body: String(current.body_markdown || ""),
          expectedRevision: Number(current.version),
        },
        options: { source: String(current.source || "ai") },
      });
    return this.repository.save(type, entity, { source: String(current.source || "ai") });
  }

  /** 同じバッチ（ai_creation.command_id）で作られた未確認Taskを一括で確認済み（ai_seen_at）にする（#883）。 */
  markAiBatchSeen(commandId: string): {
    updatedCount: number;
    seenAt: string;
    updatedIds: string[];
  } {
    const targetId = String(commandId || "").trim();
    if (!targetId) throw new Error("確認するバッチIDを指定してください。");
    const seenAt = this.now();
    const targets = this.repository.list("task", false).filter((task) => {
      const origin = objectValue(task.ai_creation);
      return (
        origin.schema === "tasken-ai-creation/v1" &&
        String(origin.command_id || "") === targetId &&
        !task.ai_seen_at
      );
    });
    const updatedIds: string[] = [];
    if (targets.length > 0) {
      this.repository.runTransaction((tx) => {
        for (const task of targets) {
          tx.save("task", { ...task, ai_seen_at: seenAt }, { source: String(task.source || "ai") });
          updatedIds.push(String(task.id));
        }
      });
    }
    return { updatedCount: updatedIds.length, seenAt, updatedIds };
  }

  restoreEntity(
    type: string,
    id: string,
    workLogCommit?: WorkLogLifecycleCommit,
  ): Record<string, unknown> | null {
    if (type !== "note") return this.repository.restore(type, id);
    this.recoverNoteDeletions(id);
    const receipt = this.readNoteDeletion(id);
    if (!receipt)
      return workLogCommit
        ? this.commitWorkLogLifecycle(id, workLogCommit)
        : this.repository.restore(type, id);
    // Check collisions before marking the operation pending: an unrelated file must
    // never become a startup cleanup candidate after an unsuccessful Undo.
    if (
      fs.existsSync(receipt.filePath) &&
      bufferSignature(fs.readFileSync(receipt.filePath)) !== receipt.signature
    ) {
      throw new Error(
        "Noteの保存先に別の内容のファイルがあります。ファイルを移動してから復元してください。",
      );
    }
    this.writeNoteDeletion({ ...receipt, pending: true });
    let restored: Record<string, unknown> | null;
    try {
      this.restoreNoteFile(receipt);
      restored = workLogCommit
        ? this.commitWorkLogLifecycle(id, workLogCommit)
        : this.repository.restore(type, id);
    } catch (error) {
      this.recoverNoteDeletions();
      throw error;
    }
    try {
      fs.unlinkSync(this.noteDeletionPath(id));
    } catch (error) {
      console.warn(`Noteは復元済みです。復旧記録の削除を次回再試行します。${errorText(error)}`);
    }
    return restored;
  }

  private writeAtomicText(filePath: string, content: string, operationId: string): string | null {
    return writeAtomicTextFile(filePath, content, operationId);
  }

  /**
   * 会話の AI Context を置く Theme folder（#810）。新しい公開と sync の参照は、Tasken ルートの
   * Themes/ の下だけを marker で探す。前の版の theme:<id> の参照（公開中のもの）だけは、
   * Theme に storage_root があればその下を見る。前に公開した場所で更新・解除し、
   * 別の場所にもう 1 つ作らないため。
   */
  private resolveConversationContextThemeFolder(
    theme: Record<string, unknown>,
    activeBinding: { storage_root_id?: string | null } | null,
  ) {
    const legacy = Boolean(activeBinding) && !conversationContextRootBound(activeBinding);
    return discoverThemeFolderLocation({
      syncRoot: String(this.repository.getPreference("artifactDirectory") || ""),
      legacyThemeStorageRoot:
        legacy && typeof theme.storage_root === "string" ? theme.storage_root : "",
      themeId: String(theme.id || ""),
      themeCode: typeof theme.code === "string" ? theme.code : "",
      displayName: String(theme.name || theme.title || ""),
    });
  }

  /** Tasken ルートから Theme folder までの相対パス（/ 区切り）。ルートの外なら undefined。 */
  private conversationContextThemeFolderPath(themeFolder: string): string | undefined {
    const root = String(this.repository.getPreference("artifactDirectory") || "").trim();
    if (!root) return undefined;
    const relative = path.relative(path.resolve(root), path.resolve(themeFolder));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
    return relative.split(path.sep).join("/");
  }

  private saveConversationContextResource(
    entity: Record<string, unknown>,
  ): Record<string, unknown> {
    return this.repository.save("resource", entity, {
      __conversationContextPublicationWrite: true,
    });
  }

  private conversationContextInput(
    requestValue: unknown,
    publishedAt?: string,
  ): {
    resource: Record<string, unknown>;
    theme: Record<string, unknown>;
    plan: ConversationContextPlan;
    location: ReturnType<typeof discoverThemeFolderLocation>;
  } {
    const request = objectValue(requestValue);
    const conversationId =
      typeof request.conversationId === "string" ? request.conversationId.trim() : "";
    if (!conversationId)
      throw new Error("Conversation IDがありません。Viewerを開き直してください。");
    const resource = this.repository.get("resource", conversationId);
    if (!resource || resource.deleted_at || resource.resource_scope !== "chat_ref") {
      throw new Error("Conversationが見つかりません。Viewerを開き直してください。");
    }
    const themeId = String(resource.theme_id || resource.project_id || "").trim();
    const theme = themeId
      ? this.repository.get("theme", themeId) || this.repository.get("project", themeId)
      : null;
    if (!theme || theme.deleted_at) {
      throw new Error("AI Contextへ保存するにはConversationへThemeを設定してください。");
    }
    const selectedMessageIndexes = Array.isArray(request.selectedMessageIndexes)
      ? request.selectedMessageIndexes
      : undefined;
    const publication = normalizeConversationContextPublication(
      resource.conversation_context_publication,
    );
    const activeBinding = publication?.status !== "removed" ? publication : null;
    const location = this.resolveConversationContextThemeFolder(theme, activeBinding);
    const plan = buildConversationContextPlan({
      resource,
      theme,
      scope:
        request.scope === "selected_turns"
          ? "selected_turns"
          : request.scope === "full"
            ? "full"
            : undefined,
      selectedMessageIndexes,
      publishedAt,
      // 新しい公開先は、marker で見つけた Theme folder の下にする（Theme の識別子を変えた後も同じフォルダ）。
      themeFolderPath:
        location.status === "ok" && !(activeBinding && !conversationContextRootBound(activeBinding))
          ? this.conversationContextThemeFolderPath(location.themeFolder)
          : undefined,
    });
    return { resource, theme, plan, location };
  }

  private conversationContextLocation(
    theme: Record<string, unknown>,
    plan: ConversationContextPlan,
  ) {
    const publication = normalizeConversationContextPublication(
      this.repository.get("resource", plan.conversation_id)?.conversation_context_publication,
    );
    const bindingThemeId = publication?.status !== "removed" ? publication?.theme_id : null;
    const bindingTheme = bindingThemeId
      ? this.repository.get("theme", bindingThemeId, true) ||
        this.repository.get("project", bindingThemeId, true)
      : theme;
    if (!bindingTheme) return { location: { status: "theme_missing" as const }, storage: null };
    const location = this.resolveConversationContextThemeFolder(
      bindingTheme,
      publication?.status !== "removed" ? publication : null,
    );
    if (location.status !== "ok") return { location, storage: null };
    const parts = publication ? conversationContextPathParts(publication) : null;
    const storage =
      publication?.status === "published" && parts
        ? inspectConversationContextFile({
            themeFolder: location.themeFolder,
            relativePath: parts.themeRelativePath,
            contentHash: publication.content_hash,
          })
        : null;
    return { location, storage };
  }

  getConversationContextPreview(requestValue: unknown): ConversationContextPreviewResult {
    const request = objectValue(requestValue);
    const existing =
      typeof request.conversationId === "string"
        ? this.repository.get("resource", request.conversationId.trim())
        : null;
    const publication = normalizeConversationContextPublication(
      existing?.conversation_context_publication,
    );
    const plannedPublishedAt = publication?.published_at || this.now();
    const { theme, plan } = this.conversationContextInput(request, plannedPublishedAt);
    const { location, storage } = this.conversationContextLocation(theme, plan);
    const storageDirty =
      publication?.status === "published" && (!storage?.exists || !storage.current);
    return {
      conversationId: plan.conversation_id,
      themeId: plan.theme_id,
      storageRootId:
        publication?.status !== "removed" && publication?.storage_root_id
          ? publication.storage_root_id
          : plan.storage_root_id,
      relativePath: plan.relative_path,
      plannedPublishedAt,
      scope: plan.scope,
      selectedMessageIndexes: plan.selected_message_indexes,
      messageCount: plan.message_count,
      sourceMessageCount: plan.source_message_count,
      publicationState: storageDirty ? "dirty" : plan.publication_state,
      dirty: plan.dirty || Boolean(storageDirty),
      allowed: plan.allowed && location.status === "ok",
      locationStatus: location.status,
      content: plan.content,
      contentHash: plan.content_hash,
      sourceRevision: plan.source_revision,
      exclusions: plan.exclusion_reasons,
      warnings: plan.warnings,
      blockingReasons: [
        ...plan.blocking_reasons,
        ...(location.status === "ok"
          ? []
          : ["ThemeのOneDrive保存先を利用できません。Settingsを確認してください。"]),
      ],
      sourceUrl: plan.source_url,
      theme: plan.theme,
      summary: plan.summary,
      freshness: plan.freshness,
      authority: plan.authority,
    };
  }

  publishConversationContext(requestValue: unknown): ConversationContextPublishResult {
    const request = objectValue(requestValue);
    const plannedPublishedAt =
      typeof request.plannedPublishedAt === "string" ? request.plannedPublishedAt.trim() : "";
    const expectedContentHash =
      typeof request.expectedContentHash === "string" ? request.expectedContentHash.trim() : "";
    if (
      !plannedPublishedAt ||
      Number.isNaN(new Date(plannedPublishedAt).getTime()) ||
      !expectedContentHash
    ) {
      throw new Error("AI Context Previewが古いため、内容を確認し直してください。");
    }
    const { resource, plan, location } = this.conversationContextInput(request, plannedPublishedAt);
    if (plan.content_hash !== expectedContentHash) {
      return {
        conversationId: plan.conversation_id,
        themeId: plan.theme_id,
        publicationState: "stale_preview",
        dirty: true,
        written: false,
        contentHash: plan.content_hash,
        error: "ConversationがPreview後に変更されました。内容を確認し直してください。",
      };
    }
    if (!plan.allowed) {
      throw new Error(plan.blocking_reasons[0] || "M365への公開が許可されていません。");
    }
    const planParts = conversationContextPathParts(plan);
    if (location.status !== "ok" || !planParts)
      throw new Error("ThemeのOneDrive保存先を利用できません。Settingsを確認してください。");
    const ensured = ensureThemeFolderLocation(location, { operationId: randomUUID() });
    if (ensured.status !== "ok") throw new Error("ThemeのOneDrive保存先を準備できませんでした。");
    const existingPublication = normalizeConversationContextPublication(
      resource.conversation_context_publication,
    );
    if (
      existingPublication?.status !== "removed" &&
      existingPublication?.theme_id &&
      existingPublication.theme_id !== plan.theme_id
    ) {
      throw new Error(
        "以前のThemeに公開済みです。先にAI Contextから外してから、新しいThemeへ公開してください。",
      );
    }
    if (
      existingPublication?.status === "published" &&
      existingPublication.content_hash === plan.content_hash &&
      existingPublication.source_revision === plan.source_revision
    ) {
      const storage = inspectConversationContextFile({
        themeFolder: ensured.themeFolder,
        relativePath: planParts.themeRelativePath,
        contentHash: plan.content_hash,
      });
      if (storage.current && existingPublication.relative_path === plan.relative_path) {
        return {
          conversationId: plan.conversation_id,
          themeId: plan.theme_id,
          publicationState: "published",
          dirty: false,
          written: false,
          contentHash: plan.content_hash,
        };
      }
    }
    const operationId = randomUUID();
    const pendingPublication = {
      schema: CONVERSATION_CONTEXT_PUBLICATION_SCHEMA,
      status: "publishing",
      scope: plan.scope,
      selected_message_indexes: plan.selected_message_indexes,
      theme_id: plan.theme_id,
      storage_root_id: plan.storage_root_id,
      relative_path: plan.relative_path,
      content_hash: plan.content_hash,
      source_revision: plan.source_revision,
      published_at: plannedPublishedAt,
      updated_at: this.now(),
      removed_at: null,
      operation_id: operationId,
      last_error: null,
    };
    const pendingResource = this.saveConversationContextResource({
      ...resource,
      conversation_context_publication: pendingPublication,
    });
    try {
      const fileResult = publishConversationContextFile({
        themeFolder: ensured.themeFolder,
        conversationId: plan.conversation_id,
        themeId: plan.theme_id,
        relativePath: planParts.themeRelativePath,
        content: plan.content,
        contentHash: plan.content_hash,
        operationId,
        recoveryDirectory: this.conversationContextRecoveryDirectory,
      });
      this.saveConversationContextResource({
        ...pendingResource,
        conversation_context_publication: {
          ...pendingPublication,
          status: "published",
          operation_id: null,
          updated_at: this.now(),
        },
      });
      completeConversationContextOperation(this.conversationContextRecoveryDirectory, operationId);
      return {
        conversationId: plan.conversation_id,
        themeId: plan.theme_id,
        publicationState: "published",
        dirty: false,
        written: fileResult.written,
        contentHash: plan.content_hash,
      };
    } catch (error) {
      try {
        const recoverable = listConversationContextOperations(
          this.conversationContextRecoveryDirectory,
        ).some(
          (item) =>
            item.receipt?.operationId === operationId && item.receipt.phase === "file_written",
        );
        const current = this.repository.get("resource", plan.conversation_id);
        if (
          current &&
          normalizeConversationContextPublication(current.conversation_context_publication)
            ?.operation_id === operationId
        ) {
          this.saveConversationContextResource({
            ...current,
            conversation_context_publication: {
              ...pendingPublication,
              status: "publish_failed",
              operation_id: recoverable ? operationId : null,
              last_error: "file_or_database_write_failed",
              updated_at: this.now(),
            },
          });
        }
      } catch {
        // Receiptとpublishing stateを残し、次回起動でfile read-back後に復旧する。
      }
      throw new Error(
        "AI Contextファイルを更新できませんでした。OneDriveの同期状態と保存先を確認して再試行してください。",
      );
    }
  }

  removeConversationContext(requestValue: unknown): ConversationContextRemoveResult {
    const request = objectValue(requestValue);
    const conversationId =
      typeof request.conversationId === "string" ? request.conversationId.trim() : "";
    const resource = conversationId ? this.repository.get("resource", conversationId) : null;
    if (!resource || resource.deleted_at || resource.resource_scope !== "chat_ref")
      throw new Error("Conversationが見つかりません。");
    const publication = normalizeConversationContextPublication(
      resource.conversation_context_publication,
    );
    if (!publication || publication.status === "removed") {
      return {
        conversationId,
        themeId: String(resource.theme_id || resource.project_id || ""),
        publicationState: "removed",
        removed: false,
      };
    }
    const themeId =
      publication.theme_id || String(resource.theme_id || resource.project_id || "").trim();
    const storageRootId = publication.storage_root_id || legacyConversationContextRootId(themeId);
    const parts = conversationContextPathParts(publication);
    if (
      !themeId ||
      !parts ||
      (storageRootId !== CONVERSATION_CONTEXT_ROOT_ID &&
        storageRootId !== legacyConversationContextRootId(themeId))
    )
      throw new Error("Conversationの公開先bindingが不正です。再読込してから再試行してください。");
    const theme =
      this.repository.get("theme", themeId, true) || this.repository.get("project", themeId, true);
    if (!theme) throw new Error("ConversationのThemeが見つかりません。");
    const location = this.resolveConversationContextThemeFolder(theme, publication);
    if (location.status !== "ok")
      throw new Error("ThemeのOneDrive保存先を利用できません。Settingsを確認してください。");
    const ensured = ensureThemeFolderLocation(location, { operationId: randomUUID() });
    if (ensured.status !== "ok") throw new Error("ThemeのOneDrive保存先を準備できませんでした。");
    const operationId = randomUUID();
    const pendingPublication = {
      ...publication,
      status: "removing",
      operation_id: operationId,
      updated_at: this.now(),
      last_error: null,
    };
    const pendingResource = this.saveConversationContextResource({
      ...resource,
      conversation_context_publication: pendingPublication,
    });
    try {
      const fileResult = removeConversationContextFile({
        themeFolder: ensured.themeFolder,
        conversationId,
        themeId,
        relativePath: parts.themeRelativePath,
        operationId,
        recoveryDirectory: this.conversationContextRecoveryDirectory,
      });
      this.saveConversationContextResource({
        ...pendingResource,
        conversation_context_publication: {
          ...pendingPublication,
          status: "removed",
          content_hash: null,
          source_revision: null,
          operation_id: null,
          removed_at: this.now(),
          updated_at: this.now(),
        },
      });
      completeConversationContextOperation(this.conversationContextRecoveryDirectory, operationId);
      return {
        conversationId,
        themeId,
        publicationState: "removed",
        removed: fileResult.removed,
      };
    } catch (error) {
      try {
        const recoverable = listConversationContextOperations(
          this.conversationContextRecoveryDirectory,
        ).some(
          (item) =>
            item.receipt?.operationId === operationId && item.receipt.phase === "file_removed",
        );
        const current = this.repository.get("resource", conversationId);
        if (
          current &&
          normalizeConversationContextPublication(current.conversation_context_publication)
            ?.operation_id === operationId
        ) {
          this.saveConversationContextResource({
            ...current,
            conversation_context_publication: {
              ...pendingPublication,
              status: "removal_failed",
              operation_id: recoverable ? operationId : null,
              last_error: "file_or_database_write_failed",
              updated_at: this.now(),
            },
          });
        }
      } catch {
        // Receiptとremoving stateを残し、次回起動でfile absence確認後に復旧する。
      }
      throw new Error(
        "AI Contextファイルを解除できませんでした。OneDriveの同期状態と保存先を確認して再試行してください。",
      );
    }
  }

  private recoverConversationContextReceipts(): void {
    for (const item of listConversationContextOperations(
      this.conversationContextRecoveryDirectory,
    )) {
      const receipt = item.receipt;
      if (!receipt) {
        console.warn(
          `Conversation AI Context recovery receiptを読めませんでした。${item.error || ""}`,
        );
        continue;
      }
      try {
        const resource = this.repository.get("resource", receipt.conversationId, true);
        const publication = normalizeConversationContextPublication(
          resource?.conversation_context_publication,
        );
        if (!resource || !publication || publication.operation_id !== receipt.operationId) {
          // 新しい操作が正本なら古いreceiptは再適用しない。
          completeConversationContextOperation(
            this.conversationContextRecoveryDirectory,
            receipt.operationId,
          );
          continue;
        }
        const theme =
          this.repository.get("theme", receipt.themeId, true) ||
          this.repository.get("project", receipt.themeId, true);
        if (!theme) throw new Error("Themeが見つかりません。");
        // 操作中の公開先の参照（sync か前の版の theme:<id>）で、同じ Theme folder を探す。
        const location = this.resolveConversationContextThemeFolder(theme, publication);
        if (location.status !== "ok")
          throw new Error(`Theme保存先を再発見できません: ${location.status}`);
        let phase = receipt.phase;
        if (phase === "planned") {
          const storage = inspectConversationContextFile({
            themeFolder: location.themeFolder,
            relativePath: receipt.relativePath,
            contentHash: receipt.contentHash,
          });
          if (receipt.action === "publish" && storage.current) phase = "file_written";
          else if (receipt.action === "remove" && !storage.exists) phase = "file_removed";
          else {
            this.saveConversationContextResource({
              ...resource,
              conversation_context_publication: {
                ...publication,
                status: receipt.action === "publish" ? "publish_failed" : "removal_failed",
                operation_id: null,
                last_error: "file_operation_incomplete",
                updated_at: this.now(),
              },
            });
            completeConversationContextOperation(
              this.conversationContextRecoveryDirectory,
              receipt.operationId,
            );
            continue;
          }
        }
        if (receipt.action === "publish" && phase === "file_written") {
          const storage = inspectConversationContextFile({
            themeFolder: location.themeFolder,
            relativePath: receipt.relativePath,
            contentHash: receipt.contentHash,
          });
          if (!storage.current) throw new Error("公開fileのread-back hashが一致しません。");
          this.saveConversationContextResource({
            ...resource,
            conversation_context_publication: {
              ...publication,
              status: "published",
              operation_id: null,
              last_error: null,
              updated_at: this.now(),
            },
          });
          completeConversationContextOperation(
            this.conversationContextRecoveryDirectory,
            receipt.operationId,
          );
          continue;
        }
        if (receipt.action === "remove" && phase === "file_removed") {
          const storage = inspectConversationContextFile({
            themeFolder: location.themeFolder,
            relativePath: receipt.relativePath,
            contentHash: publication.content_hash,
          });
          if (storage.exists) throw new Error("解除済みfileが残っています。");
          this.saveConversationContextResource({
            ...resource,
            conversation_context_publication: {
              ...publication,
              status: "removed",
              content_hash: null,
              source_revision: null,
              operation_id: null,
              removed_at: this.now(),
              last_error: null,
              updated_at: this.now(),
            },
          });
          completeConversationContextOperation(
            this.conversationContextRecoveryDirectory,
            receipt.operationId,
          );
          continue;
        }
        throw new Error("file操作が完了していないため自動確定できません。");
      } catch (error) {
        console.warn(
          `Conversation AI Context ${receipt.operationId} を自動復旧できませんでした。${errorText(error)}`,
        );
      }
    }
  }

  private readCanonicalFile(filePath: string): CanonicalFileSnapshot {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile())
        return {
          exists: false,
          content: "",
          signature: "",
          size: null,
          mtimeMs: null,
          error: "正本Markdownが通常のファイルではありません。",
        };
      const rawContent = fs.readFileSync(filePath);
      const content = rawContent.toString("utf8");
      return {
        exists: true,
        content,
        signature: bufferSignature(rawContent),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        try {
          fs.statSync(path.dirname(filePath));
          return { exists: false, content: "", signature: "", size: null, mtimeMs: null };
        } catch (directoryError) {
          return {
            exists: false,
            content: "",
            signature: "",
            size: null,
            mtimeMs: null,
            error: errorText(directoryError),
          };
        }
      }
      return {
        exists: false,
        content: "",
        signature: "",
        size: null,
        mtimeMs: null,
        error: errorText(error),
      };
    }
  }

  private readCanonicalRecoveryReceipts(): CanonicalRecoveryReceipt[] {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.canonicalRecoveryPath, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("recovery receiptのJSON配列が必要です。");
      const receipts = parsed.filter(
        (entry): entry is CanonicalRecoveryReceipt =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as Record<string, unknown>).operationId === "string" &&
          typeof (entry as Record<string, unknown>).noteId === "string" &&
          typeof (entry as Record<string, unknown>).filePath === "string" &&
          typeof (entry as Record<string, unknown>).content === "string" &&
          typeof (entry as Record<string, unknown>).entity === "object" &&
          typeof (entry as Record<string, unknown>).binding === "object",
      );
      if (receipts.length !== parsed.length)
        throw new Error("recovery receiptの項目形式が不正です。");
      for (const receipt of receipts) {
        if (
          String(receipt.entity.id || "") !== receipt.noteId ||
          "additionalOperations" in receipt
        ) {
          throw new Error("recovery receiptのNoteまたは副作用schemaが不正です。");
        }
        normalizeCanonicalNoteAiCompanion(receipt.noteAiCompanion, receipt.noteId);
        normalizeWorkLogCompanion(receipt.workLogCompanion, receipt.noteId);
      }
      return receipts;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      this.quarantineCorruptCanonicalRecovery(error);
      return [];
    }
  }

  private quarantineCorruptCanonicalRecovery(error: unknown): void {
    const corruptPath = `${this.canonicalRecoveryPath}.corrupt-${Date.now()}-${randomUUID()}.json`;
    let quarantinedPath = "";
    try {
      if (fs.existsSync(this.canonicalRecoveryPath)) {
        fs.renameSync(this.canonicalRecoveryPath, corruptPath);
        quarantinedPath = corruptPath;
      }
    } catch (quarantineError) {
      quarantinedPath = `退避失敗: ${errorText(quarantineError)}`;
    }
    const warning = {
      detectedAt: new Date().toISOString(),
      recoveryPath: this.canonicalRecoveryPath,
      quarantinedPath,
      reason: errorText(error),
    };
    try {
      this.writeAtomicText(
        this.canonicalRecoveryWarningPath,
        `${JSON.stringify(warning, null, 2)}\n`,
        randomUUID(),
      );
    } catch (warningError) {
      // JSON破損を握りつぶさないため、警告ファイルの作成失敗もMainログへ残す。
      console.warn(
        `canonical Markdown recovery receiptの警告保存に失敗しました。${errorText(warningError)}`,
      );
    }
    console.warn(`canonical Markdown recovery receiptを検証できませんでした。${errorText(error)}`);
  }

  private writeCanonicalRecoveryReceipts(receipts: CanonicalRecoveryReceipt[]): void {
    if (!receipts.length) {
      try {
        if (fs.existsSync(this.canonicalRecoveryPath)) fs.unlinkSync(this.canonicalRecoveryPath);
      } catch {
        // 復旧済みreceiptの掃除失敗は、次回起動時に再確認できるよう無視する。
      }
      return;
    }
    this.writeAtomicText(
      this.canonicalRecoveryPath,
      `${JSON.stringify(receipts, null, 2)}\n`,
      randomUUID(),
    );
  }

  private addCanonicalRecoveryReceipt(receipt: CanonicalRecoveryReceipt): void {
    const receipts = this.readCanonicalRecoveryReceipts().filter(
      (entry) => entry.operationId !== receipt.operationId,
    );
    receipts.push(receipt);
    this.writeCanonicalRecoveryReceipts(receipts);
  }

  private removeCanonicalRecoveryReceipt(operationId: string): void {
    this.writeCanonicalRecoveryReceipts(
      this.readCanonicalRecoveryReceipts().filter((entry) => entry.operationId !== operationId),
    );
  }

  private sameCanonicalBinding(
    left: ReturnType<typeof normalizeCanonicalMarkdownBinding> | null,
    right: ReturnType<typeof normalizeCanonicalMarkdownBinding> | null,
  ): boolean {
    if (!left || !right) return left === right;
    const keys: Array<keyof typeof left> = [
      "schema_version",
      "binding_id",
      "mode",
      "canonical_path",
      "storage_root_id",
      "relative_path",
      "directory",
      "root_identity",
      "file_name",
      "body_signature",
      "file_signature",
      "file_size",
      "file_mtime_ms",
      "last_synced_revision",
      "sync_state",
      "last_operation_id",
      "last_attempt_at",
      "last_synced_at",
      "last_error",
      "file_ahead_signature",
    ];
    return keys.every((key) => left[key] === right[key]);
  }

  private resolveCanonicalRecoveryReceiptsForSave(
    noteId: string,
    operationId: string,
    actualRevision: number,
  ): void {
    // 同じNoteの、今回の保存開始時点以前のreceiptは新しいin_sync正本で
    // supersedeされたものとして解決する。別Noteや未来のrevisionは残す。
    try {
      this.writeCanonicalRecoveryReceipts(
        this.readCanonicalRecoveryReceipts().filter(
          (receipt) =>
            receipt.noteId !== noteId ||
            (receipt.operationId !== operationId &&
              Number(receipt.baseRevision || 0) > actualRevision),
        ),
      );
    } catch (error) {
      // DB/fileの正本保存自体は成功している。receipt掃除だけ失敗した場合は
      // warningを残し、次回起動のin_sync照合で安全に解決できるようreceiptを保つ。
      console.warn(`canonical Markdown recovery receiptの解決に失敗しました。${errorText(error)}`);
    }
  }

  recoverCanonicalMarkdownReceipts(): void {
    const receipts = this.readCanonicalRecoveryReceipts();
    if (!receipts.length) return;
    const remaining: CanonicalRecoveryReceipt[] = [];
    for (const receipt of receipts) {
      try {
        const companions = normalizeDocumentSaveCompanions(receipt.companions, receipt.noteId);
        const noteAiCompanion = normalizeCanonicalNoteAiCompanion(
          receipt.noteAiCompanion,
          receipt.noteId,
        );
        const workLogCompanion = normalizeWorkLogCompanion(
          receipt.workLogCompanion,
          receipt.noteId,
        );
        const current = this.repository.get("note", receipt.noteId, true);
        // A later deletion supersedes a pending save. Replaying its binding here
        // would invalidate the deletion backup and could resurrect the Note.
        if (current?.deleted_at) continue;
        // receiptはfile write後の復旧候補であり、DBのcurrentを上書きする正本ではない。
        const snapshot = this.readCanonicalFile(receipt.filePath);
        const expectedSignature = markdownSignature(receipt.content);
        const binding = normalizeCanonicalMarkdownBinding(receipt.binding, {
          noteId: receipt.noteId,
        });
        const baseRevision = Number.isInteger(receipt.baseRevision)
          ? Number(receipt.baseRevision)
          : Number(receipt.entity.version || 0);
        const currentBody = String(current?.body_markdown || "");
        const currentBinding = current
          ? canonicalMarkdownBindingFromProperties(objectValue(current.properties_json), {
              noteId: receipt.noteId,
            })
          : null;
        const receiptBodySignature =
          receipt.bodySignature || markdownSignature(String(receipt.entity.body_markdown || ""));
        // A verification mismatch can persist the intended entity and its
        // internal_ahead binding before the process restarts. That save is
        // version base+1, but it is still this receipt's own attempt. Only an
        // exact operation/body/revision match is exempted; a later edit keeps
        // the normal currentAdvanced protection below.
        const sameReceiptAttempt = Boolean(
          current &&
          Number(current.version || 0) === baseRevision + 1 &&
          currentBinding?.last_operation_id === receipt.operationId &&
          markdownSignature(currentBody) === receiptBodySignature,
        );
        // receipt.entity is the attempted new state, so its body/title naturally
        // differ from the unchanged DB row after a file-success/DB-failure. A
        // repository save always advances the entity revision; use that typed
        // revision boundary to distinguish a later DB edit from the original
        // operation instead of treating the expected file contents as evidence
        // that the DB was edited concurrently.
        const currentAdvanced = Boolean(
          current && Number(current.version || 0) > baseRevision && !sameReceiptAttempt,
        );
        // 同じrevisionのcurrentはDB保存に失敗した元の行なので、receiptの
        // intended entityを適用する。後続revisionだけはcurrentを正本として保つ。
        const entity: Record<string, unknown> =
          currentAdvanced && current ? current : receipt.entity;
        if (currentAdvanced && current) {
          // 後続のcanonical saveがすでにin_syncへ到達していれば、この旧receiptを
          // 再度conflict化しない。本文・実ファイル署名も一致する場合だけ解決する。
          if (
            currentBinding?.sync_state === "in_sync" &&
            currentBinding.body_signature === markdownSignature(currentBody) &&
            currentBinding.file_signature === snapshot.signature &&
            snapshot.exists &&
            !snapshot.error
          ) {
            continue;
          }
          const conflict = normalizeCanonicalMarkdownBinding(
            {
              ...binding,
              ...(currentBinding || {}),
              sync_state: snapshot.error || !snapshot.exists ? "unavailable" : "conflict",
              body_signature: markdownSignature(currentBody),
              file_signature: snapshot.signature,
              file_size: snapshot.size,
              file_mtime_ms: snapshot.mtimeMs,
              last_synced_revision: null,
              file_ahead_signature: snapshot.signature,
              last_error:
                "復旧receiptより新しいDB変更があるため、旧MarkdownをDBへ戻さずconflictとして保持しています。確認してから再保存してください。",
            },
            { noteId: receipt.noteId },
          );
          if (!this.sameCanonicalBinding(currentBinding, conflict)) {
            this.repository.save(
              "note",
              {
                ...current,
                properties_json: withCanonicalMarkdownBinding(
                  objectValue(current.properties_json),
                  conflict,
                ),
              },
              { source: "canonical-recovery", __canonicalOperationAt: this.now() },
            );
          }
          remaining.push(receipt);
          continue;
        }
        if (!snapshot.exists || snapshot.error || snapshot.signature !== expectedSignature) {
          const errorMessage =
            snapshot.error ||
            (!snapshot.exists
              ? "保存したMarkdownが見つかりません。"
              : "保存したMarkdownの内容が一致しません。");
          const conflict = normalizeCanonicalMarkdownBinding(
            {
              ...binding,
              sync_state: snapshot.error ? "unavailable" : "conflict",
              file_ahead_signature: snapshot.signature,
              last_error: errorMessage,
            },
            { noteId: receipt.noteId },
          );
          if (
            !current ||
            current.body_markdown !== entity.body_markdown ||
            currentBinding?.sync_state !== conflict.sync_state ||
            currentBinding?.file_ahead_signature !== conflict.file_ahead_signature ||
            currentBinding?.last_error !== conflict.last_error
          ) {
            this.saveNoteInternally(
              entity,
              conflict,
              {
                source: "canonical-recovery",
                __canonicalOperationAt: receipt.operationAt || this.now(),
              },
              companions,
              noteAiCompanion,

              workLogCompanion,
            );
          }
          remaining.push(receipt);
          continue;
        }
        const synced = normalizeCanonicalMarkdownBinding(
          {
            ...binding,
            sync_state: "in_sync",
            body_signature: markdownSignature(String(entity.body_markdown || "")),
            file_signature: snapshot.signature,
            file_size: snapshot.size,
            file_mtime_ms: snapshot.mtimeMs,
            last_synced_revision: Number(current?.version || 0) + 1,
            last_synced_at: receipt.operationAt || this.now(),
            last_error: "",
            file_ahead_signature: "",
          },
          { noteId: receipt.noteId },
        );
        this.saveNoteInternally(
          entity,
          synced,
          {
            source: "canonical-recovery",
            __canonicalOperationAt: receipt.operationAt || this.now(),
          },
          companions,
          noteAiCompanion,

          workLogCompanion,
        );
      } catch {
        // receiptは検証とDB保存の両方が成功するまで残し、次回起動で再試行する。
        remaining.push(receipt);
      }
    }
    this.writeCanonicalRecoveryReceipts(remaining);
  }

  private resolveCanonicalTarget(
    note: Record<string, unknown>,
    binding: ReturnType<typeof normalizeCanonicalMarkdownBinding> | null,
  ): CanonicalTarget | null {
    const noteId = String(note.id || "");
    const themeId = String(note.project_id || note.theme_id || "").trim() || null;
    // ルート相対の結び付け（#814）は、この端末のルートで引き直してから絶対パスと同じに扱う。
    // ルートが決まっていない端末では引き直せないので、生成先の振り分け（needs_directory と
    // 同じ DB だけの保存）に倒す。結び付け自体は bindingForAttempt が参照のまま残す。
    if (binding && canonicalMarkdownBindingRef(binding)) {
      const resolved = this.canonicalBindingFilePath(binding);
      if (!resolved) return null;
      assertExplicitCanonicalPath(resolved);
      const filePath = path.resolve(resolved);
      if (path.extname(filePath).toLowerCase() !== ".md") {
        throw new Error("canonical Markdownの保存先は.mdファイルにしてください。");
      }
      return {
        filePath,
        directory: path.dirname(filePath),
        rootIdentity: binding.root_identity || markdownSignature(path.dirname(filePath)),
        configuredRoot: false,
      };
    }
    if (binding?.canonical_path) {
      if (isForeignAbsolutePath(binding.canonical_path)) throw new Error(FOREIGN_CANONICAL_PATH);
      assertExplicitCanonicalPath(binding.canonical_path);
      const filePath = path.resolve(binding.canonical_path);
      if (path.extname(filePath).toLowerCase() !== ".md") {
        throw new Error("canonical Markdownの保存先は.mdファイルにしてください。");
      }
      return {
        filePath,
        directory: path.dirname(filePath),
        rootIdentity: binding.root_identity || markdownSignature(path.dirname(filePath)),
        configuredRoot: false,
      };
    }

    const location = this.resolveThemeContentDirectory(themeId, "notes");
    if (location.kind === "needs_directory") return null;
    const directory = location.directory;
    const baseName = safeMarkdownFileName(String(note.title || noteId || "markdown-document"));
    const extension = path.extname(baseName);
    const stem = baseName.slice(0, -extension.length);
    let fileName = baseName;
    let filePath = path.join(directory, fileName);
    if (fs.existsSync(filePath)) {
      const stableSuffix = noteId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "note";
      fileName = `${stem}-${stableSuffix}${extension}`;
      filePath = path.join(directory, fileName);
      let duplicate = 2;
      while (fs.existsSync(filePath)) {
        fileName = `${stem}-${stableSuffix}-${duplicate}${extension}`;
        filePath = path.join(directory, fileName);
        duplicate += 1;
      }
    }
    assertGeneratedCanonicalPath(directory, filePath);
    return {
      filePath,
      directory,
      rootIdentity: markdownSignature(path.resolve(directory)),
      configuredRoot: true,
    };
  }

  private bindingForAttempt(
    binding: ReturnType<typeof normalizeCanonicalMarkdownBinding> | null,
    noteId: string,
    target: CanonicalTarget | null,
    operationId: string,
    attemptAt: string,
    patch: Record<string, unknown> = {},
  ): ReturnType<typeof normalizeCanonicalMarkdownBinding> {
    return normalizeCanonicalMarkdownBinding(
      {
        ...(binding || {}),
        binding_id: binding?.binding_id || `note:${noteId}`,
        canonical_path: target?.filePath || binding?.canonical_path || "",
        directory: target?.directory || binding?.directory || "",
        root_identity: target?.rootIdentity || binding?.root_identity || "",
        file_name: target ? path.basename(target.filePath) : binding?.file_name || "",
        last_operation_id: operationId,
        last_attempt_at: attemptAt,
        ...patch,
      },
      { noteId },
    );
  }

  private saveNoteInternally(
    note: Record<string, unknown>,
    binding: ReturnType<typeof normalizeCanonicalMarkdownBinding>,
    options: CanonicalSaveOptions,
    companions: DocumentSaveReferenceCompanion[] = [],
    noteAiCompanion: CanonicalNoteCommitCompanion | null = null,
    workLogCompanion: WorkLogCompanion | null = null,
  ): Record<string, unknown> {
    const noteOperation = {
      action: "save" as const,
      type: "note",
      entity: {
        ...note,
        properties_json: withCanonicalMarkdownBinding(objectValue(note.properties_json), binding),
      },
      options,
    };
    const existingReferences = this.repository.list("reference", true);
    const stableLinks = reconcileStableLinkAssertions(
      { type: "note", id: String(note.id) },
      String(note.body_markdown || ""),
      existingReferences,
      { recordedAt: options.__canonicalOperationAt, origin: "user" },
    );
    const existingById = new Map(
      existingReferences.map((reference) => [String(reference.id), reference]),
    );
    const stableLinkOperations = stableLinks.upsert_assertions
      .filter((assertion) => {
        const target = assertion.object as { type: string; id: string };
        // A canonical token may already be broken. Keep the Note save usable;
        // only an endpoint that currently exists can become a new assertion.
        // An assertion whose endpoint was deleted remains untouched below and
        // is projected as a broken diagnostic.
        return (
          Boolean(this.repository.get(target.type, target.id)) &&
          !sameStableLinkAssertion(existingById.get(String(assertion.id)), assertion)
        );
      })
      .map((assertion) => ({
        action: "save" as const,
        type: "reference",
        entity: assertion,
        options: { source: "manual", reason: "stable_internal_link" },
      }));
    const staleLinkIds = stableLinks.delete_assertion_ids
      .map((id) => existingById.get(id))
      .filter((reference): reference is Record<string, unknown> =>
        Boolean(reference && !reference.deleted_at),
      )
      .map((reference) => String(reference.id));
    const nextThemeId =
      typeof note.project_id === "string" && note.project_id ? note.project_id : null;
    const artifactThemeOperations = this.repository
      .list("artifact", true)
      .filter(
        (artifact) =>
          !artifact.deleted_at &&
          ["note", "report"].includes(String(artifact.source_type || "")) &&
          String(artifact.source_id || "") === String(note.id || "") &&
          String(artifact.theme_id || "") !== String(nextThemeId || ""),
      )
      .map((artifact) => ({
        action: "save" as const,
        type: "artifact",
        entity: { ...artifact, theme_id: nextThemeId },
        options: {},
      }));
    const relationOperations = [
      ...companions,
      ...stableLinkOperations,
      ...canonicalNoteAiOperations(noteAiCompanion),
      ...(workLogCompanion &&
      !this.repository.get("change_event", String(workLogCompanion.event.id), true)
        ? [
            {
              action: "save" as const,
              type: "change_event",
              entity: workLogCompanion.event,
              options: { source: "manual" },
            },
          ]
        : []),
      ...artifactThemeOperations,
    ];
    if (staleLinkIds.length) {
      return this.repository.runTransaction((transaction) => {
        const saved = transaction.save(noteOperation.type, noteOperation.entity, options);
        for (const operation of relationOperations) {
          transaction.save(operation.type, operation.entity, operation.options);
        }
        for (const id of staleLinkIds) transaction.remove("reference", id);
        return saved;
      });
    }
    if (!relationOperations.length)
      return this.repository.save(noteOperation.type, noteOperation.entity, options);
    return this.repository.saveMany([noteOperation, ...relationOperations])[0];
  }

  private canonicalThemeName(note: Record<string, unknown>): string {
    const themeId = String(note.project_id || note.theme_id || "").trim();
    if (!themeId) return "";
    const theme = this.repository.get("theme", themeId) || this.repository.get("project", themeId);
    return String(theme?.name || theme?.title || "");
  }

  adoptWorkLogOrganization(
    value: AdoptWorkLogOrganizationCommand,
    actor: { kind: "user"; id: string },
  ): void {
    const command = adoptWorkLogOrganizationSchema.parse(value);
    this.recoverCanonicalMarkdownReceipts();
    const previous = this.repository.get(
      "change_event",
      `work-log-organization-${command.commandId}`,
      true,
    );
    if (previous) {
      if (previous.command_fingerprint !== workLogOrganizationFingerprint(command, actor))
        throw new ApplicationCommandError(
          "COMMAND_ID_REUSED",
          "同じCommand IDの内容が異なります。",
        );
      return;
    }
    const source = this.repository.get("note", command.sourceId);
    if (
      !source ||
      parsedRecord(parsedRecord(source.properties_json).work_log).schema !== "tasken-work-log/v1"
    )
      throw new ApplicationCommandError("NOT_FOUND", "元の作業記録が見つかりません。");
    if (Number(source.version) !== command.sourceVersion)
      throw new ApplicationCommandError(
        "CONFLICT",
        "原文が更新されています。読み直して整理してください。",
      );
    if (this.repository.get("note", command.commandId, true))
      throw new ApplicationCommandError("CONFLICT", "同じIDの補足が存在します。");
    const plan = planWorkLogOrganization(command, source, this.now(), actor);
    this.saveCanonicalNote(
      {
        entity: plan.note,
        snapshot: {
          owner: { recordType: "note", entityId: plan.note.id },
          body: plan.note.body_markdown,
          expectedRevision: 0,
        },
        options: { source: "manual", reason: "work_log_organization_adopted" },
        companions: [
          {
            action: "save",
            type: "reference",
            entity: {
              id: `work-log-organization-source-${command.commandId}`,
              source_type: "note",
              source_id: command.commandId,
              target_type: "note",
              target_id: command.sourceId,
              relation_type: "derived_from",
            },
          },
        ],
      },
      undefined,
      plan.companion,
    );
  }

  recordWorkLog(
    value: unknown,
    actor: { kind: "user"; id: string } = { kind: "user", id: "desktop-user" },
  ): WorkLogReceipt {
    const command = normalizeWorkLogCommand(value);
    this.recoverCanonicalMarkdownReceipts();
    const themeId = canonicalThemeId(command.themeId, { defaultPersonal: true });
    const plan = planWorkLog(command, this.now(), String(themeId), actor);
    const previous = this.repository.get("change_event", plan.receipt.eventId, true);
    if (previous) {
      if (previous.command_fingerprint !== plan.fingerprint)
        throw new ApplicationCommandError(
          "COMMAND_ID_REUSED",
          "同じCommand IDの内容が異なります。入力を確認してください。",
        );
      const metadata = parsedRecord(previous.metadata);
      return metadata.work_log_receipt as WorkLogReceipt;
    }
    if (this.repository.get("note", command.commandId, true))
      throw new ApplicationCommandError(
        "CONFLICT",
        "同じIDの記録が存在します。新しい入力として保存してください。",
      );
    if (command.themeId && !this.repository.get("theme", command.themeId))
      throw new ApplicationCommandError(
        "NOT_FOUND",
        "選択したThemeは削除されています。選び直してください。",
        { type: "theme" },
      );
    if (command.taskId && !this.repository.get("task", command.taskId))
      throw new ApplicationCommandError(
        "NOT_FOUND",
        "選択したTaskは削除されています。選び直してください。",
        { type: "task" },
      );
    this.saveCanonicalNote(
      {
        entity: plan.note,
        snapshot: {
          owner: { recordType: "note", entityId: command.commandId },
          body: command.body,
          expectedRevision: 0,
        },
        options: { source: "manual", reason: "work_log_recorded" },
        companions: command.taskId
          ? [
              {
                action: "save",
                type: "reference",
                entity: {
                  id: "work-log-task-" + command.commandId,
                  source_type: "note",
                  source_id: command.commandId,
                  target_type: "task",
                  target_id: command.taskId,
                  relation_type: "derived_from",
                },
              },
            ]
          : [],
      },
      undefined,
      plan.companion,
    );
    return plan.receipt;
  }

  saveCanonicalNote(
    requestValue: unknown,
    companionValue?: unknown,
    workLogValue?: WorkLogCompanion,
  ): Record<string, unknown> {
    const request = normalizeDocumentSaveRequest(requestValue);
    const noteId = request.snapshot.owner.entityId;
    const current = this.repository.get("note", noteId, true);
    const requestedProjectId = Object.hasOwn(request.entity, "project_id")
      ? request.entity.project_id
      : current?.project_id;
    const input = {
      ...request.entity,
      body_markdown: request.snapshot.body,
      project_id: canonicalThemeId(requestedProjectId, {
        defaultPersonal: true,
      }),
    };
    const noteAiCompanion = normalizeCanonicalNoteAiCompanion(companionValue, noteId);
    const workLogCompanion = normalizeWorkLogCompanion(workLogValue, noteId);
    const actualRevision = Number(current?.version || 0);
    if (actualRevision !== request.snapshot.expectedRevision) {
      throw new Error(
        `Noteが更新済みです（expected revision ${request.snapshot.expectedRevision}, actual ${actualRevision}）。古い編集画面を閉じて再試行してください。`,
      );
    }
    const note: Record<string, unknown> = { ...(current || {}), ...input, id: noteId };
    const properties = objectValue(note.properties_json);
    const binding = canonicalMarkdownBindingFromProperties(properties, { noteId });
    const operationId = randomUUID();
    const attemptAt = this.now();
    const options: CanonicalSaveOptions = {
      ...(request.options || {}),
      __canonicalOperationAt: attemptAt,
    };
    const content = buildCanonicalMarkdownContent({
      title: String(note.title || ""),
      themeName: this.canonicalThemeName(note),
      updatedAt: attemptAt,
      body: String(note.body_markdown || ""),
    });
    const nextRevision = Number(current?.version || 0) + 1;
    // 別の OS の端末（Desktop の C:\… など）が結び付けたファイルは、この端末では書けない。
    // 例外にせず DB だけ保存し、ファイルは結び付けた端末が次に保存するときに任せる（#810）。
    // 結び付けのパスはそのまま残す（消すと、その端末でも別のファイルを作り直してしまう）。
    if (binding?.canonical_path && isForeignAbsolutePath(binding.canonical_path)) {
      return this.saveNoteInternally(
        note,
        this.bindingForAttempt(binding, noteId, null, operationId, attemptAt, {
          sync_state: "unavailable",
          last_error: FOREIGN_CANONICAL_PATH,
        }),
        options,
        request.companions,
        noteAiCompanion,
        workLogCompanion,
      );
    }
    const target = this.resolveCanonicalTarget(note, binding);
    const baseAttempt = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt);

    if (!target) {
      return this.saveNoteInternally(
        note,
        baseAttempt,
        options,
        request.companions,
        noteAiCompanion,

        workLogCompanion,
      );
    }

    try {
      fs.mkdirSync(target.directory, { recursive: true });
      if (target.configuredRoot) {
        assertConfiguredCanonicalPath(target.directory, target.filePath);
      } else {
        assertExplicitCanonicalPath(target.filePath);
      }
    } catch (error) {
      const unavailable = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
        sync_state: "unavailable",
        last_error: errorText(error),
      });
      return this.saveNoteInternally(
        note,
        unavailable,
        options,
        request.companions,
        noteAiCompanion,

        workLogCompanion,
      );
    }
    const snapshot = this.readCanonicalFile(target.filePath);
    if (snapshot.error) {
      const unavailable = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
        sync_state: "unavailable",
        last_error: snapshot.error,
      });
      return this.saveNoteInternally(
        note,
        unavailable,
        options,
        request.companions,
        noteAiCompanion,

        workLogCompanion,
      );
    }

    const plan = planCanonicalMarkdownWrite({
      canonicalPath: target.filePath,
      nextContent: content,
      lastWrittenSignature: baseAttempt.file_signature,
      currentFileSignature: snapshot.exists ? snapshot.signature : null,
      fileExists: snapshot.exists,
      rootAvailable: true,
    });
    const overwrite = options.canonicalMarkdown === "overwrite";
    if (plan.action === "confirm" && !overwrite) {
      const conflict = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
        sync_state: "conflict",
        file_ahead_signature: plan.externalSignature,
        last_error: "外部で変更されたMarkdownを確認してから上書きしてください。",
      });
      return this.saveNoteInternally(
        note,
        conflict,
        options,
        request.companions,
        noteAiCompanion,
        workLogCompanion,
      );
    }

    // overwriteは外部変更との確認を経た明示操作なので、同じ内容に見えても
    // 必ずatomic write→実ファイル再読込→in_syncの経路を通す。
    if (plan.action === "skip" && !overwrite) {
      const synced = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
        sync_state: "in_sync",
        body_signature: markdownSignature(String(note.body_markdown || "")),
        file_signature: snapshot.signature || markdownSignature(content),
        file_size: snapshot.size,
        file_mtime_ms: snapshot.mtimeMs,
        last_synced_revision: nextRevision,
        last_synced_at: attemptAt,
        last_error: "",
        file_ahead_signature: "",
      });
      const saved = this.saveNoteInternally(
        note,
        synced,
        options,
        request.companions,
        noteAiCompanion,

        workLogCompanion,
      );
      this.resolveCanonicalRecoveryReceiptsForSave(noteId, operationId, actualRevision);
      return saved;
    }

    const pending = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
      sync_state: "internal_ahead",
      file_signature: markdownSignature(content),
      last_synced_revision: null,
    });
    this.addCanonicalRecoveryReceipt({
      operationId,
      noteId,
      entity: {
        ...note,
        properties_json: withCanonicalMarkdownBinding(properties, pending),
      },
      filePath: target.filePath,
      content,
      binding: { ...pending },
      operationAt: attemptAt,
      baseRevision: actualRevision,
      bodySignature: markdownSignature(String(note.body_markdown || "")),
      companions: request.companions,
      noteAiCompanion: noteAiCompanion || undefined,
      workLogCompanion: workLogCompanion || undefined,
    });
    let writeWarning: string | null = null;
    try {
      writeWarning = this.writeAtomicText(target.filePath, content, operationId);
    } catch (error) {
      const failed = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
        sync_state: "internal_ahead",
        last_error: errorText(error),
      });
      this.removeCanonicalRecoveryReceipt(operationId);
      return this.saveNoteInternally(
        note,
        failed,
        options,
        request.companions,
        noteAiCompanion,
        workLogCompanion,
      );
    }

    const written = this.readCanonicalFile(target.filePath);
    const expectedSignature = markdownSignature(content);
    if (written.error || !written.exists || written.signature !== expectedSignature) {
      const failed = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
        sync_state: "internal_ahead",
        body_signature: markdownSignature(String(note.body_markdown || "")),
        file_signature: expectedSignature,
        last_error:
          written.error || "書き込んだMarkdownの内容を検証できませんでした。再試行してください。",
      });
      this.saveNoteInternally(
        note,
        failed,
        options,
        request.companions,
        noteAiCompanion,
        workLogCompanion,
      );
      // 実ファイルの再検証に成功するまでreceiptは残す。
      return this.repository.get("note", noteId, true) || note;
    }
    const synced = this.bindingForAttempt(binding, noteId, target, operationId, attemptAt, {
      sync_state: "in_sync",
      body_signature: markdownSignature(String(note.body_markdown || "")),
      file_signature: written.signature,
      file_size: written.size,
      file_mtime_ms: written.mtimeMs,
      last_synced_revision: nextRevision,
      last_synced_at: attemptAt,
      last_error: writeWarning || "",
      file_ahead_signature: "",
    });
    try {
      const saved = this.saveNoteInternally(
        note,
        synced,
        options,
        request.companions,
        noteAiCompanion,

        workLogCompanion,
      );
      this.resolveCanonicalRecoveryReceiptsForSave(noteId, operationId, actualRevision);
      return saved;
    } catch (error) {
      throw new Error(
        `Markdownは更新しましたが、Tasken内部への保存に失敗しました。再起動後に復旧します。${errorText(error)}`,
      );
    }
  }

  private migrateCanonicalMarkdownBindings(): void {
    const notes = this.repository.list("note");
    for (const note of notes) {
      const properties = objectValue(note.properties_json);
      if (
        properties.canonical_markdown &&
        typeof properties.canonical_markdown === "object" &&
        !Array.isArray(properties.canonical_markdown)
      )
        continue;
      const noteId = String(note.id || "");
      if (!noteId) continue;
      const legacy = canonicalMarkdownBindingFromProperties(properties, { noteId });
      const operationId = randomUUID();
      const attemptAt = this.now();
      const migrationOptions: CanonicalSaveOptions = {
        source: "canonical-migration",
        quiet: true,
        __canonicalOperationAt: attemptAt,
      };
      let target: CanonicalTarget | null;
      try {
        target = this.resolveCanonicalTarget(note, legacy);
      } catch (error) {
        const binding = this.bindingForAttempt(legacy, noteId, null, operationId, attemptAt, {
          sync_state: "unavailable",
          last_error: errorText(error),
        });
        this.saveNoteInternally(note, binding, migrationOptions);
        continue;
      }
      if (!target) {
        const binding = this.bindingForAttempt(legacy, noteId, null, operationId, attemptAt, {
          sync_state: "unavailable",
          last_error:
            "設定済みのMarkdown保存ルートがありません。Settingsで保存先を確認してください。",
        });
        this.saveNoteInternally(note, binding, migrationOptions);
        continue;
      }
      try {
        fs.mkdirSync(target.directory, { recursive: true });
        if (target.configuredRoot) {
          assertConfiguredCanonicalPath(target.directory, target.filePath);
        } else {
          assertExplicitCanonicalPath(target.filePath);
        }
      } catch (error) {
        const binding = this.bindingForAttempt(legacy, noteId, target, operationId, attemptAt, {
          sync_state: "unavailable",
          last_error: errorText(error),
        });
        this.saveNoteInternally(note, binding, migrationOptions);
        continue;
      }
      const content = buildCanonicalMarkdownContent({
        title: String(note.title || ""),
        themeName: this.canonicalThemeName(note),
        updatedAt: attemptAt,
        body: String(note.body_markdown || ""),
      });
      const expectedSignature = markdownSignature(content);
      // 既存legacy fileの照合はmigration実行時刻に依存させない。
      // 新規作成時だけoperationAtをfrontmatterへ使い、既存fileはNote保存時刻で比較する。
      const legacyContent = buildCanonicalMarkdownContent({
        title: String(note.title || ""),
        themeName: this.canonicalThemeName(note),
        updatedAt: String(note.updated_at || note.created_at || ""),
        body: String(note.body_markdown || ""),
      });
      const legacyExpectedSignature = markdownSignature(legacyContent);
      const snapshot = this.readCanonicalFile(target.filePath);
      if (snapshot.error) {
        const binding = this.bindingForAttempt(legacy, noteId, target, operationId, attemptAt, {
          sync_state: "unavailable",
          last_error: snapshot.error,
        });
        this.saveNoteInternally(note, binding, migrationOptions);
        continue;
      }
      if (snapshot.exists) {
        const knownFileSignature = legacy?.file_signature || "";
        const contentMatches = snapshot.signature === legacyExpectedSignature;
        // 既知signatureがある場合は、同じ実fileを指すこと自体が前回保存の根拠になる。
        // signatureが無いlegacyだけは、migration時刻ではなくNote保存時刻でcanonical本文を照合する。
        const externallyChanged = Boolean(
          knownFileSignature ? knownFileSignature !== snapshot.signature : !contentMatches,
        );
        const binding = this.bindingForAttempt(legacy, noteId, target, operationId, attemptAt, {
          sync_state: externallyChanged ? "conflict" : "in_sync",
          body_signature: markdownSignature(String(note.body_markdown || "")),
          file_signature: snapshot.signature,
          file_size: snapshot.size,
          file_mtime_ms: snapshot.mtimeMs,
          last_synced_revision: externallyChanged ? null : Number(note.version || 0) + 1,
          last_synced_at: externallyChanged ? "" : attemptAt,
          last_error: externallyChanged
            ? contentMatches
              ? "既存Markdownが前回保存時から外部で変更されています。確認してから上書きしてください。"
              : "既存Markdownの内容がNoteから生成したcanonical本文と一致しません。確認してから上書きしてください。"
            : "",
          file_ahead_signature: externallyChanged ? snapshot.signature : "",
        });
        this.saveNoteInternally(note, binding, migrationOptions);
        continue;
      }
      const pending = this.bindingForAttempt(legacy, noteId, target, operationId, attemptAt, {
        sync_state: "internal_ahead",
        body_signature: markdownSignature(String(note.body_markdown || "")),
        file_signature: expectedSignature,
        last_synced_revision: null,
        last_error: "既存Noteから正本Markdownへ移行中です。失敗時は次回起動で再試行します。",
      });
      this.addCanonicalRecoveryReceipt({
        operationId,
        noteId,
        entity: {
          ...note,
          properties_json: withCanonicalMarkdownBinding(properties, pending),
        },
        filePath: target.filePath,
        content,
        binding: { ...pending },
        operationAt: attemptAt,
        baseRevision: Number(note.version || 0),
        bodySignature: markdownSignature(String(note.body_markdown || "")),
      });
      let fileWriteCompleted = false;
      try {
        const writeWarning = this.writeAtomicText(target.filePath, content, operationId);
        fileWriteCompleted = true;
        const written = this.readCanonicalFile(target.filePath);
        if (written.error || !written.exists || written.signature !== expectedSignature) {
          throw new Error(
            written.error ||
              "移行したMarkdownの内容を検証できませんでした。次回起動で再試行します。",
          );
        }
        const binding = this.bindingForAttempt(legacy, noteId, target, operationId, attemptAt, {
          sync_state: "in_sync",
          body_signature: markdownSignature(String(note.body_markdown || "")),
          file_signature: written.signature,
          file_size: written.size,
          file_mtime_ms: written.mtimeMs,
          last_synced_revision: Number(note.version || 0) + 1,
          last_synced_at: attemptAt,
          last_error: writeWarning || "",
        });
        this.saveNoteInternally(note, binding, migrationOptions);
        this.removeCanonicalRecoveryReceipt(operationId);
      } catch (error) {
        const failed = this.bindingForAttempt(legacy, noteId, target, operationId, attemptAt, {
          sync_state: fileWriteCompleted ? "conflict" : "internal_ahead",
          body_signature: markdownSignature(String(note.body_markdown || "")),
          file_signature: expectedSignature,
          file_ahead_signature: fileWriteCompleted
            ? this.readCanonicalFile(target.filePath).signature
            : "",
          last_error: errorText(error),
        });
        try {
          this.saveNoteInternally(note, failed, migrationOptions);
        } catch {
          // DB自体が使用できない場合はreceiptを残し、次回起動で保存と検証を再試行する。
        }
        if (!fileWriteCompleted) this.removeCanonicalRecoveryReceipt(operationId);
      }
    }
  }

  async writeClipboard(text: unknown): Promise<boolean> {
    await clipboard.writeText(String(text));
    return true;
  }

  /**
   * 手入れを 1 件ずつ Markdown に書き出す（#755 束9b）。本人がフォルダーを選んだ時だけ書く。
   * 既定の場所は、ほかの書き出しと同じく Theme なしの Exports/（Inbox/Exports）。既にあるファイルは上書きしない。
   */
  async exportMaintenanceMarkdown(): Promise<MaintenanceMarkdownExportResult> {
    const documents = buildMaintenanceExport({
      list: (type) => this.repository.list(type) as Record<string, unknown>[],
    });
    if (documents.length === 0) throw new Error("書き出す手入れがありません。");
    const location = this.resolveThemeContentDirectory(null, "exports");
    const result = await dialog.showOpenDialog({
      title: `手入れ ${documents.length} 件を書き出すフォルダを選択`,
      defaultPath: location.kind === "ok" ? location.directory : app.getPath("documents"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const directory = result.filePaths[0];
    fs.mkdirSync(directory, { recursive: true });
    const written = writeMaintenanceMarkdownFiles(directory, documents);
    return { canceled: false, directory, count: written.length };
  }

  async writeClipboardRecordCounts(): Promise<boolean> {
    clipboard.writeText(
      formatRecordCountsMarkdown(this.repository.countRecordsByType(), {
        version: app.getVersion(),
        generatedAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  async writeClipboardHtml(payload: unknown): Promise<boolean> {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error(
        "コピーするHTMLの形式が不正です。画面を再読み込みして、もう一度試してください。",
      );
    }
    const record = payload as Record<string, unknown>;
    const html = typeof record.html === "string" ? record.html : "";
    const text = typeof record.text === "string" ? record.text : "";
    if (!html.trim() || !text.trim()) {
      throw new Error("コピーする本文がありません。");
    }
    await clipboard.write([
      new ClipboardItem({
        "text/html": html,
        "text/plain": text,
      }),
    ]);
    return true;
  }

  async writeClipboardImage(payloadValue: unknown): Promise<boolean> {
    if (!payloadValue || typeof payloadValue !== "object" || Array.isArray(payloadValue)) {
      throw new Error("コピーする画像の形式が不正です。画面を再読み込みしてください。");
    }
    const payload = payloadValue as Partial<ImageClipboardRequest>;
    if (
      typeof payload.dataUrl !== "string" ||
      !payload.dataUrl.startsWith("data:image/png;base64,")
    ) {
      throw new Error(
        "コピーするPNG画像を作成できませんでした。画面を開き直して、もう一度試してください。",
      );
    }
    const image = nativeImage.createFromDataURL(payload.dataUrl);
    if (image.isEmpty()) {
      throw new Error(
        "コピーする画像を読み取れませんでした。画面を開き直して、もう一度試してください。",
      );
    }
    // Windows では画像と文字列を同時にクリップボードへ書いても、貼り付け先が片方だけ採ることがある。
    // そのため画像だけを書き、読み戻して寸法が合うことを確かめる。
    await clipboard.write([
      new ClipboardItem({
        "image/png": new Blob([new Uint8Array(image.toPNG())], { type: "image/png" }),
      }),
    ]);
    const writtenItems = await clipboard.read();
    const imageItem = writtenItems.find((item) => item.types.includes("image/png"));
    const writtenBlob = imageItem ? await imageItem.getType("image/png") : null;
    const written = writtenBlob
      ? nativeImage.createFromBuffer(Buffer.from(await writtenBlob.arrayBuffer()))
      : nativeImage.createEmpty();
    const expectedSize = image.getSize();
    const writtenSize = written.getSize();
    if (
      written.isEmpty() ||
      writtenSize.width !== expectedSize.width ||
      writtenSize.height !== expectedSize.height
    ) {
      throw new Error(
        "Windowsのクリップボードへ画像を書き込めませんでした。クリップボードを使う別アプリを閉じて、もう一度試してください。",
      );
    }
    return true;
  }

  async writeClipboardSvg(payloadValue: unknown): Promise<MermaidSvgClipboardResult> {
    if (!payloadValue || typeof payloadValue !== "object" || Array.isArray(payloadValue)) {
      throw new Error("コピーするSVGの形式が不正です。画面を再読み込みしてください。");
    }
    const payload = payloadValue as Partial<MermaidSvgClipboardRequest>;
    const svg = validateOfficeSvg(payload.svg);
    await clipboard.write([
      new ClipboardItem({
        "text/html": svg,
        "text/plain": "Tasken PowerPoint SVG",
        "image/svg+xml": svg,
      }),
    ]);
    const items = await clipboard.read();
    const svgItem = items.find((item) => item.types.includes("image/svg+xml"));
    const writtenSvg = svgItem ? await (await svgItem.getType("image/svg+xml")).text() : "";
    const formats = [...new Set(items.flatMap((item) => item.types))];
    return {
      verified: writtenSvg === svg && formats.some((format) => /svg/i.test(format)),
      formats,
    };
  }

  async openPath(filePathValue: unknown): Promise<{ ok: boolean; error?: string }> {
    const resolvedValue = this.resolvePathOrRef(filePathValue);
    if (!resolvedValue.trim()) {
      throw new Error("開くファイルの場所がありません。");
    }
    const raw = resolvedValue.trim();
    // linked Artifact の URL 参照。file プロトコルや未知のスキームは開かない。
    if (/^https?:\/\//i.test(raw)) {
      try {
        await shell.openExternal(raw);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    // UNC / ローカルパス。resolve は相対パス向けで UNC を壊しうるので存在確認を先に。
    const candidates = [raw, path.normalize(raw), path.resolve(raw)];
    const filePath = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
    if (!filePath) {
      return {
        ok: false,
        error: "ファイルが見つかりません。出力し直すか、出力先を変更してください。",
      };
    }
    const error = await shell.openPath(filePath);
    return error ? { ok: false, error } : { ok: true };
  }

  private activityCanonicalRootPaths(): Record<string, string> {
    const artifactDirectory = this.repository.getPreference("artifactDirectory");
    return buildActivityRootRegistry({
      artifactDirectory: typeof artifactDirectory === "string" ? artifactDirectory : "",
      themes: this.repository.list("theme", true),
    });
  }

  /**
   * Renderer から届くパスの値（絶対パスの文字列、またはルート相対の参照 #814）を、
   * この端末の絶対パスへ引き直す。参照が引けない・値が不正なら空文字。
   */
  private resolvePathOrRef(value: unknown): string {
    if (typeof value === "string") return value;
    return resolveRootRelativePath(value, this.activityCanonicalRootPaths());
  }

  /**
   * Note の正本 Markdown の結び付けが指す、この端末でのファイルの絶対パス。
   * ルート相対の結び付け（#814）はこの端末のルートで引き直す。引けなければ空文字。
   */
  private canonicalBindingFilePath(
    binding: ReturnType<typeof normalizeCanonicalMarkdownBinding> | null,
  ): string {
    if (!binding) return "";
    const ref = canonicalMarkdownBindingRef(binding);
    if (ref) return resolveRootRelativePath(ref, this.activityCanonicalRootPaths());
    return binding.canonical_path || "";
  }

  /** managed Artifact の stored_path（絶対パス、またはルート相対の参照 #814）を絶対パスにする。 */
  resolveArtifactFilePath(artifact: Record<string, unknown>): string {
    return artifactOpenTarget(artifact, this.activityCanonicalRootPaths());
  }

  getActivityCanonicalRootStatus(): Record<string, { status: "ok" | "broken" }> {
    return publicActivityRootStatus(this.activityCanonicalRootPaths(), (root: string) =>
      fs.existsSync(root),
    );
  }

  async openActivityCanonicalRef(value: unknown): Promise<{ ok: boolean; error?: string }> {
    const local = resolveActivityCanonicalLocalPath(value, this.activityCanonicalRootPaths());
    const ref = local.ref;
    if (!ref) return { ok: false, error: "Canonical参照が不正です。" };
    if (!ref.storage_root_id && ref.web_url) return this.openPath(ref.web_url);
    if (!ref.storage_root_id || !ref.relative_path) {
      return { ok: false, error: "開けるCanonical文書の場所がありません。" };
    }

    if (local.status === "outside_root")
      return { ok: false, error: "Canonical文書の参照先が保存Rootの外にあります。" };
    if (local.status === "ok") return this.openPath(local.path);
    if (ref.web_url) return this.openPath(ref.web_url);
    return { ok: false, error: "Canonical文書が見つかりません。保存先を確認してください。" };
  }

  showItemInFolder(filePathValue: unknown): { ok: boolean; error?: string } {
    const resolvedValue = this.resolvePathOrRef(filePathValue);
    if (!resolvedValue.trim()) {
      throw new Error("表示するファイルの場所がありません。");
    }
    const raw = resolvedValue.trim();
    if (/^https?:\/\//i.test(raw)) {
      return {
        ok: false,
        error:
          "URLのフォルダは開けません。パスをコピーしてブラウザやエクスプローラーから開いてください。",
      };
    }
    const candidates = [raw, path.normalize(raw), path.resolve(raw)];
    const filePath = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
    if (!filePath) {
      return {
        ok: false,
        error:
          "ファイルが見つかりません。移動または削除された可能性があります。保存先をSettingsで確認してください。",
      };
    }
    shell.showItemInFolder(filePath);
    return { ok: true };
  }

  pathExists(filePathValue: unknown): { exists: boolean; kind: "url" | "path"; error?: string } {
    const resolvedValue = this.resolvePathOrRef(filePathValue);
    if (!resolvedValue.trim()) {
      return { exists: false, kind: "path", error: "場所がありません。" };
    }
    const raw = resolvedValue.trim();
    if (/^https?:\/\//i.test(raw)) {
      // URL の到達確認は権限・ネットワーク依存のため best-effort で未確認扱い。
      return { exists: false, kind: "url", error: "URLの到達確認は未対応です。" };
    }
    try {
      const candidates = [raw, path.normalize(raw), path.resolve(raw)];
      const exists = candidates.some((candidate) => {
        try {
          return fs.existsSync(candidate);
        } catch {
          return false;
        }
      });
      return { exists, kind: "path" };
    } catch (error) {
      return {
        exists: false,
        kind: "path",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private localAgentLogs?: AgentLogSync;
  private agentLogDestination() {
    const directory = String(this.repository.getPreference("sharedSyncDirectory") || "");
    const enabled = Boolean(this.repository.getPreference("sharedSyncEnabled"));
    if (enabled && !directory)
      throw new Error("Tasken の共有同期先が未設定です。設定を確認してください。");
    return `この PC の Tasken: ${this.userDataPath}${enabled ? `\n共有同期先: ${directory}` : "\n共有同期: 無効"}`;
  }
  /**
   * 本人が登録した保存先のログから、静かになった会話を 1 件ずつ拾う（#751）。
   * 書くのは `pickUp`（Core の AI の作業の入口。Desktop の composition が渡す）で、同じ作業を
   * 2 回数えない判定もそこにある。ここは「保存先が登録の時のままか」だけを見て渡す。
   */
  initializeAgentLogSync(
    notify: () => void,
    pickUp: (request: {
      client_kind: string;
      source_session: string;
      started_at: string;
      ended_at: string;
      summary: string;
      intent?: string | null;
      cwd?: string | null;
    }) => { status: "recorded" | "covered" },
    options: { now?: () => number } = {},
  ) {
    this.localAgentLogs = new AgentLogSync(
      path.join(this.userDataPath, "agent-log-sources"),
      async (pickup, destination) => {
        if (destination !== this.agentLogDestination())
          throw new Error("Tasken の保存先が変更されています。場所を再確認して登録してください。");
        const result = pickUp({
          ...pickup,
          // 回答が 1 つも読めない会話（依頼だけで止めた物）も、あった事は残す。中身は作らない。
          summary: pickup.summary || "回答の記録がありません。",
        });
        return result.status;
      },
      {
        ...options,
        // 1 件ごとに知らせると、初めての読み取り（数百件）で画面が全量を読み直し続ける。
        onFinished: (status) => {
          if (status.recorded > 0) notify();
        },
      },
    );
    void this.localAgentLogs.load();
  }

  async agentLogSetup(): Promise<AgentLogSetup> {
    if (!this.localAgentLogs) throw new Error("ログ同期を初期化できません。");
    await this.localAgentLogs.load();
    return {
      ...this.localAgentLogs.status(),
      destination: this.agentLogDestination(),
      candidates: [
        ...agentLogCandidates("codex", os.homedir(), process.env),
        ...agentLogCandidates("claude_code", os.homedir(), process.env),
      ],
    };
  }
  probeAgentLogSource(service: AgentLogService, root: string) {
    return this.localAgentLogs!.probe(service, root);
  }
  configureAgentLogSource(input: AgentLogSourceConfig) {
    return this.localAgentLogs!.configure(input, this.agentLogDestination());
  }
  removeAgentLogSource(id: string) {
    return this.localAgentLogs!.remove(id);
  }
  setAgentLogBackground(enabled: boolean) {
    return this.localAgentLogs!.background(enabled);
  }
  syncAgentLogs() {
    return this.localAgentLogs!.run();
  }
  cancelAgentLogSync() {
    return this.localAgentLogs!.cancel();
  }
  stopAgentLogSync() {
    this.localAgentLogs?.stop();
  }

  /** アプリ内ビューア用にローカルの画像・Markdown・テキストを読む。 */
  readFilePreview(filePathValue: unknown): FilePreviewReadResult {
    const resolvedValue = this.resolvePathOrRef(filePathValue);
    if (!resolvedValue.trim()) {
      return { ok: false, error: "プレビューするファイルの場所がありません。" };
    }
    const raw = resolvedValue.trim();
    if (/^https?:\/\//i.test(raw)) {
      return { ok: false, error: "URLはアプリ内では直接読み込めません。外部で開いてください。" };
    }
    const candidates = [raw, path.normalize(raw), path.resolve(raw)];
    const filePath = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
    if (!filePath) {
      return {
        ok: false,
        error: "ファイルが見つかりません。移動または削除された可能性があります。",
      };
    }
    const extension = path.extname(filePath).toLowerCase();
    const imageMime = PREVIEW_IMAGE_EXT_MIME[extension];
    const textMime = PREVIEW_TEXT_EXT_MIME[extension];
    if (!imageMime && !textMime) {
      return {
        ok: false,
        error: "この形式はアプリ内プレビューに未対応です。外部アプリで開いてください。",
      };
    }
    try {
      const stat = fs.statSync(filePath);
      if (imageMime) {
        if (stat.size > PREVIEW_IMAGE_MAX_BYTES) {
          return {
            ok: false,
            error: "画像が大きすぎるためプレビューできません。外部アプリで開いてください。",
          };
        }
        const bytes = fs.readFileSync(filePath);
        const dataUrl = `data:${imageMime};base64,${bytes.toString("base64")}`;
        return { ok: true, kind: "image", dataUrl, mimeType: imageMime, filePath };
      }
      if (stat.size > PREVIEW_TEXT_MAX_BYTES) {
        return {
          ok: false,
          error: "ファイルが大きすぎるためプレビューできません。外部アプリで開いてください。",
        };
      }
      const text = fs.readFileSync(filePath, "utf8");
      return { ok: true, kind: "text", text, mimeType: textMime || "text/plain", filePath };
    } catch (error) {
      return {
        ok: false,
        error: `ファイルを読めませんでした。${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private resolveWebArtifact(
    artifactIdValue: unknown,
  ):
    | { ok: true; artifact: Record<string, unknown>; filePath: string }
    | { ok: false; error: string } {
    if (typeof artifactIdValue !== "string" || !artifactIdValue.trim()) {
      return { ok: false, error: "Web ArtifactのIDがありません。画面を再読み込みしてください。" };
    }
    const artifact = this.repository.get("artifact", artifactIdValue.trim());
    if (!artifact || artifact.deleted_at) {
      return { ok: false, error: "Web Artifactが見つかりません。削除済みの可能性があります。" };
    }
    if (!isWebArtifact(artifact)) {
      return {
        ok: false,
        error: "このArtifactはWeb Artifactとして扱えません。HTML形式を確認してください。",
      };
    }
    // ルート相対の参照（#814）のときだけ、この端末のルートで引き直す。
    const target = artifactStoredPathRef(artifact)
      ? artifactOpenTarget(artifact, this.activityCanonicalRootPaths())
      : artifactOpenTarget(artifact);
    if (!target || /^https?:\/\//i.test(target)) {
      return {
        ok: false,
        error: "外部URLのHTMLは安全なアプリ内Previewに対応していません。ブラウザで開いてください。",
      };
    }

    const candidates = [target, path.normalize(target), path.resolve(target)];
    const filePath = candidates.find((candidate) => {
      try {
        const stat = fs.lstatSync(candidate);
        return stat.isFile() && !stat.isSymbolicLink();
      } catch {
        return false;
      }
    });
    if (!filePath) {
      return { ok: false, error: "Web Artifactのファイルが見つからないか、安全に確認できません。" };
    }

    return { ok: true, artifact, filePath };
  }

  /**
   * Document（#789）のPreview解決。表示部品（sanitize＋CSP＋sandbox）はWeb Artifactと
   * 共通で、器だけが違う：IDがDocumentを指していたら、その管理ファイルを読む。
   * Preview URLの形もArtifactと同じ（tasken-web://preview/<id>）にそろえる。
   */
  private resolveDocumentPreview(
    idValue: unknown,
  ): { ok: true; document: Record<string, unknown> } | { ok: false; error: string } {
    if (typeof idValue !== "string" || !idValue.trim()) {
      return { ok: false, error: "DocumentのIDがありません。画面を再読み込みしてください。" };
    }
    const document = this.repository.get("document", idValue.trim());
    if (!document || document.deleted_at) {
      return { ok: false, error: "Documentが見つかりません。削除済みの可能性があります。" };
    }
    if (String(document.media_type || "") !== "text/html") {
      return { ok: false, error: "このDocumentはHTML形式ではありません。" };
    }
    return { ok: true, document };
  }

  getWebArtifactPreview(artifactIdValue: unknown): WebArtifactPreviewResult {
    const resolved = this.resolveWebArtifact(artifactIdValue);
    if (!resolved.ok) {
      const document = this.resolveDocumentPreview(artifactIdValue);
      if (!document.ok) return resolved;
      const executionPolicy = "sandboxed_interactive" as const;
      return {
        ok: true,
        url: webArtifactPreviewUrl(String(document.document.id), executionPolicy),
        mimeType: "text/html",
        executionPolicy,
      };
    }
    const executionPolicy = "sandboxed_interactive" as const;
    return {
      ok: true,
      url: webArtifactPreviewUrl(String(resolved.artifact.id), executionPolicy),
      mimeType: "text/html",
      executionPolicy,
    };
  }

  readWebArtifactPreviewDocument(
    artifactIdValue: unknown,
    policyValue: unknown = "sandboxed_interactive",
  ):
    | { ok: true; html: string; executionPolicy: "static" | "sandboxed_interactive" }
    | { ok: false; error: string } {
    const resolved = this.resolveWebArtifact(artifactIdValue);
    if (!resolved.ok) {
      const document = this.resolveDocumentPreview(artifactIdValue);
      if (!document.ok) return resolved;
      const executionPolicy = normalizeWebArtifactExecutionPolicy(policyValue);
      const html = this.documentFiles.read(String(document.document.filename || ""));
      if (html === null) {
        return {
          ok: false,
          error: "Documentを読み込めませんでした。ファイルの変更・削除を確認してください。",
        };
      }
      // 同梱アセットを埋め込んだDocumentはArtifact Previewの上限より大きくなりうる。
      if (Buffer.byteLength(html, "utf8") > DOCUMENT_PREVIEW_MAX_BYTES) {
        return {
          ok: false,
          error: "HTMLが大きすぎるためPreviewできません。外部ブラウザで開いてください。",
        };
      }
      return { ok: true, html, executionPolicy };
    }
    const executionPolicy = normalizeWebArtifactExecutionPolicy(policyValue);

    try {
      const stat = fs.statSync(resolved.filePath);
      if (stat.size > PREVIEW_TEXT_MAX_BYTES) {
        return {
          ok: false,
          error: "HTMLが大きすぎるためPreviewできません。外部ブラウザで開いてください。",
        };
      }
      return {
        ok: true,
        html: fs.readFileSync(resolved.filePath, "utf8"),
        executionPolicy,
      };
    } catch {
      return {
        ok: false,
        error: "Web Artifactを読み込めませんでした。ファイルの変更・削除を確認してください。",
      };
    }
  }

  async chooseDirectory(
    titleValue: unknown,
    defaultPathValue?: unknown,
  ): Promise<{ canceled: boolean; path?: string }> {
    const result = await dialog.showOpenDialog({
      title: typeof titleValue === "string" && titleValue.trim() ? titleValue : "フォルダを選択",
      properties: ["openDirectory", "createDirectory"],
      ...existingDefaultPath(defaultPathValue),
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return { canceled: false, path: result.filePaths[0] };
  }

  async chooseFiles(
    titleValue: unknown,
  ): Promise<{ canceled: boolean; files?: Array<{ path: string; name: string }> }> {
    const result = await dialog.showOpenDialog({
      title:
        typeof titleValue === "string" && titleValue.trim()
          ? titleValue
          : "Artifact ファイルを選択",
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    for (const filePath of result.filePaths) {
      rejectGenericAudioArtifact({ filename: filePath }, "選択");
      rejectGenericVideoArtifact({ filename: filePath }, "選択");
    }
    return {
      canceled: false,
      files: result.filePaths.map((filePath) => ({
        path: filePath,
        name: path.basename(filePath),
      })),
    };
  }

  /**
   * Theme 単位のコンテンツ保存先を解決する。
   * contentKind: artifacts | notes | exports
   */
  private resolveThemeContentDirectory(
    themeIdValue: string | null | undefined,
    contentKind: "artifacts" | "notes" | "exports",
    options: { writeThemeManifest?: boolean } = {},
  ): { kind: "needs_directory" } | { kind: "ok"; directory: string } {
    const baseDirectory = String(this.repository.getPreference("artifactDirectory") || "").trim();
    let themeCode: string | null = null;
    let themeId = themeIdValue ? String(themeIdValue).trim() : null;
    if (themeId) {
      const theme =
        this.repository.get("theme", themeId) || this.repository.get("project", themeId);
      if (theme) {
        themeId = String(theme.id || themeId);
        // Theme の storage_root は新しい書き込みに使わない（#810）。いつも Tasken ルートの下。
        const code = typeof theme.code === "string" ? theme.code.trim() : "";
        themeCode = code || null;
      }
    }
    // .mjs の型推論が弱いため、純ロジック呼び出しは明示した関数型を通す。
    const location = (
      resolveThemeContentDirectoryParts as (options: {
        artifactDirectory?: string | null;
        themeId?: string | null;
        themeCode?: string | null;
        contentKind?: "artifacts" | "notes" | "exports";
      }) => { kind: "needs_directory" } | { kind: "ok"; root: string; segments: string[] }
    )({
      artifactDirectory: baseDirectory,
      themeId,
      themeCode,
      contentKind,
    });
    if (location.kind === "needs_directory") return { kind: "needs_directory" };
    const directory = path.join(location.root, ...location.segments);
    // Theme名を変えてもフォルダとThemeの対応を見失わないよう、markerを置く（#306）。
    // 生成は遅延・idempotentで、失敗しても保存自体は止めない。
    if (themeId && options.writeThemeManifest !== false)
      this.writeThemeFolderManifest(location, themeId);
    return { kind: "ok", directory };
  }

  /**
   * 書き出しのダイアログの初期位置（#810）。Theme の Exports/（Theme なしと個人業務は Inbox/Exports）。
   * ルートのフォルダがあるときだけ Exports/ を作る。ルートそのものは作らない（消えた場所を
   * 作り直さないため）。作れなければ、いちばん近い既存の親で開く。
   */
  private exportDialogDefaultPath(themeId: string | null | undefined): { defaultPath?: string } {
    // 初期位置を決められないとき（ネットワークドライブが外れている、権限が無いなど）は、
    // どんな失敗でも OS の既定で開き、書き出しそのものは止めない。
    try {
      const root = String(this.repository.getPreference("artifactDirectory") || "").trim();
      if (!root || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return {};
      const location = this.resolveThemeContentDirectory(themeId, "exports");
      if (location.kind !== "ok") return {};
      try {
        fs.mkdirSync(location.directory, { recursive: true });
      } catch {
        // 作れなくても、いちばん近い既存の親で開く。
      }
      return existingDefaultPath(location.directory);
    } catch {
      return {};
    }
  }

  /** Main-owned Media sessionがmanaged Artifactの確定先を共有する。 */
  resolveManagedArtifactDirectory(themeId: string | null):
    | { kind: "needs_directory"; legacyDirectories?: string[] }
    | {
        kind: "ok";
        directory: string;
        themeMarker?: { directory: string; themeId: string; displayName: string };
        legacyDirectories?: string[];
      } {
    // MediaCaptureService がancestor確認→mkdir→再確認を一つの境界で行う。
    // ここでTheme markerを先に書くと、junction越しに外部directoryを作り得る。
    if (!themeId || themeId === PERSONAL_DEFAULT_THEME_ID) {
      const location = this.resolveThemeContentDirectory(themeId, "artifacts", {
        writeThemeManifest: false,
      });
      // 前の版は Theme なしの Media を Inbox/ の直下に置いた。新しい保存は Inbox/Artifacts/（#845）。
      // 前に置いた物を開くこと、更新の前に始めた session をそこで確定することは認める。
      if (location.kind !== "ok") return location;
      return {
        ...location,
        legacyDirectories: [path.dirname(location.directory)],
      };
    }
    const theme = this.repository.get("theme", themeId) || this.repository.get("project", themeId);
    if (!theme) throw new Error("音声CaptureのThemeが見つかりません。Themeを選び直してください。");
    // Theme の storage_root は新しい書き込みに使わない（#810）。ただし前の版がそこへ保存した
    // Media を開くこと、更新の前に始めた session をそこで確定することは認める（legacyDirectories）。
    const legacyRoot = typeof theme.storage_root === "string" ? theme.storage_root.trim() : "";
    const legacy =
      legacyRoot && path.isAbsolute(legacyRoot)
        ? { legacyDirectories: [path.join(legacyRoot, "Artifacts")] }
        : {};
    const root = String(this.repository.getPreference("artifactDirectory") || "").trim();
    if (!root) return { kind: "needs_directory", ...legacy };
    let themeFolder: string;
    if (fs.existsSync(root)) {
      const discovered = discoverThemeFolderLocation({
        syncRoot: root,
        themeId,
        themeCode: typeof theme.code === "string" ? theme.code : "",
        displayName: String(theme.name || theme.title || ""),
      });
      if (discovered.status !== "ok") {
        // statusとreasonを持っているのに同じ文言へ潰すと、利用者も開発者も次の操作へ到達できない。
        logMain(
          "error",
          "workspace:managed-artifact-directory",
          "Theme保存先を解決できません",
          new Error(
            `status=${discovered.status} reason=${"reason" in discovered ? discovered.reason : "-"} root=${root} themeId=${themeId}`,
          ),
        );
        throw new Error(
          themeStorageResolutionMessage(
            discovered.status,
            "reason" in discovered ? String(discovered.reason) : "",
          ),
        );
      }
      themeFolder = discovered.themeFolder;
    } else {
      const planned = this.resolveThemeContentDirectory(themeId, "artifacts", {
        writeThemeManifest: false,
      });
      if (planned.kind === "needs_directory") return { ...planned, ...legacy };
      themeFolder = path.dirname(planned.directory);
    }
    return {
      kind: "ok",
      directory: path.join(themeFolder, "Artifacts"),
      themeMarker: {
        directory: themeFolder,
        themeId,
        displayName: String(theme.name || theme.title || ""),
      },
      ...legacy,
    };
  }

  /**
   * Themeフォルダの直下へ `.tasken-theme.json` を置く（#306）。
   * Theme名の変更でフォルダを黙ってrename・moveしないため、対応の正本をIDで残す。
   */
  private writeThemeFolderManifest(
    location: { root: string; segments: string[] },
    themeId: string,
  ): void {
    try {
      // Theme単位のフォルダは Themes/<folder>。Inbox（Themeなし・個人業務）には置かない。
      const themeFolder =
        location.segments[0] === TASKEN_ROOT_FOLDERS.themes && location.segments[1]
          ? path.join(location.root, location.segments[0], location.segments[1])
          : "";
      if (!themeFolder) return;
      const manifestPath = path.join(themeFolder, THEME_FOLDER_MANIFEST);
      if (fs.existsSync(manifestPath)) return;
      const theme =
        this.repository.get("theme", themeId) || this.repository.get("project", themeId);
      fs.mkdirSync(themeFolder, { recursive: true });
      fs.writeFileSync(
        manifestPath,
        `${JSON.stringify(buildThemeFolderManifest({ themeId, displayName: String(theme?.name || theme?.title || "") }), null, 2)}\n`,
        "utf8",
      );
    } catch {
      // markerは対応を辿るための補助情報。書けなくても保存自体は成立させる。
    }
  }

  importArtifactFiles(requestValue: unknown): ArtifactFileImportResult {
    const request = normalizeArtifactFileImportRequest(requestValue);
    for (const file of request.files) {
      rejectGenericAudioArtifact({ filename: file.name || file.path }, "取り込み");
      rejectGenericVideoArtifact({ filename: file.name || file.path }, "取り込み");
    }
    const location = this.resolveThemeContentDirectory(request.themeId, "artifacts");
    if (location.kind === "needs_directory") return { status: "needs_directory" };
    const directory = location.directory;

    for (const file of request.files) {
      if (!fs.existsSync(file.path) || !fs.statSync(file.path).isFile()) {
        throw new Error(
          `ドロップしたファイルが見つかりません（${file.name || path.basename(file.path)}）。保存済みのファイルをドラッグしてください。`,
        );
      }
    }

    try {
      fs.mkdirSync(directory, { recursive: true });
    } catch (error) {
      throw new Error(
        `保存先フォルダを作成できませんでした（${directory}）。SettingsのArtifact保存先、またはThemeの保存ルートを書き込みできる場所に変更してください。${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const files: ImportedArtifactFile[] = [];
    const copiedAt = new Date().toISOString();
    for (const file of request.files) {
      const originalName = file.name || path.basename(file.path);
      const filename = resolveUniqueArtifactFileName(originalName, (candidate: string) =>
        fs.existsSync(path.join(directory, candidate)),
      );
      const storedPath = path.join(directory, filename);
      try {
        // COPYFILE_EXCLで既存ファイルへの上書きを防ぐ（同名回避と二重の安全策）。
        fs.copyFileSync(file.path, storedPath, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        throw new Error(
          `ファイルをコピーできませんでした（${originalName}）。保存先の空き容量とアクセス権を確認して、もう一度ドラッグしてください。${error instanceof Error ? error.message : String(error)}`,
        );
      }
      files.push({
        filename,
        storedPath,
        originalPath: file.path,
        fileSize: fs.statSync(storedPath).size,
        mimeType: artifactMimeTypeOf(filename),
        fileType: artifactFileTypeOf(filename),
        copiedAt,
        storageMode: "managed",
      });
    }
    return { status: "ok", directory, files };
  }

  materializeArtifactProposal(requestValue: unknown): ArtifactProposalMaterializeResult {
    if (!requestValue || typeof requestValue !== "object" || Array.isArray(requestValue)) {
      throw new Error("Artifact Proposalの形式が不正です。Previewを開き直してください。");
    }
    const request = requestValue as Partial<ArtifactProposalMaterializeRequest>;
    const normalized = validateArtifactProposal({
      title: request.title,
      file_name: request.fileName,
      media_type: request.mediaType,
      content: request.content,
    });
    rejectGenericAudioArtifact(
      { filename: normalized.fileName, mime_type: normalized.mediaType },
      "Proposal確定",
    );
    rejectGenericVideoArtifact(
      { filename: normalized.fileName, mime_type: normalized.mediaType },
      "Proposal確定",
    );
    const location = this.resolveThemeContentDirectory(request.themeId || null, "artifacts");
    if (location.kind === "needs_directory") return { status: "needs_directory" };
    fs.mkdirSync(location.directory, { recursive: true });
    const materializationKey =
      typeof request.materializationKey === "string" ? request.materializationKey.trim() : "";
    if (materializationKey && !/^[A-Za-z0-9._-]{1,200}$/.test(materializationKey)) {
      throw new Error("Artifact materialization keyが不正です。");
    }
    const parsedName = path.parse(normalized.fileName);
    const stableSuffix = materializationKey
      ? `-${createHash("sha256").update(materializationKey).digest("hex").slice(0, 12)}`
      : "";
    const filename = materializationKey
      ? `${parsedName.name.slice(0, Math.max(1, 180 - parsedName.ext.length - stableSuffix.length))}${stableSuffix}${parsedName.ext}`
      : resolveUniqueArtifactFileName(normalized.fileName, (candidate: string) =>
          fs.existsSync(path.join(location.directory, candidate)),
        );
    const storedPath = path.join(location.directory, filename);
    const tempPath = `${storedPath}.tasken-tmp`;
    let created = false;
    if (fs.existsSync(storedPath)) {
      if (!materializationKey || fs.readFileSync(storedPath, "utf8") !== normalized.content) {
        throw new Error("Artifactの確定先が競合しています。Previewを開き直してください。");
      }
    } else {
      let descriptor: number | null = null;
      try {
        // A crashed attempt may leave only this exact, deterministic staging file.
        // The final path is never opened for writing, so a partial write cannot
        // become a durable Artifact or poison a later retry.
        fs.rmSync(tempPath, { force: true });
        descriptor = fs.openSync(
          tempPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o600,
        );
        const content = Buffer.from(normalized.content, "utf8");
        let offset = 0;
        while (offset < content.length) {
          const written = fs.writeSync(descriptor, content, offset, content.length - offset);
          if (written <= 0) throw new Error("Artifact staging write made no progress");
          offset += written;
        }
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = null;
        if (fs.existsSync(storedPath)) {
          if (!materializationKey || fs.readFileSync(storedPath, "utf8") !== normalized.content) {
            throw new Error("Artifactの確定先が競合しています。Previewを開き直してください。");
          }
          fs.rmSync(tempPath, { force: true });
        } else {
          fs.renameSync(tempPath, storedPath);
          created = true;
        }
      } catch (error) {
        if (descriptor !== null) {
          try {
            fs.closeSync(descriptor);
          } catch {
            /* cleanup continues below */
          }
        }
        fs.rmSync(tempPath, { force: true });
        if (
          error instanceof Error &&
          error.message.startsWith("Artifactの確定先が競合しています。")
        )
          throw error;
        throw new Error(
          "Artifactを確定できませんでした。保存先の空き容量とアクセス権を確認して、もう一度採用してください。",
        );
      }
    }
    const stat = fs.statSync(storedPath);
    return {
      status: "ok",
      directory: location.directory,
      created,
      file: {
        filename,
        storedPath,
        originalPath: "",
        fileSize: stat.size,
        mimeType: normalized.mediaType,
        fileType: artifactFileTypeOf(filename),
        copiedAt: stat.birthtime.toISOString(),
        storageMode: "managed",
      },
    };
  }

  rollbackMaterializedArtifactProposal(storedPath: string): void {
    fs.rmSync(storedPath, { force: true });
  }

  verifyProposalMarkdownImages(proposalId: string, manifest: unknown): true {
    return this.proposalMarkdownImages.verifyManifest(proposalId, manifest);
  }

  discardUnreferencedProposalMarkdownImages(
    proposalId: string,
    manifest: unknown,
    finalBody: string,
  ): string[] {
    return this.proposalMarkdownImages.discardUnreferenced(proposalId, manifest, finalBody);
  }

  reload(sender: WebContents): boolean {
    sender.reload();
    return true;
  }

  async checkForUpdates(): Promise<AppUpdateCheckResult> {
    const currentVersion = app.getVersion();
    try {
      const response = await fetch(RELEASES_API_URL, {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": `Tasken/${currentVersion}`,
        },
      });
      if (!response.ok) {
        throw new Error(`GitHub Releaseを確認できませんでした。HTTP ${response.status}`);
      }

      const release = (await response.json()) as GitHubLatestRelease;
      const latestVersion = String(release.tag_name || "").replace(/^v/i, "");
      if (!latestVersion) throw new Error("最新バージョンを読み取れませんでした。");

      const releaseUrl = safeReleaseUrl(release.html_url);
      return {
        status: compareVersions(latestVersion, currentVersion) > 0 ? "available" : "current",
        currentVersion,
        latestVersion,
        releaseName: release.name,
        releaseUrl,
        publishedAt: release.published_at,
      };
    } catch (error) {
      return {
        status: "error",
        currentVersion,
        releaseUrl: RELEASES_PAGE_URL,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async openReleasePage(url?: string): Promise<boolean> {
    await shell.openExternal(safeReleaseUrl(url));
    return true;
  }

  async getMcpBridgeInfo(): Promise<McpBridgeInfo> {
    const args = app.isPackaged
      ? [path.join(process.resourcesPath, "mcp", "server.mjs")]
      : [path.join(app.getAppPath(), "scripts", "mcp-server.mjs")];
    const proposals = this.repository
      .list("ai_proposal")
      .filter((proposal) => !proposal.deleted_at);
    const pendingProposalCount = proposals.filter(
      (proposal) => proposal.status === "pending",
    ).length;
    const latestProposal = proposals.sort((a, b) =>
      String(b.received_at || b.updated_at || b.created_at || "").localeCompare(
        String(a.received_at || a.updated_at || a.created_at || ""),
      ),
    )[0];
    let coreDiagnostics: Partial<McpBridgeInfo> = { coreStatus: "unknown" };
    if (this.taskenCoreClient) {
      try {
        const inspected = await this.taskenCoreClient.inspect();
        coreDiagnostics = {
          coreStatus: "available",
          coreApiVersion: inspected.api_version,
          coreCapabilityCount: inspected.capabilities.length,
          // 書き込み公開範囲は診断と同じ共有契約で導出する（doctor:mcp と一致させる）。
          coreWriteProfile: coreWriteProfile(inspected.capabilities).profile,
        };
      } catch (error) {
        const record = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
        const code = typeof record.code === "string" ? record.code : "CORE_UNAVAILABLE";
        const nextAction =
          typeof record.next_action === "string"
            ? record.next_action
            : "Taskenを起動した状態で再確認してください。";
        coreDiagnostics = {
          coreStatus: "unavailable",
          coreErrorCode: code,
          coreErrorMessage: error instanceof Error ? error.message : String(error),
          coreNextAction: nextAction,
        };
      }
    }
    return createMcpBridgeInfo({
      args,
      pendingProposalCount,
      packaged: app.isPackaged,
      ...coreDiagnostics,
      latestProposalId: latestProposal ? String(latestProposal.id || "") : undefined,
      latestProposalAt: latestProposal
        ? String(
            latestProposal.received_at ||
              latestProposal.updated_at ||
              latestProposal.created_at ||
              "",
          )
        : undefined,
    });
  }

  async exportMarkdownFile(requestValue: unknown): Promise<MarkdownFileExportResult> {
    const request = normalizeMarkdownFileExportRequest(requestValue);
    let directory = request.directory?.trim() || "";
    // 初回など directory 未設定時は Theme の Notes/ を既定にする。
    if (!directory && !request.chooseDirectory) {
      const themeDir = this.resolveThemeContentDirectory(request.themeId, "notes");
      if (themeDir.kind === "ok") directory = themeDir.directory;
    }
    if (request.chooseDirectory || !directory) {
      const themeDefault = this.resolveThemeContentDirectory(request.themeId, "notes");
      const defaultPath =
        directory || (themeDefault.kind === "ok" ? themeDefault.directory : undefined);
      const result = await dialog.showOpenDialog({
        title: "Markdown出力先フォルダを選択",
        defaultPath: defaultPath || undefined,
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || !result.filePaths[0]) return { canceled: true };
      directory = result.filePaths[0];
    }
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, safeMarkdownFileName(request.fileName || request.title));
    fs.writeFileSync(filePath, request.content, "utf8");
    return {
      canceled: false,
      filePath,
      directory,
      exportedAt: new Date().toISOString(),
    };
  }

  async exportMarkdownPdf(requestValue: unknown): Promise<MarkdownPdfExportResult> {
    const request = normalizeMarkdownPdfExportRequest(requestValue);
    let directory = request.directory?.trim() || "";
    // PDF は都度選択する。ダイアログは Theme の Exports/（Theme なしは Inbox/Exports）で開く（#810）。
    if (request.chooseDirectory || !directory) {
      const result = await dialog.showOpenDialog({
        title: "PDF出力先フォルダを選択",
        ...(directory ? { defaultPath: directory } : this.exportDialogDefaultPath(request.themeId)),
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || !result.filePaths[0]) return { canceled: true };
      directory = result.filePaths[0];
    }
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(
      directory,
      safePdfFileName(request.fileName || request.title || "markdown-document"),
    );

    // data: ページからは tasken-attachment を読めないため、一時 HTML + 相対パス画像で printToPDF する。
    const tempRoot = fs.mkdtempSync(path.join(app.getPath("temp"), "tasken-pdf-"));
    const assetDirectory = path.join(tempRoot, "images");
    const prepared = prepareMarkdownHtmlForPdf(
      request.html,
      path.join(this.userDataPath, "attachments", "markdown-images"),
      { assetDirectory },
    );
    const warnings = [...prepared.warnings];
    const tempHtmlPath = path.join(tempRoot, "document.html");
    fs.writeFileSync(tempHtmlPath, prepared.html, "utf8");

    const pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        // 画像ロード完了待ちのため最小限の JS を許可する（node は無効）
        javascript: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });

    try {
      await pdfWindow.loadFile(tempHtmlPath);
      // 画像とフォントを待ち、印刷でスクロールできない横長要素をA4本文幅へ収める。
      const layoutReport = (await pdfWindow.webContents.executeJavaScript(`
        (async () => {
          const images = Array.from(document.images || []);
          await Promise.all(images.map((img) => {
            if (img.complete) return Promise.resolve();
            return new Promise((resolve) => {
              const done = () => resolve();
              img.addEventListener("load", done, { once: true });
              img.addEventListener("error", done, { once: true });
              setTimeout(done, 8000);
            });
          }));
          if (document.fonts?.ready) await document.fonts.ready;

          let fittedMathCount = 0;
          for (const block of document.querySelectorAll(".md-math-block")) {
            const math = block.querySelector(".katex-display > .katex");
            if (!(math instanceof HTMLElement)) continue;
            const visibleMath = math.querySelector(".katex-html");
            if (!(visibleMath instanceof HTMLElement)) continue;
            const style = getComputedStyle(block);
            const availableWidth = block.clientWidth
              - Number.parseFloat(style.paddingLeft || "0")
              - Number.parseFloat(style.paddingRight || "0");
            const bases = Array.from(visibleMath.querySelectorAll(":scope > .base"));
            if (bases.length > 1) {
              visibleMath.style.whiteSpace = "normal";
              bases.slice(1).forEach((base) => base.before(document.createElement("wbr")));
            }
            const widestBase = bases.reduce(
              (width, base) => Math.max(width, base.getBoundingClientRect().width),
              0,
            );
            if (availableWidth > 0 && widestBase > availableWidth) {
              math.style.zoom = String((availableWidth * 0.98) / widestBase);
              fittedMathCount += 1;
            }
          }

          for (const svg of document.querySelectorAll(".md-mermaid-svg svg")) {
            svg.style.width = "auto";
            svg.style.maxWidth = "100%";
            svg.style.height = "auto";
            svg.style.maxHeight = "205mm";
            svg.style.margin = "0 auto";
          }

          return {
            images: images.map((img) => ({
              ok: Boolean(img.naturalWidth > 0),
              src: String(img.currentSrc || img.src || "").slice(0, 120),
            })),
            mermaidErrorCount: document.querySelectorAll(".md-mermaid-block.has-render-error").length,
            fittedMathCount,
          };
        })()
      `)) as {
        images?: Array<{ ok: boolean; src: string }>;
        mermaidErrorCount?: number;
        fittedMathCount?: number;
      };
      for (const image of layoutReport?.images || []) {
        if (!image.ok) {
          warnings.push(`PDF内で画像を描画できませんでした: ${image.src || "(不明)"}`);
        }
      }
      if (layoutReport?.mermaidErrorCount) {
        warnings.push(
          `Mermaidを描画できない箇所が${layoutReport.mermaidErrorCount}件あります。コードを確認してください。`,
        );
      }

      const pdf = await pdfWindow.webContents.printToPDF({
        pageSize: "A4",
        printBackground: true,
      });
      fs.writeFileSync(filePath, pdf);
    } finally {
      if (!pdfWindow.isDestroyed()) {
        pdfWindow.close();
      }
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // 一時ディレクトリ掃除失敗は PDF 成果物に影響しないため握りつぶす
      }
    }

    return {
      canceled: false,
      filePath,
      directory,
      exportedAt: new Date().toISOString(),
      warnings: warnings.length ? warnings : undefined,
    };
  }

  saveMarkdownImageAttachment(requestValue: unknown): MarkdownImageAttachmentResult {
    const request = normalizeMarkdownImageAttachment(requestValue);
    const encoded = request.dataUrl.slice(`data:${request.mimeType};base64,`.length);
    const buffer = Buffer.from(encoded, "base64");
    if (!buffer.length || buffer.length > MARKDOWN_IMAGE_MAX_BYTES) {
      throw new Error("画像サイズが大きすぎます。12MB以下の画像を貼り付けてください。");
    }

    const id = randomUUID();
    const extension = IMAGE_MIME_EXTENSIONS[request.mimeType];
    const storageFileName = `${id}.${extension}`;
    const displayName = safeAttachmentName(request.fileName).replace(/\.[^.]+$/, "") || "image";
    const attachmentDirectory = path.join(this.userDataPath, "attachments", "markdown-images");
    fs.mkdirSync(attachmentDirectory, { recursive: true });
    fs.writeFileSync(path.join(attachmentDirectory, storageFileName), buffer);

    return {
      id,
      fileName: `${displayName}.${extension}`,
      mimeType: request.mimeType,
      url: `tasken-attachment://local/${encodeURIComponent(storageFileName)}/${encodeURIComponent(displayName)}`,
    };
  }

  async exportSketch(requestValue: unknown): Promise<SketchExportResult> {
    if (!requestValue || typeof requestValue !== "object" || Array.isArray(requestValue)) {
      throw new Error("Sketch出力の内容が不正です。画面を再読み込みしてください。");
    }
    const request = requestValue as Partial<SketchExportRequest>;
    if (!["png", "svg", "markdown"].includes(String(request.format))) {
      throw new Error("Sketchの出力形式が不正です。");
    }
    if (
      typeof request.dataUrl !== "string" ||
      !request.dataUrl.startsWith("data:image/png;base64,")
    ) {
      throw new Error("Sketch画像を作成できませんでした。");
    }
    if (typeof request.svg !== "string" || !request.svg.startsWith("<svg")) {
      throw new Error("SketchのSVGを作成できませんでした。");
    }
    if (typeof request.markdown !== "string" || !request.markdown.trim()) {
      throw new Error("SketchのMarkdownを作成できませんでした。");
    }

    const format = request.format as "png" | "svg" | "markdown";
    const extension = format === "markdown" ? "md" : format;
    const safeTitle = safeAttachmentName(
      typeof request.title === "string" ? request.title : "Sketch",
    );
    const location = this.resolveThemeContentDirectory(request.themeId || null, "exports");
    const directory = location.kind === "ok" ? location.directory : app.getPath("documents");
    if (location.kind === "ok") fs.mkdirSync(directory, { recursive: true });
    const result = await dialog.showSaveDialog({
      title: `Sketchを${extension.toUpperCase()}で書き出す`,
      defaultPath: path.join(directory, `${safeTitle}.${extension}`),
      filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };

    if (format === "png") {
      const buffer = Buffer.from(request.dataUrl.slice("data:image/png;base64,".length), "base64");
      fs.writeFileSync(result.filePath, buffer);
      return { canceled: false, filePath: result.filePath };
    }
    if (format === "svg") {
      fs.writeFileSync(result.filePath, request.svg, "utf8");
      return { canceled: false, filePath: result.filePath };
    }

    const companionFilePath = path.join(
      path.dirname(result.filePath),
      `${path.basename(result.filePath, ".md")}.png`,
    );
    const buffer = Buffer.from(request.dataUrl.slice("data:image/png;base64,".length), "base64");
    fs.writeFileSync(companionFilePath, buffer);
    const markdown = request.markdown.replace("{{SKETCH_IMAGE}}", path.basename(companionFilePath));
    fs.writeFileSync(result.filePath, markdown, "utf8");
    return { canceled: false, filePath: result.filePath, companionFilePath };
  }

  async exportSlideTimeline(requestValue: unknown): Promise<SlideTimelineExportResult> {
    if (!requestValue || typeof requestValue !== "object" || Array.isArray(requestValue)) {
      throw new Error("スライド用タイムラインの出力内容が不正です。画面を再読み込みしてください。");
    }
    const request = requestValue as Partial<SlideTimelineExportRequest>;
    if (typeof request.svg !== "string" || !request.svg.startsWith("<svg")) {
      throw new Error("タイムラインのSVGを作成できませんでした。期間と項目を確認してください。");
    }
    const safeTitle = safeAttachmentName(
      typeof request.title === "string" ? request.title : "Timeline",
    );
    const result = await dialog.showSaveDialog({
      title: "スライド用タイムラインをSVGで書き出す",
      defaultPath: path.join(app.getPath("documents"), `${safeTitle || "Timeline"}.svg`),
      filters: [{ name: "SVG", extensions: ["svg"] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    fs.writeFileSync(result.filePath, request.svg, "utf8");
    return { canceled: false, filePath: result.filePath };
  }

  async exportMermaidSvg(requestValue: unknown): Promise<MermaidPowerPointSvgExportResult> {
    if (!requestValue || typeof requestValue !== "object" || Array.isArray(requestValue)) {
      throw new Error("MermaidのSVG出力内容が不正です。画面を再読み込みしてください。");
    }
    const request = requestValue as Partial<MermaidPowerPointSvgExportRequest>;
    const svg = validateOfficeSvg(request.svg);
    const safeTitle = safeAttachmentName(
      typeof request.title === "string" ? request.title : "Mermaid",
    );
    const result = await dialog.showSaveDialog({
      title: "MermaidをPowerPoint用SVGで書き出す",
      defaultPath: path.join(app.getPath("documents"), `${safeTitle || "Mermaid"}.svg`),
      filters: [{ name: "SVG", extensions: ["svg"] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    fs.writeFileSync(result.filePath, svg, "utf8");
    return { canceled: false, filePath: result.filePath };
  }

  async exportMermaidPptx(requestValue: unknown): Promise<MermaidPowerPointPptxExportResult> {
    if (!requestValue || typeof requestValue !== "object" || Array.isArray(requestValue)) {
      throw new Error("MermaidのPPTX出力内容が不正です。画面を再読み込みしてください。");
    }
    const request = requestValue as Partial<MermaidPowerPointPptxExportRequest>;
    const diagram = validateMermaidPptxDiagram(request.diagram);
    const safeTitle = safeAttachmentName(
      typeof request.title === "string" ? request.title : "Mermaid",
    );
    const result = await dialog.showSaveDialog({
      title: "Mermaidを編集可能なPowerPointで書き出す",
      defaultPath: path.join(app.getPath("documents"), `${safeTitle || "Mermaid"}.pptx`),
      filters: [{ name: "PowerPoint", extensions: ["pptx"] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true, warnings: diagram.warnings };
    const buffer = await buildMermaidPptxBuffer(diagram, safeTitle || "Mermaid");
    fs.writeFileSync(result.filePath, buffer);
    return { canceled: false, filePath: result.filePath, warnings: diagram.warnings };
  }
}
