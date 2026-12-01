import { createHash } from "node:crypto";

import {
  aiNoteEditRequestSchema,
  aiNoteEditResponseSchema,
  hasTaskenUploadImageDestination,
  type AiNoteEditRequest,
  type AiNoteEditResponse,
  type NoteProposalImage,
} from "../../../shared/contracts/task/public.ts";
import { markdownSignature } from "../../../shared/canonicalMarkdown.mjs";
import type { CanonicalNoteEditCompanion, Entity } from "../../../shared/types/workspace.ts";
import type {
  NoteProposalImagePort,
  PreparedNoteProposalImages,
} from "../ports/noteProposalImagePort.ts";
import { CorePublicError, directWriteDisabled } from "./corePublicError.ts";

interface Persistence {
  readonly workspaceId: string;
  get(type: string, id: string, includeDeleted?: boolean): Entity | null;
  listChangeEventsByCommandId(commandId: string): Entity[];
  hasSyncConflict(entityType: string, entityId: string): boolean;
}

export interface AiNoteEditPort {
  recoverNotes(): void;
  saveNote(
    note: Entity,
    expectedRevision: number,
    companion: CanonicalNoteEditCompanion,
  ): Record<string, unknown>;
}

export interface AiNoteEditOptions {
  /** Desktopだけが渡す。本人が設定で直接の書き込みを許しているかを、要求のたびに読む。 */
  isEnabled?: () => boolean;
  /** Note編集時の添付画像を検証・保存するport。 */
  noteProposalImagePort?: NoteProposalImagePort;
  now?: () => string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** AiTaskChangeServiceと同じ会話キーで、undo_sessionがTask変更とNote編集をまとめて辿れるようにする。 */
function sessionKey(app: string, session: string): string {
  return sha256(JSON.stringify([app, session])).slice(0, 16);
}

function changePrefix(app: string, session: string): string {
  return `ai-change:${sessionKey(app, session)}:`;
}

function aiDirect(event: Entity | undefined): Record<string, unknown> | null {
  const metadata = event?.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>).ai_direct;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * AIが既存Noteを直接編集する限定の入口（#882）。
 * Proposalを通さずCanonical Markdownと同じ経路で更新し、変更前の全文をChange Eventに残して
 * undo_change・Activity UIから取り消せるようにする。Desktop・明示したNAS replicaの両方で動く。
 */
export class AiNoteEditService {
  private readonly now: () => string;

  constructor(
    private readonly persistence: Persistence,
    private readonly port: AiNoteEditPort,
    private readonly options: AiNoteEditOptions = {},
  ) {
    this.now = options.now || (() => new Date().toISOString());
  }

  edit(input: AiNoteEditRequest): AiNoteEditResponse {
    if (this.options.isEnabled && !this.options.isEnabled()) throw directWriteDisabled();
    const request = aiNoteEditRequestSchema.parse(input);
    this.port.recoverNotes();

    const changeId = `${changePrefix(request.source_app, request.source_session)}${sha256(
      JSON.stringify([
        this.persistence.workspaceId,
        "note_edit",
        request.source_app,
        request.idempotency_key,
      ]),
    ).slice(0, 40)}`;
    const fingerprint = sha256(JSON.stringify(request));
    const previous = this.persistence.listChangeEventsByCommandId(changeId);
    if (previous.length > 0) {
      if (aiDirect(previous[0])?.request_fingerprint !== fingerprint)
        throw new CorePublicError(
          "IDEMPOTENCY_CONFLICT",
          "同じidempotency_keyの内容が異なります。",
          409,
        );
      return this.noteResponse("duplicate", changeId, request.note_id);
    }

    const note = this.persistence.get("note", request.note_id, true);
    if (!note || note.deleted_at)
      throw new CorePublicError("NOT_FOUND", "Noteがありません。", 404, {
        note_id: request.note_id,
      });
    if (Number(note.version || 0) !== request.base_version)
      throw new CorePublicError(
        "CONFLICT",
        "Noteが更新されています。読み直して、今の版で送り直してください。",
        409,
        { current_note: { id: note.id, version: note.version, title: note.title } },
      );
    // 本文は全部の置き換えなので、切り詰めた読み取りから書くと残りが消える。全文の署名で確かめる。
    if (markdownSignature(String(note.body_markdown || "")) !== request.base_signature)
      throw new CorePublicError(
        "BODY_NOT_FULLY_READ",
        "読んだ本文が今の全文と一致しません（切り詰めた読み取りか、後から変わった）。保存していません。",
        409,
      );
    if (this.persistence.hasSyncConflict("note", String(note.id)))
      throw new CorePublicError(
        "SYNC_CONFLICT",
        "このNoteは同期の競合を本人が選ぶ前なので、変えられません。",
        409,
      );

    const preparedImages = this.prepareNoteImages(changeId, request.body, request.images);
    if (preparedImages) {
      try {
        this.options.noteProposalImagePort!.stage(preparedImages);
      } catch (error) {
        try {
          this.options.noteProposalImagePort!.rollback(preparedImages);
        } catch {
          // Preserve the original staging failure after attempting compensating cleanup.
        }
        throw new CorePublicError(
          "VALIDATION_FAILED",
          error instanceof Error
            ? error.message
            : "ノート画像を保存できませんでした。画像と保存先を確認してください。",
          400,
        );
      }
    }

    const receivedAt = this.now();
    const nextTitle = request.title ?? String(note.title || "無題");
    const nextBody = preparedImages?.body ?? request.body;
    const nextVersion = Number(note.version || 0) + 1;
    const nextNote: Entity = {
      ...note,
      title: nextTitle,
      body_markdown: nextBody,
    };
    const why = request.why ?? request.reason;
    const annotation: Record<string, unknown> = {
      schema: "tasken-ai-direct/v1",
      action: "edit_note",
      ...(request.said ? { said: request.said } : { why }),
      caller: request.caller,
      source_app: request.source_app,
      source_session: request.source_session,
      request_fingerprint: fingerprint,
    };
    const changedFields: string[] = [];
    if (nextTitle !== String(note.title || "")) changedFields.push("title");
    if (nextBody !== String(note.body_markdown || "")) changedFields.push("body_markdown");
    const event: Entity = {
      id: `ai-note-edited-${sha256(changeId).slice(0, 32)}`,
      entity_type: "note",
      record_type: "note",
      entity_id: String(note.id),
      change_type: "updated",
      changed_at: receivedAt,
      event_kind: "note_updated",
      occurred_at: receivedAt,
      entity_ref: { type: "note", id: String(note.id) },
      changed_fields: changedFields.length ? changedFields : ["body_markdown"],
      actor_kind: "ai_agent",
      actor_id: request.caller,
      source: "ai",
      command_source: "mcp",
      command_id: changeId,
      command_name: "EditAiNote",
      command_fingerprint: fingerprint,
      before_json: JSON.stringify(note),
      after_json: JSON.stringify({ ...nextNote, version: nextVersion }),
      metadata: {
        include_in_activity: true,
        ai_direct: annotation,
      },
    };
    this.port.saveNote(nextNote, Number(note.version || 0), {
      schema: "tasken-note-edit-companion/v1",
      noteId: String(note.id),
      commandId: changeId,
      event,
    });
    return this.noteResponse("applied", changeId, String(note.id));
  }

  private prepareNoteImages(
    commandId: string,
    body: string,
    images: readonly NoteProposalImage[] | undefined,
  ): PreparedNoteProposalImages | null {
    const hasImages = Boolean(images && images.length > 0);
    if (!hasImages) {
      if (hasTaskenUploadImageDestination(body)) {
        throw new CorePublicError(
          "VALIDATION_FAILED",
          "本文にtasken-upload://画像がありますがimagesが指定されていません。",
          400,
        );
      }
      return null;
    }
    if (!this.options.noteProposalImagePort) {
      throw new CorePublicError(
        "VALIDATION_FAILED",
        "この接続ではノート画像の直接添付を利用できません。",
        400,
      );
    }
    let result: PreparedNoteProposalImages;
    try {
      result = this.options.noteProposalImagePort.prepare({
        proposalId: commandId,
        body,
        images: images!,
      });
    } catch (error) {
      if (error instanceof CorePublicError) throw error;
      throw new CorePublicError(
        "VALIDATION_FAILED",
        error instanceof Error
          ? error.message
          : "ノート画像を検証できませんでした。形式とサイズを確認してください。",
        400,
      );
    }
    if (typeof result.body !== "string" || result.manifest.length !== images!.length) {
      throw new CorePublicError(
        "VALIDATION_FAILED",
        "ノート画像の準備結果が不正です。画像を確認して送り直してください。",
        400,
      );
    }
    return result;
  }

  private noteResponse(
    status: AiNoteEditResponse["status"],
    changeId: string,
    noteId: string,
  ): AiNoteEditResponse {
    const note = this.persistence.get("note", noteId, true);
    if (!note) throw new Error("編集したNoteを読み戻せません。");
    return aiNoteEditResponseSchema.parse({
      schema: "tasken-ai-note-edit/v1",
      status,
      change_id: changeId,
      proposal_id: null,
      note: {
        id: String(note.id),
        version: Number(note.version),
        title: String(note.title || ""),
      },
    });
  }
}
