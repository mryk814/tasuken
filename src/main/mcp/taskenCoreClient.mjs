import {
  aiNoteEditResponseSchema,
  aiProposalDecisionResponseSchema,
  aiChangeUndoResponseSchema,
  aiItemCreationResponseSchema,
  aiDocumentCreationResponseSchema,
  applyRoadmapBundleResponseSchema,
  getRoadmapResponseSchema,
  aiTaskChangeResponseSchema,
  recordAgentWorkResponseSchema,
} from "../../shared/contracts/task/public.ts";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveTaskenUserDataPath } from "../../shared/taskenPaths.mjs";
import {
  findThemesForRepositoryResponseSchema,
  getActivityEntriesResponseSchema,
  getArtifactMetadataResponseSchema,
  getCaptureImageResponseSchema,
  getTaskImageResponseSchema,
  getConversationResponseSchema,
  getNoteResponseSchema,
  getRepositoryContextResponseSchema,
  getAgentSessionContextClientResponseSchema,
  getThemeContextResponseSchema,
  getRecentNotesResponseSchema,
  searchKnowledgeResponseSchema,
  getKnowledgeContextResponseSchema,
  getPlanHealthResponseSchema,
  getKnowledgeHealthResponseSchema,
  getActivityResponseSchema,
  getContextSubgraphResponseSchema,
  getFeedContextResponseSchema,
  getSourceStatusResponseSchema,
  proposalStatusResponseSchema,
  listProposalsResponseSchema,
  exportAiContextResponseSchema,
  proposeRepositoryTaskResponseSchema,
  proposeContentResponseSchema,
  taskQueryResponseSchema,
} from "../../shared/contracts/task/public.ts";
import {
  TASKEN_CORE_AI_DIRECT_WRITE_CAPABILITY,
  TASKEN_CORE_AI_NOTE_EDIT_CAPABILITY,
  TASKEN_CORE_AI_TASK_CHANGE_CAPABILITY,
  TASKEN_CORE_API_VERSION,
  TASKEN_CORE_CREATE_AI_ITEM_CAPABILITY,
  TASKEN_CORE_CREATE_AI_DOCUMENT_CAPABILITY,
  TASKEN_CORE_APPLY_ROADMAP_BUNDLE_CAPABILITY,
  TASKEN_CORE_FIND_TASKS_FOR_REPOSITORY_CAPABILITY,
  TASKEN_CORE_FIND_THEMES_FOR_REPOSITORY_CAPABILITY,
  TASKEN_CORE_GET_REPOSITORY_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_AGENT_SESSION_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_TASK_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_ACTIVITY_ENTRIES_CAPABILITY,
  TASKEN_CORE_GET_THEME_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_ROADMAP_CAPABILITY,
  TASKEN_CORE_GET_ARTIFACT_METADATA_CAPABILITY,
  TASKEN_CORE_GET_CAPTURE_IMAGE_CAPABILITY,
  TASKEN_CORE_GET_TASK_IMAGE_CAPABILITY,
  TASKEN_CORE_GET_CONVERSATION_CAPABILITY,
  TASKEN_CORE_GET_NOTE_CAPABILITY,
  TASKEN_CORE_GET_RECENT_NOTES_CAPABILITY,
  TASKEN_CORE_SEARCH_KNOWLEDGE_CAPABILITY,
  TASKEN_CORE_GET_KNOWLEDGE_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_PLAN_HEALTH_CAPABILITY,
  TASKEN_CORE_GET_KNOWLEDGE_HEALTH_CAPABILITY,
  TASKEN_CORE_GET_ACTIVITY_CAPABILITY,
  TASKEN_CORE_GET_CONTEXT_SUBGRAPH_CAPABILITY,
  TASKEN_CORE_GET_FEED_CONTEXT_CAPABILITY,
  TASKEN_CORE_PROPOSAL_STATUS_CAPABILITY,
  TASKEN_CORE_LIST_PROPOSALS_CAPABILITY,
  TASKEN_CORE_EXPORT_AI_CONTEXT_CAPABILITY,
  TASKEN_CORE_SOURCE_STATUS_CAPABILITY,
  TASKEN_CORE_RECORD_AGENT_WORK_CAPABILITY,
  TASKEN_CORE_PROPOSE_AGENT_SESSION_CAPABILITY,
  TASKEN_CORE_PROPOSE_REPOSITORY_TASK_CAPABILITY,
  TASKEN_CORE_PROPOSE_CONTENT_CAPABILITY,
  TASKEN_CORE_LIST_OPEN_ITEMS_CAPABILITY,
  TASKEN_CORE_RESOLVE_REPOSITORY_CONTEXT_CAPABILITY,
  TASKEN_CORE_SEARCH_ITEMS_CAPABILITY,
  TASKEN_CORE_DISCOVERY_FILE,
  TASKEN_CORE_DISCOVERY_SCHEMA_VERSION,
  TASKEN_CORE_TASK_QUERY_CAPABILITY,
  taskenCorePublicError,
} from "../../shared/contracts/core/public.mjs";

export const TASKEN_CORE_CLIENT_TIMEOUT_MS = 5_000;
export const TASKEN_CORE_IMAGE_QUERY_TIMEOUT_MS = 30_000;
export const TASKEN_CORE_IMAGE_PROPOSAL_TIMEOUT_MS = 30_000;

export const TASKEN_MCP_REQUIRED_CORE_CAPABILITIES = Object.freeze([
  TASKEN_CORE_SEARCH_ITEMS_CAPABILITY,
  TASKEN_CORE_LIST_OPEN_ITEMS_CAPABILITY,
  TASKEN_CORE_GET_TASK_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_NOTE_CAPABILITY,
  TASKEN_CORE_GET_CONVERSATION_CAPABILITY,
  TASKEN_CORE_GET_ARTIFACT_METADATA_CAPABILITY,
  TASKEN_CORE_GET_ACTIVITY_ENTRIES_CAPABILITY,
  TASKEN_CORE_RESOLVE_REPOSITORY_CONTEXT_CAPABILITY,
  TASKEN_CORE_FIND_THEMES_FOR_REPOSITORY_CAPABILITY,
  TASKEN_CORE_FIND_TASKS_FOR_REPOSITORY_CAPABILITY,
  TASKEN_CORE_GET_REPOSITORY_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_AGENT_SESSION_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_THEME_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_ROADMAP_CAPABILITY,
  TASKEN_CORE_GET_RECENT_NOTES_CAPABILITY,
  TASKEN_CORE_SEARCH_KNOWLEDGE_CAPABILITY,
  TASKEN_CORE_GET_KNOWLEDGE_CONTEXT_CAPABILITY,
  TASKEN_CORE_GET_PLAN_HEALTH_CAPABILITY,
  TASKEN_CORE_GET_KNOWLEDGE_HEALTH_CAPABILITY,
  TASKEN_CORE_GET_ACTIVITY_CAPABILITY,
  TASKEN_CORE_GET_CONTEXT_SUBGRAPH_CAPABILITY,
  TASKEN_CORE_GET_FEED_CONTEXT_CAPABILITY,
  TASKEN_CORE_PROPOSAL_STATUS_CAPABILITY,
  TASKEN_CORE_LIST_PROPOSALS_CAPABILITY,
  TASKEN_CORE_EXPORT_AI_CONTEXT_CAPABILITY,
  TASKEN_CORE_RECORD_AGENT_WORK_CAPABILITY,
  TASKEN_CORE_PROPOSE_AGENT_SESSION_CAPABILITY,
  TASKEN_CORE_PROPOSE_REPOSITORY_TASK_CAPABILITY,
  TASKEN_CORE_PROPOSE_CONTENT_CAPABILITY,
  TASKEN_CORE_CREATE_AI_ITEM_CAPABILITY,
  TASKEN_CORE_CREATE_AI_DOCUMENT_CAPABILITY,
  TASKEN_CORE_AI_TASK_CHANGE_CAPABILITY,
  TASKEN_CORE_AI_NOTE_EDIT_CAPABILITY,
  TASKEN_CORE_AI_DIRECT_WRITE_CAPABILITY,
]);

export class TaskenCoreClientError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "TaskenCoreClientError";
    this.code = code;
    this.status = options.status;
    this.details = options.details;
    const guidance = taskenCorePublicError(code, message, options);
    this.retryable = guidance.retryable;
    this.next_action = guidance.next_action;
  }

  toPublicError() {
    return taskenCorePublicError(this.code, this.message, {
      status: this.status,
      details: this.details,
      retryable: this.retryable,
      next_action: this.next_action,
    });
  }
}

/**
 * 配布版のTasken.exe。bridgeは`<導入先>/resources/mcp/server.mjs`に置かれるので、その二つ上を見る。
 * 開発中やNASのcontainerには無いので、そのときはnull。
 */
export function installedTaskenExecutable(moduleUrl = import.meta.url) {
  try {
    const candidate = path.resolve(
      path.dirname(fileURLToPath(moduleUrl)),
      "..",
      "..",
      "Tasken.exe",
    );
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Coreに繋がらない。Desktopが動いていないことが多いので、配布版ならTasken.exeの場所を添え、
 * AI（Claude Codeなど）が自分で起動できるようにする（#703 の c0）。
 */
function coreUnavailable(cause, executable = null) {
  return new TaskenCoreClientError(
    "CORE_UNAVAILABLE",
    "Tasken Coreへ接続できません。Taskenを起動してください。",
    executable
      ? {
          cause,
          details: { tasken_executable: executable },
          next_action: `Taskenを起動してから再試行してください。PowerShellなら Start-Process -FilePath '${executable}' で起動できます（起動まで数秒かかります）。`,
        }
      : { cause },
  );
}

export function taskenCoreDiscoveryPath(options = {}) {
  const userDataPath = options.userDataPath || resolveTaskenUserDataPath(options);
  return path.join(userDataPath, TASKEN_CORE_DISCOVERY_FILE);
}

function parseDiscovery(value) {
  if (!value || typeof value !== "object")
    throw new TaskenCoreClientError("INVALID_DISCOVERY", "Tasken Core discoveryが不正です。");
  if (value.schema_version !== TASKEN_CORE_DISCOVERY_SCHEMA_VERSION) {
    throw new TaskenCoreClientError(
      "INVALID_DISCOVERY",
      "Tasken Core discovery versionが不正です。",
    );
  }
  if (value.api_version !== TASKEN_CORE_API_VERSION) {
    throw new TaskenCoreClientError("VERSION_MISMATCH", "Tasken Core API versionが一致しません。");
  }
  if (
    !Array.isArray(value.capabilities) ||
    value.capabilities.some((capability) => typeof capability !== "string")
  ) {
    throw new TaskenCoreClientError("INVALID_DISCOVERY", "Tasken Core capabilitiesが不正です。");
  }
  let origin;
  try {
    origin = typeof value.origin === "string" ? new URL(value.origin) : null;
  } catch {
    origin = null;
  }
  const port = Number(origin?.port);
  if (
    !origin ||
    origin.protocol !== "http:" ||
    origin.hostname !== "127.0.0.1" ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new TaskenCoreClientError("INVALID_DISCOVERY", "Tasken Core originが不正です。");
  }
  const token =
    typeof value.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(value.token)
      ? Buffer.from(value.token, "base64url")
      : null;
  if (!token || token.length !== 32 || token.toString("base64url") !== value.token) {
    throw new TaskenCoreClientError("INVALID_DISCOVERY", "Tasken Core credentialが不正です。");
  }
  return value;
}

async function readDiscovery(discoveryPath, taskenExecutable = null) {
  let handle;
  try {
    const linkStat = await fs.lstat(discoveryPath);
    if (linkStat.isSymbolicLink()) {
      throw new TaskenCoreClientError(
        "INVALID_DISCOVERY",
        "Tasken Core discoveryにsymlinkは使用できません。",
      );
    }
    handle = await fs.open(discoveryPath, "r");
    const stat = await handle.stat();
    if (linkStat.dev !== stat.dev || linkStat.ino !== stat.ino) {
      throw new TaskenCoreClientError(
        "INVALID_DISCOVERY",
        "Tasken Core discoveryが読み取り中に変更されました。",
      );
    }
    if (typeof process.getuid === "function") {
      if (stat.uid !== process.getuid()) {
        throw new TaskenCoreClientError(
          "DISCOVERY_OWNER_MISMATCH",
          "Tasken Core discoveryの所有者が一致しません。",
        );
      }
      if ((stat.mode & 0o077) !== 0) {
        throw new TaskenCoreClientError(
          "DISCOVERY_PERMISSION_INVALID",
          "Tasken Core discoveryの権限が安全ではありません。",
        );
      }
    }
    if (stat.size > 8 * 1024) {
      throw new TaskenCoreClientError("INVALID_DISCOVERY", "Tasken Core discoveryが大きすぎます。");
    }
    return parseDiscovery(JSON.parse(await handle.readFile("utf8")));
  } catch (error) {
    if (error instanceof TaskenCoreClientError) throw error;
    throw coreUnavailable(error, taskenExecutable);
  } finally {
    await handle?.close();
  }
}

export class TaskenCoreClient {
  constructor(options = {}) {
    this.discoveryPath = options.discoveryPath || taskenCoreDiscoveryPath(options);
    this.timeoutMs = options.timeoutMs || TASKEN_CORE_CLIENT_TIMEOUT_MS;
    this.fetch = options.fetch || globalThis.fetch;
    // stdioのbridge（Claude Codeなど同じPCのAI）だけが渡す。HTTPのbridgeは外へ返すので渡さない。
    this.taskenExecutable = options.taskenExecutable || null;
  }

  async resolveRepositoryContext(request = {}) {
    return this.query(
      "resolve-repository-context",
      TASKEN_CORE_RESOLVE_REPOSITORY_CONTEXT_CAPABILITY,
      request,
    );
  }

  async findTasksForRepository(request = {}) {
    return this.query(
      "find-tasks-for-repository",
      TASKEN_CORE_FIND_TASKS_FOR_REPOSITORY_CAPABILITY,
      request,
    );
  }

  async findThemesForRepository(request = {}) {
    return this.query(
      "find-themes-for-repository",
      TASKEN_CORE_FIND_THEMES_FOR_REPOSITORY_CAPABILITY,
      request,
      findThemesForRepositoryResponseSchema,
    );
  }

  async getRepositoryContext(request = {}) {
    return this.query(
      "get-repository-context",
      TASKEN_CORE_GET_REPOSITORY_CONTEXT_CAPABILITY,
      request,
      getRepositoryContextResponseSchema,
    );
  }

  async getTaskContext(request = {}) {
    return this.query("get-task-context", TASKEN_CORE_GET_TASK_CONTEXT_CAPABILITY, request);
  }

  async searchItems(request = {}) {
    return this.query("search-items", TASKEN_CORE_SEARCH_ITEMS_CAPABILITY, request);
  }

  async listOpenItems(request = {}) {
    return this.query("list-open-items", TASKEN_CORE_LIST_OPEN_ITEMS_CAPABILITY, request);
  }

  async getNote(request = {}) {
    return this.query("get-note", TASKEN_CORE_GET_NOTE_CAPABILITY, request, getNoteResponseSchema);
  }

  async getConversation(request = {}) {
    return this.query(
      "get-conversation",
      TASKEN_CORE_GET_CONVERSATION_CAPABILITY,
      request,
      getConversationResponseSchema,
    );
  }

  async getArtifactMetadata(request = {}) {
    return this.query(
      "get-artifact-metadata",
      TASKEN_CORE_GET_ARTIFACT_METADATA_CAPABILITY,
      request,
      getArtifactMetadataResponseSchema,
    );
  }

  async getCaptureImage(request = {}) {
    return this.request(
      "/v1/queries/get-capture-image",
      TASKEN_CORE_GET_CAPTURE_IMAGE_CAPABILITY,
      request,
      getCaptureImageResponseSchema,
      "get-capture-image",
      {},
      TASKEN_CORE_IMAGE_QUERY_TIMEOUT_MS,
    );
  }

  async getTaskImage(request = {}) {
    return this.request(
      "/v1/queries/get-task-image",
      TASKEN_CORE_GET_TASK_IMAGE_CAPABILITY,
      request,
      getTaskImageResponseSchema,
      "get-task-image",
      {},
      TASKEN_CORE_IMAGE_QUERY_TIMEOUT_MS,
    );
  }

  async getActivityEntries(request = {}) {
    return this.query(
      "get-activity-entries",
      TASKEN_CORE_GET_ACTIVITY_ENTRIES_CAPABILITY,
      request,
      getActivityEntriesResponseSchema,
    );
  }

  async getThemeContext(request = {}) {
    return this.query(
      "get-theme-context",
      TASKEN_CORE_GET_THEME_CONTEXT_CAPABILITY,
      request,
      getThemeContextResponseSchema,
    );
  }

  async getRecentNotes(request = {}) {
    return this.query(
      "get-recent-notes",
      TASKEN_CORE_GET_RECENT_NOTES_CAPABILITY,
      request,
      getRecentNotesResponseSchema,
    );
  }

  async searchKnowledge(request = {}) {
    return this.query(
      "search-knowledge",
      TASKEN_CORE_SEARCH_KNOWLEDGE_CAPABILITY,
      request,
      searchKnowledgeResponseSchema,
    );
  }

  async getKnowledgeContext(request = {}) {
    return this.query(
      "get-knowledge-context",
      TASKEN_CORE_GET_KNOWLEDGE_CONTEXT_CAPABILITY,
      request,
      getKnowledgeContextResponseSchema,
    );
  }

  async getPlanHealth(request = {}) {
    return this.query(
      "get-plan-health",
      TASKEN_CORE_GET_PLAN_HEALTH_CAPABILITY,
      request,
      getPlanHealthResponseSchema,
    );
  }

  async getKnowledgeHealth(request = {}) {
    return this.query(
      "get-knowledge-health",
      TASKEN_CORE_GET_KNOWLEDGE_HEALTH_CAPABILITY,
      request,
      getKnowledgeHealthResponseSchema,
    );
  }

  async getActivity(request = {}) {
    return this.query(
      "get-activity",
      TASKEN_CORE_GET_ACTIVITY_CAPABILITY,
      request,
      getActivityResponseSchema,
    );
  }

  async getContextSubgraph(request = {}) {
    return this.query(
      "get-context-subgraph",
      TASKEN_CORE_GET_CONTEXT_SUBGRAPH_CAPABILITY,
      request,
      getContextSubgraphResponseSchema,
    );
  }

  async getFeedContext(request = {}) {
    return this.query(
      "get-feed-context",
      TASKEN_CORE_GET_FEED_CONTEXT_CAPABILITY,
      request,
      getFeedContextResponseSchema,
    );
  }

  /** NAS replicaのCoreだけが応える。応答は`{ source }`。 */
  async getSourceStatus() {
    return this.query(
      "get-source-status",
      TASKEN_CORE_SOURCE_STATUS_CAPABILITY,
      {},
      getSourceStatusResponseSchema,
    );
  }

  async getProposalStatus(request = {}) {
    return this.query(
      "get-proposal-status",
      TASKEN_CORE_PROPOSAL_STATUS_CAPABILITY,
      request,
      proposalStatusResponseSchema,
    );
  }

  async listProposals(request = {}) {
    return this.query(
      "list-proposals",
      TASKEN_CORE_LIST_PROPOSALS_CAPABILITY,
      request,
      listProposalsResponseSchema,
    );
  }

  async exportAiContext(request = {}) {
    return this.query(
      "export-ai-context",
      TASKEN_CORE_EXPORT_AI_CONTEXT_CAPABILITY,
      request,
      exportAiContextResponseSchema,
    );
  }

  async recordAgentWork(request = {}) {
    return this.request(
      "/v1/commands/record-agent-work",
      TASKEN_CORE_RECORD_AGENT_WORK_CAPABILITY,
      request,
      recordAgentWorkResponseSchema,
      "record-agent-work",
    );
  }

  async getAgentSessionContext(request = {}) {
    return this.query(
      "get-agent-session-context",
      TASKEN_CORE_GET_AGENT_SESSION_CONTEXT_CAPABILITY,
      request,
      // 版のずれた Core の応答も読めるよう、呼ぶ側は寛容に読む（#751）。
      getAgentSessionContextClientResponseSchema,
    );
  }

  async changeTask(request = {}) {
    return this.request(
      "/v1/commands/change-task",
      TASKEN_CORE_AI_TASK_CHANGE_CAPABILITY,
      request,
      aiTaskChangeResponseSchema,
      "change-task",
    );
  }

  async decideProposal(request = {}) {
    return this.request(
      "/v1/commands/decide-proposal",
      TASKEN_CORE_AI_DIRECT_WRITE_CAPABILITY,
      request,
      aiProposalDecisionResponseSchema,
      "decide-proposal",
    );
  }

  async editNote(request = {}) {
    const hasImages = Array.isArray(request.images) && request.images.length > 0;
    const extraHeaders = hasImages ? { "x-tasken-note-images": "1" } : {};
    return this.request(
      "/v1/commands/edit-note",
      TASKEN_CORE_AI_NOTE_EDIT_CAPABILITY,
      request,
      aiNoteEditResponseSchema,
      "edit-note",
      extraHeaders,
      hasImages ? Math.max(this.timeoutMs, TASKEN_CORE_IMAGE_PROPOSAL_TIMEOUT_MS) : this.timeoutMs,
    );
  }

  async undoChange(request = {}) {
    return this.request(
      "/v1/commands/undo-change",
      TASKEN_CORE_AI_TASK_CHANGE_CAPABILITY,
      request,
      aiChangeUndoResponseSchema,
      "undo-change",
    );
  }

  async createAiItem(request = {}) {
    const hasImages = Array.isArray(request.images) && request.images.length > 0;
    const extraHeaders = hasImages ? { "x-tasken-note-images": "1" } : {};
    return this.request(
      "/v1/commands/create-ai-item",
      TASKEN_CORE_CREATE_AI_ITEM_CAPABILITY,
      request,
      aiItemCreationResponseSchema,
      "create-ai-item",
      extraHeaders,
      hasImages ? Math.max(this.timeoutMs, TASKEN_CORE_IMAGE_PROPOSAL_TIMEOUT_MS) : this.timeoutMs,
    );
  }

  async createAiDocument(request = {}) {
    // 同梱アセットがある時は、画像入りの提案と同じ大きめのbody上限と長いタイムアウトが要る。
    const hasAssets = Array.isArray(request.assets) && request.assets.length > 0;
    const extraHeaders = hasAssets ? { "x-tasken-document-assets": "1" } : {};
    return this.request(
      "/v1/commands/create-ai-document",
      TASKEN_CORE_CREATE_AI_DOCUMENT_CAPABILITY,
      request,
      aiDocumentCreationResponseSchema,
      "create-ai-document",
      extraHeaders,
      hasAssets ? Math.max(this.timeoutMs, TASKEN_CORE_IMAGE_PROPOSAL_TIMEOUT_MS) : this.timeoutMs,
    );
  }

  async getRoadmap(request = {}) {
    return this.query(
      "get-roadmap",
      TASKEN_CORE_GET_ROADMAP_CAPABILITY,
      request,
      getRoadmapResponseSchema,
    );
  }

  async applyRoadmapBundle(request = {}) {
    return this.request(
      "/v1/commands/apply-roadmap-bundle",
      TASKEN_CORE_APPLY_ROADMAP_BUNDLE_CAPABILITY,
      request,
      applyRoadmapBundleResponseSchema,
      "apply-roadmap-bundle",
    );
  }

  async proposeRepositoryTask(request = {}) {
    return this.request(
      "/v1/commands/propose-repository-task",
      TASKEN_CORE_PROPOSE_REPOSITORY_TASK_CAPABILITY,
      request,
      proposeRepositoryTaskResponseSchema,
      "propose-repository-task",
    );
  }

  async proposeContent(request = {}) {
    // 画像はNote単体だけでなく、読み物投稿の記事にも載る。どちらも同じ
    // 大きめのbody上限と長いタイムアウトを必要とする。
    const hasImages =
      (Array.isArray(request.images) && request.images.length > 0) ||
      (Array.isArray(request.article?.images) && request.article.images.length > 0);
    const extraHeaders = hasImages ? { "x-tasken-proposal-images": "1" } : {};
    return this.request(
      "/v1/commands/propose-content",
      TASKEN_CORE_PROPOSE_CONTENT_CAPABILITY,
      request,
      proposeContentResponseSchema,
      "propose-content",
      extraHeaders,
      hasImages ? Math.max(this.timeoutMs, TASKEN_CORE_IMAGE_PROPOSAL_TIMEOUT_MS) : this.timeoutMs,
    );
  }

  async executeTaskQuery(request = {}) {
    return this.request(
      "/v1/task/query",
      TASKEN_CORE_TASK_QUERY_CAPABILITY,
      request,
      taskQueryResponseSchema,
      "task-query",
    );
  }

  async inspect() {
    const discovery = await readDiscovery(this.discoveryPath, this.taskenExecutable);
    const [health, version, capabilityPayload] = await Promise.all([
      this.get(discovery, "/health"),
      this.get(discovery, "/version"),
      this.get(discovery, "/capabilities"),
    ]);
    if (health?.status !== "ok" || health?.api_version !== TASKEN_CORE_API_VERSION) {
      throw new TaskenCoreClientError(
        "INVALID_RESPONSE",
        "Tasken Core health responseが不正です。",
      );
    }
    if (version?.api_version !== TASKEN_CORE_API_VERSION) {
      throw new TaskenCoreClientError(
        "VERSION_MISMATCH",
        "Tasken Core API versionが一致しません。",
      );
    }
    if (
      !Array.isArray(capabilityPayload?.capabilities) ||
      capabilityPayload.capabilities.some((capability) => typeof capability !== "string")
    ) {
      throw new TaskenCoreClientError(
        "INVALID_RESPONSE",
        "Tasken Core capabilities responseが不正です。",
      );
    }
    const advertised = [...new Set(discovery.capabilities)].sort();
    const live = [...new Set(capabilityPayload.capabilities)].sort();
    if (JSON.stringify(advertised) !== JSON.stringify(live)) {
      throw new TaskenCoreClientError(
        "INVALID_RESPONSE",
        "Tasken Core discoveryとlive capabilitiesが一致しません。",
      );
    }
    return {
      status: "ok",
      api_version: TASKEN_CORE_API_VERSION,
      capabilities: live,
      // Desktopだけが返す、本人が直接の書き込みを許しているか（設定の今の値）。
      ...(typeof capabilityPayload.direct_write_enabled === "boolean"
        ? { direct_write_enabled: capabilityPayload.direct_write_enabled }
        : {}),
    };
  }

  async status() {
    const result = await this.inspect();
    return {
      apiVersion: result.api_version,
      capabilities: result.capabilities,
      ...(result.direct_write_enabled === undefined
        ? {}
        : { directWriteEnabled: result.direct_write_enabled }),
    };
  }

  /**
   * 管理用の口（/v1/admin/...）を呼ぶ。discoveryの全権tokenが要り、capabilityには載らない。
   * NASのMobile Gatewayのペアリングなど、運用者が同じ端末の中から使う。
   */
  async admin(route, body = {}) {
    const discovery = await readDiscovery(this.discoveryPath, this.taskenExecutable);
    const response = await this.fetch(`${discovery.origin}/v1/admin/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${discovery.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new TaskenCoreClientError(
        payload?.error?.code || "CORE_REQUEST_FAILED",
        payload?.error?.message || `管理用の口が失敗しました（${response.status}）。`,
        { status: response.status },
      );
    }
    return payload;
  }

  /**
   * 入口ごとの計測（#733）の行をCoreへ送る。全権tokenが要り、capabilityには載らない。
   * 失敗はrejectのまま返すので、呼び手（toolの呼び出し）が握りつぶす。
   */
  async recordStats(rows) {
    return this.statsRequest("POST", "/v1/stats/record", { rows }, 2_000);
  }

  /** 直近days日の計測（入口ごとの回数・時間・失敗）を読む。 */
  async getStats(days = 7) {
    return this.statsRequest("GET", `/v1/stats?days=${encodeURIComponent(String(days))}`);
  }

  async statsRequest(method, route, body, timeoutMs = this.timeoutMs) {
    const discovery = await readDiscovery(this.discoveryPath, this.taskenExecutable);
    let response;
    try {
      response = await this.fetch(`${discovery.origin}${route}`, {
        method,
        headers: {
          authorization: `Bearer ${discovery.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw coreUnavailable(error, this.taskenExecutable);
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new TaskenCoreClientError(
        payload?.error?.code || "CORE_REQUEST_FAILED",
        payload?.error?.message || `計測の口が失敗しました（${response.status}）。`,
        { status: response.status },
      );
    }
    return payload;
  }

  async query(path, capability, request, responseSchema) {
    return this.request(`/v1/queries/${path}`, capability, request, responseSchema, path);
  }

  async request(
    route,
    capability,
    request,
    responseSchema,
    operation = route,
    extraHeaders = {},
    timeoutMs = this.timeoutMs,
  ) {
    const discovery = await readDiscovery(this.discoveryPath, this.taskenExecutable);
    if (!discovery.capabilities.includes(capability)) {
      throw new TaskenCoreClientError(
        "CAPABILITY_UNAVAILABLE",
        `Tasken Core operation capabilityが利用できません（${capability}）。`,
      );
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetch(`${discovery.origin}${route}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${discovery.token}`,
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!response.ok) {
        let payload;
        try {
          payload = await response.json();
        } catch {
          // A non-JSON error is a transport failure, not a public domain error.
        }
        const publicError = payload?.error;
        if (
          publicError &&
          typeof publicError.code === "string" &&
          typeof publicError.message === "string"
        ) {
          throw new TaskenCoreClientError(publicError.code, publicError.message, {
            status: response.status,
            details: publicError.details,
            retryable: publicError.retryable,
            next_action: publicError.next_action,
          });
        }
        if (response.status === 401)
          throw new TaskenCoreClientError("UNAUTHORIZED", "Tasken Coreの認証に失敗しました。", {
            status: 401,
          });
        if (response.status === 409)
          throw new TaskenCoreClientError(
            "VERSION_MISMATCH",
            "Tasken Core API versionが一致しません。",
            { status: 409 },
          );
        throw new TaskenCoreClientError(
          "CORE_REQUEST_FAILED",
          `Tasken Core queryが失敗しました（${response.status}）。`,
          { status: response.status },
        );
      }
      const version = response.headers.get("x-tasken-core-version");
      if (version !== TASKEN_CORE_API_VERSION) {
        throw new TaskenCoreClientError(
          "VERSION_MISMATCH",
          "Tasken Core API versionが一致しません。",
        );
      }
      const payload = await response.json();
      if (!responseSchema) return payload;
      const parsed = responseSchema.safeParse(payload);
      if (!parsed.success) {
        // どの項目がschemaと食い違ったかを残す（#791）。これが無いと、Core と Bridge の
        // 版のずれで読み取りが落ちても「適合しません」しか分からず、原因の項目を特定できない。
        // 値そのものは応答データ（本人の記録）なので含めず、host の RequestValidationError と
        // 同じく path と code だけにする。
        throw new TaskenCoreClientError(
          "INVALID_RESPONSE",
          "Tasken Core responseがschemaに適合しません。",
          {
            details: {
              operation,
              issues: parsed.error.issues.slice(0, 10).map((issue) => {
                const path = (Array.isArray(issue.path) ? issue.path : []).filter(
                  (entry) => typeof entry === "string" || typeof entry === "number",
                );
                // 未知のキーは path でなく keys に項目名が入る。項目名は値ではないので path に寄せる。
                if (issue.code === "unrecognized_keys" && Array.isArray(issue.keys)) {
                  path.push(...issue.keys.filter((key) => typeof key === "string"));
                }
                return {
                  path,
                  code: typeof issue.code === "string" ? issue.code : "invalid_value",
                };
              }),
            },
          },
        );
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof TaskenCoreClientError) throw error;
      throw coreUnavailable(error, this.taskenExecutable);
    } finally {
      clearTimeout(timeout);
    }
  }

  async get(discovery, route) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetch(`${discovery.origin}${route}`, {
        method: "GET",
        headers: { authorization: `Bearer ${discovery.token}` },
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 401)
          throw new TaskenCoreClientError("UNAUTHORIZED", "Tasken Coreの認証に失敗しました。", {
            status: 401,
          });
        throw new TaskenCoreClientError(
          "CORE_REQUEST_FAILED",
          `Tasken Core inspectionが失敗しました（${response.status}）。`,
          { status: response.status },
        );
      }
      if (response.headers.get("x-tasken-core-version") !== TASKEN_CORE_API_VERSION) {
        throw new TaskenCoreClientError(
          "VERSION_MISMATCH",
          "Tasken Core API versionが一致しません。",
        );
      }
      return await response.json();
    } catch (error) {
      if (error instanceof TaskenCoreClientError) throw error;
      throw coreUnavailable(error, this.taskenExecutable);
    } finally {
      clearTimeout(timeout);
    }
  }
}
