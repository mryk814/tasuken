import { useCallback, useEffect, useState } from "react";

import { workspaceApi } from "../../../services/workspaceApi";
import { mobileGatewayApi } from "../../../services/mobileGatewayApi";
import type {
  AppUpdateCheckResult,
  AutomaticSnapshotBackupStatus,
  McpBridgeInfo,
  SharedSyncStatus,
  TaskenRootKind,
  TaskenRootStatus,
  TaskenViewStatus,
  UnconvertedWaitings,
  WorkspaceRestoreOutcome,
} from "../../../../../shared/ipc/contracts";
import type {
  MobileGatewayDiagnostics,
  MobileGatewayPairingTicket,
} from "../../../../../shared/mobileGatewayIpc";
import {
  AI_DIRECT_WRITE_PREFERENCE,
  copyMcpBridgeConfig,
} from "../../../../../shared/ipc/contracts";
import type { PageProps, Theme } from "../types";
import { entityTitle } from "../lib/domain";
import { Button, IntegrationStatus, PageHeader } from "../components/common";
import { StampLine, UnsentRow } from "../components/OfflineMarks";
import { RestoreBackupDialog } from "../components/RestoreBackupDialog";
import { ConnectionsPanel, type ConnectionStopAction } from "../components/ConnectionsPanel";
import { applyAnimalShown, isAnimalShown } from "../components/Kaeru";
import {
  DEFAULT_DUE_NOTIFICATION_TIMES,
  normalizeDueNotificationTimes,
  suggestedSecondDueTime,
} from "../../../../../shared/taskNotifications";
import {
  DIRECT_SHORTCUT_DEFINITIONS,
  formatShortcutLabel,
} from "../../../../../shared/globalShortcuts";

// 待ちを Task に写せていない理由（#755 束7）。直し方が分かる一言にする。
const UNCONVERTED_WAITING_REASONS: Record<UnconvertedWaitings["reason"], string> = {
  sync_behind:
    "ほかの端末の変更を取り込み終えていないので、Task に写すのを待っています。同期が追いつくと写ります。",
  backup_failed:
    "写す前の控えを作れなかったので、Task に写していません。控えの保存先を確かめてください。",
  write_failed: "Task に写せなかった待ちがあります。次の起動でやり直します。",
};

// Tasken ルートの性質（#809）。色ではなく文字で見分ける。
const TASKEN_ROOT_KIND_LABELS: Record<TaskenRootKind, string> = {
  cloud: "クラウド",
  nas: "NAS",
  local: "この PC",
};

// ルートの外にある場所の呼び名。控えの既定はルートの Backups/{端末}/（#846）なので、控えが載るのは
// 本人が選んだ場所か、ルートが見えないときのアプリのデータ内だけ。
// Theme の保存先と日誌の個別指定は #810 から新しい保存に使わない。前に置いたファイルの場所として出す。
function taskenRootExceptionLabel(
  entry: TaskenRootStatus["exceptions"][number],
  hasRoot: boolean,
  syncEnabled = false,
): string {
  // ルートがあるのに外の同期フォルダを使っている端末は、2 段階移行の前半にいる（#844）。
  // 場所は全端末が揃って「Sync/ へ移す」を押すまで変えない。
  if (entry.kind === "sync")
    return hasRoot
      ? syncEnabled
        ? "旧同期フォルダ（使用中）"
        : "旧同期フォルダ（停止中）"
      : "同期フォルダ";
  if (entry.kind === "theme")
    return `Theme「${entry.themeName || entry.themeId || ""}」（前の保存先。新しい保存はルートへ）`;
  // 日誌の個別指定は、ルートを設定するまではまだ使う（#810）。
  if (entry.kind === "activity")
    return hasRoot
      ? "日誌（前の出力先。新しい日誌はルートの Activity へ）"
      : "日誌（ルートを設定するまでの出力先）";
  return "控え";
}

interface SettingsPageProps extends PageProps {
  themeMode: "light" | "dark";
  setThemeMode: (mode: "light" | "dark") => void;
  activeGroups: string[];
  setActiveGroups: (groups: string[]) => void;
  allThemes: Theme[];
}

type SettingsSectionId =
  "general" | "appearance" | "storage" | "connections" | "mobile" | "ai-mcp" | "advanced";

const SETTINGS_SECTIONS: Array<{ id: SettingsSectionId; label: string; description: string }> = [
  { id: "general", label: "General", description: "基本の使い方" },
  { id: "appearance", label: "Appearance", description: "表示と編集" },
  { id: "storage", label: "Storage & Files", description: "保存と同期" },
  { id: "connections", label: "Connections", description: "端末・AI・出力先" },
  { id: "mobile", label: "Mobile", description: "Android接続" },
  { id: "ai-mcp", label: "AI & Context", description: "外部Agent連携" },
  { id: "advanced", label: "Advanced", description: "更新と復元" },
];

function settingsSectionFromHash(hash: string): SettingsSectionId {
  const value = hash.replace(/^#/, "");
  const section = value.match(/^settings(?:[/?](?:section=)?([^/?]+))?$/)?.[1] || "general";
  return SETTINGS_SECTIONS.some((entry) => entry.id === section)
    ? (section as SettingsSectionId)
    : "general";
}

function settingsHash(section: SettingsSectionId): string {
  return section === "general" ? "settings" : `settings/${section}`;
}

/** 読めない日時は「無い」と同じに扱う（日付印を作れない）。 */
function validDate(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function backupTime(value: string): string {
  return value
    ? new Date(value).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "未実行";
}

export function SettingsPage({
  data,
  domain,
  themeMode,
  setThemeMode,
  activeGroups,
  setActiveGroups,
  allThemes,
  setToast,
}: SettingsPageProps) {
  // 画面のアマガエル（#776）。作業台を読んだ時に <html> へ当ててあるので、その値から始める。
  const [animalShown, setAnimalShown] = useState(isAnimalShown);
  const changeAnimalShown = (shown: boolean) => {
    setAnimalShown(shown);
    applyAnimalShown(shown);
    workspaceApi.setPreference("animalShown", shown).catch((error) => {
      setAnimalShown(!shown);
      applyAnimalShown(!shown);
      setToast(
        `表示設定を保存できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    });
  };
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResult | null>(null);
  const [artifactDirectory, setArtifactDirectory] = useState("");
  const [rootStatus, setRootStatus] = useState<TaskenRootStatus | null>(null);
  const currentTaskenRoot = rootStatus?.root || "";
  const [viewStatus, setViewStatus] = useState<TaskenViewStatus | null>(null);
  const [viewBusy, setViewBusy] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SharedSyncStatus | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [mcpInfo, setMcpInfo] = useState<McpBridgeInfo | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  // ローカルのAI（Claude Codeなど）の直接の書き込み（#703）。新しい版の最初の起動で一度だけ有効になる（#755 束10a）。
  const [aiDirectWriteEnabled, setAiDirectWriteEnabled] = useState(false);
  const [aiDirectWriteBusy, setAiDirectWriteBusy] = useState(false);
  // 期限の日の知らせの時刻（#753）。この PC の設定で、スマホは自分の設定を持つ。
  const [dueNotificationTimes, setDueNotificationTimes] = useState<string[]>([
    ...DEFAULT_DUE_NOTIFICATION_TIMES,
  ]);
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() =>
    settingsSectionFromHash(window.location.hash),
  );
  const [automaticBackupStatus, setAutomaticBackupStatus] =
    useState<AutomaticSnapshotBackupStatus | null>(null);
  const [automaticBackupEnabled, setAutomaticBackupEnabled] = useState(true);
  // 表示する保存先と、本人が選んだ場所（"" は決まりどおり。#846）。送るのは選んだ場所だけにして、
  // 表示した決まりの場所を送り返さない（ルートを変えた後に前の場所へ固定されないため）。
  const [automaticBackupDirectory, setAutomaticBackupDirectory] = useState("");
  const [automaticBackupChosenDirectory, setAutomaticBackupChosenDirectory] = useState("");
  const [automaticBackupGenerations, setAutomaticBackupGenerations] = useState(5);
  const [automaticBackupBusy, setAutomaticBackupBusy] = useState(false);
  const [automaticBackupState, setAutomaticBackupState] = useState<"loading" | "error" | "success">(
    "loading",
  );
  const [automaticBackupError, setAutomaticBackupError] = useState("");
  const [automaticBackupReloadToken, setAutomaticBackupReloadToken] = useState(0);
  const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
  const [restoreOutcome, setRestoreOutcome] = useState<WorkspaceRestoreOutcome | null>(null);
  const [mobileGateway, setMobileGateway] = useState<MobileGatewayDiagnostics | null>(null);
  const [mobileGatewayState, setMobileGatewayState] = useState<"loading" | "error" | "success">(
    "loading",
  );
  const [mobileGatewayError, setMobileGatewayError] = useState("");
  const [mobilePairing, setMobilePairing] = useState<MobileGatewayPairingTicket | null>(null);

  const reloadMcpInfo = useCallback(
    async (showSuccess = true) => {
      setMcpBusy(true);
      try {
        setMcpInfo(await workspaceApi.getMcpBridgeInfo());
        if (showSuccess) setToast("MCP Bridgeの状態を更新しました。", "success");
      } catch (error) {
        setToast(
          `MCP Bridgeの情報を取得できませんでした。${error instanceof Error ? error.message : String(error)}`,
          "danger",
        );
      } finally {
        setMcpBusy(false);
      }
    },
    [setToast],
  );

  useEffect(() => {
    const onHash = () => setActiveSection(settingsSectionFromHash(window.location.hash));
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  function selectSection(section: SettingsSectionId) {
    const nextHash = settingsHash(section);
    if (window.location.hash.slice(1) !== nextHash) window.location.hash = nextHash;
    setActiveSection(section);
  }

  useEffect(() => {
    workspaceApi
      .getPreference(AI_DIRECT_WRITE_PREFERENCE)
      .then((value) => setAiDirectWriteEnabled(value === true))
      .catch(() => {
        // 読めないときは無効として表示する（Coreも同じ値を読むので、表示と実際はずれない）。
      });
  }, []);

  useEffect(() => {
    workspaceApi
      .getPreference("dueNotificationTimes")
      .then((value) => setDueNotificationTimes(normalizeDueNotificationTimes(value)))
      .catch(() => {
        // 読めないときは既定（09:00）を表示する。知らせる側も同じ既定で動く。
      });
  }, []);

  const secondDueTime = suggestedSecondDueTime(dueNotificationTimes[0] || "");

  async function updateDueNotificationTimes(next: string[]) {
    const previous = dueNotificationTimes;
    setDueNotificationTimes(next);
    // 入力の途中（空の時刻）は保存しない。時刻がそろった時だけ保存する。
    if (next.some((time) => !time)) return;
    try {
      // 保存された形を画面に戻す（2 回目を 1 回目と同じ時刻にしたら、1 行になる）。
      setDueNotificationTimes(
        normalizeDueNotificationTimes(
          await workspaceApi.setPreference("dueNotificationTimes", next),
        ),
      );
    } catch (error) {
      setDueNotificationTimes(previous);
      setToast(
        `設定を変更できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    }
  }

  async function updateAiDirectWrite(enabled: boolean) {
    setAiDirectWriteEnabled(enabled);
    setAiDirectWriteBusy(true);
    try {
      await workspaceApi.setPreference(AI_DIRECT_WRITE_PREFERENCE, enabled);
      setToast(
        enabled ? "ローカルのAIの直接の書き込みを許しました。" : "直接の書き込みを止めました。",
        "success",
      );
    } catch (error) {
      setAiDirectWriteEnabled(!enabled);
      setToast(
        `設定を変更できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setAiDirectWriteBusy(false);
    }
  }

  useEffect(() => {
    setAutomaticBackupState("loading");
    setAutomaticBackupError("");
    workspaceApi
      .automaticSnapshotStatus()
      .then((status) => {
        acceptAutomaticBackupStatus(status);
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        setAutomaticBackupState("error");
        setAutomaticBackupError(`自動バックアップの状態を確認できませんでした。${message}`);
        setToast(`自動バックアップの状態を確認できませんでした。${message}`, "danger");
      });
    // 控えの既定の場所はルートの下なので、ルートが変わったら読み直す（#846）。
  }, [automaticBackupReloadToken, currentTaskenRoot, setToast]);

  async function loadMobileGateway(): Promise<void> {
    setMobileGatewayState("loading");
    setMobileGatewayError("");
    try {
      const diagnostics = await mobileGatewayApi.diagnostics();
      setMobileGateway(diagnostics);
      setMobileGatewayState("success");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setMobileGatewayState("error");
      setMobileGatewayError(`Mobile Gatewayの状態を確認できませんでした。${message}`);
    }
  }

  useEffect(() => {
    void loadMobileGateway();
  }, []);

  async function issueMobilePairing(): Promise<void> {
    try {
      const ticket = await mobileGatewayApi.issuePairing();
      setMobilePairing(ticket);
      await loadMobileGateway();
    } catch (error) {
      setToast(
        `ペアリングコードを発行できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    }
  }

  async function cancelMobilePairing(): Promise<void> {
    await mobileGatewayApi.cancelPairing();
    setMobilePairing(null);
    await loadMobileGateway();
  }

  async function copyMobilePairingCode(): Promise<void> {
    if (!mobilePairing) return;
    await workspaceApi.copyText(mobilePairing.code);
    setToast("ペアリングコードをコピーしました。", "success");
  }

  async function revokeMobileDevice(deviceId: string, label: string): Promise<void> {
    if (
      !window.confirm(`${label} のTasken接続を失効します。再接続には新しいペアリングが必要です。`)
    )
      return;
    await mobileGatewayApi.revokeDevice(deviceId);
    setToast(`${label} の接続を失効しました。`, "success");
    await loadMobileGateway();
  }

  function acceptAutomaticBackupStatus(status: AutomaticSnapshotBackupStatus) {
    setAutomaticBackupStatus(status);
    setAutomaticBackupEnabled(status.enabled);
    setAutomaticBackupDirectory(status.directory);
    setAutomaticBackupChosenDirectory(
      status.directorySource === "explicit" ? status.directory : "",
    );
    setAutomaticBackupGenerations(status.generations);
    setAutomaticBackupState("success");
    setAutomaticBackupError("");
  }

  // Tasken ルートと、ルートの外にある場所（#809）。Main が設定・Theme・控えの場所から組み立てる。
  const reloadRootStatus = useCallback(async () => {
    try {
      const status = await workspaceApi.taskenRootStatus();
      setRootStatus(status);
      setArtifactDirectory(status.root);
    } catch {
      // 未設定として表示するだけでよい（設定操作時に改めてエラーを出す）。
    }
  }, []);

  useEffect(() => {
    void reloadRootStatus();
  }, [reloadRootStatus]);

  // View（現在形の射影）の書き手の状態（#811）。Main が台帳と設定から組み立てる。
  const reloadViewStatus = useCallback(async () => {
    try {
      setViewStatus(await workspaceApi.taskenViewStatus());
    } catch {
      // 未設定として表示するだけでよい（操作時に改めてエラーを出す）。
    }
  }, []);

  useEffect(() => {
    void reloadViewStatus();
  }, [reloadViewStatus]);

  // この端末が書き手として作り直すか（でなければ「今すぐ書き出す」の補い、#851）。
  const viewWritesHere =
    viewStatus?.writerState === "self" ||
    viewStatus?.writerState === "invalid" ||
    (viewStatus?.writerState === "none" && viewStatus.writerEnabled);

  async function changeViewWriter(enabled: boolean) {
    setViewBusy(true);
    try {
      await workspaceApi.setPreference("taskenViewWriter", enabled);
      setToast(
        enabled ? "この端末で View を書くようにしました。" : "この端末では View を書きません。",
        "success",
      );
    } catch (error) {
      setToast(
        `View の設定を変えられませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setViewBusy(false);
      await reloadViewStatus();
    }
  }

  async function takeOverViewWriter() {
    setViewBusy(true);
    try {
      const result = await workspaceApi.taskenViewTakeOver();
      setToast(
        result.status === "written" || result.status === "unchanged"
          ? "View の書き手を引き継ぎました。"
          : `引き継げませんでした。（${result.status}）`,
        result.status === "written" || result.status === "unchanged" ? "success" : "danger",
      );
    } catch (error) {
      setToast(
        `引き継げませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setViewBusy(false);
      await reloadViewStatus();
    }
  }

  async function rebuildView(overrideNewer = false) {
    setViewBusy(true);
    try {
      const result = await workspaceApi.taskenViewRebuild(overrideNewer ? { overrideNewer } : {});
      setToast(
        result.status === "written"
          ? `View を書き出しました。（書き換え ${result.written.length} 件・削除 ${result.deleted.length} 件・退避 ${result.moved.length} 件${result.failures.length ? `・片付けられなかった物 ${result.failures.length} 件` : ""}）`
          : result.status === "unchanged"
            ? "View は最新でした。"
            : result.status === "foreign-newer"
              ? "別の端末がより新しい内容で書いているため、書きませんでした。"
              : result.status === "index-unreadable"
                ? "View の index.md を読めないため、書きませんでした。"
                : `書き出せませんでした。（${result.status}）`,
        result.status === "written" || result.status === "unchanged" ? "success" : "danger",
      );
    } catch (error) {
      setToast(
        `作り直せませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setViewBusy(false);
      await reloadViewStatus();
    }
  }

  useEffect(() => {
    void reloadMcpInfo(false);
  }, [reloadMcpInfo]);

  useEffect(() => {
    let canceled = false;
    const refresh = () =>
      workspaceApi
        .sharedSyncStatus()
        .then((status) => {
          if (!canceled) setSyncStatus(status);
        })
        .catch(() => {
          // 状態取得の失敗は同期パネル内の手動操作時に具体的に表示する。
        });
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => {
      canceled = true;
      window.clearInterval(timer);
    };
  }, []);

  async function setTaskenRoot(directory: string) {
    try {
      await workspaceApi.setPreference("artifactDirectory", directory);
      setArtifactDirectory(directory);
      setToast(`Tasken ルートを設定しました。${directory}`, "success");
    } catch (error) {
      setToast(
        `Tasken ルートを設定できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      await reloadRootStatus();
    }
  }

  async function chooseArtifactDirectory() {
    try {
      const result = await workspaceApi.chooseDirectory(
        "Tasken ルートを選択",
        artifactDirectory || undefined,
      );
      if (result.canceled || !result.path) return;
      await setTaskenRoot(result.path);
    } catch (error) {
      setToast(
        `Tasken ルートを選べませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    }
  }

  async function changeTaskenRootKind(value: string) {
    try {
      await workspaceApi.setPreference("taskenRootKind", value);
    } catch (error) {
      setToast(
        `場所の性質を変えられませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      await reloadRootStatus();
    }
  }

  async function openArtifactDirectory() {
    const result = await workspaceApi.openPath(artifactDirectory);
    if (!result.ok) setToast(`フォルダを開けませんでした。${result.error || ""}`, "danger");
  }

  /**
   * 同期を始める。directory を渡せばその場所（ルートの Sync/、#844）、無ければ選ばせる。
   * ルートの Sync/ に別の端末の同期フォルダが既にあれば、選んだときと同じくそこへ参加する。
   */
  async function chooseSyncDirectory(directory?: string) {
    setSyncBusy(true);
    try {
      let target = directory || "";
      if (!target) {
        // ルートがあれば {root}/Sync で開く（#809）。既存の同期フォルダは動かさない。
        const result = await workspaceApi.chooseDirectory(
          "Tasken同期フォルダを選択",
          rootStatus?.syncDefaultPath || undefined,
        );
        if (result.canceled || !result.path) return;
        target = result.path;
      }
      const status = await workspaceApi.configureSharedSync(target);
      setSyncStatus(status);
      setToast("端末間同期を開始しました。", "success");
      void reloadRootStatus();
    } catch (error) {
      setToast(
        `同期フォルダを設定できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setSyncBusy(false);
    }
  }

  async function runSharedSync() {
    setSyncBusy(true);
    try {
      const status = await workspaceApi.runSharedSync();
      setSyncStatus(status);
      setToast(
        status.conflictCount ? "同期しました。確認が必要な競合があります。" : "同期しました。",
        status.conflictCount ? "warning" : "success",
      );
    } catch (error) {
      setToast(
        `同期できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
      setSyncStatus(await workspaceApi.sharedSyncStatus().catch(() => syncStatus));
    } finally {
      setSyncBusy(false);
    }
  }

  async function republishSharedSync() {
    setSyncBusy(true);
    try {
      const result = await workspaceApi.republishSharedSync();
      setSyncStatus(result.status);
      setToast(
        result.republished
          ? `同期差分を${result.republished}件再公開しました。共有フォルダの同期後に参加側で「今すぐ同期」を実行してください。`
          : "再公開が必要な同期差分はありませんでした。",
        result.republished ? "success" : "info",
      );
    } catch (error) {
      setToast(
        `差分を再公開できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
      setSyncStatus(await workspaceApi.sharedSyncStatus().catch(() => syncStatus));
    } finally {
      setSyncBusy(false);
    }
  }

  async function relocateSharedSync() {
    setSyncBusy(true);
    try {
      const result = await workspaceApi.relocateSharedSync();
      setSyncStatus(result.status);
      setToast(
        `同期フォルダを Tasken ルートの Sync/ へ移しました（${result.copiedFiles}件を写しました）。古い場所は残っています。`,
        "success",
      );
      void reloadRootStatus();
    } catch (error) {
      setToast(
        `同期フォルダを移せませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
      setSyncStatus(await workspaceApi.sharedSyncStatus().catch(() => syncStatus));
    } finally {
      setSyncBusy(false);
    }
  }

  async function disableSharedSync() {
    setSyncBusy(true);
    try {
      const status = await workspaceApi.disableSharedSync();
      setSyncStatus(status);
      setToast("端末間同期を停止しました。データと同期フォルダは残っています。", "info");
    } catch (error) {
      setToast(
        `同期を停止できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setSyncBusy(false);
    }
  }

  async function openSyncDirectory() {
    if (!syncStatus?.directory) return;
    const result = await workspaceApi.openPath(syncStatus.directory);
    if (!result.ok) setToast(`フォルダを開けませんでした。${result.error || ""}`, "danger");
  }

  async function resolveSyncConflict(conflictId: string, choice: "local" | "incoming") {
    setSyncBusy(true);
    try {
      const result = await workspaceApi.resolveSharedSyncConflict(conflictId, choice);
      setSyncStatus(result.status);
      setToast("競合を解決しました。選んだ内容を他端末へ同期します。", "success");
    } catch (error) {
      setToast(
        `競合を解決できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setSyncBusy(false);
    }
  }

  // 手入れの画面は #755 束9b で外した。記録は残っているので、本人の操作で 1 件ずつ Markdown に書き出せる。
  const maintenanceCount = (data.maintenances || []).filter((item) => !item.deleted_at).length;
  const [maintenanceExportBusy, setMaintenanceExportBusy] = useState(false);
  async function exportMaintenance() {
    setMaintenanceExportBusy(true);
    try {
      const result = await workspaceApi.exportMaintenanceMarkdown();
      if (!result.canceled)
        setToast(
          `手入れ ${result.count ?? 0} 件を書き出しました（${result.directory}）。`,
          "success",
        );
    } catch (error) {
      setToast(
        `手入れを書き出せませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setMaintenanceExportBusy(false);
    }
  }

  async function copyRecordCounts() {
    try {
      await workspaceApi.copyRecordCounts();
      setToast("記録の数をコピーしました。", "success");
    } catch (error) {
      setToast(
        `記録の数をコピーできませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    }
  }

  useEffect(() => {
    workspaceApi
      .lastRestore()
      .then(setRestoreOutcome)
      .catch(() => {});
  }, []);

  async function dismissRestoreOutcome() {
    setRestoreOutcome(null);
    await workspaceApi.dismissLastRestore().catch(() => {});
  }

  async function chooseAutomaticBackupDirectory() {
    try {
      const result = await workspaceApi.chooseDirectory("自動バックアップの保存先を選択");
      if (!result.canceled && result.path) {
        setAutomaticBackupDirectory(result.path);
        setAutomaticBackupChosenDirectory(result.path);
      }
    } catch (error) {
      setToast(
        `保存先を選べませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    }
  }

  async function saveAutomaticBackupSettings(
    showSuccess = true,
    directory = automaticBackupChosenDirectory,
  ) {
    const status = await workspaceApi.configureAutomaticSnapshot({
      enabled: automaticBackupEnabled,
      directory,
      generations: automaticBackupGenerations,
    });
    acceptAutomaticBackupStatus(status);
    void reloadRootStatus();
    if (showSuccess) setToast("自動バックアップの設定を保存しました。", "success");
    return status;
  }

  async function saveAutomaticBackup() {
    setAutomaticBackupBusy(true);
    try {
      await saveAutomaticBackupSettings();
    } catch (error) {
      setToast(
        `自動バックアップの設定を保存できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setAutomaticBackupBusy(false);
    }
  }

  // 選んだ場所をやめて、決まりの場所（ルートの Backups/{端末}/）へ戻す。前の場所の控えは消さない。
  async function resetAutomaticBackupDirectory() {
    setAutomaticBackupBusy(true);
    try {
      await saveAutomaticBackupSettings(false, "");
      setToast(
        "控えの保存先を既定の場所に戻しました。前の場所の控えはそのまま残っています。",
        "success",
      );
    } catch (error) {
      setToast(
        `保存先を戻せませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setAutomaticBackupBusy(false);
    }
  }

  async function runAutomaticBackup() {
    setAutomaticBackupBusy(true);
    try {
      await saveAutomaticBackupSettings(false);
      const status = await workspaceApi.runAutomaticSnapshot();
      acceptAutomaticBackupStatus(status);
      if (status.lastError) {
        setToast(`バックアップを作成できませんでした。${status.lastError}`, "danger");
      } else if (status.skippedReason) {
        setToast(status.skippedReason, "info");
      } else {
        setToast("控えを作りました。", "success");
      }
    } catch (error) {
      setToast(
        `バックアップを作成できませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setAutomaticBackupBusy(false);
    }
  }

  // つなぎ先の 1 枚（#840）から止める。保存してある設定のまま、動かすかどうかだけを変える
  // （Advanced の入力途中の保存先・世代数は保存しないし、消さない）。
  async function stopAutomaticBackup() {
    if (!automaticBackupStatus) return;
    setAutomaticBackupBusy(true);
    try {
      const status = await workspaceApi.configureAutomaticSnapshot({
        enabled: false,
        directory:
          automaticBackupStatus.directorySource === "explicit"
            ? automaticBackupStatus.directory
            : "",
        generations: automaticBackupStatus.generations,
      });
      setAutomaticBackupStatus(status);
      setAutomaticBackupEnabled(status.enabled);
      setToast("自動バックアップを止めました。これまでの控えは残っています。", "info");
    } catch (error) {
      setToast(
        `自動バックアップを止められませんでした。${error instanceof Error ? error.message : String(error)}`,
        "danger",
      );
    } finally {
      setAutomaticBackupBusy(false);
    }
  }

  // つなぎ先の 1 枚（#840）の「止める」。どれも、ほかの節にすでにある切り替えを呼ぶだけ。
  async function stopConnection(action: ConnectionStopAction, target: string, name: string) {
    if (action === "sync-disable") {
      if (
        !window.confirm(
          "この端末の端末間同期を止めます。データと同期フォルダは残り、あとで同じフォルダを選べば再開できます。",
        )
      )
        return;
      await disableSharedSync();
    } else if (action === "mobile-revoke") {
      // 失効の確認は revokeMobileDevice が出す。
      await revokeMobileDevice(target, name);
    } else if (action === "view-writer-off") {
      await changeViewWriter(false);
    } else if (action === "backup-off") {
      // 控えはデータを守る側なので、止める前に確かめる。
      if (
        !window.confirm(
          "自動の控えを止めます。これまでの控えは残りますが、止めている間は新しい控えを作りません。",
        )
      )
        return;
      await stopAutomaticBackup();
    }
  }

  async function openAutomaticBackupDirectory() {
    const result = await workspaceApi.openPath(automaticBackupDirectory);
    if (!result.ok)
      setToast(
        `バックアップ先を開けませんでした。${result.error || "保存先を確認してください。"}`,
        "danger",
      );
  }

  async function checkForUpdates() {
    setCheckingUpdate(true);
    try {
      const result = await workspaceApi.checkForUpdates();
      setUpdateInfo(result);
      if (result.status === "available") {
        setToast(`Tasken ${result.latestVersion} が公開されています。`);
      } else if (result.status === "current") {
        setToast("Taskenは最新です。");
      } else {
        setToast(`更新を確認できませんでした。${result.error || ""}`);
      }
    } catch (error) {
      setToast(
        `更新を確認できませんでした。${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function openReleasePage() {
    await workspaceApi.openReleasePage(updateInfo?.releaseUrl);
  }

  async function copyMcpConfig() {
    if (!mcpInfo) return;
    await copyMcpBridgeConfig((text) => workspaceApi.copyText(text), mcpInfo);
    setToast("MCPクライアント設定をコピーしました。", "success");
  }

  const updateStatusLabel = updateInfo
    ? updateInfo.status === "available"
      ? `Tasken ${updateInfo.latestVersion} が公開されています。`
      : updateInfo.status === "current"
        ? `最新です。現在のバージョンは ${updateInfo.currentVersion} です。`
        : `確認できませんでした。${updateInfo.error || ""}`
    : "未確認";

  const lastSyncedAt = validDate(syncStatus?.lastSyncedAt);
  const storageStatus =
    syncStatus?.state === "error" || Boolean(syncStatus?.lastError)
      ? { label: "エラー", tone: "error" as const }
      : syncStatus?.state === "conflict"
        ? { label: "要確認", tone: "attention" as const }
        : artifactDirectory || syncStatus?.directory
          ? { label: "正常", tone: "normal" as const }
          : syncStatus
            ? { label: "未設定", tone: "neutral" as const }
            : { label: "確認中", tone: "loading" as const };
  const rootMarkerNotice =
    rootStatus?.marker.state === "mismatch"
      ? `このルートの目印は別の Workspace（${rootStatus.marker.workspaceId.slice(0, 8)}）のものです。別の Workspace のフォルダを選んでいないか確かめてください。`
      : rootStatus?.marker.state === "invalid"
        ? "ルートの目印 .tasken-root.json を読めません。"
        : rootStatus?.marker.state === "missing" && rootStatus.marker.error
          ? `ルートの目印 .tasken-root.json を書けませんでした。${rootStatus.marker.error}`
          : "";
  const rootNeedsAttention = Boolean(rootMarkerNotice);
  const rootSummary = !rootStatus
    ? { label: "確認中", tone: "loading" as const }
    : !rootStatus.root
      ? { label: "未設定", tone: "neutral" as const }
      : rootNeedsAttention
        ? { label: "要確認", tone: "attention" as const }
        : { label: "設定済み", tone: "normal" as const };
  const mcpSummary = mcpInfo
    ? mcpInfo.coreStatus === "unavailable"
      ? { label: "Core接続エラー", tone: "error" as const }
      : mcpInfo.pendingProposalCount > 0
        ? { label: `要確認 · ${mcpInfo.pendingProposalCount}件`, tone: "attention" as const }
        : { label: "設定をコピーできます", tone: "neutral" as const }
    : { label: "確認中", tone: "loading" as const };
  const automaticBackupSummary =
    automaticBackupState === "loading"
      ? { label: "確認中", tone: "loading" as const }
      : automaticBackupState === "error"
        ? { label: "取得失敗", tone: "error" as const }
        : automaticBackupStatus?.lastError
          ? { label: "エラー", tone: "error" as const }
          : automaticBackupStatus && !automaticBackupStatus.enabled
            ? { label: "停止中", tone: "neutral" as const }
            : automaticBackupStatus?.lastSuccessAt
              ? { label: `${automaticBackupStatus.backupCount}世代`, tone: "normal" as const }
              : automaticBackupStatus
                ? { label: "準備完了", tone: "normal" as const }
                : { label: "準備中", tone: "loading" as const };
  const activeSectionDefinition =
    SETTINGS_SECTIONS.find((entry) => entry.id === activeSection) || SETTINGS_SECTIONS[0];

  return (
    <div className="page">
      <PageHeader route="settings" />
      <section className="panel settings-summary" aria-labelledby="settings-summary-title">
        <h2 id="settings-summary-title">現在の状態</h2>
        <div className="settings-summary-list">
          <button
            type="button"
            className="settings-summary-item"
            onClick={() => selectSection("storage")}
          >
            <span>Storage</span>
            <strong>
              <IntegrationStatus label={storageStatus.label} tone={storageStatus.tone} />
            </strong>
          </button>
          <button
            type="button"
            className="settings-summary-item"
            onClick={() => selectSection("mobile")}
          >
            <span>Mobile Gateway</span>
            <strong>
              <IntegrationStatus
                label={
                  mobileGateway?.status === "ready"
                    ? "稼働中"
                    : mobileGatewayState === "loading"
                      ? "確認中"
                      : "停止"
                }
                tone={
                  mobileGateway?.status === "ready"
                    ? "normal"
                    : mobileGatewayState === "loading"
                      ? "loading"
                      : "attention"
                }
              />
            </strong>
          </button>
          <button
            type="button"
            className="settings-summary-item"
            onClick={() => selectSection("ai-mcp")}
          >
            <span>MCP Bridge</span>
            <strong>
              <IntegrationStatus label={mcpSummary.label} tone={mcpSummary.tone} />
            </strong>
          </button>
          <button
            type="button"
            className="settings-summary-item"
            onClick={() => selectSection("advanced")}
          >
            <span>Backups</span>
            <strong>
              <IntegrationStatus
                label={automaticBackupSummary.label}
                tone={automaticBackupSummary.tone}
              />
            </strong>
          </button>
        </div>
      </section>
      <div className="settings-layout">
        <nav className="panel settings-category-nav" aria-label="設定の分類">
          <h2>設定</h2>
          {SETTINGS_SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              className={activeSection === section.id ? "is-active" : ""}
              aria-current={activeSection === section.id ? "page" : undefined}
              onClick={() => selectSection(section.id)}
            >
              <strong>{section.label}</strong>
              <small>{section.description}</small>
            </button>
          ))}
        </nav>
        <div className="settings-category-content">
          <div className="settings-category-heading">
            <h2>{activeSectionDefinition.label}</h2>
            <p>{activeSectionDefinition.description}</p>
          </div>
          <div className="settings-grid">
            <section className="panel settings-form" hidden={activeSection !== "general"}>
              <h2>Themeの表示範囲</h2>
              <p className="field-help">
                Sidebarで表示するTheme groupを選びます。未選択ならすべて表示します。
              </p>
              {(() => {
                const groups = [
                  ...new Set(allThemes.map((t) => t.group).filter(Boolean)),
                ] as string[];
                const toggle = (group: string) => {
                  setActiveGroups(
                    activeGroups.includes(group)
                      ? activeGroups.filter((g) => g !== group)
                      : [...activeGroups, group],
                  );
                };
                return groups.length > 0 ? (
                  <div className="group-chip-list">
                    {groups.map((g) => (
                      <button
                        key={g}
                        type="button"
                        className={`theme-chip ${activeGroups.includes(g) ? "is-selected" : ""}`}
                        onClick={() => toggle(g)}
                      >
                        {g}
                      </button>
                    ))}
                    {activeGroups.length > 0 && (
                      <button
                        type="button"
                        className="text-button compact"
                        onClick={() => setActiveGroups([])}
                      >
                        すべて表示に戻す
                      </button>
                    )}
                  </div>
                ) : (
                  <p className="field-help">Themeにgroupが設定されていません。</p>
                );
              })()}
            </section>
            <section
              className="panel settings-form"
              hidden={activeSection !== "general"}
              aria-labelledby="due-notification-title"
            >
              <h2 id="due-notification-title">期限の日の知らせ</h2>
              <div className="due-notification-times">
                {dueNotificationTimes.map((time, index) => (
                  <label key={index}>
                    {index === 0 ? "当日" : "2 回目"}
                    <span className="due-notification-time">
                      <input
                        type="time"
                        value={time}
                        onChange={(event) =>
                          void updateDueNotificationTimes(
                            dueNotificationTimes.map((entry, at) =>
                              at === index ? event.target.value : entry,
                            ),
                          )
                        }
                      />
                      {index > 0 && (
                        <button
                          type="button"
                          className="text-button compact"
                          onClick={() =>
                            void updateDueNotificationTimes(dueNotificationTimes.slice(0, 1))
                          }
                        >
                          外す
                        </button>
                      )}
                    </span>
                  </label>
                ))}
                {secondDueTime && dueNotificationTimes.length < 2 && (
                  <button
                    type="button"
                    className="text-button compact"
                    onClick={() =>
                      void updateDueNotificationTimes([dueNotificationTimes[0], secondDueTime])
                    }
                  >
                    ＋ 2 回目を足す
                  </button>
                )}
              </div>
            </section>
            <section className="panel settings-form" hidden={activeSection !== "general"}>
              <h2>ショートカット</h2>
              <p className="field-help">Taskenが前面にないときも、記録の窓を開きます。</p>
              <dl className="settings-meta-list">
                {DIRECT_SHORTCUT_DEFINITIONS.map((definition) => (
                  <div key={definition.id}>
                    <dt>{definition.label}</dt>
                    <dd className="mono-value shortcut-label">
                      {formatShortcutLabel(
                        definition.accelerator,
                        typeof navigator === "undefined" ? "" : navigator.platform,
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
            <section className="panel settings-form" hidden={activeSection !== "appearance"}>
              <h2>表示</h2>
              <label>
                カラーモード
                <select
                  value={themeMode}
                  onChange={(event) =>
                    setThemeMode(event.target.value === "dark" ? "dark" : "light")
                  }
                >
                  <option value="light">ライト</option>
                  <option value="dark">ダーク</option>
                </select>
              </label>
              <label className="toggle">
                アマガエル
                <input
                  type="checkbox"
                  checked={animalShown}
                  onChange={(event) => changeAnimalShown(event.target.checked)}
                />
              </label>
            </section>
            <section
              className="panel settings-form"
              hidden={activeSection !== "advanced"}
              aria-labelledby="backup-restore-title"
            >
              <h2 id="backup-restore-title">控えと復元</h2>
              {restoreOutcome ? (
                <div
                  className={`restore-outcome${restoreOutcome.status === "failed" ? " failed" : ""}`}
                  role="status"
                >
                  {restoreOutcome.status === "restored" ? (
                    <>
                      <p>
                        控えから戻しました（{restoreOutcome.entityCount.toLocaleString("ja-JP")}{" "}
                        件）。
                      </p>
                      {restoreOutcome.previousBackupPath ? (
                        <p>戻す前のデータ: {restoreOutcome.previousBackupPath}</p>
                      ) : null}
                      {restoreOutcome.setAsidePath ? (
                        <p>戻す直前まで使っていたデータ: {restoreOutcome.setAsidePath}</p>
                      ) : null}
                      {restoreOutcome.syncStopped ? (
                        <p>端末間同期を止めました。再開は「Sync」で行います。</p>
                      ) : null}
                    </>
                  ) : (
                    <p>{restoreOutcome.error}</p>
                  )}
                  <button type="button" className="text-button" onClick={dismissRestoreOutcome}>
                    閉じる
                  </button>
                </div>
              ) : null}
              <dl className="settings-meta-list">
                <div>
                  <dt>最新の控え</dt>
                  <dd>{backupTime(automaticBackupStatus?.lastSuccessAt || "")}</dd>
                </div>
              </dl>
              <div className="settings-action-row">
                <Button
                  variant="primary"
                  disabled={automaticBackupBusy || !automaticBackupDirectory}
                  onClick={runAutomaticBackup}
                >
                  {automaticBackupBusy ? "処理中" : "控えを今すぐ作る"}
                </Button>
                <Button
                  variant="secondary"
                  disabled={automaticBackupBusy}
                  onClick={() => setRestoreDialogOpen(true)}
                >
                  控えから戻す
                </Button>
                {automaticBackupDirectory ? (
                  <button
                    type="button"
                    className="text-button"
                    onClick={openAutomaticBackupDirectory}
                  >
                    フォルダを開く
                  </button>
                ) : null}
              </div>
            </section>
            <section
              className="panel settings-form automatic-backup-panel"
              hidden={activeSection !== "advanced"}
            >
              <div className="settings-section-heading">
                <h2>自動バックアップ</h2>
                <IntegrationStatus
                  label={automaticBackupSummary.label}
                  tone={automaticBackupSummary.tone}
                />
              </div>
              <p className="field-help">
                起動の30秒後に、記録と画像・写真の控えを作り、古いものから入れ替えます。空の作業台は保存しません。
              </p>
              <label className="toggle">
                自動で作成
                <input
                  type="checkbox"
                  checked={automaticBackupEnabled}
                  disabled={automaticBackupBusy}
                  onChange={(event) => setAutomaticBackupEnabled(event.target.checked)}
                />
              </label>
              <label>
                保存先
                <input
                  value={automaticBackupDirectory}
                  readOnly
                  placeholder="Taskenデータ内の Backups"
                  title={automaticBackupDirectory}
                />
              </label>
              {automaticBackupChosenDirectory ? (
                <p className="field-help">
                  選んだ場所に置いています。{" "}
                  <button
                    type="button"
                    className="text-button compact"
                    disabled={automaticBackupBusy}
                    onClick={() => void resetAutomaticBackupDirectory()}
                  >
                    既定の場所に戻す
                  </button>
                </p>
              ) : automaticBackupStatus?.directorySource === "root" ? (
                <p className="field-help">
                  Tasken ルートの <code>Backups/</code> の下に、この端末の分だけを置きます。
                  {"クラウドにも写りますが、端末間同期とは別に、端末ごとに入れ替えて戻します。"}
                </p>
              ) : automaticBackupStatus?.directorySource === "app_data" && rootStatus?.root ? (
                <p className="field-help">
                  Tasken ルートのフォルダが見えないため、Taskenデータ内に置いています。
                </p>
              ) : null}
              <label>
                保持する世代数
                <input
                  type="number"
                  min="1"
                  max="20"
                  value={automaticBackupGenerations}
                  disabled={automaticBackupBusy}
                  onChange={(event) =>
                    setAutomaticBackupGenerations(
                      Math.max(1, Math.min(20, Number(event.target.value) || 1)),
                    )
                  }
                />
              </label>
              <dl className="settings-meta-list">
                <div>
                  <dt>最終成功</dt>
                  <dd>{backupTime(automaticBackupStatus?.lastSuccessAt || "")}</dd>
                </div>
                <div>
                  <dt>保存済み</dt>
                  <dd>
                    {automaticBackupStatus ? `${automaticBackupStatus.backupCount}世代` : "確認中"}
                  </dd>
                </div>
              </dl>
              {automaticBackupError ? (
                <div className="form-error">
                  <span>{automaticBackupError} 保存先を確認して、もう一度読み込んでください。</span>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setAutomaticBackupReloadToken((value) => value + 1)}
                  >
                    もう一度確認
                  </button>
                </div>
              ) : null}
              {automaticBackupStatus?.lastError ? (
                <p className="form-error">{automaticBackupStatus.lastError}</p>
              ) : null}
              <div className="settings-action-row">
                <Button
                  variant="secondary"
                  disabled={automaticBackupBusy}
                  onClick={chooseAutomaticBackupDirectory}
                >
                  保存先を選ぶ
                </Button>
                <Button
                  variant="secondary"
                  disabled={automaticBackupBusy || !automaticBackupDirectory}
                  onClick={saveAutomaticBackup}
                >
                  {automaticBackupBusy ? "処理中" : "設定を保存"}
                </Button>
              </div>
            </section>
            <section className="panel settings-form" hidden={activeSection !== "advanced"}>
              <h2>記録の数</h2>
              <p className="field-help">種類ごとの件数と日付だけを写します。中身は含みません。</p>
              <div className="settings-action-row">
                <Button variant="secondary" onClick={copyRecordCounts}>
                  記録の数をコピー
                </Button>
              </div>
            </section>
            {maintenanceCount > 0 && (
              <section className="panel settings-form" hidden={activeSection !== "advanced"}>
                <h2>手入れの記録</h2>
                <p className="field-help">
                  手入れの画面は外しました。記録は残っていて、1件ずつMarkdownに書き出せます。同じ名前のファイルは上書きしません。
                </p>
                <div className="settings-action-row">
                  <Button
                    variant="secondary"
                    disabled={maintenanceExportBusy}
                    onClick={() => void exportMaintenance()}
                  >
                    {maintenanceExportBusy ? "書き出し中" : `手入れ${maintenanceCount}件を書き出す`}
                  </Button>
                </div>
              </section>
            )}
            <section
              className="panel settings-form tasken-root-panel"
              hidden={activeSection !== "storage"}
            >
              {/* 保存先は Tasken ルート一つに集約し、配下はTaskenが自動生成する（#306・#809）。
                  ルートの外にあるものは例外として並べ、どこに何があるかを一目で分かるようにする。 */}
              <div className="settings-section-heading">
                <h2>保存先</h2>
                <IntegrationStatus label={rootSummary.label} tone={rootSummary.tone} />
              </div>
              <div className="tasken-root-card">
                <div className="tasken-root-head">
                  <strong>Tasken ルート</strong>
                  {rootStatus?.root && (
                    <select
                      className="tasken-root-kind"
                      aria-label="場所の性質"
                      value={rootStatus.kindPreference}
                      onChange={(event) => void changeTaskenRootKind(event.target.value)}
                    >
                      <option value="auto">
                        自動（
                        {rootStatus.detectedKind
                          ? TASKEN_ROOT_KIND_LABELS[rootStatus.detectedKind]
                          : "—"}
                        ）
                      </option>
                      <option value="cloud">クラウド</option>
                      <option value="nas">NAS</option>
                      <option value="local">この PC</option>
                    </select>
                  )}
                </div>
                <p className="tasken-root-path mono-value" title={artifactDirectory || undefined}>
                  {artifactDirectory || "未設定"}
                </p>
                <div className="settings-action-row">
                  <Button
                    variant={artifactDirectory || rootStatus?.candidate ? "secondary" : "primary"}
                    onClick={chooseArtifactDirectory}
                  >
                    {artifactDirectory ? "ルートを変更" : "ルートを選ぶ"}
                  </Button>
                  {artifactDirectory && (
                    <Button variant="secondary" onClick={openArtifactDirectory}>
                      フォルダを開く
                    </Button>
                  )}
                </div>
              </div>
              {/* ルートが空で同期フォルダだけある端末への候補。自動では決めない（#809）。 */}
              {rootStatus?.candidate && (
                <div className="tasken-root-candidate">
                  <div>
                    <span className="tasken-root-label">同期フォルダの親</span>
                    <p className="mono-value" title={rootStatus.candidate}>
                      {rootStatus.candidate}
                    </p>
                  </div>
                  <Button
                    variant="primary"
                    onClick={() => void setTaskenRoot(rootStatus.candidate || "")}
                  >
                    この場所をルートにする
                  </Button>
                </div>
              )}
              {rootMarkerNotice && <p className="alert-note warning">{rootMarkerNotice}</p>}
              {rootStatus && rootStatus.exceptions.length > 0 && (
                <div className="tasken-root-exceptions">
                  <h3>ルートの外</h3>
                  <ul>
                    {rootStatus.exceptions.map((entry) => (
                      <li key={`${entry.kind}:${entry.themeId || entry.path}`}>
                        <span className="tasken-root-label">
                          {taskenRootExceptionLabel(
                            entry,
                            Boolean(rootStatus.root),
                            rootStatus.sync.enabled,
                          )}
                        </span>
                        <span className="mono-value" title={entry.path}>
                          {entry.path}
                        </span>
                        {entry.kind === "sync" && rootStatus.root && rootStatus.sync.enabled && (
                          <p className="field-help">
                            全端末を新しい版にしてから、端末間同期の「Sync/ へ移す」でルートの{" "}
                            <code>Sync/</code> へ移せます。それまではこの場所のまま同期します。
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <details className="settings-detail">
                <summary>保存ルールを見る</summary>
                <div className="settings-detail-body">
                  <p className="field-help">
                    OneDrive等のTasken ルート配下に <code>Inbox/</code> と{" "}
                    <code>Themes/識別子/</code>、その中の <code>Notes|Artifacts|Exports/</code>{" "}
                    を必要時だけ自動生成します。日誌は <code>Activity/</code>
                    、新しく始める端末間同期は <code>Sync/</code>、自動の控えは{" "}
                    <code>Backups/端末/</code> に置きます。PDFは書き出すたびに場所を選び、linked
                    Artifactは元の場所のまま扱います。
                  </p>
                </div>
              </details>
            </section>
            <section
              className="panel settings-form tasken-view-panel"
              hidden={activeSection !== "storage"}
            >
              {/* View（現在形の射影）は、ルートの View/ に出す決定的な生成物（#802・#811）。
                  書き手は Workspace に 1 台だけ。View の中の射影でないファイルは消す（#850）。 */}
              <div className="settings-section-heading">
                <h2>View（現在形の射影）</h2>
              </div>
              <p className="field-help">
                Tasken の今の内容を、ドライブを読むAIが読めるMarkdownとしてルートの{" "}
                <code>View/</code> に出します。生成物なので、編集しても Tasken には戻りません。
              </p>
              <label className="toggle">
                この端末で View を書く
                <input
                  type="checkbox"
                  checked={Boolean(viewStatus?.writerEnabled)}
                  disabled={viewBusy || !viewStatus?.root}
                  onChange={(event) => void changeViewWriter(event.target.checked)}
                />
              </label>
              {viewStatus?.root && viewStatus.kind !== "cloud" && (
                <p className="field-help">
                  このルートはクラウドではないため、既定では書きません。書くときは上の設定を入れてください。
                </p>
              )}
              <dl className="settings-meta-list">
                <div>
                  <dt>書き手</dt>
                  <dd>
                    {!viewStatus?.root
                      ? "ルート未設定"
                      : viewStatus.writerState === "self"
                        ? "この端末"
                        : viewStatus.writerState === "other"
                          ? "別の端末が書いています"
                          : viewStatus.writerState === "invalid"
                            ? "台帳が読めません（書きません）"
                            : "まだ決まっていません"}
                  </dd>
                </div>
                <div>
                  <dt>最後に書いた端末</dt>
                  <dd>
                    {!viewStatus?.publisherDeviceId
                      ? "—"
                      : viewStatus.publisherDeviceId === viewStatus.deviceId
                        ? "この端末"
                        : `別の端末（${viewStatus.publisherDeviceId.slice(0, 8)}）`}
                  </dd>
                </div>
                <div>
                  <dt>最終生成</dt>
                  <dd>{viewStatus?.lastGeneratedAt || "まだありません"}</dd>
                </div>
                <div>
                  <dt>ファイル</dt>
                  <dd>{viewStatus ? `${viewStatus.fileCount} 件` : "—"}</dd>
                </div>
              </dl>
              {/* フェイルセーフで止めた理由（#851）。同期が追いつけば自動で書き直す。 */}
              {viewStatus?.lastRun?.status === "foreign-newer" && (
                <p className="alert-note warning">
                  別の端末（{viewStatus.lastRun.blockedBy?.publisherDevice.slice(0, 8) || "?"}
                  ）が、この端末より新しい内容で View を書いています。同期が追いつくまで書きません。
                </p>
              )}
              {viewStatus?.lastRun?.status === "index-unreadable" && (
                <p className="alert-note warning">
                  View の index.md
                  を読めないため、書いていません。次の保存・同期のあとに試し直します。
                </p>
              )}
              <div className="settings-action-row">
                {/* 読めない台帳は、引き継ぐ・作り直すで書き直せる（#850 のレビュー）。 */}
                {(viewStatus?.writerState === "other" || viewStatus?.writerState === "invalid") && (
                  <Button
                    variant="primary"
                    disabled={viewBusy}
                    onClick={() => void takeOverViewWriter()}
                  >
                    引き継ぐ
                  </Button>
                )}
                {/* フェイルセーフを本人の判断で飛ばす（相手の変更が届かないまま止まり続けるとき）。 */}
                {viewStatus?.lastRun?.status === "foreign-newer" && (
                  <Button
                    variant="danger"
                    disabled={viewBusy}
                    onClick={() => void rebuildView(true)}
                  >
                    この端末の内容で上書きする
                  </Button>
                )}
                {/* 書き手でない端末は「今すぐ書き出す」（書き手の端末が使えないときの補い、#851）。
                    書き手の設定も台帳の書き手も変えない。 */}
                <Button
                  variant="secondary"
                  disabled={viewBusy || !viewStatus?.root}
                  onClick={() => void rebuildView()}
                >
                  {viewWritesHere ? "作り直す" : "今すぐ書き出す"}
                </Button>
              </div>
              {viewStatus?.root && !viewWritesHere && (
                <p className="field-help">
                  今すぐ書き出すは 1 回だけです。この端末は書き手にならず、自動では書きません。
                </p>
              )}
              {viewStatus?.viewLinked && (
                <p className="field-help">
                  View のフォルダがリンク（ジャンクション）なので、View の中の片付けはしません。
                </p>
              )}
              {viewStatus && viewStatus.cleanup.length > 0 && (
                <div className="tasken-root-exceptions">
                  <h3>次の作り直しで片付けるファイル</h3>
                  <ul>
                    {viewStatus.cleanup.map((entry) => (
                      <li key={entry.path}>
                        <span className="tasken-root-label">
                          {entry.action === "remove" ? "消す（生成物）" : "Inbox へ退避"}
                        </span>
                        <span className="mono-value">{entry.path}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {viewStatus && viewStatus.recentlyMoved.length > 0 && (
                <div className="tasken-root-exceptions">
                  <h3>View から退避したファイル</h3>
                  <ul>
                    {viewStatus.recentlyMoved.slice(0, 20).map((entry) => (
                      <li key={`${entry.at}:${entry.from}`}>
                        <span className="mono-value">{entry.from}</span>
                        <span className="mono-value">→ {entry.to}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
            <section
              className="panel settings-form sync-settings-panel"
              hidden={activeSection !== "storage"}
            >
              <div className="settings-section-heading">
                <h2>端末間同期</h2>
                <span className="sync-heading-state">
                  <IntegrationStatus
                    label={syncStatus?.state === "syncing" ? "同期中" : storageStatus.label}
                    tone={syncStatus?.state === "syncing" ? "loading" : storageStatus.tone}
                  />
                  {/* 最後に相手へ届いた時刻は、丸い日付印と横の古さで言う。 */}
                  {lastSyncedAt && <StampLine label="届いた" at={lastSyncedAt} />}
                </span>
              </div>
              <p className="field-help">
                各端末のSQLiteはローカルに保ち、変更とNote内のMarkdown画像を交換します。
              </p>
              <details className="settings-detail">
                <summary>同期の詳細</summary>
                <div className="settings-detail-body">
                  <p className="field-help">
                    選択したOneDriveまたは共有フォルダを使います。画像は各端末にも写しを置くため、同期後はつながらない時でも表示できます。
                  </p>
                </div>
              </details>
              <dl className="settings-meta-list">
                <div>
                  <dt>同期先</dt>
                  <dd title={syncStatus?.directory}>
                    {syncStatus?.directory || "未設定"}
                    {/* 2 段階移行の前半（#844）。ルートがあるのに外の同期フォルダを使っている。 */}
                    {syncStatus?.directory && rootStatus?.sync.source === "legacy" && (
                      <span className="tasken-root-label sync-legacy-label">旧同期フォルダ</span>
                    )}
                  </dd>
                </div>
                {!lastSyncedAt && (
                  <div>
                    <dt>最終同期</dt>
                    <dd>まだありません</dd>
                  </div>
                )}
                <div>
                  <dt>端末</dt>
                  <dd className="mono-value">
                    {syncStatus?.deviceId ? syncStatus.deviceId.slice(0, 8) : "—"}
                  </dd>
                </div>
                <div>
                  <dt>Markdown画像</dt>
                  <dd>
                    {syncStatus ? `${syncStatus.markdownImageCount}件` : "—"}
                    {syncStatus &&
                    (syncStatus.lastMarkdownImagesPublished ||
                      syncStatus.lastMarkdownImagesReceived)
                      ? `（送信 ${syncStatus.lastMarkdownImagesPublished}・受信 ${syncStatus.lastMarkdownImagesReceived}）`
                      : ""}
                  </dd>
                </div>
              </dl>
              {/* まだ共有フォルダへ出ていない変更。待てば送る物は割印だけ、本人が直す物は割印と「!」で、理由を添える。 */}
              {syncStatus && syncStatus.pendingCount > 0 ? (
                <UnsentRow
                  count={syncStatus.pendingCount}
                  fixReason={syncStatus.lastError || undefined}
                />
              ) : (
                syncStatus?.lastError && (
                  <p className="form-error">同期エラー: {syncStatus.lastError}</p>
                )
              )}
              {syncStatus?.waitingFor && (
                <p className="field-help">
                  相手端末 {syncStatus.waitingFor.deviceId.slice(0, 8)} の差分{" "}
                  {String(syncStatus.waitingFor.sequence).padStart(12, "0")}{" "}
                  の到着を待っています。OneDriveの同期完了後に「今すぐ同期」を実行してください。送信側のTaskenが起動していれば、欠けた差分は自動で書き戻されます。
                </p>
              )}
              {syncStatus?.waitingImage && (
                <p className="field-help">
                  画像 {syncStatus.waitingImage.fileName.slice(0, 8)}…
                  の到着を待っています。OneDriveの同期完了後に「今すぐ同期」を実行してください。
                </p>
              )}
              {/* 待ちを Task に写せていない時だけ（#755 束7）。待ちの画面は外したので、ここで知らせる。 */}
              {syncStatus?.unconvertedWaitings && (
                <p className="field-help">
                  写していない待ち {syncStatus.unconvertedWaitings.count} 件：
                  {UNCONVERTED_WAITING_REASONS[syncStatus.unconvertedWaitings.reason]}
                </p>
              )}
              {syncStatus && syncStatus.lastAutoRepublished > 0 && (
                <p className="field-help">
                  欠けた同期差分を{syncStatus.lastAutoRepublished}
                  件自動で書き戻しました。共有フォルダの同期後に参加側で「今すぐ同期」を実行してください。
                </p>
              )}
              <div className="settings-action-row">
                {/* 新しく始める端末は、ルートの Sync/ をそのまま使える（#844）。 */}
                {rootStatus?.sync.source === "root_default" && (
                  <Button
                    variant="primary"
                    disabled={syncBusy}
                    onClick={() => void chooseSyncDirectory(rootStatus.sync.path)}
                  >
                    ルートの Sync/ で始める
                  </Button>
                )}
                <Button
                  variant="secondary"
                  disabled={syncBusy}
                  onClick={() => void chooseSyncDirectory()}
                >
                  {syncStatus?.directory
                    ? "同期先を変更"
                    : rootStatus?.sync.source === "root_default"
                      ? "別の場所を選ぶ"
                      : "同期先を選ぶ"}
                </Button>
                {syncStatus?.enabled && (
                  <>
                    <Button variant="primary" disabled={syncBusy} onClick={runSharedSync}>
                      {syncBusy ? "同期中" : "今すぐ同期"}
                    </Button>
                    <Button variant="secondary" disabled={syncBusy} onClick={republishSharedSync}>
                      差分を再公開
                    </Button>
                    {rootStatus?.syncDefaultPath &&
                      syncStatus.directory !== rootStatus.syncDefaultPath && (
                        <Button
                          variant="secondary"
                          disabled={syncBusy}
                          onClick={relocateSharedSync}
                        >
                          Sync/ へ移す
                        </Button>
                      )}
                    <button className="text-button" disabled={syncBusy} onClick={disableSharedSync}>
                      停止
                    </button>
                  </>
                )}
              </div>
              <details className="settings-detail">
                <summary>うまくいかないとき</summary>
                <div className="settings-detail-body">
                  <p className="field-help">
                    差分や画像の到着待ちは、OneDriveの同期完了後に「今すぐ同期」で直ることがほとんどです。送信側のTaskenが起動していれば、欠けた差分は自動で書き戻されます。
                  </p>
                  <p className="field-help">参加し直すときの手順</p>
                  <ol className="field-help">
                    <li>1. データがある端末で「差分を再公開」し、OneDriveの同期完了を待つ。</li>
                    <li>2. 作り直す端末で「Advanced」の「控えを今すぐ作る」を押す。</li>
                    <li>3. 作り直す端末で同期を「停止」し、Taskenを終了する。</li>
                    <li>4. 作り直す端末の %APPDATA%\tasken を削除せず名前変更で退避する。</li>
                    <li>5. 空のTaskenで同じ同期フォルダを選び、「今すぐ同期」する。</li>
                  </ol>
                  <p className="field-help">
                    同期フォルダ内の tasken-sync.json や devices/
                    は消さないでください。SQLite本体も共有フォルダへ置きません。
                  </p>
                  <div className="settings-action-row">
                    <Button
                      variant="secondary"
                      disabled={syncBusy || !syncStatus?.directory}
                      onClick={openSyncDirectory}
                    >
                      同期フォルダを開く
                    </Button>
                  </div>
                </div>
              </details>
            </section>
            <ConnectionsPanel
              hidden={activeSection !== "connections"}
              syncStatus={syncStatus}
              mobileDevices={mobileGateway?.devices || []}
              aiDirectWriteEnabled={aiDirectWriteEnabled}
              viewStatus={viewStatus}
              backupStatus={automaticBackupStatus}
              otherBusy={syncBusy || automaticBackupBusy}
              onStop={stopConnection}
            />
            <section className="panel settings-form" hidden={activeSection !== "mobile"}>
              <div className="settings-section-heading">
                <h2>Android Companion</h2>
                <IntegrationStatus
                  label={
                    mobileGateway?.status === "ready"
                      ? "稼働中"
                      : mobileGatewayState === "loading"
                        ? "確認中"
                        : "停止"
                  }
                  tone={
                    mobileGateway?.status === "ready"
                      ? "normal"
                      : mobileGatewayState === "loading"
                        ? "loading"
                        : "attention"
                  }
                />
              </div>
              {mobileGatewayState === "error" ? (
                <p className="form-error">{mobileGatewayError}</p>
              ) : null}
              <dl className="settings-meta-list">
                <div>
                  <dt>Local endpoint</dt>
                  <dd className="mono-value">{mobileGateway?.localOrigin || "確認中"}</dd>
                </div>
                <div>
                  <dt>起動</dt>
                  <dd>
                    {mobileGateway?.startedAt ? backupTime(mobileGateway.startedAt) : "停止中"}
                  </dd>
                </div>
                <div>
                  <dt>最終リクエスト</dt>
                  <dd>
                    {mobileGateway?.latestRequest
                      ? `${mobileGateway.latestRequest.status} · ${mobileGateway.latestRequest.method} ${mobileGateway.latestRequest.path}`
                      : "未受信"}
                  </dd>
                </div>
              </dl>
              <div className="settings-action-row">
                <Button
                  variant="primary"
                  disabled={mobileGateway?.status !== "ready"}
                  onClick={issueMobilePairing}
                >
                  Androidを追加
                </Button>
                <Button variant="secondary" onClick={loadMobileGateway}>
                  状態を更新
                </Button>
              </div>
              {mobilePairing ? (
                <div className="settings-detail-body" aria-live="polite">
                  <strong>Pairing code</strong>
                  <p className="mono-value">{mobilePairing.code}</p>
                  <p className="field-help">
                    {backupTime(mobilePairing.expiresAt)}まで・1回のみ有効です。
                  </p>
                  <div className="settings-action-row">
                    <Button variant="secondary" onClick={copyMobilePairingCode}>
                      コードをコピー
                    </Button>
                    <button type="button" className="text-button" onClick={cancelMobilePairing}>
                      取り消す
                    </button>
                  </div>
                </div>
              ) : null}
            </section>
            <section className="panel settings-form" hidden={activeSection !== "mobile"}>
              <h2>接続済み端末</h2>
              {mobileGateway?.devices.length ? (
                <div className="settings-list">
                  {mobileGateway.devices.map((device) => (
                    <div className="settings-list-row" key={device.id}>
                      <div>
                        <strong>{device.label}</strong>
                        <p className="field-help">
                          {device.revokedAt
                            ? `失効 ${backupTime(device.revokedAt)}`
                            : device.lastSeenAt
                              ? `最終接続 ${backupTime(device.lastSeenAt)}`
                              : "未接続"}
                        </p>
                      </div>
                      {!device.revokedAt ? (
                        <Button
                          variant="danger"
                          onClick={() => revokeMobileDevice(device.id, device.label)}
                        >
                          失効
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="field-help">接続済みのAndroid端末はありません。</p>
              )}
            </section>

            <section
              className="panel settings-form mcp-settings-panel"
              hidden={activeSection !== "ai-mcp"}
            >
              <div className="settings-section-heading">
                <h2>MCP Bridge</h2>
                <IntegrationStatus label={mcpSummary.label} tone={mcpSummary.tone} />
              </div>
              <p className="field-help">
                AI書き込みの既定は「直接書き込み＋AI印」です。入った項目はAI印で見分けられ、Activityから取り消せます。
              </p>
              <label className="toggle">
                ローカルのAIに直接の書き込みを許す
                <input
                  type="checkbox"
                  checked={aiDirectWriteEnabled}
                  disabled={aiDirectWriteBusy}
                  onChange={(event) => void updateAiDirectWrite(event.target.checked)}
                />
              </label>
              <p className="field-help">
                Claude
                CodeなどこのPCのAIが、Task・Note・Documentの作成と編集、Taskの完了・削除、作業の記録を承認なしで直接行えます。すべての作成・変更はActivityに残り、その場で修正・削除・取り消しできます。
              </p>
              <dl className="settings-meta-list">
                <div>
                  <dt>起動</dt>
                  <dd
                    className="mono-value"
                    title={mcpInfo ? `${mcpInfo.command} ${mcpInfo.args.join(" ")}` : ""}
                  >
                    {mcpInfo ? `${mcpInfo.command} ${mcpInfo.args.join(" ")}` : "読込中"}
                  </dd>
                </div>
                <div>
                  <dt>Pending Proposal</dt>
                  <dd>{mcpInfo?.pendingProposalCount || 0}件</dd>
                </div>
                <div>
                  <dt>Core</dt>
                  <dd>
                    {mcpInfo?.coreStatus === "available"
                      ? "接続済み"
                      : mcpInfo?.coreStatus === "unavailable"
                        ? "接続エラー"
                        : "未確認"}
                  </dd>
                </div>
                <div>
                  <dt>AIの書き込み</dt>
                  <dd>
                    {mcpInfo?.coreWriteProfile === "full"
                      ? aiDirectWriteEnabled
                        ? "直接書き込み＋AI印（Task・Note・Documentの作成/編集・作業記録・取り消し）"
                        : "読み取り・作業記録のみ（直接書き込みは無効）"
                      : mcpInfo?.coreWriteProfile === "proposals"
                        ? "Text Proposal（近況の投稿・Note案・Task案・作業報告）のみ受け付ける"
                        : mcpInfo?.coreWriteProfile === "read-only"
                          ? "読み取りのみ（書き込みは公開していない）"
                          : mcpInfo?.coreWriteProfile === "partial"
                            ? "一部だけ公開（上書き可能な構成ではない）"
                            : "未確認"}
                  </dd>
                </div>
                {mcpInfo?.coreApiVersion && (
                  <div>
                    <dt>API / Capabilities</dt>
                    <dd>
                      {mcpInfo.coreApiVersion} / {mcpInfo.coreCapabilityCount || 0}
                    </dd>
                  </div>
                )}
                {mcpInfo?.latestProposalId && (
                  <div>
                    <dt>Latest Proposal</dt>
                    <dd className="mono-value" title={mcpInfo.latestProposalId}>
                      {mcpInfo.latestProposalId}
                      {mcpInfo.latestProposalAt ? ` · ${backupTime(mcpInfo.latestProposalAt)}` : ""}
                    </dd>
                  </div>
                )}
              </dl>
              {mcpInfo?.coreNextAction && (
                <p className="alert-note warning">
                  {mcpInfo.coreErrorCode}: {mcpInfo.coreErrorMessage} {mcpInfo.coreNextAction}
                </p>
              )}
              <div className="settings-action-row">
                <Button variant="secondary" disabled={!mcpInfo} onClick={copyMcpConfig}>
                  接続設定をコピー
                </Button>
                <Button variant="secondary" disabled={mcpBusy} onClick={() => void reloadMcpInfo()}>
                  {mcpBusy ? "確認中" : "状態を再確認"}
                </Button>
              </div>
            </section>
            <section
              className="panel settings-form update-panel"
              hidden={activeSection !== "advanced"}
            >
              <h2>更新</h2>
              <dl className="settings-meta-list">
                <div>
                  <dt>現在</dt>
                  <dd>{updateInfo?.currentVersion || "確認後に表示"}</dd>
                </div>
                <div>
                  <dt>状態</dt>
                  <dd>{updateStatusLabel}</dd>
                </div>
                {updateInfo?.publishedAt && (
                  <div>
                    <dt>公開日</dt>
                    <dd>
                      {new Date(updateInfo.publishedAt).toLocaleString("ja-JP", {
                        dateStyle: "short",
                        timeStyle: "short",
                      })}
                    </dd>
                  </div>
                )}
              </dl>
              <div className="settings-action-row">
                <Button variant="secondary" disabled={checkingUpdate} onClick={checkForUpdates}>
                  {checkingUpdate ? "確認中" : "更新を確認"}
                </Button>
                <Button variant="primary" onClick={openReleasePage}>
                  Releaseを開く
                </Button>
              </div>
            </section>
          </div>
        </div>
      </div>
      {syncStatus && syncStatus.conflicts.length > 0 && activeSection === "storage" && (
        <section className="panel sync-conflict-panel">
          <div className="section-heading">
            <h2>同期の競合</h2>
            <span>{syncStatus.conflicts.length}件</span>
          </div>
          <p className="field-help">
            同じデータが両端末で変更されています。残す内容を選んでください。
          </p>
          {syncStatus.conflicts.map((conflict) => (
            <div className="sync-conflict-row" key={conflict.id}>
              <div className="sync-conflict-title">
                <strong>{entityTitle(conflict.entityType, conflict.local)}</strong>
                <small>
                  {conflict.entityType} / 相手端末 {conflict.incomingDeviceId.slice(0, 8)}
                </small>
              </div>
              <div className="sync-conflict-choice">
                <div>
                  <span>この端末</span>
                  <strong>{entityTitle(conflict.entityType, conflict.local)}</strong>
                  <small>
                    {conflict.local.updated_at
                      ? new Date(String(conflict.local.updated_at)).toLocaleString("ja-JP")
                      : "更新時刻なし"}
                  </small>
                  <Button
                    variant="secondary"
                    disabled={syncBusy}
                    onClick={() => resolveSyncConflict(conflict.id, "local")}
                  >
                    こちらを残す
                  </Button>
                </div>
                <div>
                  <span>相手端末</span>
                  <strong>{entityTitle(conflict.entityType, conflict.incoming)}</strong>
                  <small>
                    {conflict.incoming.updated_at
                      ? new Date(String(conflict.incoming.updated_at)).toLocaleString("ja-JP")
                      : "更新時刻なし"}
                  </small>
                  <Button
                    variant="secondary"
                    disabled={syncBusy}
                    onClick={() => resolveSyncConflict(conflict.id, "incoming")}
                  >
                    こちらを残す
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </section>
      )}
      {/* 設定フォームの label の並び（2列）を受けないよう、フォームの外に置く。 */}
      <RestoreBackupDialog open={restoreDialogOpen} close={() => setRestoreDialogOpen(false)} />
    </div>
  );
}
