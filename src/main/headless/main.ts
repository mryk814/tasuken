#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  resolveTaskenHeadlessWriteMode,
  startTaskenHeadlessCore,
  TaskenHeadlessCoreError,
  type TaskenHeadlessCoreHandle,
  type TaskenHeadlessWriteMode,
} from "./taskenHeadlessCore.ts";

export interface TaskenHeadlessCoreArgs {
  userDataPath?: string;
  databasePath?: string;
  syncDirectory?: string;
  writeMode: TaskenHeadlessWriteMode;
  allowAiTaskChange?: boolean;
  allowAiNoteEdit?: boolean;
  mobileGateway?: boolean;
  mobileGatewayPort?: number;
  help: boolean;
}

export class TaskenHeadlessCoreUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskenHeadlessCoreUsageError";
  }
}

const HELP = `Tasken CoreをGUIなしで起動します。

Usage:
  node core-dist/headless.mjs [--user-data-dir=<path>] [--db-path=<path>] [--sync-directory=<path>] [--write-mode=<mode>]

Options:
  --user-data-dir    CoreのuserData（discovery fileの保存先）。省略時はTASKEN_USER_DATA_DIR、
                     またはOS標準のTasken保存先。
  --db-path          SQLite本体のパス。省略時はTASKEN_DB_PATH、または<userData>/research-desk.sqlite。
  --sync-directory   既存の共有フォルダ同期へreplicaとして参加する。省略時はTASKEN_SYNC_DIRECTORY。
                     参加できるのは空のnodeだけ。MCPはTASKEN_MCP_READ_ONLY=1で動かす。
  --write-mode       受け付ける書き込みの範囲。read-only（既定）・proposals・create-only。
                     省略時はTASKEN_CORE_WRITE_MODE。proposalsではテキストのFeed投稿・
                     Note案・Task案・Task作業報告だけを受け付け、Core自身が許可範囲を強制する。
                     create-onlyでは上記に本人用Task/Note新規作成だけを追加する。
  --allow-ai-task-change  AIが本人の言葉を根拠に既存Taskを直接変え（編集・完了・再開・削除）、
                     取り消せるようにする（Desktopのchange_task・undo_changeと同じ規則）。既定は無効。
                     TASKEN_CORE_AI_TASK_CHANGE=1でも明示できる。create-onlyと一緒にだけ使える。
                     Noteの編集と採否（取り消せない書き込み）はDesktopだけで、ここでは公開しない。
  --mobile-gateway   端末（Android）のMobile Gatewayを、DesktopのかわりにこのNASで動かす。既定は無効で、
                     write-modeとは独立。--sync-directoryでの参加が済むまでは待ち受けない。
                     TASKEN_CORE_MOBILE_GATEWAY=1でも明示できる。127.0.0.1だけで待ち受ける。
                     ペアリングコードの発行・端末の取り消しは node core-dist/mobile-pair.mjs。
  --mobile-gateway-port  Mobile Gatewayのport（既定48177）。TASKEN_CORE_MOBILE_GATEWAY_PORT。
  -h, --help         このhelpを表示する。

起動するとstdoutへTASKEN_HEADLESS_CORE_READY、SIGINT/SIGTERMの正常終了時に
TASKEN_HEADLESS_CORE_STOPPEDを1行ずつ出力します。tokenは出力しません。`;

export function parseTaskenHeadlessCoreArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): TaskenHeadlessCoreArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      "user-data-dir": { type: "string" },
      "db-path": { type: "string" },
      "sync-directory": { type: "string" },
      "write-mode": { type: "string" },
      // AI Readyの開始（#755 束10aで外した）。前の配備の起動引数に残っていても起動を断らないよう、
      // 名前だけ受けて使わない（HTTPのclient設定のallowStartと同じ扱い）。
      "allow-ai-task-start": { type: "boolean" },
      "allow-ai-task-change": { type: "boolean" },
      "allow-ai-note-edit": { type: "boolean" },
      "mobile-gateway": { type: "boolean" },
      "mobile-gateway-port": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
  });
  if (values.help) return { help: true, writeMode: "read-only" };
  const userDataPath = values["user-data-dir"];
  const databasePath = values["db-path"];
  const syncDirectoryOption = values["sync-directory"];
  const syncDirectory =
    syncDirectoryOption === undefined ? env.TASKEN_SYNC_DIRECTORY : syncDirectoryOption;
  const writeModeOption = values["write-mode"];
  const writeMode = resolveTaskenHeadlessWriteMode(
    writeModeOption === undefined ? env.TASKEN_CORE_WRITE_MODE : writeModeOption,
  );
  if (writeModeOption !== undefined && writeMode !== writeModeOption.trim().toLowerCase()) {
    throw new TaskenHeadlessCoreUsageError(
      "--write-modeにはread-only・proposals・create-onlyを指定してください。",
    );
  }
  if (userDataPath !== undefined && !userDataPath.trim()) {
    throw new TaskenHeadlessCoreUsageError("--user-data-dirへ空のpathは指定できません。");
  }
  if (databasePath !== undefined && !databasePath.trim()) {
    throw new TaskenHeadlessCoreUsageError("--db-pathへ空のpathは指定できません。");
  }
  if (syncDirectory !== undefined && !syncDirectory.trim()) {
    throw new TaskenHeadlessCoreUsageError("--sync-directoryへ空のpathは指定できません。");
  }
  const mobileGatewayPortOption = values["mobile-gateway-port"];
  const mobileGatewayPortText =
    mobileGatewayPortOption === undefined
      ? env.TASKEN_CORE_MOBILE_GATEWAY_PORT
      : mobileGatewayPortOption;
  let mobileGatewayPort: number | undefined;
  if (mobileGatewayPortText !== undefined && mobileGatewayPortText.trim() !== "") {
    mobileGatewayPort = Number(mobileGatewayPortText);
    if (
      !Number.isInteger(mobileGatewayPort) ||
      mobileGatewayPort < 0 ||
      mobileGatewayPort > 65_535
    ) {
      throw new TaskenHeadlessCoreUsageError(
        "--mobile-gateway-portには0〜65535の整数を指定してください。",
      );
    }
  }
  return {
    help: false,
    writeMode,
    ...(values["mobile-gateway"] || env.TASKEN_CORE_MOBILE_GATEWAY === "1"
      ? { mobileGateway: true }
      : {}),
    ...(mobileGatewayPort === undefined ? {} : { mobileGatewayPort }),
    ...(values["allow-ai-task-change"] || env.TASKEN_CORE_AI_TASK_CHANGE === "1"
      ? { allowAiTaskChange: true }
      : {}),
    ...(values["allow-ai-note-edit"] !== undefined
      ? { allowAiNoteEdit: values["allow-ai-note-edit"] }
      : env.TASKEN_CORE_AI_NOTE_EDIT !== undefined
        ? { allowAiNoteEdit: env.TASKEN_CORE_AI_NOTE_EDIT === "1" }
        : {}),
    ...(userDataPath ? { userDataPath: path.resolve(userDataPath) } : {}),
    ...(databasePath ? { databasePath: path.resolve(databasePath) } : {}),
    ...(syncDirectory ? { syncDirectory: path.resolve(syncDirectory) } : {}),
  };
}

function diagnostic(code: string, message: string): string {
  return `TASKEN_HEADLESS_CORE_DIAGNOSTIC ${JSON.stringify({
    schema_version: 1,
    status: "blocked",
    code,
    message,
  })}`;
}

async function run(): Promise<void> {
  let args: TaskenHeadlessCoreArgs;
  try {
    args = parseTaskenHeadlessCoreArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${diagnostic(
        "INVALID_ARGUMENT",
        error instanceof Error ? error.message : "起動引数が不正です。",
      )}\n`,
    );
    process.exitCode = 78;
    return;
  }
  if (args.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  let handle: TaskenHeadlessCoreHandle;
  try {
    handle = await startTaskenHeadlessCore({
      ...(args.userDataPath ? { userDataPath: args.userDataPath } : {}),
      ...(args.databasePath ? { databasePath: args.databasePath } : {}),
      ...(args.syncDirectory ? { syncDirectory: args.syncDirectory } : {}),
      writeMode: args.writeMode,
      ...(args.allowAiTaskChange ? { allowAiTaskChange: true } : {}),
      ...(args.allowAiNoteEdit !== undefined ? { allowAiNoteEdit: args.allowAiNoteEdit } : {}),
      ...(args.mobileGateway ? { mobileGateway: true } : {}),
      ...(args.mobileGatewayPort === undefined
        ? {}
        : { mobileGatewayPort: args.mobileGatewayPort }),
    });
  } catch (error) {
    const code = error instanceof TaskenHeadlessCoreError ? error.code : "CORE_START_FAILED";
    process.stderr.write(
      `${diagnostic(
        code,
        error instanceof Error ? error.message : "Tasken Coreを起動できませんでした。",
      )}\n`,
    );
    process.exitCode = 78;
    return;
  }
  process.stdout.write(
    `TASKEN_HEADLESS_CORE_READY ${JSON.stringify({
      schema_version: 1,
      origin: handle.origin,
      discovery_path: handle.discoveryPath,
      database_path: handle.databasePath,
      api_version: handle.apiVersion,
      capability_count: handle.capabilityCount,
      sync_directory: handle.syncDirectory,
      write_mode: handle.writeMode,
      ai_task_change: handle.aiTaskChange,
      // Mobile Gatewayが待ち受けているport。無効なら null。
      mobile_gateway: handle.mobileGatewayPort,
      pid: handle.pid,
      // NASで作ったimageが埋めるcommit（deploy/synology/Dockerfile.nas）。手元の起動では null。
      source_sha: process.env.TASKEN_SOURCE_SHA || null,
    })}\n`,
  );
  const shutdown = (signal: NodeJS.Signals) => {
    void (async () => {
      try {
        await handle.stop();
        process.stdout.write(
          `TASKEN_HEADLESS_CORE_STOPPED ${JSON.stringify({
            schema_version: 1,
            reason: signal,
          })}\n`,
        );
        process.exitCode = 0;
      } catch (error) {
        process.stderr.write(
          `${diagnostic(
            "CORE_STOP_FAILED",
            error instanceof Error ? error.message : "Tasken Coreを停止できませんでした。",
          )}\n`,
        );
        process.exitCode = 78;
      } finally {
        process.exit();
      }
    })();
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, shutdown);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) void run();
