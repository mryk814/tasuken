import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconAlertTriangle, IconCheck, IconX } from "@tabler/icons-react";

import { workspaceApi } from "../../../services/workspaceApi";
import { gitWorklogApi } from "../../../services/gitWorklogApi";
import type {
  AutomaticSnapshotBackupStatus,
  ConnectionsSnapshot,
  GitWorklogStatus,
  SharedSyncStatus,
  TaskenViewStatus,
} from "../../../../../shared/ipc/contracts";
import type { MobileGatewayDevice } from "../../../../../shared/mobileGatewayIpc";
import { buildConnectionRows } from "../../../../../shared/connectionRows.mjs";
import { relativeTimeJa } from "../../../../../shared/connectionFreshness.mjs";
import { Button } from "./common";
import "./ConnectionsPanel.css";

/**
 * つなぎ先の 1 枚（#840）。端末・AI・出力先を同じ 5 列で並べる。
 * 行の中身と鮮度の判定は src/shared/connectionRows.mjs が決める。ここは並べて、止める操作を
 * すでにある切り替えへ渡すだけ。
 */

type Tone = "ok" | "neutral" | "warning" | "error";

export type ConnectionStopAction =
  "sync-disable" | "mobile-revoke" | "view-writer-off" | "backup-off" | "activity-export-off";

interface ConnectionRow {
  id: string;
  kind: "device" | "ai" | "output";
  kindLabel: string;
  name: string;
  detail: string;
  primary: boolean;
  self: boolean;
  can: string;
  lastSeenAt: string | null;
  freshness: { state: string; tone: Tone; elapsedMs: number | null };
  backlog: number | null;
  backlogLabel: string;
  stop: {
    action: ConnectionStopAction | null;
    target?: string;
    label: string;
    disabled: boolean;
    reason: string;
  } | null;
}

// 同期フォルダ（NAS のこともある）を読むので、開いている間だけ、ゆっくり読み直す。
const REFRESH_MS = 30_000;

// 鮮度の状態の呼び名。端末は「来た」、AI・出力先は「動いた」で言い分ける。
function freshnessLabel(row: ConnectionRow): string {
  switch (row.freshness.state) {
    case "active":
      return "稼働中";
    case "unresponsive":
      return "応答なし";
    case "stopped":
      return "停止";
    case "seen":
      return "接続済み";
    case "stale":
      return "同期が古い";
    case "never":
      return row.kind === "device" ? "未接続" : "未実行";
    case "waiting":
      return "待機中";
    case "failed":
      return "失敗";
    case "off":
      return "オフ";
    default:
      return "";
  }
}

function FreshnessBadge({ row }: { row: ConnectionRow }) {
  const label = freshnessLabel(row);
  if (!label) return <span className="connections-none">—</span>;
  const tone = row.freshness.tone;
  const Icon = tone === "ok" ? IconCheck : tone === "warning" ? IconAlertTriangle : IconX;
  return (
    <span className={`connections-badge is-${tone}`}>
      {tone === "neutral" ? (
        <span className="connections-badge-dot" aria-hidden="true" />
      ) : (
        <Icon size={13} stroke={2} aria-hidden="true" />
      )}
      {label}
    </span>
  );
}

/**
 * 本体の引っ越し（#843）の操作。本体でない端末に「この端末を本体にする」を出し、本体が応答しない時
 * だけ強制昇格を足す。途中の間は何を待っているかを出す。本体の端末では、引っ越しの途中だけ出す。
 */
function HandoverControls({
  status,
  busy,
  onAction,
}: {
  status: SharedSyncStatus | null;
  busy: boolean;
  onAction: (kind: "request" | "force" | "cancel") => void;
}) {
  if (!status?.enabled) return null;
  const reason = status.authority.reason;
  const handover = status.handover;
  if (handover?.state === "frozen" || (reason === "designated" && handover?.state !== "none")) {
    return (
      <div className="connections-handover is-progress" role="status">
        <span className="connections-handover-text">
          {handover?.state === "frozen"
            ? "本体の引っ越しの途中です。新しい本体に移るまで、この端末は確定を止めています。"
            : handover?.waiting || "本体の引っ越しの依頼を受けています。"}
        </span>
        <span className="connections-handover-actions">
          <Button variant="secondary" compact disabled={busy} onClick={() => onAction("cancel")}>
            引っ越しを取りやめる
          </Button>
        </span>
      </div>
    );
  }
  if (reason !== "other" && reason !== "undesignated") return null;
  const requested = handover?.state === "requested";
  const elsewhere = handover?.state === "requested-by-other";
  return (
    <div className="connections-handover">
      <span className="connections-handover-text">
        {reason === "undesignated"
          ? "本体がまだ決まっていません。"
          : requested
            ? handover.waiting || "本体の引っ越しを依頼しました。"
            : elsewhere
              ? "ほかの端末への本体の引っ越しの途中です。"
              : status.primaryOffline
                ? "本体が応答していません。"
                : ""}
        {handover?.error && <span className="connections-error"> {handover.error}</span>}
      </span>
      <span className="connections-handover-actions">
        {!requested && !elsewhere && (
          <Button variant="secondary" compact disabled={busy} onClick={() => onAction("request")}>
            この端末を本体にする
          </Button>
        )}
        {(requested || elsewhere) && (
          <Button variant="secondary" compact disabled={busy} onClick={() => onAction("cancel")}>
            {requested ? "依頼を取り下げる" : "引っ越しを取りやめる"}
          </Button>
        )}
        {reason === "other" && (status.primaryOffline || requested) && (
          <Button variant="danger" compact disabled={busy} onClick={() => onAction("force")}>
            待たずに本体にする
          </Button>
        )}
      </span>
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ConnectionsPanel({
  hidden,
  syncStatus,
  mobileDevices,
  aiDirectWriteEnabled,
  viewStatus,
  backupStatus,
  otherBusy,
  onStop,
}: {
  hidden: boolean;
  syncStatus: SharedSyncStatus | null;
  mobileDevices: MobileGatewayDevice[];
  aiDirectWriteEnabled: boolean;
  viewStatus: TaskenViewStatus | null;
  backupStatus: AutomaticSnapshotBackupStatus | null;
  /** ほかの節で同期・控えを操作している最中。止めた操作が後から黙って打ち消されないよう待たせる。 */
  otherBusy: boolean;
  /** すでにある切り替えで止める。確かめる問いと結果の知らせは呼ばれた側が出す。 */
  onStop: (action: ConnectionStopAction, target: string, name: string) => Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<ConnectionsSnapshot | null>(null);
  const [gitWorklog, setGitWorklog] = useState<GitWorklogStatus | null>(null);
  const [activityExport, setActivityExport] = useState<{ time: string; lastDate: string } | null>(
    null,
  );
  const [now, setNow] = useState(() => Date.now());
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busyRow, setBusyRow] = useState("");

  const reloadOnce = useCallback(async () => {
    // 1 つが読めなくても、読めた分の行は出す。
    const [nextSnapshot, nextGitWorklog, time, lastDate] = await Promise.allSettled([
      workspaceApi.connectionsSnapshot(),
      gitWorklogApi.status(),
      workspaceApi.getPreference("activityLogAutoExportTime"),
      workspaceApi.getPreference("activityLogLastAutoExportDate"),
    ]);
    if (nextSnapshot.status === "fulfilled") {
      setSnapshot(nextSnapshot.value);
      setLoadError("");
    } else {
      setLoadError(
        `同期の端末と AI の一覧を読めませんでした。${errorMessage(nextSnapshot.reason)}`,
      );
    }
    if (nextGitWorklog.status === "fulfilled") setGitWorklog(nextGitWorklog.value);
    if (time.status === "fulfilled") {
      setActivityExport({
        time: typeof time.value === "string" ? time.value : "",
        lastDate:
          lastDate.status === "fulfilled" && typeof lastDate.value === "string"
            ? lastDate.value
            : "",
      });
    }
    setNow(Date.now());
  }, []);

  // 同期フォルダが遅い（落ちた NAS・遅い SMB）と 1 回の読み取りが 30 秒を超えうる。
  // 前の回が終わる前に次を出さない（読み取りを重ねず、古い結果で新しい結果を上書きしない）。
  // 走っている間に頼まれた分（止めた直後など）は、終わった後にもう 1 回だけ読む。
  const reloading = useRef(false);
  const reloadAgain = useRef(false);
  const reload = useCallback(async () => {
    if (reloading.current) {
      reloadAgain.current = true;
      return;
    }
    reloading.current = true;
    try {
      do {
        reloadAgain.current = false;
        await reloadOnce();
      } while (reloadAgain.current);
    } finally {
      reloading.current = false;
    }
  }, [reloadOnce]);

  useEffect(() => {
    if (hidden) return;
    void reload();
    const timer = window.setInterval(() => {
      // ウィンドウが隠れている間は、同期フォルダを読みに行かない。
      if (!document.hidden) void reload();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [hidden, reload]);

  const rows = useMemo(
    () =>
      buildConnectionRows({
        now,
        sync: syncStatus,
        peers: snapshot?.peers || [],
        mobileDevices,
        aiWriters: snapshot?.aiWriters || [],
        aiDirectWriteEnabled,
        // ルートが無ければ View は出せない。止めている出力先として並べない。
        view: viewStatus?.root ? viewStatus : null,
        backup: backupStatus,
        gitWorklog,
        activityExport,
      }) as ConnectionRow[],
    [
      now,
      syncStatus,
      snapshot,
      mobileDevices,
      aiDirectWriteEnabled,
      viewStatus,
      backupStatus,
      gitWorklog,
      activityExport,
    ],
  );

  const [handoverBusy, setHandoverBusy] = useState(false);
  // 本体の引っ越し（#843）。控えを取ってから動くので、押した後は数秒かかることがある。
  async function handover(kind: "request" | "force" | "cancel") {
    if (handoverBusy) return;
    if (
      kind === "force" &&
      !window.confirm(
        "今の本体を待たずに、この端末を本体にします。控えを取ってから切り替えます。今の本体が後で戻っても、自動で本体でなくなります。",
      )
    )
      return;
    setHandoverBusy(true);
    setActionError("");
    try {
      if (kind === "cancel") await workspaceApi.sharedSyncCancelHandover();
      else await workspaceApi.sharedSyncHandover(kind === "force");
    } catch (error) {
      setActionError(`本体の引っ越しを進められませんでした。${errorMessage(error)}`);
    } finally {
      setHandoverBusy(false);
      await reload();
    }
  }

  async function stop(row: ConnectionRow) {
    const action = row.stop?.action;
    if (!action || busyRow) return;
    setBusyRow(row.id);
    setActionError("");
    try {
      if (action === "activity-export-off") {
        await workspaceApi.setPreference("activityLogAutoExportTime", "");
      } else {
        await onStop(action, row.stop?.target || "", row.name);
      }
    } catch (error) {
      setActionError(`「${row.name}」を止められませんでした。${errorMessage(error)}`);
    } finally {
      setBusyRow("");
      await reload();
    }
  }

  return (
    <section className="panel settings-form connections-panel" hidden={hidden}>
      <div className="settings-section-heading">
        <h2>つなぎ先</h2>
      </div>
      <HandoverControls status={syncStatus} busy={handoverBusy} onAction={handover} />
      {loadError && (
        <p className="connections-error" role="alert">
          {loadError}
        </p>
      )}
      {actionError && (
        <p className="connections-error" role="alert">
          {actionError}
        </p>
      )}
      {rows.length === 0 ? (
        <p className="field-help">{snapshot ? "つなぎ先はまだありません。" : "確認中…"}</p>
      ) : (
        <div className="connections-table" role="table" aria-label="つなぎ先">
          <div className="connections-row connections-head" role="row">
            <span role="columnheader">名前</span>
            <span role="columnheader">できること</span>
            <span role="columnheader">鮮度</span>
            <span role="columnheader">滞留数</span>
            <span role="columnheader">止める</span>
          </div>
          {rows.map((row) => {
            const alarm = row.primary && row.freshness.tone === "error";
            // 止めている出力先は、鮮度の欄の「オフ」で分かる。同じことを名前の下に重ねない。
            const detail = row.freshness.state === "off" ? "" : row.detail;
            return (
              <div
                key={row.id}
                className={`connections-row${alarm ? " is-alarm" : ""}`}
                role="row"
                data-kind={row.kind}
              >
                <div className="connections-name" role="cell">
                  <span className="connections-kind">{row.kindLabel}</span>
                  <span className="connections-name-text">
                    <strong>{row.name}</strong>
                    {row.primary && <span className="connections-primary">本体</span>}
                    {detail && <small>{detail}</small>}
                  </span>
                </div>
                <div className="connections-can" role="cell">
                  {row.can}
                </div>
                <div className="connections-fresh" role="cell">
                  <FreshnessBadge row={row} />
                  {row.lastSeenAt && row.freshness.elapsedMs !== null && (
                    <time
                      dateTime={row.lastSeenAt}
                      title={new Date(row.lastSeenAt).toLocaleString("ja-JP")}
                    >
                      {relativeTimeJa(row.freshness.elapsedMs)}
                    </time>
                  )}
                </div>
                <div className="connections-backlog" role="cell">
                  {row.backlog === null ? (
                    <span className="connections-none">—</span>
                  ) : (
                    <span className={row.backlog > 0 ? "is-waiting" : ""}>
                      <b>{row.backlog}</b>
                      {row.backlogLabel && <small>{row.backlogLabel}</small>}
                    </span>
                  )}
                </div>
                <div className="connections-stop" role="cell">
                  {row.stop ? (
                    <>
                      <Button
                        variant="secondary"
                        compact
                        disabled={row.stop.disabled || Boolean(busyRow) || otherBusy}
                        title={row.stop.reason || undefined}
                        onClick={() => void stop(row)}
                      >
                        {row.stop.label}
                      </Button>
                      {row.stop.disabled && row.stop.reason && <small>{row.stop.reason}</small>}
                    </>
                  ) : (
                    <span className="connections-none">—</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
