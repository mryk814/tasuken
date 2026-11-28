import * as z from "zod/v4";

import { taskWorkEntry } from "./taskWorkProposal.ts";

/**
 * 本人の採否を待っているAIの案（#596。#755 束10bで「要対応の列」を外した後の形）。
 *
 * **新しいInbox Entityではない。** 保存済みのProposalから導出する読み取りの投影で、正本は常に
 * Proposalにある。AIへ委任した作業の質問・判断・成果確認（Task・Work Receiptから導いていた物）は
 * 束10bで外した。委任の流れが無くなり、AIの作業は記録（agent_work_record）として日誌に入る。
 * 前の版で届いた作業報告の案（task_work）も、ほかの案と同じく採るか見送るかを決める1件として並べる。
 */

/** 判断の種類。今は案の採否だけ。 */
export const attentionKindSchema = z.enum(["proposal_pending"]);

export type AttentionKind = z.output<typeof attentionKindSchema>;

/** sourceの種別。itemは必ず元のsourceへlocatorを持つ。 */
export const attentionSourceTypeSchema = z.enum(["ai_proposal"]);

export type AttentionSourceType = z.output<typeof attentionSourceTypeSchema>;

export interface AttentionItem {
  /** source参照から導出する安定ID。同じ内容の再送では変わらない。 */
  attentionId: string;
  kind: AttentionKind;
  /** Taskに紐づかないProposal（Note / Artifact等）では null。 */
  taskId: string | null;
  taskTitle: string | null;
  themeId: string | null;
  themeName: string | null;
  /** 提案元の表示名。 */
  agentLabel: string | null;
  /** 見出し。 */
  headline: string;
  /** 短い要旨。 */
  summary: string;
  /** 人間に求めること（操作の説明）。 */
  questionOrAction: string;
  /** 受信時刻。 */
  createdAt: string | null;
  updatedAt: string | null;
  sourceType: AttentionSourceType;
  sourceId: string;
  sourceVersion: number | null;
  /** 同じ判断としてまとめた追加のsource。二重表示を避けるために残す。 */
  relatedSourceIds: string[];
  /** AI生成の文章か。事実と提案を色だけで判定させない。 */
  generated: boolean;
}

type WorkRecord = { id: string; [key: string]: unknown };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 外部AI clientの接続hookが送ったAgent Sessionの観測と、利用者が登録した保存先から
 * ログ同期で読み込んだ自分のSession履歴（#629）。
 * 判断待ちではなく観測なので、要対応の件数に数えない（Agent Deskの提案一覧と同じ扱い）。
 */
export function isPassiveAgentSessionProposal(proposal: Record<string, unknown>): boolean {
  const sourceApp = text(proposal.source_app);
  return (
    proposal.status === "pending" &&
    proposal.payload_type === "agent_sessions" &&
    (sourceApp.startsWith("tasken-session-hook:") || sourceApp.startsWith("tasken-log-sync:"))
  );
}

/**
 * 読み物の投稿と、その投稿への返答（2026-09-21計画の第2・3段階）。
 *
 * 届いた投稿と返答は**そのまま読める**。読むための事前承認を挟まないので、
 * 要対応の判断としては数えない。Task・Themeの参照を持つだけで正本を変更しない。
 * 添えたNote草稿の採用は、その草稿自身のProposalとして別に判断する。
 */
export function isReadingMaterialProposal(proposal: Record<string, unknown>): boolean {
  return (
    proposal.status === "pending" &&
    (proposal.payload_type === "feed_posts" || proposal.payload_type === "feed_replies") &&
    proposal.source === "mcp"
  );
}

function timeOf(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

/** 異なる層のrow（SQLite row / Rendererの型付きTask / Entity）を受け取るための正規化。 */
function asRecords(value: readonly unknown[] | undefined): WorkRecord[] {
  const records: WorkRecord[] = [];
  for (const item of value || []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (!("id" in item)) continue;
    records.push(item as WorkRecord);
  }
  return records;
}

/**
 * 採否を待っている案を一つのqueueへ集める。
 *
 * - 解決済み（accepted / rejected）のsourceは自然に消える。
 * - 前の版の作業報告の案は、対象のTaskを `taskId` に持つ。
 */
export function buildAttentionQueue(input: {
  tasks?: readonly unknown[];
  proposals?: readonly unknown[];
  themes?: readonly unknown[];
}): AttentionItem[] {
  const tasks = asRecords(input.tasks).filter((task) => !task.deleted_at);
  const proposals = asRecords(input.proposals).filter((proposal) => !proposal.deleted_at);
  const themes = asRecords(input.themes).filter((theme) => !theme.deleted_at);
  const themeName = new Map(themes.map((theme) => [String(theme.id), text(theme.name)]));
  const taskById = new Map(tasks.map((task) => [String(task.id), task]));

  const items: AttentionItem[] = [];
  for (const proposal of proposals) {
    if (isPassiveAgentSessionProposal(proposal)) continue;
    // 読み物の投稿は判断待ちではない。Feedは読む面として別に表示する。
    if (isReadingMaterialProposal(proposal)) continue;
    if (text(proposal.status) !== "pending") continue;
    const request = (proposal.request || {}) as Record<string, unknown>;
    const workEntry = taskWorkEntry(proposal);
    const taskId = workEntry
      ? String(workEntry.task_id)
      : typeof request.task_id === "string" && request.task_id
        ? request.task_id
        : null;
    const task = taskId ? taskById.get(taskId) : undefined;
    const themeId =
      typeof request.theme_id === "string" && request.theme_id
        ? request.theme_id
        : task && text(task.project_id)
          ? text(task.project_id)
          : null;
    const summary =
      (workEntry ? text(workEntry.summary) || text(workEntry.blocker) : "") ||
      text(proposal.summary) ||
      text(proposal.title) ||
      proposalLabel(proposal);
    items.push({
      attentionId: `proposal:${proposal.id}`,
      kind: "proposal_pending",
      taskId,
      taskTitle: task ? text(task.title) || null : null,
      themeId,
      themeName: themeId ? themeName.get(themeId) || null : null,
      agentLabel:
        (workEntry ? text(workEntry.executor_label) : "") ||
        text(proposal.source_app) ||
        text(proposal.source) ||
        null,
      headline: proposalLabel(proposal),
      summary,
      questionOrAction: "内容を確認して、採るか見送るかを決めてください。",
      createdAt: timeOf(proposal.received_at) ?? timeOf(proposal.created_at),
      updatedAt: timeOf(proposal.received_at) ?? timeOf(proposal.created_at),
      sourceType: "ai_proposal",
      sourceId: String(proposal.id),
      sourceVersion: typeof proposal.version === "number" ? proposal.version : null,
      relatedSourceIds: [],
      generated: true,
    });
  }

  return items.sort(
    (a, b) =>
      (a.createdAt || "").localeCompare(b.createdAt || "") ||
      a.attentionId.localeCompare(b.attentionId),
  );
}

/** 未処理の判断の数。 */
export function countAttention(items: readonly AttentionItem[]): number {
  return items.length;
}

function proposalLabel(proposal: WorkRecord): string {
  const type = text(proposal.payload_type);
  const labels: Record<string, string> = {
    notes: "Noteの変更案",
    items: "項目の変更案",
    links: "リンクの変更案",
    knowledge_nodes: "Knowledgeの変更案",
    sketches: "Sketchの変更案",
    artifacts: "Artifactの変更案",
    status_update: "状況更新の提案",
    repository_contexts: "Repository Contextの提案",
    agent_sessions: "Agent Sessionの記録",
    feed_posts: "読み物の投稿",
    feed_replies: "読み物への返答",
    task_work: "作業報告",
  };
  return labels[type] || "AIからの提案";
}
