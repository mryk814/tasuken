/**
 * View（現在形の射影）のファイル名の決まり（#848・#849）。
 *
 * View はドライブ（OneDrive など）に置かれ、Windows の端末で開かれる。ファイル名は
 * Windows と OneDrive の両方で有効で、Markdown のリンクにそのまま書ける形にする：
 * - Windows・OneDrive の禁止文字（\ / : * ? " < > |）、制御文字、Markdown のリンクを
 *   壊す文字（[ ] ( ) # % { } ^ ` ~ ! ; , = & ' と空白）は - にする。
 * - 「.」も - にする。Windows は CON.txt のように予約名の後ろに拡張子が続く名前も
 *   予約名として扱うので、題名から来る部分に「.」を残さない。
 * - 末尾と先頭の - は落とし、空になったら untitled にする。
 * - 予約名（CON・PRN・AUX・NUL・COM0〜9・LPT0〜9）は後ろに _ を付けて外す
 *   （shortId が付くので実際には当たらないが、題名だけで使う所の守り）。
 * - 題名の部分は 40 文字まで。ルートが深い OneDrive でも Windows の 260 文字の
 *   制限に余裕を残すため。
 *
 * 名前は `{slug}_{shortId}.md`。shortId は ID の英数字の先頭 8 文字で、同じ置き場に
 * 同じ名前ができたら、ぶつかった物だけ 12・16 文字…と伸ばす（決定的に決まる）。
 */

export const TASKEN_VIEW_SLUG_MAX_CHARS = 40;
export const TASKEN_VIEW_SHORT_ID_CHARS = 8;
export const TASKEN_VIEW_INBOX_FILE = "themes/_inbox.md";

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** 題名からファイル名の題名の部分を作る。 */
export function taskenViewSlug(title) {
  const cleaned = String(title || "")
    .normalize("NFC")
    .replace(/\p{Cc}/gu, "-")
    .replace(/[\\/:*?"<>|[\](){}#%^`~!;,=&'.\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  // 長さは文字（コードポイント）で数える。サロゲートの片割れを残さない。
  const capped = Array.from(cleaned)
    .slice(0, TASKEN_VIEW_SLUG_MAX_CHARS)
    .join("")
    .replace(/-+$/g, "");
  const slug = capped || "untitled";
  return WINDOWS_RESERVED.test(slug) ? `${slug}_` : slug;
}

/** ID の英数字の部分（shortId の材料）。 */
function idAlnum(id) {
  const alnum = String(id || "").replace(/[^0-9A-Za-z]/g, "");
  return alnum || "0";
}

/**
 * 同じ置き場の記録に名前を振る。ぶつかった物だけ shortId を伸ばす。
 * @param {string} folder 置き場（例: "themes"）
 * @param {Array<{ key: string, id: string, title: string }>} entries
 * @param {Set<string>} [reserved] 先に決まっている名前（_inbox.md など）
 * @returns {Map<string, string>} key → 相対パス
 */
export function assignTaskenViewPaths(folder, entries, reserved = new Set()) {
  const result = new Map();
  let pending = [...entries];
  let length = TASKEN_VIEW_SHORT_ID_CHARS;
  const taken = new Set([...reserved].map((value) => value.toLowerCase()));
  for (;;) {
    const candidates = new Map();
    for (const entry of pending) {
      const alnum = idAlnum(entry.id);
      const short = alnum.slice(0, length);
      const name = `${folder}/${taskenViewSlug(entry.title)}_${short}.md`;
      // Windows と OneDrive は大文字小文字を区別しないので、比べるときは小文字で。
      const comparable = name.toLowerCase();
      if (!candidates.has(comparable)) candidates.set(comparable, []);
      candidates.get(comparable).push({ entry, name, exhausted: short.length >= alnum.length });
    }
    const next = [];
    for (const [comparable, group] of candidates) {
      if (group.length === 1 && !taken.has(comparable)) {
        result.set(group[0].entry.key, group[0].name);
        taken.add(comparable);
        continue;
      }
      // ID を全部使ってもぶつかる（同じ ID が 2 度来た）ときは、並びの順で番号を付ける。
      if (group.every((item) => item.exhausted)) {
        const ordered = [...group].sort((a, b) =>
          a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0,
        );
        ordered.forEach((item, index) => {
          const name = item.name.replace(/\.md$/, index ? `-${index + 1}.md` : ".md");
          result.set(item.entry.key, name);
          taken.add(name.toLowerCase());
        });
        continue;
      }
      next.push(...group.map((item) => item.entry));
    }
    if (!next.length) break;
    pending = next;
    length += 4;
  }
  return result;
}

/**
 * 相対パスの間の Markdown のリンク先。from のファイルから to のファイルへ。
 * どちらも View の中の / 区切りの相対パス。
 */
export function taskenViewRelativeHref(from, to) {
  const fromParts = from.split("/").slice(0, -1);
  const toParts = to.split("/");
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length - 1 &&
    fromParts[common] === toParts[common]
  ) {
    common += 1;
  }
  const up = fromParts.length - common;
  return [...Array(up).fill(".."), ...toParts.slice(common)].join("/");
}
