import assert from "node:assert/strict";
import test from "node:test";

import { joinWrappedLines, parseWorklogBody, sectionKindOf } from "../src/shared/gitWorklogBody.ts";

const shape = (sections) =>
  sections.map((section) => ({
    kind: section.kind,
    label: section.label,
    blocks: section.blocks.map((block) =>
      block.type === "list"
        ? { list: block.items.map((item) => item.text) }
        : { [block.type]: block.text },
    ),
  }));

test("見出しの行の下の箇条書きを、見出しの種類ごとの節にする", () => {
  const body = [
    "なぜ：",
    "- 使われないチップがあった。",
    "",
    "判断:",
    "- 検索は残した。",
    "  - 補足の入れ子。",
    "",
    "## 確かめたこと",
    "- `npm test` が通った。",
    "【確かめていないこと】",
    "- 大きなリポでの速さ。",
  ].join("\n");
  const sections = parseWorklogBody(body);
  assert.deepEqual(shape(sections), [
    { kind: "why", label: "なぜ", blocks: [{ list: ["使われないチップがあった。"] }] },
    { kind: "decision", label: "判断", blocks: [{ list: ["検索は残した。"] }] },
    { kind: "verified", label: "確かめたこと", blocks: [{ list: ["`npm test` が通った。"] }] },
    {
      kind: "unverified",
      label: "確かめていないこと",
      blocks: [{ list: ["大きなリポでの速さ。"] }],
    },
  ]);
  assert.deepEqual(
    sections[1].blocks[0].items[0].children.items.map((item) => item.text),
    ["補足の入れ子。"],
  );
});

test("決まりより前の記録：段落の頭の「確かめたこと：〜」を節にし、折り返した箇条書きはつなぐ", () => {
  const body = [
    "#880 の再レビュー（前回の 6 件は直っていた）。",
    "",
    "- 守った欠けた月は、貯めも書かないようにした。前は同じ回に今の射影",
    "  だけで貯めを書いた。",
    "- 期間の中は今の射影を正とした。",
    "",
    "直していないこと：PC の時刻帯が変わると、月の境目のコミットが",
    "別の月に分け直される。",
    "",
    "確かめたこと：git-worklog-export 15 件、型、lint。",
  ].join("\n");
  assert.deepEqual(shape(parseWorklogBody(body)), [
    {
      kind: null,
      label: null,
      blocks: [
        { paragraph: "#880 の再レビュー（前回の 6 件は直っていた）。" },
        {
          list: [
            "守った欠けた月は、貯めも書かないようにした。前は同じ回に今の射影だけで貯めを書いた。",
            "期間の中は今の射影を正とした。",
          ],
        },
      ],
    },
    {
      kind: "unverified",
      label: "直していないこと",
      blocks: [{ paragraph: "PC の時刻帯が変わると、月の境目のコミットが別の月に分け直される。" }],
    },
    {
      kind: "verified",
      label: "確かめたこと",
      blocks: [{ paragraph: "git-worklog-export 15 件、型、lint。" }],
    },
  ]);
});

test("段落の頭の「語：文」で始めた節は、空行で閉じる（後の段落を同じ節に入れない）", () => {
  const sections = parseWorklogBody("確かめたこと：型と lint。\n\nあとの話。");
  assert.deepEqual(
    sections.map((section) => section.kind),
    ["verified", null],
  );
});

test("知らない語の「語：文」と、文の途中のコロンは節にしない", () => {
  const body = [
    "本人の気づき（2026-11-29）「git のログには叡智がある」と、本人が選んだ設計。",
    "",
    "形：1 ファイル＝1 リポ×1 か月。",
    "",
    "- 採らなかった案：作者のチップを折りたたむ。",
  ].join("\n");
  const sections = parseWorklogBody(body);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].kind, null);
  assert.equal(sections[0].blocks[1].text, "形：1 ファイル＝1 リポ×1 か月。");
});

test("段落の途中の、コロンで終わる行は見出しにしない", () => {
  const sections = parseWorklogBody("前の段落の続きで\nなぜ：\n- 項目");
  assert.equal(sections[0].kind, null);
});

test("知らない語の見出しだけの行は、色の無い節にする", () => {
  const sections = parseWorklogBody("性能：\n- 一覧を 2 倍速くした。");
  assert.deepEqual(shape(sections), [
    { kind: null, label: "性能", blocks: [{ list: ["一覧を 2 倍速くした。"] }] },
  ]);
});

test("trailer の行は段落の中でも行を分けたまま残し、コードの囲みはそのまま残す", () => {
  const sections = parseWorklogBody(
    [
      "```",
      "npm run ci",
      "  --flag",
      "```",
      "",
      "Signed-off-by: A <a@example.com>",
      "Reviewed-by: B <b@example.com>",
    ].join("\n"),
  );
  assert.deepEqual(shape(sections)[0].blocks, [
    { code: "npm run ci\n  --flag" },
    { paragraph: "Signed-off-by: A <a@example.com>\nReviewed-by: B <b@example.com>" },
  ]);
});

test("番号つきの箇条書きと、時刻で始まる行", () => {
  const sections = parseWorklogBody("1. 一つ目\n2. 二つ目\n\n10:30:");
  assert.equal(sections[0].blocks[0].ordered, true);
  assert.equal(sections[0].blocks[1].type, "paragraph");
});

test("見出しの語の言い換えを同じ種類に読む（確かめていない〜を確かめたこととしない）", () => {
  assert.equal(sectionKindOf("確かめていないこと"), "unverified");
  assert.equal(sectionKindOf("確かめたこと"), "verified");
  assert.equal(sectionKindOf("採らなかった案"), "decision");
  assert.equal(sectionKindOf("背景"), "why");
  assert.equal(sectionKindOf("技術メモ"), "tech");
  assert.equal(sectionKindOf("本人の気づき"), null);
});

test("折り返しは、日本語どうしは詰め、片側が英数字なら空白を 1 つ入れてつなぐ", () => {
  assert.equal(joinWrappedLines("今の射影", "だけで"), "今の射影だけで");
  assert.equal(joinWrappedLines("git log", "--graph"), "git log --graph");
  assert.equal(joinWrappedLines("貯めは", "export-state"), "貯めは export-state");
  assert.equal(joinWrappedLines("M365", "は docx を"), "M365 は docx を");
  // 全角の約物の隣には入れない。
  assert.equal(joinWrappedLines("決定性・", "フォルダ名"), "決定性・フォルダ名");
  assert.equal(joinWrappedLines("引き、", "View は"), "引き、View は");
  assert.equal(joinWrappedLines("lint", "（3 件）"), "lint（3 件）");
});
