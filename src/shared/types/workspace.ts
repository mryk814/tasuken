import { entityTypes as registryEntityTypes } from "../entityRegistry.mjs";

export const entityTypes = registryEntityTypes;

export type EntityType = (typeof entityTypes)[number];

export interface Entity {
  id: string;
  created_at?: string;
  updated_at?: string;
  deleted_at?: string | null;
  version?: number;
  source?: string;
  [key: string]: unknown;
}

export interface WorkspaceMeta {
  schemaVersion?: number;
  workspaceId?: string;
  deviceId?: string;
  themeMode?: "light" | "dark";
  [key: string]: unknown;
}

export interface CanonicalRootStatus {
  status: "ok" | "broken";
}

export type CanonicalRootStatusMap = Record<string, CanonicalRootStatus>;

export interface Workspace {
  meta?: WorkspaceMeta;
  /** Public resolver state only; absolute storage paths never cross this boundary. */
  canonical_root_status?: CanonicalRootStatusMap;
  themes?: Entity[];
  items?: Entity[];
  notes?: Entity[];
  links?: Entity[];
  resources?: Entity[];
  views?: Entity[];
  status_updates?: Entity[];
  source_records?: Entity[];
  entity_sources?: Entity[];
  field_definitions?: Entity[];
  field_values?: Entity[];
  log_entries?: Entity[];
  import_batchs?: Entity[];
  knowledge_nodes?: Entity[];
  ai_proposals?: Entity[];
  projects?: Entity[];
  repository_contexts?: Entity[];
  working_copies?: Entity[];
  agent_sessions?: Entity[];
  capture_entrys?: Entity[];
  tasks?: Entity[];
  work_receipts?: Entity[];
  waitings?: Entity[];
  plan_nodes?: Entity[];
  schedules?: Entity[];
  references?: Entity[];
  task_dependencies?: Entity[];
  plan_dependencies?: Entity[];
  knowledge_edges?: Entity[];
  /** 画面への workspace:load には載らない。画面は ActivityEventsQuery で絞って読む（#755 束0b）。 */
  change_events?: Entity[];
  artifacts?: Entity[];
  sketches?: Entity[];
  habits?: Entity[];
  habit_entrys?: Entity[];
  maintenances?: Entity[];
  maintenance_entrys?: Entity[];
  feed_reactions?: Entity[];
  feed_replies?: Entity[];
  feed_posts?: Entity[];
  plan_revisions?: Entity[];
  [key: string]: Entity[] | WorkspaceMeta | undefined;
}

/**
 * 画面が来歴（change_event）を読む範囲（#755 束0b）。from・to は端末の暦日（YYYY-MM-DD、両端を含む）。
 * Mainは前後に少し広げた候補を返すので、表示側は日付やSessionで正確に絞り直す。
 */
export type ActivityEventsQuery = { from: string; to: string } | { sessionIds: string[] };

export interface SaveOptions {
  reason?: string;
  source?: string;
  quiet?: boolean;
  /** Noteの正本Markdownを外部変更ごと明示的に上書きする再試行。 */
  canonicalMarkdown?: "normal" | "overwrite";
}

/** #333/#336: 文書保存は対象ownerと取得時revisionを必ず伴う。 */
export type DocumentOwner =
  { recordType: "note"; entityId: string } | { recordType: "resource"; entityId: string };

export interface DocumentSaveSnapshot {
  owner: Extract<DocumentOwner, { recordType: "note" }>;
  body: string;
  expectedRevision: number;
}

export type ReferenceTargetEntityType =
  | "project"
  | "repository_context"
  | "working_copy"
  | "agent_session"
  | "capture_entry"
  | "task"
  | "waiting"
  | "plan_node"
  | "note"
  | "resource"
  | "knowledge_node"
  | "sketch"
  | "artifact";

/** document:saveに同伴できる副作用は、保存対象Noteを起点にした派生Referenceだけ。 */
export interface DocumentSaveReferenceCompanion {
  action: "save";
  type: "reference";
  entity: Entity & {
    source_type: "note";
    source_id: string;
    target_type: ReferenceTargetEntityType;
    target_id: string;
    relation_type: "derived_from";
    note?: string | null;
    created_at?: string;
  };
  options?: Pick<SaveOptions, "reason" | "source">;
}

export interface DocumentSaveRequest {
  entity: Entity;
  snapshot: DocumentSaveSnapshot;
  options?: SaveOptions;
  companions?: DocumentSaveReferenceCompanion[];
}

/** canonical Note AI採用時だけdocument:saveに同伴できるApplication Command正本。 */
export interface CanonicalNoteAiCompanion {
  schema: "tasken-note-ai-companion/v1";
  noteId: string;
  commandId: string;
  proposal: Entity;
  event: Entity;
}

/** Direct AI creation has no adopted Proposal; only the durable creation event. */
export interface CanonicalNoteCreationCompanion {
  schema: "tasken-note-creation-companion/v1";
  noteId: string;
  commandId: string;
  event: Entity;
  /**
   * task_id指定時だけ同伴するNote→Taskの紐づけ（Referenceとその作成イベント）。
   * Noteと同じコミットで保存し、復旧receiptでも一緒に再生する。
   */
  taskLink?: { reference: Entity; event: Entity };
}

/** Direct AI edit (or undo of direct edit) on an existing Note; no Proposal. */
export interface CanonicalNoteEditCompanion {
  schema: "tasken-note-edit-companion/v1";
  noteId: string;
  commandId: string;
  event: Entity;
}

export type CanonicalNoteCommitCompanion =
  CanonicalNoteAiCompanion | CanonicalNoteCreationCompanion | CanonicalNoteEditCompanion;

export interface SaveOperation {
  action: "save";
  type: EntityType;
  entity: Entity;
  options?: SaveOptions;
}

export type RawRecord = Record<string, unknown>;

export interface EntityEnvelope<T extends RawRecord = Entity> {
  type: EntityType;
  entity: T;
}

export interface SnapshotDecision {
  type: EntityType;
  id: string;
  action: "create" | "update" | "duplicate" | "ignore";
}
