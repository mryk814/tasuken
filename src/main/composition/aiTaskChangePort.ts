import { randomUUID } from "node:crypto";

import { AiNoteEditService, AiTaskChangeService, type AiNoteEditOptions } from "../core/public.ts";
import type { ApplicationCommandService } from "../services/applicationCommandService.ts";
import { TaskCapabilityService, type WorkspaceTaskPersistence } from "../modules/task/public.ts";
import { TASK_CONTRACT_SCHEMA_VERSION } from "../../shared/contracts/task/public.ts";
import type { CommandReceipt } from "../../shared/applicationCommand.ts";
import type {
  CanonicalNoteCommitCompanion,
  DocumentSaveRequest,
  Entity,
} from "../../shared/types/workspace.ts";

type Persistence = WorkspaceTaskPersistence & {
  readonly workspaceId: string;
  listChangeEventsByCommandId(commandId: string): Entity[];
  changeEventCommandIdsWithPrefix(prefix: string): Set<string>;
  listChangeEventsForEntity(recordType: string, entityId: string): Entity[];
  hasSyncConflict(entityType: string, entityId: string): boolean;
  runTransaction?<T>(callback: (tx: { remove(type: string, id: string): Entity | null }) => T): T;
};

export interface AiWorkspaceWriteAdapter {
  recoverCanonicalMarkdownReceipts(): void;
  saveCanonicalNote(
    request: DocumentSaveRequest,
    companion?: CanonicalNoteCommitCompanion,
  ): Record<string, unknown>;
  removeEntity(type: string, id: string): Record<string, unknown> | null;
}

/** AIの直接Note編集（#882）を、Desktopと同じCanonical Markdown保存へ繋ぐ。 */
export function createAiNoteEditService(
  persistence: Persistence,
  workspace: AiWorkspaceWriteAdapter,
  options: AiNoteEditOptions & { onCommitted?: () => void } = {},
): AiNoteEditService {
  const { onCommitted, ...serviceOptions } = options;
  return new AiNoteEditService(
    persistence,
    {
      recoverNotes() {
        workspace.recoverCanonicalMarkdownReceipts();
      },
      saveNote(note, expectedRevision, companion) {
        const saved = workspace.saveCanonicalNote(
          {
            entity: note,
            snapshot: {
              owner: { recordType: "note", entityId: String(note.id) },
              body: String(note.body_markdown || ""),
              expectedRevision,
            },
            options: { source: "ai", reason: "ai_note_edited" },
          },
          companion,
        );
        onCommitted?.();
        return saved;
      },
    },
    serviceOptions,
  );
}

/**
 * AIの直接変更・取り消し（#703・#882）を、Desktopと同じTask service・Note/Document操作へ繋ぐ。
 * Desktopと、配備で明示したNAS replica（#688）が使う。
 * `isEnabled`はDesktopでは本人の設定（NASは配備で許した時点で常に真）、`onCommitted`は画面の更新。
 */
export function createAiTaskChangeService(
  persistence: Persistence,
  commands: ApplicationCommandService,
  isEnabled: () => boolean,
  onCommitted?: (receipt: CommandReceipt) => void,
  workspace?: AiWorkspaceWriteAdapter,
  onWorkspaceChanged?: () => void,
): AiTaskChangeService {
  const execute = (annotation: Record<string, unknown>) => (envelope: unknown) => {
    const receipt = commands.executeAiTaskChange(envelope, annotation);
    onCommitted?.(receipt);
    return receipt;
  };
  const reader = new TaskCapabilityService(persistence, () => {
    throw new Error("読み取り専用です。");
  });
  return new AiTaskChangeService(
    persistence,
    {
      executeTaskCommand: (command, annotation) =>
        new TaskCapabilityService(persistence, execute(annotation)).executeCommand(command, {
          immutableRequest: true,
        }),
      restoreTask: (input, annotation) => {
        execute(annotation)({
          commandId: input.commandId,
          name: "RestoreTask",
          actor: input.actor,
          source: input.source,
          issuedAt: input.issuedAt,
          payload: { taskId: input.taskId },
          expectedVersions: [{ type: "task", id: input.taskId, version: input.expectedVersion }],
        });
      },
      readTask: (taskId) => {
        const result = reader.executeQuery({
          schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
          query_id: randomUUID(),
          name: "GetTask",
          parameters: { task_id: taskId, include_deleted: true },
        });
        return result.ok && result.value.name === "GetTask" ? result.value.task : null;
      },
      ...(workspace
        ? {
            saveNote: (note, expectedRevision, companion) => {
              const saved = workspace.saveCanonicalNote(
                {
                  entity: note,
                  snapshot: {
                    owner: { recordType: "note", entityId: String(note.id) },
                    body: String(note.body_markdown || ""),
                    expectedRevision,
                  },
                  options: { source: "manual", reason: "ai_note_edit_undone" },
                },
                companion,
              );
              onWorkspaceChanged?.();
              return saved;
            },
            removeNote: (noteId) => {
              const removed = workspace.removeEntity("note", noteId);
              onWorkspaceChanged?.();
              return removed;
            },
            removeDocument: (documentId) => {
              const removed = workspace.removeEntity("document", documentId);
              onWorkspaceChanged?.();
              return removed;
            },
          }
        : {}),
      ...(persistence.runTransaction
        ? {
            removeRoadmapBundle: ({ taskIds, scheduleIds, dependencyIds }) => {
              persistence.runTransaction!((tx) => {
                for (const depId of dependencyIds) tx.remove("task_dependency", depId);
                for (const scheduleId of scheduleIds) tx.remove("schedule", scheduleId);
                for (const taskId of taskIds) tx.remove("task", taskId);
              });
              onWorkspaceChanged?.();
            },
          }
        : {}),
    },
    { isEnabled },
  );
}
