import * as z from "zod/v4";

import { entityIdSchema, entityVersionSchema } from "../../kernel/public.ts";
import { noteProposalImageSchema } from "./contentProposal.ts";
import { taskReadModelSchema } from "./model.ts";

const callFields = {
  caller: z.string().trim().min(1).max(200),
  source_session: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("One stable value for this whole conversation."),
  source_app: z.string().trim().min(1).max(120).default("mcp-client"),
};

/**
 * 本人の言葉を根拠に、AIがProposalの採否を取り次ぐ（#703 段3）。本人の言葉（said）は必ず要る。
 * 作業報告（task_work）とNote（作成・編集の一件）を扱い、ほかの種類はDesktopの画面で決める。
 */
export const aiProposalDecisionRequestSchema = z
  .object({
    proposal_id: entityIdSchema,
    expected_version: entityVersionSchema,
    decision: z.enum(["accept", "reject"]),
    complete_task: z
      .boolean()
      .optional()
      .describe("Refused: adopting a work report never completes a Task; use change_task."),
    said: z
      .string()
      .trim()
      .min(1)
      .max(2_000)
      .describe("The user's own words that decided this, quoted as said."),
    ...callFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.complete_task && value.decision !== "accept")
      context.addIssue({
        code: "custom",
        path: ["complete_task"],
        message: "complete_taskは採用のときだけ指定できます。",
      });
  });

export const aiProposalDecisionResponseSchema = z
  .object({
    schema: z.literal("tasken-ai-proposal-decision/v1"),
    status: z.enum(["applied", "duplicate"]),
    proposal_id: z.string(),
    proposal_status: z.string(),
    change_id: z.string(),
    task: taskReadModelSchema.nullable(),
    note: z
      .object({ id: z.string(), version: z.number().int(), title: z.string() })
      .strict()
      .nullable(),
  })
  .strict();

/**
 * Noteの直接編集（#882）。本文は全部の置き換え。Proposalを通さず直接Noteを更新し、
 * 変更前をChange Eventに残してundo_change・Activityから取り消せるようにする。
 */
export const aiNoteEditFields = {
  note_id: entityIdSchema,
  base_version: entityVersionSchema,
  title: z.string().trim().min(1).max(200).optional(),
  base_signature: z
    .string()
    .min(1)
    .max(200)
    .describe(
      "body_signature from get_note read without truncation (proves you read the full body).",
    ),
  body: z
    .string()
    .max(200_000)
    .describe("Full replacement Markdown; keep existing attachment URLs."),
  images: z
    .array(noteProposalImageSchema)
    .min(1)
    .max(8)
    .optional()
    .describe("PNG/JPEG images for ![alt](tasken-upload://reference-id) in body; up to 8."),
  said: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("The user's own words that asked for this, if quoted."),
  why: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("Your reason for this edit (or pass reason)."),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("Alias for why: your reason for this edit."),
  idempotency_key: z.string().trim().min(1).max(200),
  ...callFields,
};

export const aiNoteEditRequestSchema = z
  .object(aiNoteEditFields)
  .strict()
  .superRefine((value, context) => {
    if (!value.said && !value.why && !value.reason)
      context.addIssue({
        code: "custom",
        path: ["reason"],
        message: "reason・why・saidのいずれかが必要です。",
      });
  });

export const aiNoteEditResponseSchema = z
  .object({
    schema: z.literal("tasken-ai-note-edit/v1"),
    status: z.enum(["applied", "duplicate"]),
    change_id: z.string(),
    proposal_id: z.string().nullable(),
    note: z.object({ id: z.string(), version: z.number().int(), title: z.string() }).strict(),
  })
  .strict();

export type AiProposalDecisionRequest = z.input<typeof aiProposalDecisionRequestSchema>;
export type AiProposalDecisionResponse = z.output<typeof aiProposalDecisionResponseSchema>;
export type AiNoteEditRequest = z.input<typeof aiNoteEditRequestSchema>;
export type AiNoteEditResponse = z.output<typeof aiNoteEditResponseSchema>;
