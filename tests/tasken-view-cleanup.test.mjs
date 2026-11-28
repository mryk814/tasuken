import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  classifyTaskenViewFiles,
  conflictCopyMatcher,
  evacuationTarget,
  isCompletedArchiveName,
  isOsFile,
  isWriterTemporary,
  oldLayoutMatcher,
} from "../src/main/services/taskenViewCleanup.mjs";

// #850 のレビュー：View の片付けで「消してよい物」を狭く決める。ここで外れた物は
// 消さずに退避する。

const KNOWN = ["index.md", "themes/EXP-A-触媒_themeaaa.md", "docs/報告_doc12345.md"];

test("#850 競合の複製は、知っている名前に「 (数字)」か「-端末名」が付いた物だけ", () => {
  const isCopy = conflictCopyMatcher([...KNOWN, ".tasken-view.json"]);
  for (const relative of [
    "index (1).md",
    "index (12).md",
    "index-DESKTOP-55AVLHD.md",
    "INDEX-LAPTOP2.md",
    "themes/EXP-A-触媒_themeaaa (1).md",
    "themes/EXP-A-触媒_themeaaa-DESKTOP-ABC123.md",
    "docs/報告_doc12345-WORKPC.md",
    ".tasken-view (1).json",
    ".tasken-view-DESKTOP-ABC123.json",
  ]) {
    assert.ok(isCopy(relative), `${relative} は競合の複製`);
  }
  for (const relative of [
    "index (a).md",
    "index (1234).md",
    "index-desktop.md",
    "index-copy.md",
    "index (1).txt",
    "notes (1).md",
    "themes/index (1).md",
    "docs/EXP-A-触媒_themeaaa (1).md",
    "themes/EXP-A-触媒_themeaaa-下書き.md",
    "themes/EXP-A (1).md",
    "index-.md",
  ]) {
    assert.ok(!isCopy(relative), `${relative} は競合の複製ではない`);
  }
});

test("#850 前の形の名前は、今ある Theme の置き場と決まった形だけ", () => {
  const isOld = oldLayoutMatcher([
    { id: "theme-aaa", code: "EXP-A" },
    { id: "theme-noco", code: "" },
  ]);
  for (const relative of [
    "README.md",
    "now.md",
    "NOW.docx",
    "themes/EXP-A.md",
    "themes/exp-a.docx",
    "themes/inbox.md",
    "themes/theme-noco.md",
    "themes/EXP-A/notes/読書メモ--note-pla.md",
    "themes/EXP-A/documents/報告書--document.md",
    "archive/EXP-A/2025.md",
    "archive/inbox/2024.md",
  ]) {
    assert.ok(isOld(relative), `${relative} は前の形`);
  }
  for (const relative of [
    "themes/EXP-B.md",
    "themes/本人のメモ.md",
    "themes/EXP-A/notes/本人のメモ.md",
    "themes/EXP-A/本人のメモ.md",
    "archive/EXP-A/まとめ.md",
    "archive/EXP-A/2025.docx",
    "now.txt",
    "docs/README.md",
  ]) {
    assert.ok(!isOld(relative), `${relative} は前の形ではない`);
  }
  assert.ok(isWriterTemporary("themes/a.md.1234.1795905600809.tmp"));
  assert.ok(isWriterTemporary(".tasken-view.json.20628.1795905600809.tmp"));
  assert.ok(!isWriterTemporary("本人の.tmp"));
  assert.ok(!isWriterTemporary("a.md.tmp"));
});

test("#850 片付けの分け方: 期待・大文字小文字の付け替え・消す・退避・OS のファイル", () => {
  const result = classifyTaskenViewFiles({
    files: [
      "index.md",
      "THEMES/exp-a-触媒_THEMEAAA.md",
      ".tasken-view.json",
      "now.md",
      "docs/古い報告_old00000.md",
      "index (1).md",
      "本人のメモ.md",
      "themes/desktop.ini",
      "Thumbs.db",
      ".DS_Store",
    ],
    expected: KNOWN,
    ledgerNames: ["docs/古い報告_old00000.md"],
    isOldLayout: oldLayoutMatcher([]),
  });
  assert.deepEqual(result.renames, [
    { from: "THEMES/exp-a-触媒_THEMEAAA.md", to: "themes/EXP-A-触媒_themeaaa.md" },
  ]);
  assert.deepEqual(result.remove, ["now.md", "docs/古い報告_old00000.md", "index (1).md"]);
  assert.deepEqual(result.move, ["本人のメモ.md"]);
  assert.ok(isOsFile("themes/desktop.ini") && isOsFile("Thumbs.db") && isOsFile(".DS_Store"));
  assert.ok(!isOsFile("desktop.ini.md"));
});

test("#850 退避の行き先は、同じ名前があれば上書きせずに番号を付ける", () => {
  const root = path.join("R", "Inbox", "View から退避", "2026-11-20");
  const taken = new Set([
    path.join(root, "themes", "メモ.md"),
    path.join(root, "themes", "メモ (2).md"),
  ]);
  const exists = (absolute) => taken.has(absolute);
  assert.equal(
    evacuationTarget(root, "themes/メモ.md", exists),
    path.join(root, "themes", "メモ (3).md"),
  );
  assert.equal(evacuationTarget(root, "a.txt", exists), path.join(root, "a.txt"));
});

test("#852 完了の保管の名前（completed/YYYY-MM.md）は書き手の出力として消し、ほかは退避する", () => {
  for (const relative of ["completed/2026-05.md", "COMPLETED/2025-12.MD"]) {
    assert.ok(isCompletedArchiveName(relative), relative);
  }
  for (const relative of [
    "completed/2026-5.md",
    "completed/まとめ.md",
    "completed/2026-05.txt",
    "completed/2026/05.md",
    "themes/2026-05.md",
    "2026-05.md",
  ]) {
    assert.ok(!isCompletedArchiveName(relative), relative);
  }
  const result = classifyTaskenViewFiles({
    files: [
      "index.md",
      "completed/2026-11.md",
      "completed/2026-05.md",
      "completed/本人のまとめ.md",
    ],
    expected: ["index.md", "completed/2026-11.md"],
    ledgerNames: [],
    isOldLayout: oldLayoutMatcher([]),
  });
  assert.deepEqual(result.remove, ["completed/2026-05.md"]);
  assert.deepEqual(result.move, ["completed/本人のまとめ.md"]);
});
