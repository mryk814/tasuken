import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import { TaskenCoreClient } from "../src/main/mcp/taskenCoreClient.mjs";
import { createTaskenMcpServer } from "../src/main/mcp/server.mjs";

const bundles = fs.mkdtempSync(path.join(process.cwd(), ".tasken-roadmap-bundle-test-"));
after(() => fs.rmSync(bundles, { recursive: true, force: true }));

await build({
  stdin: {
    contents: `
      export { TaskenDesktopComposition } from "./src/main/composition/taskenDesktopComposition.ts";
      export { WorkspaceService } from "./src/main/services/workspaceService.ts";
      export { startTaskenHeadlessCore } from "./src/main/headless/taskenHeadlessCore.ts";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  alias: { electron: path.resolve("src/main/headless/electronUnavailable.ts") },
  outfile: path.join(bundles, "core.mjs"),
  logLevel: "silent",
});

const { TaskenDesktopComposition, WorkspaceService, startTaskenHeadlessCore } = await import(
  pathToFileURL(path.join(bundles, "core.mjs")).href
);

function createTempDir() {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "tasken-roadmap-"));
}

async function setupDesktop(dir) {
  const db = new WorkspaceDatabase(path.join(dir, "research-desk.sqlite"));
  db.loadWorkspace();
  db.setPreference("aiDirectWriteEnabled", true);
  const theme = db.save("theme", { name: "量子計測プロジェクト", color: "blue", status: "active" });
  const workspace = new WorkspaceService(db, dir, undefined, undefined, () => {
    throw new Error("no images");
  });
  const composition = new TaskenDesktopComposition({ userDataPath: dir, persistence: db });
  const aiTaskChanges = composition.enableAiWrites({ workspace });
  await composition.coreRuntime.start();
  const coreClient = new TaskenCoreClient({ userDataPath: dir });
  const capabilities = (await coreClient.inspect()).capabilities;
  const mcpServer = createTaskenMcpServer({
    coreClient,
    capabilities,
    readOnly: false,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "roadmap-test", version: "1.0.0" });
  await mcpServer.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  return {
    db,
    theme,
    workspace,
    composition,
    aiTaskChanges,
    coreClient,
    mcpServer,
    mcpClient,
    async close() {
      await mcpClient.close().catch(() => {});
      await mcpServer.close().catch(() => {});
      await composition.coreRuntime.stop().catch(() => {});
      db.db.close();
    },
  };
}

test("apply_roadmap_bundle: dry_run・一括投入・冪等再送・get_roadmap・一括確認・バッチ取消", async () => {
  const dir = createTempDir();
  const env = await setupDesktop(dir);
  try {
    const bundleInput = {
      idempotency_key: "roadmap-batch-1",
      caller: "gemini",
      source_app: "test-mcp",
      source_session: "session-1",
      reason: "上半期の工程表案を一括作成する",
      theme_id: env.theme.id,
      items: [
        {
          temp_id: "phase-1",
          title: "Phase 1: 試作設計",
          task_kind: "period",
          start_date: "2026-04-01",
          end_date: "2026-06-30",
          range_semantics: "ongoing",
        },
        {
          temp_id: "task-1",
          title: "光学系シミュレーション",
          task_kind: "task",
          parent_temp_id: "phase-1",
          start_date: "2026-04-05",
          end_date: "2026-05-10",
        },
        {
          temp_id: "ms-1",
          title: "設計レビュー完了",
          task_kind: "milestone",
          parent_temp_id: "phase-1",
          end_date: "2026-06-30",
        },
        {
          temp_id: "phase-2",
          title: "Phase 2: 実機評価",
          task_kind: "period",
          start_date: "2026-07-01",
          end_date: "2026-09-30",
        },
      ],
      dependencies: [
        { task_temp_id: "ms-1", depends_on_temp_id: "task-1" },
        { task_temp_id: "phase-2", depends_on_temp_id: "ms-1" },
      ],
    };

    // 1. dry_run は検証してプレビューを返すが保存しない
    const dryRes = await env.mcpClient.callTool({
      name: "tasken.apply_roadmap_bundle",
      arguments: { ...bundleInput, dry_run: true },
    });
    assert.equal(dryRes.isError, undefined);
    const dryData = dryRes.structuredContent;
    assert.equal(dryData.status, "dry_run");
    assert.equal(dryData.summary.item_count, 4);
    assert.equal(dryData.summary.dependency_count, 2);
    assert.equal(env.db.list("task", false).length, 0);

    // 2. 実投入: 1トランザクションで task + schedule + task_dependency が作られ ai_seen_at=null
    const applyRes = await env.mcpClient.callTool({
      name: "tasken.apply_roadmap_bundle",
      arguments: bundleInput,
    });
    assert.equal(applyRes.isError, undefined);
    const created = applyRes.structuredContent;
    assert.equal(created.status, "created");
    assert.equal(created.summary.item_count, 4);
    assert.equal(created.summary.schedule_count, 4);
    assert.equal(created.summary.dependency_count, 2);
    assert.equal(created.resolved_ids["phase-1"], dryData.resolved_ids["phase-1"]);
    assert.ok(
      created.created_items.every(
        (item) => item.ai_creation?.command_id === created.batch_command_id,
      ),
    );
    assert.ok(created.created_items.every((item) => item.ai_seen_at === null));

    // 3. 同じ idempotency_key の再送は duplicate を返し重複しない
    const replayRes = await env.mcpClient.callTool({
      name: "tasken.apply_roadmap_bundle",
      arguments: bundleInput,
    });
    assert.equal(replayRes.isError, undefined);
    assert.equal(replayRes.structuredContent.status, "duplicate");
    assert.equal(env.db.list("task", false).length, 4);

    // 異なる内容で同じ idempotency_key は 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await env.mcpClient.callTool({
      name: "tasken.apply_roadmap_bundle",
      arguments: { ...bundleInput, reason: "別の内容" },
    });
    assert.equal(conflictRes.isError, true);
    assert.equal(conflictRes.structuredContent.error.code, "IDEMPOTENCY_CONFLICT");

    // 4. get_roadmap で階層・サマリー期間・依存・未確認件数が返る
    const roadmapRes = await env.mcpClient.callTool({
      name: "tasken.get_roadmap",
      arguments: { theme_id: env.theme.id },
    });
    assert.equal(roadmapRes.isError, undefined);
    const roadmap = roadmapRes.structuredContent;
    assert.equal(roadmap.summary.period_count, 2);
    assert.equal(roadmap.summary.milestone_count, 1);
    assert.equal(roadmap.summary.task_count, 1);
    assert.equal(roadmap.summary.dependency_count, 2);
    assert.equal(roadmap.summary.unseen_ai_count, 4);
    assert.equal(roadmap.tree.length, 1);
    const phase1Node = roadmap.tree[0].nodes.find((n) => n.id === created.resolved_ids["phase-1"]);
    assert.ok(phase1Node);
    assert.equal(phase1Node.children.length, 2);
    assert.equal(phase1Node.effective_start_date, "2026-04-01");
    assert.equal(phase1Node.effective_end_date, "2026-06-30");

    // 5. バッチ一括確認（「見た」）
    const seenResult = env.workspace.markAiBatchSeen(created.batch_command_id);
    assert.equal(seenResult.updatedCount, 4);
    const afterSeen = await env.coreClient.getRoadmap({ theme_id: env.theme.id });
    assert.equal(afterSeen.summary.unseen_ai_count, 0);

    // 6. 「見た」を押した後でも undo_change(change_id: batch_command_id) で一括取消できる
    const undoRes = await env.mcpClient.callTool({
      name: "tasken.undo_change",
      arguments: {
        change_id: created.batch_command_id,
        idempotency_key: "undo-batch-1",
        caller: "gemini",
        source_app: "test-mcp",
        source_session: "session-1",
        reason: "工程案をやり直すため取り消す",
      },
    });
    assert.equal(undoRes.isError, undefined);
    assert.equal(undoRes.structuredContent.undone.length, 1);
    assert.equal(undoRes.structuredContent.stopped, null);
    assert.equal(env.db.list("task", false).length, 0);
    assert.equal(env.db.list("task_dependency", false).length, 0);

    // 二重取り消しは ALREADY_UNDONE で止まる
    const secondUndo = env.aiTaskChanges.undoByUser(created.batch_command_id);
    assert.equal(secondUndo.stopped?.code, "ALREADY_UNDONE");
  } finally {
    await env.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("apply_roadmap_bundle: 異常入力（循環・不正日付・不在Theme）は原子的に拒否、編集済みバッチ取消はCONFLICTで保護", async () => {
  const dir = createTempDir();
  const env = await setupDesktop(dir);
  try {
    // 親子循環
    const parentCycle = await env.mcpClient.callTool({
      name: "tasken.apply_roadmap_bundle",
      arguments: {
        idempotency_key: "bad-parent-cycle",
        caller: "gemini",
        source_app: "test-mcp",
        reason: "循環テスト",
        theme_id: env.theme.id,
        items: [
          { temp_id: "a", title: "A", task_kind: "period", parent_temp_id: "b" },
          { temp_id: "b", title: "B", task_kind: "period", parent_temp_id: "a" },
        ],
      },
    });
    assert.equal(parentCycle.isError, true);
    assert.equal(parentCycle.structuredContent.error.code, "CYCLE_DETECTED");
    assert.equal(env.db.list("task", false).length, 0);

    // 依存循環
    const depCycle = await env.mcpClient.callTool({
      name: "tasken.apply_roadmap_bundle",
      arguments: {
        idempotency_key: "bad-dep-cycle",
        caller: "gemini",
        source_app: "test-mcp",
        reason: "依存循環テスト",
        theme_id: env.theme.id,
        items: [
          { temp_id: "a", title: "A", task_kind: "period" },
          { temp_id: "b", title: "B", task_kind: "period" },
        ],
        dependencies: [
          { task_temp_id: "a", depends_on_temp_id: "b" },
          { task_temp_id: "b", depends_on_temp_id: "a" },
        ],
      },
    });
    assert.equal(depCycle.isError, true);
    assert.equal(depCycle.structuredContent.error.code, "CYCLE_DETECTED");
    assert.equal(env.db.list("task", false).length, 0);

    // 実在しない日付（2026-02-30）
    const invalidDate = await env.mcpClient.callTool({
      name: "tasken.apply_roadmap_bundle",
      arguments: {
        idempotency_key: "bad-date",
        caller: "gemini",
        source_app: "test-mcp",
        reason: "不正日付テスト",
        theme_id: env.theme.id,
        items: [{ temp_id: "a", title: "A", task_kind: "milestone", end_date: "2026-02-30" }],
      },
    });
    assert.equal(invalidDate.isError, true);
    assert.equal(env.db.list("task", false).length, 0);

    // バッチ投入後に本人がタイトルを編集したら、バッチ取消は CONFLICT で安全に止まる
    const ok = await env.coreClient.applyRoadmapBundle({
      idempotency_key: "editable-batch",
      caller: "gemini",
      source_app: "test-mcp",
      reason: "編集保護テスト",
      theme_id: env.theme.id,
      items: [
        {
          temp_id: "p1",
          title: "元のフェーズ",
          task_kind: "period",
          start_date: "2026-05-01",
          end_date: "2026-05-31",
        },
      ],
    });
    const taskId = ok.resolved_ids.p1;
    const current = env.db.get("task", taskId);
    env.db.save("task", { ...current, title: "本人が書き換えたフェーズ" });
    const blocked = env.aiTaskChanges.undoByUser(ok.batch_command_id);
    assert.equal(blocked.stopped?.code, "CONFLICT");
    assert.equal(env.db.get("task", taskId)?.title, "本人が書き換えたフェーズ");

    // 回帰テスト: create_task で task_kind / parent_task_id / sort_order が通る
    const createdChild = await env.coreClient.createAiItem({
      kind: "task",
      title: "配下タスク",
      body: "",
      task_kind: "task",
      parent_task_id: taskId,
      sort_order: 5,
      idempotency_key: "child-task-1",
      caller: "gemini",
      source_app: "test-mcp",
      reason: "回帰テスト",
    });
    assert.equal(createdChild.status, "created");
    const savedChild = env.db.get("task", createdChild.entity.id);
    assert.equal(savedChild.parent_task_id, taskId);
    assert.equal(savedChild.sort_order, 5);
  } finally {
    await env.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("headless create-only でも get_roadmap と apply_roadmap_bundle が利用できる", async () => {
  const dir = createTempDir();
  const core = await startTaskenHeadlessCore({ userDataPath: dir, writeMode: "create-only" });
  try {
    const client = new TaskenCoreClient({ userDataPath: dir });
    const res = await client.applyRoadmapBundle({
      idempotency_key: "headless-roadmap-1",
      caller: "muse",
      source_app: "http:muse",
      reason: "NAS経由の一括投入",
      items: [
        {
          temp_id: "m1",
          title: "NASマイルストーン",
          task_kind: "milestone",
          end_date: "2026-08-15",
        },
      ],
    });
    assert.equal(res.status, "created");
    const roadmap = await client.getRoadmap({});
    assert.equal(roadmap.summary.milestone_count, 1);
  } finally {
    await core.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
