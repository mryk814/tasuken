import type { Entity } from "../../../../shared/types/workspace.ts";

/**
 * Taskの担当（intended_executor）と作業の状態（work_state など）は #755 束10b から書かない。
 * AIへの委任・開始・報告・付け替えの流れは外したので、保存済みの値はそのまま残し、変える保存は断る。
 * 欄が無いTaskは自分の担当と同じに読む（無い欄に "self" を書き足すのは変更ではない）。
 * 同期と控えの取り込みはここを通らない（送った端末の値をそのまま受ける。workspaceRepository）。
 * 例外は、本人が前の版で委任したTaskを完了する時に受け入れ（accepted）として残すこと
 * （taskPolicy.settleTaskCompletion。保存の層の「AI担当のdoneはacceptedだけ」を前の版の端末も守るため）。
 */
export function normalizeTaskAssignment(input: Entity, previous: Entity | null = null): Entity {
  const normalized: Entity = { ...input };
  if (!previous) return normalized;
  if (!Object.prototype.hasOwnProperty.call(normalized, "intended_executor")) return normalized;
  const before = String(previous.intended_executor ?? "self");
  const after = String(normalized.intended_executor ?? "self");
  if (before !== after) {
    throw new Error(
      "Taskの担当（委任）は変えられません。AIへの委任と付け替えは外しました（#755 束10b）。",
    );
  }
  return normalized;
}
