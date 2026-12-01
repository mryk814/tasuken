import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { _electron as electron } from "playwright";

import { TaskenCoreClient } from "../src/main/mcp/taskenCoreClient.mjs";

const executableArgument = process.argv[2] || "";
const packaged = Boolean(executableArgument);
const executablePath = packaged ? path.resolve(executableArgument) : "";
if (packaged && !fs.existsSync(executablePath)) {
  throw new Error("Tasken packaged executable was not found.");
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-live-proposal-"));
fs.chmodSync(root, 0o700);
const environment = {
  ...process.env,
  TASKEN_USER_DATA_DIR: root,
  // 提案フローの到達性を検証する smoke のため opt-in の proposals_write を明示する（#882）。
  TASKEN_MCP_TOOLSETS: "all,proposals_write",
};
const serverPath = packaged
  ? path.join(path.dirname(executablePath), "resources", "mcp", "server.mjs")
  : path.resolve("scripts", "mcp-server.mjs");
if (!fs.existsSync(serverPath)) throw new Error("Tasken MCP server was not found.");

const title = "MCP live Proposalを確認する";
const rejectedTitle = "拒否するlive Proposal";
const recordedWorkSummary = "Taskを結び付けたAIの作業の記録";
const proposalArguments = {
  idempotency_key: "electron-live-proposal-v1",
  caller: "Electron live Proposal smoke",
  source_app: "electron-live-smoke",
  title,
  body: "起動中Agent Deskへreloadなしで反映し、採用後にNotesへ収束する",
};

let electronApp;
let mcpClient;
let smokeCompleted = false;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCore() {
  const client = new TaskenCoreClient({ env: environment, timeoutMs: 2_000 });
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await client.inspect();
    } catch (error) {
      lastError = error;
      await delay(200);
    }
  }
  throw new Error(
    `Tasken Core did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function connectMcp() {
  const transport = new StdioClientTransport({
    command: process.env.TASKEN_NODE_EXEC_PATH || process.execPath,
    args: [serverPath],
    env: environment,
    stderr: "pipe",
  });
  const client = new Client({ name: "tasken-electron-live-smoke", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function openNavigation(page, label) {
  await page.getByText(label, { exact: true }).first().click();
}

async function openProposalConfirmation(page) {
  // 提案の確認はFeedのホームに投稿として並ぶ（対応待ちタブは2026-10-06に廃止）。
  await openNavigation(page, "近況");
  await page.locator("#feed-tab-home").click();
  await page.locator("#feed-panel-home").waitFor();
}

/**
 * 未決着の件数は、ホームに並ぶ対応の投稿（AIからの質問・成果確認・変更案）の数で読む。
 */
async function waitForPendingCount(page, expected) {
  await page.waitForFunction(
    (count) => document.querySelectorAll(".feed-attention-post").length === count,
    expected,
    { timeout: 15_000 },
  );
}

/** 先頭の対応の投稿を開き、その下に詳細を出す。 */
async function openFirstNeedsRow(page) {
  const open = page.locator(".feed-attention-post .feed-attention-foot button").first();
  await open.waitFor();
  await open.click();
}

/**
 * 採る・見送るは押してから 5 秒端末に持たれ、その後に Core へ届く（#774）。
 * 端末の列が空になる（送り終えた）まで待つ。
 */
async function waitForDecisionsSent(page) {
  await page.waitForFunction(
    () => !window.localStorage.getItem("tasken.heldProposalDecisions.v1"),
    undefined,
    { timeout: 30_000 },
  );
}

async function bodyText(page) {
  return page.locator("body").innerText();
}

async function callMcp(toolName, arguments_) {
  assert.ok(mcpClient, "Tasken MCP client is not connected.");
  const result = await mcpClient.callTool({ name: toolName, arguments: arguments_ });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.ok(
    result.structuredContent && typeof result.structuredContent === "object",
    `${toolName} did not return structured content.`,
  );
  return result.structuredContent;
}

async function getTaskContext(taskId) {
  const context = await callMcp("tasken.get_task_context", {
    task_id: taskId,
    include: ["work_receipts"],
  });
  assert.equal(context.task?.id, taskId);
  assert.ok(Array.isArray(context.related?.work_receipts));
  return context;
}

async function closeElectron() {
  if (!electronApp) return;
  const processHandle = electronApp.process();
  // The app itself waits up to 10 s for the renderer flush in before-quit, then stops Core,
  // the mobile gateway and any running backup with no limit of their own. Waiting exactly
  // 10 s here left no room for those, so a busy PC failed this check after every real
  // check had passed. 30 s still catches a quit that hangs.
  // Quit through Playwright's close(), not evaluate(app.quit()): close() calls app.quit() and
  // then drops the Node inspector connection. With evaluate() the connection stayed open, so
  // Node printed "Waiting for the debugger to disconnect..." and the process lingered until
  // Playwright let go (0.1 s to over 60 s, #769). close() keeps the pages open, so the
  // renderer can still flush drafts during before-quit.
  const closed = await Promise.race([
    electronApp.close().then(() => true),
    delay(30_000).then(() => false),
  ]);
  if (!closed && processHandle.exitCode === null) processHandle.kill();
  electronApp = undefined;
  assert.equal(closed, true, "Tasken did not close within 30 seconds.");
}

try {
  electronApp = await electron.launch({
    ...(packaged ? { executablePath } : {}),
    args: [
      ...(packaged ? [] : ["."]),
      "--disable-gpu",
      "--disable-gpu-compositing",
      `--user-data-dir=${root}`,
    ],
    cwd: process.cwd(),
    env: environment,
  });
  const page = await electronApp.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.getByText("今日", { exact: true }).first().waitFor();

  const core = await waitForCore();
  assert.equal(String(core.api_version), "1");
  mcpClient = await connectMcp();

  await openProposalConfirmation(page);
  // 提案が届く前は対応待ちに何も無い（履歴の面も出さない）。件数の基準は到着後に読む。
  assert.equal(await page.locator(".feed-attention-post").count(), 0);
  assert.equal(await page.locator(".proposal-inbox-panel").count(), 0);
  const routeBeforeProposal = await page.evaluate(() => location.hash);

  const queued = await mcpClient.callTool({
    name: "tasken.propose_note",
    arguments: proposalArguments,
  });
  assert.equal(queued.isError, undefined);
  assert.equal(queued.structuredContent?.status, "queued");
  const proposalId = queued.structuredContent?.proposal_id;
  assert.equal(typeof proposalId, "string");
  await waitForPendingCount(page, 1);
  assert.equal(await page.evaluate(() => location.hash), routeBeforeProposal);

  const duplicate = await mcpClient.callTool({
    name: "tasken.propose_note",
    arguments: proposalArguments,
  });
  assert.equal(duplicate.structuredContent?.status, "duplicate");
  assert.equal(duplicate.structuredContent?.proposal_id, proposalId);
  await waitForPendingCount(page, 1);

  const conflict = await mcpClient.callTool({
    name: "tasken.propose_note",
    arguments: { ...proposalArguments, title: "同じkeyで異なる内容" },
  });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent?.error?.code, "IDEMPOTENCY_CONFLICT");
  assert.match(conflict.structuredContent?.error?.next_action || "", /idempotency_key/);
  await waitForPendingCount(page, 1);

  await openNavigation(page, "設定");
  await page.getByText("AI & Context", { exact: true }).click();
  await page.getByRole("button", { name: "状態を再確認" }).click();
  await page.waitForFunction(
    (id) =>
      document.body.innerText.includes("Core\n接続済み") && document.body.innerText.includes(id),
    proposalId,
    { timeout: 15_000 },
  );
  const diagnosticsText = await page.locator(".mcp-settings-panel").innerText();
  assert.match(diagnosticsText, /Pending Proposal\n1件/);
  assert.doesNotMatch(diagnosticsText, /API key|AI Provider|OpenAI/);

  await openProposalConfirmation(page);
  await openFirstNeedsRow(page);
  assert.match(await page.locator(".proposal-inline-preview").innerText(), new RegExp(title));
  await page.getByRole("button", { name: "採る", exact: true }).click();
  await waitForPendingCount(page, 0);
  await waitForDecisionsSent(page);
  assert.doesNotMatch(await bodyText(page), /Proposalを採れませんでした/);

  await openNavigation(page, "ノート");
  await page.getByText(title, { exact: true }).first().waitFor();
  assert.ok((await page.getByText(title, { exact: true }).count()) >= 1);

  await openNavigation(page, "やること");
  await page.getByRole("button", { name: "タスクを追加", exact: true }).first().click();
  await page.getByPlaceholder("タスク名").fill(title);
  await page.getByRole("button", { name: "追加", exact: true }).click();
  await page.getByText(title, { exact: true }).first().waitFor();

  const taskSearch = await callMcp("tasken.search_items", { query: title, limit: 10 });
  const taskItem = taskSearch.items?.find(
    (item) => item.title === title && item.locator?.tool === "tasken.get_task_context",
  );
  assert.ok(taskItem, "Accepted Task was not discoverable through tasken.search_items.");
  const taskId = taskItem.locator.arguments?.task_id;
  assert.equal(typeof taskId, "string");
  const initialTaskContext = await getTaskContext(taskId);
  const initialTaskVersion = Number(initialTaskContext.task.version);
  assert.ok(
    Number.isInteger(initialTaskVersion) && initialTaskVersion > 0,
    "Accepted Task needs a positive version for the stale-version journey.",
  );

  // AI Readyの切り替え・依頼文のコピー・AIへの新しい委任は #755 束10a で外した。AIはTaskを直接の書き込み
  // （change_task）で動かすので、委任の要求は DELEGATION_RETIRED で断られ、何も保存されない。
  const delegation = await mcpClient.callTool({
    name: "tasken.change_task",
    arguments: {
      task_id: taskId,
      expected_version: initialTaskVersion,
      action: "update",
      changes: { intended_executor: "ai_agent" },
      said: "このTaskはAIに任せる",
      caller: "Electron live smoke",
      source_session: "electron-live-smoke",
      idempotency_key: "electron-live-delegate-v1",
    },
  });
  assert.equal(delegation.isError, true, JSON.stringify(delegation));
  assert.match(JSON.stringify(delegation), /DELEGATION_RETIRED/);
  const readyTaskContext = await getTaskContext(taskId);
  const readyTaskVersion = Number(readyTaskContext.task.version);
  assert.equal(
    readyTaskVersion,
    initialTaskVersion,
    "A refused delegation must not save anything.",
  );
  assert.notEqual(readyTaskContext.assignment.intended_executor, "ai_agent");

  // task_id を付けた report_work は、作業報告の案を作らず、そのTaskを結び付けたAIの作業の記録を
  // 1件書く（#755 束10b）。Feedの採用待ちは増えず、Taskも変わらない。
  const workArguments = {
    task_id: taskId,
    idempotency_key: "electron-live-task-work-record-v1",
    caller: "Electron live Proposal smoke",
    source_session: "electron-live-proposal-task-work",
    source_app: "electron-live-smoke",
    client_kind: "codex",
    status: "done",
    summary: recordedWorkSummary,
    verified: ["実Electronとstdio MCPの縦断確認"],
  };
  const recorded = await callMcp("tasken.report_work", workArguments);
  assert.equal(recorded.status, "recorded");
  assert.deepEqual(recorded.record.task_ids, [taskId]);
  const duplicateRecord = await callMcp("tasken.report_work", workArguments);
  assert.equal(duplicateRecord.status, "duplicate");
  assert.equal(duplicateRecord.id, recorded.id);
  await openProposalConfirmation(page);
  await waitForPendingCount(page, 0);
  const recordedTaskContext = await getTaskContext(taskId);
  assert.deepEqual(
    recordedTaskContext.task,
    readyTaskContext.task,
    "The record must not change the Task.",
  );
  const savedRecords = await page.evaluate(() => window.api.entities.list("agent_work_record"));
  assert.ok(
    savedRecords.some(
      (record) => record.id === recorded.id && record.summary === recordedWorkSummary,
    ),
    "The AI work record must reach the app.",
  );

  const rejected = await mcpClient.callTool({
    name: "tasken.propose_note",
    arguments: {
      ...proposalArguments,
      idempotency_key: "electron-live-proposal-reject-v1",
      title: rejectedTitle,
    },
  });
  assert.equal(rejected.structuredContent?.status, "queued");
  await waitForPendingCount(page, 1);
  await openFirstNeedsRow(page);
  await page
    .locator(".proposal-inline-preview")
    .getByRole("button", { name: "見送る", exact: true })
    .click();
  await waitForPendingCount(page, 0);
  await waitForDecisionsSent(page);

  await openNavigation(page, "ノート");
  assert.equal(await page.getByText(rejectedTitle, { exact: true }).count(), 0);

  await mcpClient.close();
  mcpClient = undefined;
  await closeElectron();
  smokeCompleted = true;

  console.log(
    JSON.stringify({
      mode: packaged ? "packaged" : "development",
      liveWithoutReload: true,
      duplicateSuppressed: true,
      conflictGuidance: true,
      acceptedNoteVisible: true,
      taskCreatedViaUi: true,
      delegationRefused: true,
      taskWorkRecordedWithoutProposal: true,
      taskWorkRecordedOnce: true,
      rejectedNoteAbsent: true,
      embeddedProviderSurfaceAbsent: true,
    }),
  );
} finally {
  await mcpClient?.close().catch(() => {});
  if (electronApp) await closeElectron().catch(() => {});
  const tempRoot = path.resolve(os.tmpdir());
  const resolvedRoot = path.resolve(root);
  if (
    path.dirname(resolvedRoot) === tempRoot &&
    path.basename(resolvedRoot).startsWith("tasken-live-proposal-")
  ) {
    if (smokeCompleted) {
      fs.rmSync(resolvedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } else {
      console.error(`Live Proposal smoke failed; preserving diagnostics at ${resolvedRoot}`);
    }
  }
}
