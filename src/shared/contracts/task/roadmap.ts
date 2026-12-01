import * as z from "zod/v4";

import { entityIdSchema, localDateSchema } from "../../kernel/public.ts";
import { aiCreationOriginSchema } from "./aiCreationOrigin.ts";
import {
  taskKindSchema,
  taskPrioritySchema,
  taskScheduleConfidenceSchema,
  taskScheduleRangeSemanticsSchema,
  taskStateSchema,
} from "./model.ts";

const tempIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe("Temporary client ID within this bundle; resolved to a deterministic UUID on Core.");

export const getRoadmapRequestSchema = z
  .object({
    theme_id: entityIdSchema
      .optional()
      .describe("Filter to a specific Theme ID; omitted returns all active Themes."),
    include_completed: z
      .boolean()
      .optional()
      .default(true)
      .describe("Include completed and cancelled items (default true)."),
    include_unscheduled_tasks: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include ordinary task_kind=task items even when they have no schedule, dependency, or roadmap parent.",
      ),
  })
  .strict();

export const roadmapScheduleSchema = z
  .object({
    id: z.string(),
    start_date: z.string().nullable(),
    end_date: z.string().nullable(),
    date_kind: z.string(),
    range_semantics: z.string().nullable(),
    confidence: z.string(),
    granularity: z.string(),
  })
  .strict();

export const roadmapItemSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    project_id: z.string().nullable(),
    task_kind: taskKindSchema,
    parent_task_id: z.string().nullable(),
    sort_order: z.number().int().nullable(),
    state: taskStateSchema,
    priority: taskPrioritySchema,
    schedule: roadmapScheduleSchema.nullable(),
    ai_creation: aiCreationOriginSchema.nullable(),
    ai_seen_at: z.string().nullable(),
  })
  .strict();

export const roadmapDependencySchema = z
  .object({
    id: z.string(),
    task_id: z.string(),
    depends_on_task_id: z.string(),
    dependency_type: z.literal("finish_to_start"),
  })
  .strict();

export interface RoadmapTreeNode {
  id: string;
  title: string;
  task_kind: z.output<typeof taskKindSchema>;
  state: z.output<typeof taskStateSchema>;
  start_date: string | null;
  end_date: string | null;
  effective_start_date: string | null;
  effective_end_date: string | null;
  ai_batch_id: string | null;
  ai_unseen: boolean;
  children: RoadmapTreeNode[];
}

export const roadmapTreeNodeSchema: z.ZodType<RoadmapTreeNode> = z.lazy(() =>
  z
    .object({
      id: z.string(),
      title: z.string(),
      task_kind: taskKindSchema,
      state: taskStateSchema,
      start_date: z.string().nullable(),
      end_date: z.string().nullable(),
      effective_start_date: z.string().nullable(),
      effective_end_date: z.string().nullable(),
      ai_batch_id: z.string().nullable(),
      ai_unseen: z.boolean(),
      children: z.array(roadmapTreeNodeSchema),
    })
    .strict(),
);

export const getRoadmapResponseSchema = z
  .object({
    schema: z.literal("tasken-roadmap/v1"),
    workspace_id: z.string(),
    themes: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          color: z.string().nullable(),
          status: z.string(),
        })
        .strict(),
    ),
    items: z.array(roadmapItemSchema),
    dependencies: z.array(roadmapDependencySchema),
    tree: z.array(
      z
        .object({
          theme_id: z.string().nullable(),
          theme_name: z.string(),
          nodes: z.array(roadmapTreeNodeSchema),
        })
        .strict(),
    ),
    summary: z
      .object({
        theme_count: z.number().int().nonnegative(),
        period_count: z.number().int().nonnegative(),
        milestone_count: z.number().int().nonnegative(),
        task_count: z.number().int().nonnegative(),
        dependency_count: z.number().int().nonnegative(),
        unseen_ai_count: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export const roadmapBundleItemInputSchema = z
  .object({
    temp_id: tempIdSchema,
    title: z.string().trim().min(1).max(200),
    description: z.string().max(20_000).default(""),
    task_kind: taskKindSchema
      .default("period")
      .describe("period (phase/range, default), milestone, or task."),
    theme_id: entityIdSchema
      .optional()
      .describe("Override Theme ID for this item; defaults to bundle theme_id or parent's Theme."),
    parent_temp_id: tempIdSchema
      .nullable()
      .optional()
      .describe("Parent item temp_id within this bundle."),
    parent_task_id: entityIdSchema
      .nullable()
      .optional()
      .describe("Existing Task/Period ID to attach under."),
    sort_order: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    priority: taskPrioritySchema.optional().default("normal"),
    start_date: localDateSchema.nullable().optional().describe("YYYY-MM-DD start date."),
    end_date: localDateSchema
      .nullable()
      .optional()
      .describe("YYYY-MM-DD end date (or target date for milestone)."),
    range_semantics: taskScheduleRangeSemanticsSchema
      .nullable()
      .optional()
      .describe("ongoing or once_within_window when start_date < end_date."),
    confidence: taskScheduleConfidenceSchema.optional().default("tentative"),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.parent_temp_id && item.parent_task_id) {
      ctx.addIssue({
        code: "custom",
        path: ["parent_temp_id"],
        message: "parent_temp_idとparent_task_idは同時に指定できません。",
      });
    }
    if (item.start_date && item.end_date && item.end_date < item.start_date) {
      ctx.addIssue({
        code: "custom",
        path: ["end_date"],
        message: "end_dateはstart_date以降にしてください。",
      });
    }
    if (item.range_semantics) {
      if (!(item.start_date && item.end_date && item.end_date > item.start_date)) {
        ctx.addIssue({
          code: "custom",
          path: ["range_semantics"],
          message: "range_semanticsはstart_date < end_dateの範囲にだけ指定できます。",
        });
      }
    }
  });

export const roadmapBundleDependencyInputSchema = z
  .object({
    task_temp_id: tempIdSchema.optional().describe("Successor item temp_id in this bundle."),
    task_id: entityIdSchema.optional().describe("Existing successor Task ID."),
    depends_on_temp_id: tempIdSchema
      .optional()
      .describe("Predecessor item temp_id in this bundle."),
    depends_on_task_id: entityIdSchema.optional().describe("Existing predecessor Task ID."),
    dependency_type: z.literal("finish_to_start").optional().default("finish_to_start"),
  })
  .strict()
  .superRefine((dep, ctx) => {
    const hasSuccessor = Boolean(dep.task_temp_id) !== Boolean(dep.task_id);
    if (!hasSuccessor) {
      ctx.addIssue({
        code: "custom",
        path: ["task_temp_id"],
        message: "後続はtask_temp_idかtask_idのどちらか一方を指定してください。",
      });
    }
    const hasPredecessor = Boolean(dep.depends_on_temp_id) !== Boolean(dep.depends_on_task_id);
    if (!hasPredecessor) {
      ctx.addIssue({
        code: "custom",
        path: ["depends_on_temp_id"],
        message: "先行はdepends_on_temp_idかdepends_on_task_idのどちらか一方を指定してください。",
      });
    }
  });

export const applyRoadmapBundleFields = {
  idempotency_key: z.string().trim().min(1).max(200),
  caller: z.string().trim().min(1).max(200),
  source_app: z.string().trim().min(1).max(120).default("mcp-client"),
  source_session: z.string().trim().min(1).max(200).optional(),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .describe("Why this roadmap bundle is proposed/added."),
  theme_id: entityIdSchema
    .optional()
    .describe("Default Theme ID for all items in this bundle; omitted = 個人業務."),
  items: z
    .array(roadmapBundleItemInputSchema)
    .min(1)
    .max(200)
    .describe("Roadmap items (period, milestone, task) to create atomically."),
  dependencies: z
    .array(roadmapBundleDependencyInputSchema)
    .max(400)
    .optional()
    .default([])
    .describe("Finish-to-start dependencies between new or existing items."),
  dry_run: z
    .boolean()
    .optional()
    .default(false)
    .describe("Validate all references, dates, and cycles without saving."),
};

export const applyRoadmapBundleRequestSchema = z.object(applyRoadmapBundleFields).strict();

export const applyRoadmapBundleResponseSchema = z
  .object({
    schema: z.literal("tasken-roadmap-bundle/v1"),
    status: z.enum(["created", "duplicate", "dry_run"]),
    change_id: z.string(),
    batch_command_id: z.string(),
    workspace_id: z.string(),
    canonical_node: z.literal("this_node"),
    resolved_ids: z.record(z.string(), z.string()),
    created_items: z.array(roadmapItemSchema),
    created_dependencies: z.array(roadmapDependencySchema),
    summary: z
      .object({
        item_count: z.number().int().nonnegative(),
        schedule_count: z.number().int().nonnegative(),
        dependency_count: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export type GetRoadmapRequest = z.input<typeof getRoadmapRequestSchema>;
export type GetRoadmapResponse = z.output<typeof getRoadmapResponseSchema>;
export type RoadmapItem = z.output<typeof roadmapItemSchema>;
export type RoadmapDependency = z.output<typeof roadmapDependencySchema>;
export type ApplyRoadmapBundleRequest = z.input<typeof applyRoadmapBundleRequestSchema>;
export type ApplyRoadmapBundleResponse = z.output<typeof applyRoadmapBundleResponseSchema>;
