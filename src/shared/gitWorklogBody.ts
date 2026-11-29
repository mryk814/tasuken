/**
 * コミット本文を、見出しつきの節と箇条書きに読む（git 作業ログの画面で、節ごとに色を分けて出すため）。
 *
 * - 書き方の決まり（COMMIT_SECTIONS）と、それを読む決まり（parseWorklogBody）をここに一緒に置く。
 *   画面の「書き方をコピー」はこの一覧から組むので、渡す書き方と読める形がずれない。
 * - 見出しは「なぜ：」のように、語とコロンだけの 1 行。`#` で始めないのは、エディタで書いた
 *   メッセージ（git commit・rebase の reword）では git が `#` の行をコメントとして消すから。
 *   `## なぜ` と `【なぜ】` も読む（-m で書けば残るので、AI がそう書いても拾う）。
 * - 決まりより前の記録も読めるよう、段落の頭の「確かめたこと：〜」（語とコロンに文が続く）も、
 *   知っている見出しの語なら節にする。知らない語は節にしない（「本人の気づき：」のような文を誤って切らない）。
 * - 解釈はしない。並べ方（節・箇条書き・段落）を読むだけで、文は書かれたまま残す。
 */

export type WorklogSectionKind = "why" | "decision" | "tech" | "verified" | "unverified";

/** 書き方の見出し。並びは書く順で、画面の色もこの種類で決まる。 */
export const COMMIT_SECTIONS: ReadonlyArray<{
  kind: WorklogSectionKind;
  label: string;
  hint: string;
  /** 同じ種類として読む、ほかの言い方（決まりより前の記録と、言い換えて書かれたもの）。 */
  aliases: RegExp;
}> = [
  {
    kind: "why",
    label: "なぜ",
    hint: "変えた理由と背景（頼まれたこと、起きていた問題）。",
    aliases: /^(なぜ|理由|背景|経緯|目的|動機|きっかけ)/,
  },
  {
    kind: "decision",
    label: "判断",
    hint: "選んだやり方と、採らなかった案とその理由。",
    aliases: /^(判断|決めたこと|方針|設計|採らなかった|代案|選んだ|選択)/,
  },
  {
    kind: "tech",
    label: "技術メモ",
    hint: "書けるときだけ。新しく使った技術や工夫で課題を解いたら「課題 → やり方」で短く。",
    aliases: /^(技術|工夫|仕組み|課題と|学んだこと|tips)/i,
  },
  {
    kind: "verified",
    label: "確かめたこと",
    hint: "動かして見たこと、通した試験とコマンド。",
    aliases: /^(確かめたこと|確認したこと|確認済み|検証|試験|テスト|動作確認)/,
  },
  {
    kind: "unverified",
    label: "確かめていないこと",
    hint: "確かめられなかったこと、残したこと、次にやること。",
    aliases:
      /^(確かめていない|確認していない|未確認|残したこと|残り|残件|直していない|やっていない|次にやること|今後|制約|注意)/,
  },
];

export interface WorklogBodyItem {
  text: string;
  children: WorklogBodyList | null;
}

export interface WorklogBodyList {
  type: "list";
  ordered: boolean;
  items: WorklogBodyItem[];
}

export type WorklogBodyBlock =
  { type: "paragraph"; text: string } | { type: "code"; text: string } | WorklogBodyList;

export interface WorklogBodySection {
  /** 知っている見出しの種類。見出しの無い頭の部分と、知らない見出しは null。 */
  kind: WorklogSectionKind | null;
  /** 書かれた見出しの語（コロンは外す）。見出しの無い部分は null。 */
  label: string | null;
  blocks: WorklogBodyBlock[];
}

/** 見出しの語から種類を読む。知らない語は null。 */
export function sectionKindOf(label: string): WorklogSectionKind | null {
  const normalized = label.replace(/\s+/g, "");
  // 「確かめていないこと」を「確かめたこと」より先に見る（頭が同じ語の取り違えを避ける）。
  const ordered = [...COMMIT_SECTIONS].sort(
    (a, b) => Number(b.kind === "unverified") - Number(a.kind === "unverified"),
  );
  return ordered.find((section) => section.aliases.test(normalized))?.kind ?? null;
}

const BULLET = /^( *)([-*・•]|\d{1,3}[.)])\s+(.*)$/;
const FENCE = /^ *```/;
/** 見出しだけの 1 行。短い語にコロン（全角・半角）、`## 語`、`【語】`。 */
const HEADING_ONLY = [
  /^#{1,6}\s+(.+?)\s*[：:]?\s*$/,
  /^【([^】]{1,24})】\s*$/,
  /^([^\s-*・•#【`][^：:。、]{0,23}?)\s*[：:]\s*$/,
];
/** 段落の頭の「語：文」。語が知っている見出しのときだけ節にする。 */
const INLINE_LABEL = /^([^\s-*・•#【`][^：:。、（(]{0,15}?)\s*[：:]\s*(\S.*)$/;
/** `Signed-off-by: …` のような trailer。段落の中でも行を分けたまま残す。 */
const TRAILER = /^[A-Za-z][\w-]*: \S/;

function headingLabel(line: string): string | null {
  if (/^\d{1,2}:\d{2}/.test(line)) return null;
  for (const pattern of HEADING_ONLY) {
    const match = line.match(pattern);
    if (match) return match[1].trim().replace(/[：:]$/, "");
  }
  return null;
}

/**
 * 折り返した行をつなぐ。日本語どうしの間には空白を入れず、片側が英数字なら 1 つ入れる
 * （英単語の前後を空ける書き方で、空白の所で折った行を元に戻す）。全角の約物の隣には入れない。
 */
export function joinWrappedLines(before: string, after: string): string {
  if (before === "") return after;
  if (after === "") return before;
  const asciiEnd = /[A-Za-z0-9,.;:!?)\]'"`]$/.test(before);
  const asciiStart = /^[A-Za-z0-9(['"`\-/.~]/.test(after);
  const fullwidthPunct =
    /[、。，．（）「」『』【】・：；！？]$/.test(before) ||
    /^[、。，．（）「」『』【】・：；！？]/.test(after);
  return (asciiEnd || asciiStart) && !fullwidthPunct ? `${before} ${after}` : `${before}${after}`;
}

interface ListFrame {
  indent: number;
  list: WorklogBodyList;
}

/**
 * 本文（AI の trailer を外した後）を、節 → 段落・箇条書き・コードに読む。空の節は返さない。
 * 箇条書きは字下げで入れ子にし、字下げした続きの行は前の項目につなぐ。
 */
export function parseWorklogBody(body: string): WorklogBodySection[] {
  const sections: WorklogBodySection[] = [];
  let section: WorklogBodySection = { kind: null, label: null, blocks: [] };
  /** 段落の頭の「語：文」で始めた節。空行で閉じる（後の段落を同じ節に入れない）。 */
  let inlineSection = false;
  let paragraph: string[] | null = null;
  let lists: ListFrame[] = [];
  let code: string[] | null = null;
  let blankBefore = true;

  const flushParagraph = () => {
    if (paragraph && paragraph.length > 0) {
      let text = "";
      for (const line of paragraph) {
        text =
          text === ""
            ? line
            : TRAILER.test(line)
              ? `${text}\n${line}`
              : joinWrappedLines(text, line);
      }
      section.blocks.push({ type: "paragraph", text });
    }
    paragraph = null;
  };
  const closeLists = () => {
    lists = [];
  };
  const startSection = (kind: WorklogSectionKind | null, label: string | null) => {
    flushParagraph();
    closeLists();
    if (section.blocks.length > 0) sections.push(section);
    section = { kind, label, blocks: [] };
  };
  const lastItem = (): WorklogBodyItem | undefined => {
    const top = lists[lists.length - 1];
    return top?.list.items[top.list.items.length - 1];
  };

  for (const rawLine of body.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.replace(/\s+$/, "");

    if (code) {
      if (FENCE.test(line)) {
        section.blocks.push({ type: "code", text: code.join("\n") });
        code = null;
      } else {
        code.push(rawLine);
      }
      continue;
    }
    if (FENCE.test(line)) {
      flushParagraph();
      closeLists();
      code = [];
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      if (inlineSection) {
        startSection(null, null);
        inlineSection = false;
      }
      blankBefore = true;
      continue;
    }

    const indented = /^\s/.test(line);
    const trimmed = line.trim();

    if (!indented) {
      const heading = headingLabel(trimmed);
      if (heading !== null && (blankBefore || !paragraph)) {
        startSection(sectionKindOf(heading), heading);
        inlineSection = false;
        blankBefore = false;
        continue;
      }
      const inline: RegExpMatchArray | null =
        blankBefore && !paragraph ? trimmed.match(INLINE_LABEL) : null;
      const inlineKind = inline ? sectionKindOf(inline[1]) : null;
      if (inline && inlineKind) {
        startSection(inlineKind, inline[1].trim());
        inlineSection = true;
        paragraph = [inline[2].trim()];
        blankBefore = false;
        continue;
      }
    }

    const bullet = line.match(BULLET);
    if (bullet) {
      flushParagraph();
      const indent = bullet[1].length;
      const ordered = /\d/.test(bullet[2]);
      const item: WorklogBodyItem = { text: bullet[3].trim(), children: null };
      while (lists.length > 0 && lists[lists.length - 1].indent > indent) lists.pop();
      const top = lists[lists.length - 1];
      if (top && top.indent === indent) {
        top.list.items.push(item);
      } else if (top && indent > top.indent && lastItem()) {
        const parent = lastItem() as WorklogBodyItem;
        parent.children ??= { type: "list", ordered, items: [] };
        parent.children.items.push(item);
        lists.push({ indent, list: parent.children });
      } else {
        const list: WorklogBodyList = { type: "list", ordered, items: [item] };
        section.blocks.push(list);
        lists = [{ indent, list }];
      }
      blankBefore = false;
      continue;
    }

    // 箇条書きの続き：字下げした行か、空行を挟まずに続く行は、前の項目につなぐ。
    const item = lastItem();
    if (item && (indented || !blankBefore)) {
      item.text = joinWrappedLines(item.text, trimmed);
      blankBefore = false;
      continue;
    }

    closeLists();
    paragraph ??= [];
    paragraph.push(trimmed);
    blankBefore = false;
  }

  if (code) section.blocks.push({ type: "code", text: code.join("\n") });
  flushParagraph();
  if (section.blocks.length > 0) sections.push(section);
  return sections;
}
