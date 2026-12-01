import type { RoadmapReadPort, RoadmapRecord, RoadmapSnapshot } from "../../core/public.ts";

export interface RoadmapWorkspacePersistence {
  readonly workspaceId: string;
  list(
    type: "theme" | "task" | "schedule" | "task_dependency",
    includeDeleted?: boolean,
  ): RoadmapRecord[];
}

export class WorkspaceRoadmapReadAdapter implements RoadmapReadPort {
  constructor(private readonly persistence: RoadmapWorkspacePersistence) {}

  getSnapshot(): RoadmapSnapshot {
    return {
      workspaceId: this.persistence.workspaceId,
      themes: this.persistence.list("theme", false),
      tasks: this.persistence.list("task", false),
      schedules: this.persistence.list("schedule", false),
      dependencies: this.persistence.list("task_dependency", false),
    };
  }
}
