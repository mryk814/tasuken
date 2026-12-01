import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
const forbidden =
  /better-sqlite3|ReadOnlyTaskenContext|ELECTRON_RUN_AS_NODE|TASKEN_MCP_INBOX_PATH|queueMcpProposal|mcp-inbox/;

const readTools = [
  "tasken.search_items",
  "tasken.list_open_items",
  "tasken.get_roadmap",
  "tasken.get_task_context",
  "tasken.get_note",
  "tasken.search_notes",
  "tasken.resolve_repository_context",
  "tasken.get_repository_context",
  "tasken.get_theme_context",
  "tasken.get_agent_session_context",
  "tasken.get_activity",
  "tasken.get_feed_context",
  "tasken.get_proposal_status",
  "tasken.list_proposals",
  "tasken.get_capabilities",
];
// 旧名の append_work_receipt・report_task_done・report_task_blocked は外した（#755）。
// report_work は直接記録（DIRECT_WRITE_ANNOTATIONS）へ移した（#882）。
const proposalTools = [
  "tasken.propose_note",
  "tasken.propose_note_edit",
  "tasken.propose_feed_post",
  "tasken.answer_feed_question",
];

/**
 * 画像toolは削除済み（#MCP slimmingで21 toolsへ）。一覧を空に保つのは、
 * 画像系の登録が復活したときに検査で検出するため。
 */
const imageTools = [];
/**
 * Proposalを作らず直接書き込むtool。AI Readyの開始は #755 束10a で外した。
 * 注釈が `PROPOSAL_ANNOTATIONS` ではないので、proposal群とは分けて検査する。
 */
const directWriteTools = [
  "tasken.report_work",
  "tasken.change_task",
  "tasken.undo_change",
  "tasken.decide_proposal",
  "tasken.edit_note",
  // Document の直接作成（#789）。
  "tasken.create_document",
  // 工程表の一括投入（#883）。
  "tasken.apply_roadmap_bundle",
];

function toolBlock(value, toolName) {
  const marker = new RegExp(`server\\.registerTool\\(\\s*"${toolName.replaceAll(".", "\\.")}"`);
  const match = marker.exec(value);
  const start = match?.index ?? -1;
  assert.notEqual(start, -1, `${toolName} registration`);
  const next = value.indexOf("server.registerTool(", start + (match?.[0].length ?? 0));
  return value.slice(start, next === -1 ? value.length : next);
}

/**
 * 正本の登録をread/proposalへ分ける。
 * 一覧を手で持つだけにすると、toolを増やしても古いまま素通りする（実際に28/15のまま31/16とずれていた）。
 */
function registeredSplit() {
  const serverSource = source("src/main/mcp/server.mjs");
  const boundary = serverSource.indexOf("if (readOnly) return filterAvailableTools();");
  assert.notEqual(boundary, -1, "read-only boundary");
  const registrations = [...serverSource.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)].map(
    (match) => ({ name: match[1], offset: match.index }),
  );
  return {
    read: registrations.filter((entry) => entry.offset < boundary).map((entry) => entry.name),
    proposal: registrations.filter((entry) => entry.offset > boundary).map((entry) => entry.name),
  };
}

test("#413 MCP production graph is Core-only and native-free", () => {
  for (const removed of [
    "scripts/tasken-mcp-launcher.mjs",
    "scripts/mcp-runtime.mjs",
    "src/main/mcp/readOnlyContext.mjs",
    "src/main/mcp/proposalInbox.mjs",
  ])
    assert.equal(fs.existsSync(path.join(root, removed)), false, `${removed} must remain deleted`);

  const packageJson = JSON.parse(source("package.json"));
  assert.equal(packageJson.scripts.mcp, "node scripts/mcp-server.mjs");
  assert.ok(
    packageJson.dependencies["better-sqlite3"],
    "Desktop keeps its native SQLite dependency",
  );

  for (const relativePath of [
    "scripts/mcp-server.mjs",
    "scripts/mcp-doctor.mjs",
    "scripts/build-mcp-bridge.mjs",
    "src/main/mcp/server.mjs",
    "src/main/mcp/taskenCoreClient.mjs",
    "src/main/services/workspaceService.ts",
    "src/main/index.ts",
  ])
    assert.doesNotMatch(
      source(relativePath),
      forbidden,
      `${relativePath} contains a retired native/inbox path`,
    );

  const packageSmoke = source("scripts/mcp-package-smoke.mjs");
  assert.doesNotMatch(
    packageSmoke,
    /better-sqlite3|ReadOnlyTaskenContext|ELECTRON_RUN_AS_NODE|queueMcpProposal|proposalInbox/,
  );
  assert.match(packageSmoke, /TASKEN_MCP_INBOX_PATH: legacyInboxPath/);
  assert.match(packageSmoke, /for \(const forbiddenPath of \[fakeDbPath, legacyInboxPath\]\)/);
  assert.match(packageSmoke, /command: process\.env\.TASKEN_NODE_EXEC_PATH \|\| process\.execPath/);
  assert.match(packageSmoke, /spawn\(executable/);
  assert.match(source("scripts/mcp-doctor.mjs"), /\.inspect\(\)/);
  // DesktopのserviceはCoreの状態を確かめるだけ（Taskの文脈の読み取りはContext Previewと一緒に
  // #755 束10aで外した）。
  assert.match(
    source("src/main/services/workspaceService.ts"),
    /this\.taskenCoreClient\.inspect\(\)/,
  );
  assert.match(source("src/main/services/workspaceService.ts"), /createMcpBridgeInfo/);
  assert.match(source("src/shared/ipc/contracts.ts"), /const command = "node"/);
  assert.doesNotMatch(
    source("src/main/services/workspaceService.ts"),
    /mcpServers:[\s\S]{0,300}\benv\b/,
  );
  assert.doesNotMatch(
    source("src/renderer/src/features/workspace/pages/SettingsPage.tsx"),
    /MCP Inbox|Inboxを開く|pendingFileCount/,
  );
});

test("#413 all reads and proposals use Core without fallback", () => {
  const mcpServer = source("src/main/mcp/server.mjs");
  const registered = registeredSplit();
  // 一覧は正本の登録と一致させる。toolを増やしたらこの一覧も更新する。
  assert.deepEqual(
    [...readTools, ...imageTools].sort(),
    [...registered.read].sort(),
    "read tools must cover every read registration",
  );
  assert.deepEqual(
    [...proposalTools, ...directWriteTools].sort(),
    [...registered.proposal].sort(),
    "proposal tools must cover every proposal registration",
  );
  for (const toolName of readTools) assert.match(toolBlock(mcpServer, toolName), /withCoreClient/);
  for (const toolName of imageTools) {
    assert.match(toolBlock(mcpServer, toolName), /imageToolHandler/);
    assert.match(toolBlock(mcpServer, toolName), /coreClient\.get(Capture|Task)Image/);
  }
  for (const toolName of proposalTools) {
    const block = toolBlock(mcpServer, toolName);
    assert.match(block, /withCoreClient/);
    assert.match(block, /annotations: PROPOSAL_ANNOTATIONS/);
  }
  for (const toolName of directWriteTools) {
    const block = toolBlock(mcpServer, toolName);
    assert.match(block, /withCoreClient/);
    assert.match(block, /annotations: (DIRECT_WRITE_ANNOTATIONS|DESTRUCTIVE_WRITE_ANNOTATIONS)/);
  }
  assert.doesNotMatch(mcpServer, /withReadContext|readContextProvider|queueMcpProposal/);
});

test(
  "#413 built MCP package contains no retired native bridge",
  { skip: process.env.TASKEN_MCP_NATIVE_CLEANUP_ENFORCE !== "1" },
  () => {
    const bundledPath = path.join(root, "mcp-dist", "server.mjs");
    assert.ok(fs.existsSync(bundledPath), "run npm run build:mcp before enforcing package gate");
    assert.doesNotMatch(fs.readFileSync(bundledPath, "utf8"), forbidden);
  },
);
