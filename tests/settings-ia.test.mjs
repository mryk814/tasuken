import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import path from "node:path";
import { readFileSync } from "node:fs";
import test from "node:test";

import { build } from "esbuild";

async function mcpBridgeContract() {
  const result = await build({
    entryPoints: [path.resolve("src/shared/ipc/contracts.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}

const settings = readFileSync("src/renderer/src/features/workspace/pages/SettingsPage.tsx", "utf8");
const routes = readFileSync("src/renderer/src/pages/routes.ts", "utf8");
const workspaceApp = readFileSync("src/renderer/src/features/workspace/WorkspaceApp.tsx", "utf8");
const common = readFileSync("src/renderer/src/features/workspace/components/common.tsx", "utf8");
const styles = readFileSync("src/renderer/src/styles/app.css", "utf8");

test("Settings uses purpose-based categories and a current-state summary", () => {
  for (const id of ["general", "appearance", "storage", "ai-mcp", "advanced"]) {
    assert.match(settings, new RegExp(`id: "${id}"`));
  }
  assert.match(settings, /現在の状態/);
  assert.match(settings, /Storage/);
  assert.match(settings, /AI & Context/);
  assert.doesNotMatch(settings, /AI Provider|API key|openai-native/);
  assert.match(settings, /MCP Bridge/);
  assert.match(settings, /Backups/);
  assert.match(settings, /IntegrationStatus/);
  assert.match(common, /export function IntegrationStatus/);
  assert.match(common, /IntegrationStatusTone = "normal" \| "neutral"/);
  assert.match(common, /tone === "neutral"[\s\S]*?IconCircle/);
  assert.match(settings, /label: "未設定", tone: "neutral"/);
});

test("Settings exposes automatic generational backups and keeps manual recovery available", () => {
  assert.match(settings, /自動バックアップ/);
  assert.match(settings, /automaticSnapshotStatus/);
  assert.match(settings, /configureAutomaticSnapshot/);
  assert.match(settings, /runAutomaticSnapshot/);
  assert.match(settings, /min="1"\s*max="20"/);
  // 手動の操作は「控えを今すぐ作る」と「控えから戻す」の2つ（#752）。
  assert.match(settings, /控えと復元/);
  assert.match(settings, /控えを今すぐ作る/);
  assert.match(settings, /控えから戻す/);
  assert.match(settings, /<RestoreBackupDialog/);
  assert.doesNotMatch(settings, /手動の移行・復元|バックアップを書き出す/);
  assert.match(
    styles,
    /@container page \(max-width: 960px\)[\s\S]*?\.settings-grid \{\s*grid-template-columns: minmax\(0, 1fr\);/,
  );
});

test("Settings deep links normalize to Settings and preserve category history", () => {
  assert.match(routes, /\/\^settings/);
  assert.match(workspaceApp, /normalizeRoute/);
  assert.match(settings, /window\.location\.hash = nextHash/);
  assert.match(settings, /window\.addEventListener\("hashchange"/);
  assert.match(settings, /aria-current=\{activeSection === section\.id \? "page" : undefined\}/);
  assert.doesNotMatch(settings, /<PageHeader route="settings" subtitle=/);
});

test("Settings keeps integrations together and hides details until requested", () => {
  assert.match(settings, /hidden=\{activeSection !== "storage"\}/);
  assert.match(settings, /hidden=\{activeSection !== "ai-mcp"\}/);
  assert.match(settings, /<details className="settings-detail"/);
  assert.match(
    settings,
    /<Button variant="secondary" disabled=\{!mcpInfo\} onClick=\{copyMcpConfig\}>\s*接続設定をコピー\s*<\/Button>/,
  );
  assert.doesNotMatch(settings, /AI Provider|APIキーを削除|saveAiSettings/);
});

test("Settings no longer carries input AI organization and remains compact at narrow widths", () => {
  // 入力の AI 整理の設定と ChatGPT の接続は #755 束9b で外した。
  assert.doesNotMatch(settings, /CaptureOrganizerSettings|captureOrganizer|ChatGPT/);
  assert.match(styles, /\.settings-layout \{[\s\S]*grid-template-columns/);
  assert.match(styles, /\.settings-category-nav \{\s*position: static;\s*display: flex/);
  assert.match(styles, /\.settings-summary-list \{\s*grid-template-columns: 1fr;/);
});

test("Settings copies the exact typed MCP client config generated for the runtime", async () => {
  const { copyMcpBridgeConfig, createMcpBridgeInfo } = await mcpBridgeContract();
  const info = createMcpBridgeInfo({
    args: ["C:/Program Files/Tasken/resources/mcp/server.mjs"],
    pendingProposalCount: 2,
    packaged: true,
  });
  assert.deepEqual(JSON.parse(info.configJson), {
    mcpServers: {
      tasken: {
        command: "node",
        args: ["C:/Program Files/Tasken/resources/mcp/server.mjs"],
        env: { TASKEN_USER_DATA_DIR: "" },
      },
    },
  });
  assert.equal(info.transport, "stdio-core");
  assert.equal(info.pendingProposalCount, 2);
  assert.equal(info.coreStatus, "unknown");
  // 書き込み公開範囲は任意項目。Core稼働後にMainが供給する。
  assert.equal(info.coreWriteProfile, undefined);
  const diagnosed = createMcpBridgeInfo({
    args: ["scripts/mcp-server.mjs"],
    pendingProposalCount: 1,
    packaged: false,
    coreStatus: "available",
    coreWriteProfile: "proposals",
  });
  assert.equal(diagnosed.coreWriteProfile, "proposals");
  let copied = "";
  await copyMcpBridgeConfig(async (text) => {
    copied = text;
    return true;
  }, info);
  assert.equal(copied, info.configJson);
  const developmentInfo = createMcpBridgeInfo({
    args: ["scripts/mcp-server.mjs"],
    pendingProposalCount: 0,
    packaged: false,
  });
  assert.equal(JSON.parse(developmentInfo.configJson).mcpServers.tasken.env, undefined);
  assert.match(
    settings,
    /copyMcpBridgeConfig\(\(text\) => workspaceApi\.copyText\(text\), mcpInfo\)/,
  );
  assert.match(settings, /label: "設定をコピーできます", tone: "neutral"/);
  assert.match(settings, /mcpInfo\?\.coreStatus === "available"/);
  assert.match(settings, /mcpInfo\?\.coreWriteProfile/);
  assert.match(settings, /AIの書き込み/);
  // 契約が許す4状態すべてに異なる表示がある。Core停止時は未確認に落ちる。
  for (const [profile, label] of [
    // fullは、設定で直接の書き込みを許しているかで二通りに出す（#703・#882）。
    ["full", "直接書き込み＋AI印"],
    ["proposals", "Text Proposal（近況の投稿・Note案・Task案・作業報告）のみ受け付ける"],
    ["read-only", "読み取りのみ（書き込みは公開していない）"],
    ["partial", "一部だけ公開（上書き可能な構成ではない）"],
  ]) {
    assert.match(
      settings,
      new RegExp(
        `coreWriteProfile === "${profile}"[\\s\\S]{0,200}${label.replace(/[()]/g, "\\$&")}`,
      ),
      `write profile ${profile} has a distinct label`,
    );
  }
  assert.match(settings, /mcpInfo\?\.coreNextAction/);
  assert.match(settings, /状態を再確認/);
  assert.match(settings, /Latest Proposal/);
  assert.doesNotMatch(settings, /const mcpSummary[\s\S]{0,300}label: "正常"/);
});

test("外部カレンダーの接続は、設定・今日・日誌のどこからも呼ばない（#755 束5）", () => {
  const today = readFileSync("src/renderer/src/features/workspace/pages/TodayPage.tsx", "utf8");
  const activity = readFileSync(
    "src/renderer/src/features/workspace/components/ActivityLogPanel.tsx",
    "utf8",
  );
  for (const source of [settings, today, activity]) {
    assert.doesNotMatch(source, /calendar(?:Status|Connect|Disconnect|Events)\(|shared\/calendar/);
  }
  assert.doesNotMatch(settings, /"integrations"|カレンダー連携/);
  assert.doesNotMatch(today, /TodayCalendarSection|today-calendar/);
  assert.doesNotMatch(activity, /is-calendar|calendar_event/);
  // 日誌の時刻のカレンダー（Tasken の Activity を時刻に並べる表）は別物なので残る。
  assert.match(activity, /aria-label="Activity の時刻カレンダー"/);
});
