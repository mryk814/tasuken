import { connectionFreshness } from "./connectionFreshness.mjs";

/**
 * つなぎ先の 1 枚（#754 設計の確定 3・#840）の行を作る。端末・AI・出力先を同じ列で並べる。
 * 列：名前（種類・本体の印）／できること／鮮度と最後に来た時刻／滞留数／止める操作。
 *
 * 値はすでにある口（同期・Mobile Gateway・View・自動の控え・git 作業ログ・作業記録の
 * 書き出し）から読むだけで、つなぎ先のための保存は足さない。止める操作も、すでにある
 * 切り替え（同期を切る・端末の失効・View を書かない・控えを止める・書き出しを止める）だけを使う。
 * 本体の行は止められない（止めると全員の確定が止まる）。引っ越し（#843）を案内する。
 */

const SHORT_ID = 8;

function shortId(id) {
  return String(id || "").slice(0, SHORT_ID);
}

/** @param {string | null | undefined} value */
function text(value) {
  return typeof value === "string" ? value : "";
}

function deviceRuntimeLabel(runtime) {
  if (runtime === "headless") return "Headless";
  if (runtime === "desktop") return "Desktop";
  return "";
}

const AI_CLIENT_LABELS = Object.freeze({
  claude_code: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
});

/**
 * @param {{
 *   now: number,
 *   sync: { enabled: boolean, deviceId: string, pendingCount: number,
 *           authority: { primary: boolean, reason: string, primaryDeviceId: string } } | null,
 *   peers: Array<{ deviceId: string, self: boolean, runtime: string | null,
 *                  publishedThrough: number | null, at: string | null, receivedThrough: number | null }>,
 *   mobileDevices: Array<{ id: string, label: string, scopes: string[], lastSeenAt: string, revokedAt: string }>,
 *   aiWriters: Array<{ clientKind: string, writtenBy: string, clientLabel: string | null, lastAt: string, count: number }>,
 *   aiDirectWriteEnabled: boolean,
 *   view: { writerEnabled: boolean, lastGeneratedAt?: string, lastRun: { at: string, status: string, failures?: number, error?: string } | null } | null,
 *   backup: { enabled: boolean, lastAttemptAt: string, lastSuccessAt: string, lastError: string } | null,
 *   gitWorklog: { configured: boolean, lastRun: { finishedAt: string, targets: Array<{ outcome: string }> } | null } | null,
 *   activityExport: { time: string, lastDate: string } | null,
 * }} input
 */
export function buildConnectionRows(input) {
  const { now } = input;
  return [
    ...deviceRows(input, now),
    ...mobileRows(input.mobileDevices || [], now),
    ...aiRows(input.aiWriters || [], input.aiDirectWriteEnabled, now),
    ...outputRows(input, now),
  ];
}

function deviceRows({ sync, peers }, now) {
  if (!sync?.enabled) return [];
  const authority = sync.authority;
  const primaryId = authority?.primaryDeviceId || "";
  const list = [...(peers || [])];
  if (!list.some((peer) => peer.self)) list.unshift(selfOnly(sync));
  return list.map((peer) => {
    const primary = Boolean(primaryId) && peer.deviceId === primaryId;
    const runtime = deviceRuntimeLabel(peer.runtime);
    const backlog = peer.self
      ? Number(sync.pendingCount || 0)
      : peer.publishedThrough !== null && peer.receivedThrough !== null
        ? Math.max(0, peer.publishedThrough - peer.receivedThrough)
        : null;
    return {
      id: `device:${peer.deviceId}`,
      kind: "device",
      kindLabel: "端末",
      name: peer.self
        ? "この端末"
        : runtime
          ? `${runtime} ${shortId(peer.deviceId)}`
          : shortId(peer.deviceId),
      // 本体が競合の候補を保留していたら、本人が選ぶまで確定しない分があることを添える（#842）。
      detail: [
        peer.self ? [runtime, shortId(peer.deviceId)].filter(Boolean).join(" ") : "",
        primary && peer.heldForConflict > 0 ? `競合の選択待ち ${peer.heldForConflict} 件` : "",
      ]
        .filter(Boolean)
        .join(" ・ "),
      primary,
      self: peer.self,
      can: primary ? "採番・確定" : "読み書き",
      lastSeenAt: peer.self ? null : peer.at,
      // 自分の行は「最後に来た」が意味を持たない。鮮度は他の端末から見た値なので出さない。
      freshness: peer.self
        ? { state: "self", tone: "neutral", elapsedMs: null }
        : connectionFreshness({ kind: "device", primary, lastSeenAt: peer.at, now }),
      backlog,
      backlogLabel: peer.self ? "未送信" : "未取り込み",
      stop: primary
        ? {
            action: null,
            label: "止める",
            disabled: true,
            reason: "本体は止められません。止めるには本体の引っ越しが必要です。",
          }
        : peer.self
          ? { action: "sync-disable", label: "同期を止める", disabled: false, reason: "" }
          : null,
    };
  });
}

function selfOnly(sync) {
  return {
    deviceId: sync.deviceId,
    self: true,
    runtime: "desktop",
    publishedThrough: null,
    at: null,
    receivedThrough: null,
  };
}

function mobileRows(devices, now) {
  return devices
    .filter((device) => !device.revokedAt)
    .map((device) => {
      const writes = (device.scopes || []).some((scope) => scope.endsWith("-write"));
      return {
        id: `mobile:${device.id}`,
        kind: "device",
        kindLabel: "端末",
        name: text(device.label) || "Android",
        detail: "Android",
        primary: false,
        self: false,
        can: writes ? "読み書き" : "読み取り",
        lastSeenAt: text(device.lastSeenAt) || null,
        freshness: connectionFreshness({
          kind: "device",
          primary: false,
          lastSeenAt: text(device.lastSeenAt) || null,
          now,
        }),
        backlog: null,
        backlogLabel: "",
        stop: {
          action: "mobile-revoke",
          target: device.id,
          label: "失効",
          disabled: false,
          reason: "",
        },
      };
    });
}

function aiRows(writers, aiDirectWriteEnabled, now) {
  return writers.map((writer) => {
    const name =
      text(writer.clientLabel) ||
      AI_CLIENT_LABELS[writer.clientKind] ||
      text(writer.clientKind) ||
      "AI";
    return {
      id: `ai:${writer.clientKind}:${writer.writtenBy}`,
      kind: "ai",
      kindLabel: "AI",
      name,
      detail: writer.writtenBy && writer.writtenBy !== writer.clientKind ? writer.writtenBy : "",
      primary: false,
      self: false,
      can: aiDirectWriteEnabled ? "読み書き" : "読み取り・案",
      lastSeenAt: text(writer.lastAt) || null,
      // 記録が残っているのは書けた回だけ。失敗は記録に残らないので、ここでは成功として数える。
      freshness: connectionFreshness({
        kind: "ai",
        lastSeenAt: text(writer.lastAt) || null,
        lastResult: writer.count > 0 ? "success" : null,
        now,
      }),
      backlog: null,
      backlogLabel: "",
      stop: null,
    };
  });
}

function outputRow({ id, name, can, lastSeenAt, lastResult, enabled, stopAction, now, note = "" }) {
  return {
    id: `output:${id}`,
    kind: "output",
    kindLabel: "出力先",
    name,
    detail: enabled ? note : "止めています",
    primary: false,
    self: false,
    can,
    lastSeenAt: lastSeenAt || null,
    freshness: enabled
      ? connectionFreshness({ kind: "output", lastSeenAt: lastSeenAt || null, lastResult, now })
      : { state: "off", tone: "neutral", elapsedMs: null },
    backlog: null,
    backlogLabel: "",
    stop:
      enabled && stopAction
        ? { action: stopAction, label: "止める", disabled: false, reason: "" }
        : null,
  };
}

function viewResult(lastRun) {
  if (!lastRun) return null;
  if (lastRun.error || (lastRun.failures ?? 0) > 0 || lastRun.status === "failed") return "error";
  if (lastRun.status === "written" || lastRun.status === "unchanged") return "success";
  return null;
}

function outputRows({ view, backup, gitWorklog, activityExport }, now) {
  const rows = [];
  if (view) {
    rows.push(
      outputRow({
        id: "view",
        name: "Tasken View",
        can: "射影を書く",
        lastSeenAt: view.lastRun?.at || text(view.lastGeneratedAt),
        lastResult: viewResult(view.lastRun),
        enabled: view.writerEnabled,
        stopAction: "view-writer-off",
        now,
      }),
    );
  }
  if (backup) {
    rows.push(
      outputRow({
        id: "backup",
        name: "自動の控え",
        can: "DB の控えを書く",
        lastSeenAt: text(backup.lastAttemptAt) || text(backup.lastSuccessAt),
        lastResult: backup.lastError ? "error" : backup.lastSuccessAt ? "success" : null,
        enabled: backup.enabled,
        stopAction: "backup-off",
        now,
      }),
    );
  }
  if (gitWorklog?.configured) {
    const targets = gitWorklog.lastRun?.targets || [];
    rows.push(
      outputRow({
        id: "git-worklog",
        name: "git 作業ログ",
        can: "作業ログを書く",
        lastSeenAt: gitWorklog.lastRun?.finishedAt || "",
        lastResult: !gitWorklog.lastRun
          ? null
          : targets.some((target) => target.outcome === "failed")
            ? "error"
            : "success",
        enabled: true,
        // 止める切り替えは無い（設定ファイルのリポを外す）。
        stopAction: null,
        now,
      }),
    );
  }
  if (activityExport && activityExport.time) {
    rows.push(
      outputRow({
        id: "activity-export",
        name: "作業記録の書き出し",
        can: `毎日 ${activityExport.time} に書き出す`,
        // 残っているのは日付だけなので、相対時刻にせず日付を添える。
        lastSeenAt: "",
        note: activityExport.lastDate ? `最後 ${activityExport.lastDate}` : "",
        // 書き出しの失敗は記録に残らない（画面の知らせだけ）。書けた日があれば成功。
        lastResult: activityExport.lastDate ? "success" : null,
        enabled: true,
        stopAction: "activity-export-off",
        now,
      }),
    );
  }
  return rows;
}
