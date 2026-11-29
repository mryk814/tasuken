/**
 * つなぎ先の鮮度の判定（#754 設計の確定 3・#840）。種類ごとの接続の性質で分け、一律の
 * 閾値では決めない。
 * - 本体（常に起きている前提）：status の更新から 30 分を超えたら「応答なし（注意）」、
 *   24 時間を超えたら「停止（異常）」。本体の停止だけは確実に目立たせる。
 * - それ以外の端末（スマホ・サブ PC）：眠っているのが普通なので異常にしない。最後の同期からの
 *   経過を中立に出し、7 日を超えたら「同期が古い（注意）」。
 * - AI・出力先（呼ばれた時だけ動く）：時間の経過は見ない。直近が成功なら「待機中（正常）」、
 *   直近が失敗なら「失敗（異常）」。まだ一度も動いていなければ中立。
 *
 * 端末の status.json は進みが無くても 10 分ごとに書き直されるので、本体の 30 分は
 * 「2〜3 回続けて来ない」に当たる。
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const PRIMARY_UNRESPONSIVE_MS = 30 * MINUTE;
export const PRIMARY_STOPPED_MS = 24 * HOUR;
export const DEVICE_STALE_MS = 7 * DAY;

/**
 * @typedef {"ok" | "neutral" | "warning" | "error"} FreshnessTone
 * @typedef {"active" | "unresponsive" | "stopped" | "seen" | "stale" | "never" | "waiting" | "failed"} FreshnessState
 * @param {{ kind: "device" | "ai" | "output", primary?: boolean, lastSeenAt?: string | null,
 *           lastResult?: "success" | "error" | null, now: number }} input
 * @returns {{ state: FreshnessState, tone: FreshnessTone, elapsedMs: number | null }}
 */
export function connectionFreshness({
  kind,
  primary = false,
  lastSeenAt = null,
  lastResult = null,
  now,
}) {
  const seenMs = typeof lastSeenAt === "string" ? Date.parse(lastSeenAt) : Number.NaN;
  // 時計のずれで未来の時刻が来ても、経過は 0 として扱う（負の経過で正常と誤らない以上の意味は無い）。
  const elapsedMs = Number.isFinite(seenMs) ? Math.max(0, now - seenMs) : null;
  if (kind === "ai" || kind === "output") {
    if (lastResult === "error") return { state: "failed", tone: "error", elapsedMs };
    if (lastResult === "success") return { state: "waiting", tone: "ok", elapsedMs };
    return { state: "never", tone: "neutral", elapsedMs };
  }
  if (primary) {
    // 一度も来ていない本体は、止まっているのと区別できない。異常として目立たせる。
    if (elapsedMs === null) return { state: "stopped", tone: "error", elapsedMs };
    if (elapsedMs > PRIMARY_STOPPED_MS) return { state: "stopped", tone: "error", elapsedMs };
    if (elapsedMs > PRIMARY_UNRESPONSIVE_MS)
      return { state: "unresponsive", tone: "warning", elapsedMs };
    return { state: "active", tone: "ok", elapsedMs };
  }
  if (elapsedMs === null) return { state: "never", tone: "neutral", elapsedMs };
  if (elapsedMs > DEVICE_STALE_MS) return { state: "stale", tone: "warning", elapsedMs };
  return { state: "seen", tone: "neutral", elapsedMs };
}

/** 「3分前」「2時間前」「5日前」。1 分未満は「たった今」。 */
export function relativeTimeJa(elapsedMs) {
  if (elapsedMs === null || !Number.isFinite(elapsedMs)) return "";
  if (elapsedMs < MINUTE) return "たった今";
  if (elapsedMs < HOUR) return `${Math.floor(elapsedMs / MINUTE)}分前`;
  if (elapsedMs < DAY) return `${Math.floor(elapsedMs / HOUR)}時間前`;
  return `${Math.floor(elapsedMs / DAY)}日前`;
}
