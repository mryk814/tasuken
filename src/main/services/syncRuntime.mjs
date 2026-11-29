/**
 * 実行形態（#754 設計の確定 2・#839）。
 *
 * 端末の性質は 2 つの軸に分ける。
 * - 実行形態（このファイル）: Desktop（画面あり・本人が版を上げる）か、Headless（画面なし・
 *   NAS などで配備が版を上げる・同期フォルダは配備の設定で決まる）か。Android は同期フォルダに
 *   参加しない（Mobile Gateway を通す）ので、ここには無い。
 * - 同期権限（primaryDesignation.mjs の syncAuthority）: 本体か、それ以外か。
 *
 * 2 つの軸は独立で、「Headless だが本体」「Desktop だが本体以外」も特例なしに表せる。
 * 同期エンジン（sharedFolderSync.mjs）の業務の分岐は権限の軸だけで決め、実行形態の違いは
 * ここの性質（下の表）として読む。エンジンが実行形態の名前で分岐を足すと
 * tests/sync-role-axes.test.mjs が落ちる。
 *
 * ここに置いてよいのは、運用の違い（版の上がり方・設定の出どころ・負荷の配慮・案内の文言）だけ。
 * 「何を受け付けるか・どう確定するか」という業務の決まりは置かない。
 */

/** status.json の role に書く値。欄の名前は前の版（role: desktop / replica）のまま。 */
export const SYNC_RUNTIMES = Object.freeze(["desktop", "headless"]);

const PROFILES = Object.freeze({
  desktop: Object.freeze({
    runtime: "desktop",
    // 本人が版を上げるまで古いままになりうる。取り込める差分の形（syncShape）を出し、
    // 新しい版の端末が、取り込めない形を書かないようにする（desktopWriteBlock）。
    publishesSyncShape: true,
    // 同期フォルダの引っ越し（#813）を画面から行える。印を出し、他の端末の印を確かめる。
    relocatableFromApp: true,
    // 他の端末の status.json を毎回は読まない（10 秒ごとの SMB の読み込みを増やさない）。
    tracksPeerFreshness: false,
    // 鮮度（as_of・desktop_seen_at）と書き込みの断り（desktopWriteBlock）が数える相手。
    // 読み取りの契約（MCP の source）が「Desktop の変更がいつまで入っているか」で決めてある。
    countedAsDesktopPeer: true,
    rollbackRecovery:
      "同期を再開するには、空の端末として同期フォルダへ参加し直してください（READMEの「同期している端末で控えから戻した時」）。",
  }),
  headless: Object.freeze({
    runtime: "headless",
    // 配備が main に入って数分で新しい版にする。取り込めない形を書く側にはなっても、
    // 取り込めずに止まる側にはならないので、形を出さない。
    publishesSyncShape: false,
    // 同期フォルダは配備の設定（TASKEN_SYNC_DIRECTORY）で決まり、画面から移せない。
    relocatableFromApp: false,
    // AI の読み取りに鮮度（as_of）を添えるため、他の端末の status.json を読む。
    tracksPeerFreshness: true,
    countedAsDesktopPeer: false,
    rollbackRecovery:
      "止めて、DBを脇へ退け（消さない）、空のnodeとして共有フォルダへ参加し直してください（docs/synology-headless-node.md）。",
  }),
});

/** 実行形態の性質。知らない値は例外にする（黙って Desktop 扱いにしない）。 */
export function syncRuntimeProfile(runtime = "desktop") {
  const profile = PROFILES[runtime];
  if (!profile) throw new Error(`知らない実行形態です: ${String(runtime)}`);
  return profile;
}

/** 他の端末の status.json の role（実行形態）。知らない値なら null。 */
export function peerSyncRuntimeProfile(role) {
  return typeof role === "string" && Object.hasOwn(PROFILES, role) ? PROFILES[role] : null;
}
