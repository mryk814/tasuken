export type RoadmapRecord = Record<string, unknown>;

export interface RoadmapSnapshot {
  readonly workspaceId: string;
  readonly themes: RoadmapRecord[];
  readonly tasks: RoadmapRecord[];
  readonly schedules: RoadmapRecord[];
  readonly dependencies: RoadmapRecord[];
}

export interface RoadmapReadPort {
  getSnapshot(): RoadmapSnapshot;
}
