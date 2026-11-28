import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Agent DeskはFeedへ集約した（#599/#602の契約はそのまま、検証先だけFeed）。
const feedPage = readFileSync("src/renderer/src/features/workspace/pages/FeedPage.tsx", "utf8");
const rail = readFileSync(
  "src/renderer/src/features/workspace/components/FeedContextRail.tsx",
  "utf8",
);
const agentActivity = readFileSync(
  "src/renderer/src/features/workspace/lib/agentActivity.ts",
  "utf8",
);

test("AIの動きは右レールへ縦に並べ、4列Kanbanにしない（#599）", () => {
  for (const heading of ["AI活動", "今見るもの", "再発見"]) {
    assert.ok(rail.includes(`<h2>${heading}</h2>`), `見出し ${heading} がない`);
  }
  // 対応キュー（要対応の列）は #755 束10b で外した。
  assert.equal(rail.includes("<h2>対応キュー</h2>"), false);
  assert.doesNotMatch(rail, /kanban/i);
});

test("開始を偽装せず、取得済みとも表示しない（#599）", () => {
  assert.ok(rail.includes("開始は未確認"));
  // 文言として「取得済み」を出さない（コメントの説明文は除く）。
  assert.doesNotMatch(rail, /["'>]取得済み/);
  // 経過時間だけで状態を変えない。表示はderived stateだけを使う。
  assert.ok(agentActivity.includes("deriveAgentWorkState"));
});

test("採用はTaskの完了と混同しない文言にする（#602 報告だけ採用）", () => {
  // 採用しただけの報告を「Taskは継続」として読ませる。
  assert.ok(rail.includes('"受入れ済み／Taskは継続"'));
  assert.ok(rail.includes('"受入れ済み／Task完了"'));
});

// #755 束10b: Feedの、AIの質問への回答・成果確認（採って続ける・採って完了）・修正依頼は外した。
// 前の版の作業報告の案は、ほかの案と同じ提案の面（ProposalDetail）で採るか見送るかだけを決める。
test("Feedは委任の流れのCommandを送らず、作業報告の案も提案の面で決める（#755 束10b）", () => {
  for (const name of ["ReplyToAgentRequest", "AcceptTaskWork", "ReturnTaskWork"])
    assert.equal(feedPage.includes(`name: "${name}"`), false, name);
  for (const label of ["採って続ける", "採って完了", "修正を依頼", "回答を送る"])
    assert.equal(feedPage.includes(label), false, label);
  assert.match(feedPage, /function usesProposalDetail[\s\S]*?item\.kind === "proposal_pending"/);
});

test("独自の状態管理を持たず、共通projectionを使う（#599）", () => {
  // レールはread modelだけを描く。選択や入力の正本も持たない。
  assert.doesNotMatch(rail, /localStorage/);
  assert.ok(agentActivity.includes("buildAttentionQueue") || rail.includes("buildAgentActivity"));
});
