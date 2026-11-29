/**
 * View（現在形の射影）の共通の部品（#802・#811・#848・#849）。
 *
 * 正本は SQLite と同期差分で、View はいつ全部消しても作り直せる決定的な生成物。
 * 射影の材料と内容モデルは taskenViewSnapshot.mjs、Markdown の形は
 * taskenViewMarkdown.mjs、書き込みと台帳は main の services/taskenView.mjs が持つ。
 * ここに残すのは、それらが共に使う台帳の名前・時刻の書き方・Document の HTML を
 * 文章にする変換と、人に渡す docx の組み立て（下の節）。NAS の node でも同じコードが
 * 使えるよう、node:fs・node:path には依存しない。
 *
 * 日付は端末のタイムゾーンではなく Workspace の既定（+09:00）で書く。
 */

export const TASKEN_VIEW_LEDGER_FILE = ".tasken-view.json";
export const TASKEN_VIEW_LEDGER_SCHEMA = "tasken-view/v1";

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

function pad2(value) {
  return String(value).padStart(2, "0");
}

/**
 * 時刻の値を瞬間（ms）に直す。時差つき ISO はその瞬間、時差なし
 * （YYYY-MM-DDTHH:mm。reminder_at が画面の現地時刻で書かれる形）は
 * Workspace の既定 +09:00 の壁時計として読む。日付だけなら +09:00 の 0 時。
 */
export function taskenViewInstantOf(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  const match = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/,
  );
  if (!match) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "0"] = match;
  return (
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      Number(fraction.padEnd(3, "0")),
    ) - JST_OFFSET_MS
  );
}

/** +09:00 での日付（YYYY-MM-DD）。 */
export function taskenViewDateOf(ms) {
  const shifted = new Date(ms + JST_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/** +09:00 での ISO 表記（YYYY-MM-DDTHH:mm:ss+09:00）。front matter の時刻に使う。 */
export function taskenViewIsoOf(ms) {
  const shifted = new Date(ms + JST_OFFSET_MS);
  return `${taskenViewDateOf(ms)}T${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}:${pad2(shifted.getUTCSeconds())}+09:00`;
}

/** +09:00 での「YYYY-MM-DD HH:mm」。 */
export function taskenViewDateTimeOf(ms) {
  const shifted = new Date(ms + JST_OFFSET_MS);
  return `${taskenViewDateOf(ms)} ${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`;
}

/**
 * Document の自己完結 HTML を文章（Markdown 寄りの平文）にする決定的な変換。
 * script・style は捨て、見出しと箇条書きの形だけ残す。画像は alt の文字にする。
 */
export function taskenViewHtmlToText(html) {
  let source = String(html || "");
  source = source.replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, "");
  source = source.replace(/<img[^>]*\balt="([^"]*)"[^>]*>/gi, "$1");
  source = source.replace(/<img[^>]*>/gi, "");
  source = source.replace(/<br\s*\/?>/gi, "\n");
  source = source.replace(/<li[^>]*>/gi, "\n- ");
  source = source.replace(
    /<h([1-6])[^>]*>/gi,
    (_match, level) => `\n\n${"#".repeat(Number(level))} `,
  );
  // 見出しの後ろは空行にする。箇条書きの項目どうしは空行を挟まない（<li> が改行で始まる）。
  source = source.replace(/<\/h[1-6]>/gi, "\n\n");
  source = source.replace(/<\/li>/gi, "");
  source = source.replace(/<\/(p|div|section|article|tr|ul|ol|table|blockquote)>/gi, "\n");
  source = source.replace(/<[^>]+>/g, "");
  source = source
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/gi, "&");
  const lines = source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim());
  const compact = [];
  for (const line of lines) {
    if (line === "" && compact[compact.length - 1] === "") continue;
    compact.push(line);
  }
  return compact.join("\n").trim();
}

// ---------------------------------------------------------------------------
// docx（#815 段 7）。Markdown を docx に写す。ここもファイルに触らない
// 純粋な部分だけ：バイト列（Uint8Array）を返す。
//
// #849 でいったん View を Markdown だけにしたが、M365 Copilot が自分で探して
// 答える時（セマンティックインデックス）は docx を引き、.md は語の一致でしか
// 引かれにくい。本人も実際にそうなると確かめた（2026-11-29）。そこで View の
// Markdown にはすべて、同じ名前の docx を添える（中身は同じ。正は Markdown）。
// ---------------------------------------------------------------------------

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * front matter の内容の時刻（無ければ null）。docx の zip 日時の材料にする。
 * 各ファイルは content_updated_at、index は source_as_of（generated_at は書いた時刻で
 * 中身に依らないので使わない。使うと中身が同じでも docx のバイト列が変わる）。
 * updated は #811〜#815 の形の名残。
 */
function docxUpdatedMsOf(markdown) {
  if (!markdown.startsWith("---\n")) return null;
  const end = markdown.indexOf("\n---\n", 3);
  if (end < 0) return null;
  const head = markdown.slice(0, end);
  for (const key of ["content_updated_at", "source_as_of", "updated"]) {
    const match = head.match(new RegExp(`^${key}: "?([^"\\n]+)"?$`, "m"));
    if (match) return taskenViewInstantOf(match[1].trim());
  }
  return null;
}

/** 行中の Markdown 記法を、docx の本文として読める形に寄せる（リンクは文字だけ残す）。 */
function docxInlineText(value) {
  return String(value)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

/**
 * Markdown の本文を段落の並びにする。front matter は落とす（鮮度は zip 日時と
 * 中身の見出しで足りる）。見出しは段階、箇条書きは丸付きの段落にする。
 * @returns {Array<{ style: string, text: string, list?: boolean }>}
 */
function docxParagraphs(markdown) {
  const lines = String(markdown || "").split("\n");
  let start = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) start = end + 1;
  }
  const paragraphs = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index].replace(/\s+$/, "");
    if (!line.trim()) continue;
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      paragraphs.push({ style: `Heading${heading[1].length}`, text: docxInlineText(heading[2]) });
      continue;
    }
    const item = line.match(/^\s*-\s+(.*)$/);
    if (item) {
      const check = item[1].match(/^\[( |x)\]\s+(.*)$/);
      if (check) {
        paragraphs.push({
          style: "ListParagraph",
          list: true,
          text: `${check[1] === "x" ? "☑" : "☐"} ${docxInlineText(check[2])}`,
        });
      } else {
        paragraphs.push({ style: "ListParagraph", list: true, text: docxInlineText(item[1]) });
      }
      continue;
    }
    paragraphs.push({ style: "Normal", text: docxInlineText(line.trim()) });
  }
  return paragraphs;
}

function docxDocumentXml(markdown) {
  const body = docxParagraphs(markdown)
    .map((paragraph) => {
      const properties = [`<w:pStyle w:val="${paragraph.style}"/>`];
      if (paragraph.list) {
        properties.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
      }
      const run = paragraph.text
        ? `<w:r><w:t xml:space="preserve">${xmlEscape(paragraph.text)}</w:t></w:r>`
        : "";
      return `<w:p><w:pPr>${properties.join("")}</w:pPr>${run}</w:p>`;
    })
    .join("");
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<w:body>${body}` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>' +
    "</w:sectPr></w:body></w:document>"
  );
}

function docxStylesXml() {
  const headings = [32, 28, 26, 24, 22, 22]
    .map((size, index) => {
      const level = index + 1;
      return (
        `<w:style w:type="paragraph" w:styleId="Heading${level}">` +
        `<w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>` +
        `<w:uiPriority w:val="${level}"/><w:qFormat/>` +
        `<w:pPr><w:keepNext/><w:spacing w:before="${240 - index * 20}" w:after="80"/>` +
        `<w:outlineLvl w:val="${index}"/></w:pPr>` +
        `<w:rPr><w:b/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`
      );
    })
    .join("");
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    "<w:docDefaults><w:rPrDefault><w:rPr>" +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="游ゴシック" w:cs="Calibri"/>' +
    '<w:sz w:val="22"/><w:szCs w:val="22"/>' +
    "</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>" +
    '<w:spacing w:after="120" w:line="276" w:lineRule="auto"/>' +
    "</w:pPr></w:pPrDefault></w:docDefaults>" +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
    '<w:name w:val="Normal"/><w:qFormat/></w:style>' +
    headings +
    '<w:style w:type="paragraph" w:styleId="ListParagraph">' +
    '<w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/>' +
    '<w:pPr><w:ind w:left="360"/></w:pPr></w:style>' +
    "</w:styles>"
  );
}

const DOCX_NUMBERING_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/>' +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/>' +
  '<w:lvlText w:val="•"/><w:lvlJc w:val="left"/>' +
  '<w:pPr><w:ind w:left="360" w:hanging="360"/></w:pPr>' +
  '<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="游ゴシック"/></w:rPr>' +
  "</w:lvl></w:abstractNum>" +
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
  "</w:numbering>";

const DOCX_CONTENT_TYPES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
  "</Types>";

const DOCX_PACKAGE_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  "</Relationships>";

const DOCX_DOCUMENT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
  "</Relationships>";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value += 1) {
    let crc = value;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[value] = crc >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** zip の DOS 日時。+09:00 の壁時計で書く（front matter の updated と同じ向き）。 */
function dosDateTimeOf(updatedMs) {
  if (updatedMs === null || updatedMs === undefined) return { time: 0, date: 0x21 };
  const shifted = new Date(updatedMs + JST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  if (year < 1980) return { time: 0, date: 0x21 };
  const clampedYear = Math.min(year, 2107);
  const date =
    ((clampedYear - 1980) << 9) | ((shifted.getUTCMonth() + 1) << 5) | shifted.getUTCDate();
  const time =
    (shifted.getUTCHours() << 11) |
    (shifted.getUTCMinutes() << 5) |
    Math.floor(shifted.getUTCSeconds() / 2);
  return { time, date };
}

/**
 * 無圧縮（stored）の zip を組む。全エントリ同じ DOS 日時・固定の並び・
 * 余分なフィールドなしで、同じ入力からは同じバイト列になる。
 * @param {Array<{ name: string, data: Uint8Array }>} entries
 * @param {{ time: number, date: number }} stamp
 * @returns {Uint8Array}
 */
function zipStore(entries, stamp) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const push = (bytes) => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 0, true);
    header.setUint16(8, 0, true);
    header.setUint16(10, stamp.time, true);
    header.setUint16(12, stamp.date, true);
    header.setUint32(14, crc, true);
    header.setUint32(18, entry.data.length, true);
    header.setUint32(22, entry.data.length, true);
    header.setUint16(26, nameBytes.length, true);
    header.setUint16(28, 0, true);
    central.push({ nameBytes, crc, size: entry.data.length, localOffset: offset });
    push(new Uint8Array(header.buffer));
    push(nameBytes);
    push(entry.data);
  }
  const directoryStart = offset;
  for (const item of central) {
    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, 0x02014b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 20, true);
    header.setUint16(8, 0, true);
    header.setUint16(10, 0, true);
    header.setUint16(12, stamp.time, true);
    header.setUint16(14, stamp.date, true);
    header.setUint32(16, item.crc, true);
    header.setUint32(20, item.size, true);
    header.setUint32(24, item.size, true);
    header.setUint16(28, item.nameBytes.length, true);
    header.setUint32(42, item.localOffset, true);
    push(new Uint8Array(header.buffer));
    push(item.nameBytes);
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, offset - directoryStart, true);
  end.setUint32(16, directoryStart, true);
  push(new Uint8Array(end.buffer));
  const out = new Uint8Array(offset);
  let position = 0;
  for (const chunk of chunks) {
    out.set(chunk, position);
    position += chunk.length;
  }
  return out;
}

/**
 * Markdown 1 ファイル分を docx のバイト列にする。zip の日時は、その
 * ファイルの front matter の updated に固定する（無ければ 1980-01-01）。
 * @param {string} markdown
 * @returns {Uint8Array}
 */
export function taskenViewDocxFromMarkdown(markdown) {
  const encoder = new TextEncoder();
  const stamp = dosDateTimeOf(docxUpdatedMsOf(markdown));
  return zipStore(
    [
      { name: "[Content_Types].xml", data: encoder.encode(DOCX_CONTENT_TYPES_XML) },
      { name: "_rels/.rels", data: encoder.encode(DOCX_PACKAGE_RELS_XML) },
      { name: "word/document.xml", data: encoder.encode(docxDocumentXml(markdown)) },
      { name: "word/styles.xml", data: encoder.encode(docxStylesXml()) },
      { name: "word/numbering.xml", data: encoder.encode(DOCX_NUMBERING_XML) },
      { name: "word/_rels/document.xml.rels", data: encoder.encode(DOCX_DOCUMENT_RELS_XML) },
    ],
    stamp,
  );
}

/** Markdown の相対パスに添える docx の相対パス（.md でなければ null）。 */
export function taskenViewDocxTwinOf(relative) {
  return /\.md$/i.test(relative) ? relative.replace(/\.md$/i, ".docx") : null;
}

/**
 * 射影の Markdown のすべてに、同じ名前の docx を添える（index・Theme・docs・完了の保管）。
 * 中身は Markdown と同じで、front matter は落とす（鮮度は zip 日時に写す）。
 * @param {Map<string, string>} files 相対パス → Markdown
 * @returns {Map<string, Uint8Array>} 相対パス → docx のバイト列
 */
export function buildTaskenViewDocxFiles(files) {
  const docx = new Map();
  for (const [relative, content] of files) {
    const target = taskenViewDocxTwinOf(relative);
    if (target) docx.set(target, taskenViewDocxFromMarkdown(content));
  }
  return docx;
}
