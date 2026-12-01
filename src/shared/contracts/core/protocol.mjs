export const TASKEN_CORE_API_VERSION = "1";
export const TASKEN_CORE_DISCOVERY_SCHEMA_VERSION = 1;
export const TASKEN_CORE_DISCOVERY_FILE = "tasken-core.json";
// Discovery advertises callable loopback operations individually. A broad
// query capability must never authorize a named endpoint by implication.
export const TASKEN_CORE_RESOLVE_REPOSITORY_CONTEXT_CAPABILITY = "resolve_repository_context";
export const TASKEN_CORE_FIND_TASKS_FOR_REPOSITORY_CAPABILITY = "find_tasks_for_repository";
export const TASKEN_CORE_FIND_THEMES_FOR_REPOSITORY_CAPABILITY = "find_themes_for_repository";
export const TASKEN_CORE_GET_REPOSITORY_CONTEXT_CAPABILITY = "get_repository_context";
export const TASKEN_CORE_GET_AGENT_SESSION_CONTEXT_CAPABILITY = "get_agent_session_context";
export const TASKEN_CORE_GET_TASK_CONTEXT_CAPABILITY = "get_task_context";
export const TASKEN_CORE_SEARCH_ITEMS_CAPABILITY = "search_items";
export const TASKEN_CORE_LIST_OPEN_ITEMS_CAPABILITY = "list_open_items";
export const TASKEN_CORE_GET_NOTE_CAPABILITY = "get_note";
export const TASKEN_CORE_GET_CONVERSATION_CAPABILITY = "get_conversation";
export const TASKEN_CORE_GET_ARTIFACT_METADATA_CAPABILITY = "get_artifact_metadata";
export const TASKEN_CORE_GET_CAPTURE_IMAGE_CAPABILITY = "get_capture_image";
export const TASKEN_CORE_GET_TASK_IMAGE_CAPABILITY = "get_task_image";
export const TASKEN_CORE_GET_ACTIVITY_ENTRIES_CAPABILITY = "get_activity_entries";
export const TASKEN_CORE_GET_THEME_CONTEXT_CAPABILITY = "get_theme_context";
export const TASKEN_CORE_GET_ROADMAP_CAPABILITY = "get_roadmap";
export const TASKEN_CORE_GET_RECENT_NOTES_CAPABILITY = "get_recent_notes";
export const TASKEN_CORE_SEARCH_KNOWLEDGE_CAPABILITY = "search_knowledge";
export const TASKEN_CORE_GET_KNOWLEDGE_CONTEXT_CAPABILITY = "get_knowledge_context";
export const TASKEN_CORE_GET_PLAN_HEALTH_CAPABILITY = "get_plan_health";
export const TASKEN_CORE_GET_KNOWLEDGE_HEALTH_CAPABILITY = "get_knowledge_health";
export const TASKEN_CORE_GET_ACTIVITY_CAPABILITY = "get_activity";
export const TASKEN_CORE_GET_CONTEXT_SUBGRAPH_CAPABILITY = "get_context_subgraph";
export const TASKEN_CORE_GET_FEED_CONTEXT_CAPABILITY = "get_feed_context";
// NAS replicaだけが公開する、同期の状態と鮮度の読み取り。Desktopは公開しない。
export const TASKEN_CORE_SOURCE_STATUS_CAPABILITY = "source_status";
export const TASKEN_CORE_EXPORT_AI_CONTEXT_CAPABILITY = "export_ai_context";
// AIの作業（#751）。AIが自分の1回の作業を要約した1件を、案を通さずに書く。本人の記録を作らず変えないので、
// 案を送れる配備（Desktop・NASのproposals以上）なら公開する。新規作成のような本人の設定は要らない。
export const TASKEN_CORE_RECORD_AGENT_WORK_CAPABILITY = "agent_work.record";
export const TASKEN_CORE_PROPOSE_AGENT_SESSION_CAPABILITY = "propose_agent_session";
export const TASKEN_CORE_PROPOSE_REPOSITORY_TASK_CAPABILITY = "propose_repository_task";
export const TASKEN_CORE_PROPOSE_CONTENT_CAPABILITY = "propose_content";
export const TASKEN_CORE_PROPOSAL_STATUS_CAPABILITY = "proposal_status";
export const TASKEN_CORE_LIST_PROPOSALS_CAPABILITY = "list_proposals";
// These identify the shared Task capability contract across in-process and loopback adapters.
export const TASKEN_CORE_TASK_QUERY_CAPABILITY = "task.query";
export const TASKEN_CORE_TASK_COMMAND_CAPABILITY = "task.command";

export const TASKEN_CORE_CREATE_AI_ITEM_CAPABILITY = "create_ai_item";
// AIがTask配下へDocument（HTML文書）を直接作る（#789）。Task・Noteの新規作成と同じ
// create-only の直接書き込みで、使えるかは create_ai_item と同じ条件（Desktopは本人の
// 設定、NAS replicaは配備の書き込み範囲）で決まる。
export const TASKEN_CORE_CREATE_AI_DOCUMENT_CAPABILITY = "create_ai_document";
// AIが工程表の束（period / milestone / task + schedule + dependency）を1トランザクションで直接投入する（#883）。
// 新規作成と同じくDesktopは本人の設定、NAS replicaはcreate-only配備で公開する。
export const TASKEN_CORE_APPLY_ROADMAP_BUNDLE_CAPABILITY = "apply_roadmap_bundle";
// 既存Taskの直接変更と、直接書き込み全般の取り消し（#703・#882）。
// Desktopに加えて、私用のWorkspaceのNAS replicaも明示したときだけ公開する（#688）。
// Desktopでは本人の設定（aiDirectWriteEnabled）を要求のたびに読む。
export const TASKEN_CORE_AI_TASK_CHANGE_CAPABILITY = "task.ai_change";
// 既存Noteの直接編集（#882）。変更前をChange Eventに残してundo_changeで取り消せるため、
// Desktopに加えて、私用のWorkspaceのNAS replicaも明示したときだけ公開する。
// Desktopでは本人の設定（aiDirectWriteEnabled）を要求のたびに読む。
export const TASKEN_CORE_AI_NOTE_EDIT_CAPABILITY = "note.ai_edit";
// Desktopだけが公開する、取り消せない直接の書き込み（前の版で届いた作業報告・Note案の採否。#703）。
// 使えるかは本人の設定（aiDirectWriteEnabled）を要求のたびに読む。
export const TASKEN_CORE_AI_DIRECT_WRITE_CAPABILITY = "ai_direct_write";
