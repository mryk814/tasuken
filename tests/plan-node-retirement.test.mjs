import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { runPlanNodeConversionOnce } from "../src/main/services/planNodeRetirement.ts";
import {
  planDependencyTaskDependencyId,
  planNodeScheduleId,
  planNodeTaskId,
} from "../src/shared/planNodeMigration.mjs";
import { selectTodayTasks } from "../src/shared/todayTasks.mjs";

test("#883: 工程表の plan_node・日程・依存・紐づく Task を、控えを取って一度だけ Task へ移行する", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-plan-node-retire-"));
  const db = new WorkspaceDatabase(path.join(dir, "workspace.sqlite"));
  try {
    const theme = db.save("theme", {
      id: "11111111-1111-4111-8111-111111111111",
      name: "研究開発A",
      state: "active",
    });
    const phase = db.save("plan_node", {
      id: "22222222-2222-4222-8222-222222222221",
      project_id: theme.id,
      type: "phase",
      title: "フェーズ1：基礎検討",
      description: "仕様と候補選定",
      state: "active",
      sort_order: 0,
    });
    const child = db.save("plan_node", {
      id: "22222222-2222-4222-8222-222222222222",
      project_id: theme.id,
      parent_plan_node_id: phase.id,
      type: "deliverable",
      title: "試作データ取得",
      state: "planned",
      sort_order: 1,
    });
    const milestone = db.save("plan_node", {
      id: "22222222-2222-4222-8222-222222222223",
      project_id: theme.id,
      parent_plan_node_id: phase.id,
      type: "milestone",
      title: "デザインレビュー通過",
      state: "done",
      sort_order: 2,
    });
    const childSchedule = db.save("schedule", {
      id: "33333333-3333-4333-8333-333333333331",
      owner_type: "plan_node",
      owner_id: child.id,
      start_date: "2026-12-01",
      end_date: "2026-12-15",
      date_kind: "range",
      confidence: "fixed",
      granularity: "day",
    });
    const milestoneSchedule = db.save("schedule", {
      id: "33333333-3333-4333-8333-333333333332",
      owner_type: "plan_node",
      owner_id: milestone.id,
      start_date: "2026-12-20",
      end_date: "2026-12-20",
      date_kind: "point",
      confidence: "fixed",
      granularity: "day",
    });
    const dependency = db.save("plan_dependency", {
      id: "44444444-4444-4444-8444-444444444441",
      plan_node_id: milestone.id,
      depends_on_plan_node_id: child.id,
      dependency_type: "fs",
    });
    const linkedTask = db.save("task", {
      id: "55555555-5555-4555-8555-555555555551",
      project_id: theme.id,
      plan_node_id: child.id,
      title: "サンプル測定",
      state: "todo",
      priority: "normal",
    });

    const backupFile = path.join(dir, "retirement-backup.sqlite");
    fs.writeFileSync(backupFile, "backup");

    // 同期が追いついていない・控えが取れない間は、何も書かない。
    const behind = await runPlanNodeConversionOnce({
      repository: db,
      backup: async () => backupFile,
      isCaughtUp: async () => false,
    });
    assert.equal(behind.state, "not_caught_up");
    const noBackup = await runPlanNodeConversionOnce({
      repository: db,
      backup: async () => null,
      isCaughtUp: async () => true,
    });
    assert.equal(noBackup.state, "backup_failed");
    assert.equal(db.get("task", planNodeTaskId(phase.id)), null);

    let backups = 0;
    const result = await runPlanNodeConversionOnce({
      repository: db,
      backup: async () => {
        backups += 1;
        return backupFile;
      },
      isCaughtUp: async () => true,
    });
    assert.equal(result.state, "done");
    assert.equal(backups, 1);
    assert.deepEqual(
      [result.tasks, result.schedules, result.dependencies, result.reparented, result.failed],
      [3, 2, 1, 1, 0],
    );

    const taskOfPhase = db.get("task", planNodeTaskId(phase.id));
    assert.equal(taskOfPhase?.task_kind, "period");
    assert.equal(taskOfPhase?.state, "doing");
    assert.equal(taskOfPhase?.project_id, theme.id);
    const taskOfChild = db.get("task", planNodeTaskId(child.id));
    assert.equal(taskOfChild?.task_kind, "period");
    assert.equal(taskOfChild?.parent_task_id, taskOfPhase.id);
    const taskOfMilestone = db.get("task", planNodeTaskId(milestone.id));
    assert.equal(taskOfMilestone?.task_kind, "milestone");
    assert.equal(taskOfMilestone?.state, "done");

    const scheduleOfChild = db.get("schedule", planNodeScheduleId(childSchedule.id));
    assert.equal(scheduleOfChild?.owner_type, "task");
    assert.equal(scheduleOfChild?.owner_id, taskOfChild.id);
    assert.equal(scheduleOfChild?.end_date, "2026-12-15");
    const scheduleOfMilestone = db.get("schedule", planNodeScheduleId(milestoneSchedule.id));
    assert.equal(scheduleOfMilestone?.owner_id, taskOfMilestone.id);

    const migratedDependency = db.get(
      "task_dependency",
      planDependencyTaskDependencyId(dependency.id),
    );
    assert.equal(migratedDependency?.task_id, taskOfMilestone.id);
    assert.equal(migratedDependency?.depends_on_task_id, taskOfChild.id);
    assert.equal(db.get("task", linkedTask.id)?.parent_task_id, taskOfChild.id);

    // 元の plan_node は消さない。二度目は何も写さない。
    assert.ok(db.get("plan_node", phase.id));
    const second = await runPlanNodeConversionOnce({
      repository: db,
      backup: async () => backupFile,
      isCaughtUp: async () => true,
    });
    assert.equal(second.state, "nothing");

    // 親 Task を消すと、子の親参照は外れ、日程と依存は一緒に消える。
    db.remove("task", taskOfChild.id);
    assert.equal(db.get("task", linkedTask.id)?.parent_task_id, null);
    assert.equal(db.get("schedule", scheduleOfChild.id), null);
    assert.equal(db.get("task_dependency", migratedDependency.id), null);
    // 消したものは、次の起動で作り直さない。
    const afterDelete = await runPlanNodeConversionOnce({
      repository: db,
      backup: async () => backupFile,
      isCaughtUp: async () => true,
    });
    assert.equal(afterDelete.state, "nothing");
    // 復元すると、日程と依存も戻る。
    db.restore("task", taskOfChild.id);
    assert.ok(db.get("schedule", scheduleOfChild.id));
    assert.ok(db.get("task_dependency", migratedDependency.id));

    // 今日やることには、期間とマイルストーンを混ぜない。
    const rows = selectTodayTasks(
      [
        { ...taskOfChild, today_date: "2026-12-05" },
        { ...taskOfMilestone, state: "todo", today_date: "2026-12-05" },
        { ...db.get("task", linkedTask.id), today_date: "2026-12-05" },
      ],
      [scheduleOfChild, scheduleOfMilestone],
      "2026-12-05",
      { includeExecutionWindow: true, includeOngoing: true, includeOverdue: true },
    );
    assert.deepEqual(
      rows.map((row) => row.task.id),
      [linkedTask.id],
    );
  } finally {
    db.db?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
