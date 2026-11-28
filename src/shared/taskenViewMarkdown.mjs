/**
 * View（現在形の射影）の Markdown の形（#849 [802U2]）。
 *
 * taskenViewSnapshot.mjs が組んだ「相対パス → 内容モデル」を Markdown にする純粋な
 * 関数。ファイルに触らない（書き出しは main の services/taskenView.mjs）。
 *
 * 形の決まり（#802 の Gemini 相談の結果、2026-11-29）:
 * - index.md は全体の地図：鮮度の印、Focus（期限切れ・7 日以内に期限・知らせあり）、
 *   Theme の一覧表、文書の一覧、完了の保管へのリンク（保管があるときだけ）。
 * - completed/YYYY-MM.md は完了の保管（#852）：その月に完了した Task を Theme ごとに。
 * - 鮮度の印（source_as_of・generated_at・source_watermark・publisher_device）は
 *   index.md の front matter にだけ書く。ほかのファイルの front matter は、そのファイル
 *   の中身で決まる値（id・title・status・content_updated_at）だけにする。生成の時刻を
 *   各ファイルに書くと、中身が同じでも毎回すべてのファイルが書き換わるため。
 * - Task は見出しと、そのすぐ下のメタ行（ID・状態・期日・知らせ・参照・概要・最新の
 *   進捗）。ドライブ側の AI が根拠として引きやすいよう、本文に明示する。
 * - 改行は LF、末尾の改行は 1 つ。
 */

import { buildTaskenViewModel } from "./taskenViewSnapshot.mjs";
import { taskenViewRelativeHref } from "./taskenViewNaming.mjs";

const KIND_LABELS = { document: "文書", note: "ノート", task: "Task", chat_ref: "会話録" };

function finishFile(content) {
  return `${content.replace(/\n+$/, "")}\n`;
}

/** YAML の値。記号を含むときは JSON の文字列（YAML の二重引用符として読める）にする。 */
function yamlValue(value) {
  const raw = String(value);
  return /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/.test(raw) ? raw : JSON.stringify(raw);
}

function frontMatterBlock(entries) {
  const lines = ["---"];
  for (const [key, value] of entries) {
    if (value === null || value === undefined || value === "") continue;
    lines.push(`${key}: ${yamlValue(value)}`);
  }
  lines.push("---");
  return lines.join("\n");
}

function fileFrontMatter(frontMatter) {
  return frontMatterBlock([
    ["id", frontMatter.id],
    ["title", frontMatter.title],
    ["status", frontMatter.status],
    ["content_updated_at", frontMatter.content_updated_at],
  ]);
}

/** リンクの文字の中で、リンクを壊す記号を逃がす。 */
function linkText(value) {
  return String(value).replace(/([\\[\]])/g, "\\$1");
}

/** リンク先。空白や括弧を含むときは <> で囲む（CommonMark）。 */
function linkHref(href) {
  const safe = String(href).replace(/[<>]/g, (char) => encodeURIComponent(char));
  return /[\s()]/.test(safe) ? `<${safe}>` : safe;
}

/** 地の文に出す題名。リンクや角括弧の記法として読まれないよう逃がす。 */
function plain(value) {
  return linkText(value);
}

function link(title, href) {
  return `[${linkText(title)}](${linkHref(href)})`;
}

function tableCell(value) {
  return String(value).replace(/\|/g, "\\|");
}

/**
 * 本文の中の相対リンク（URL の scheme も # も無い物）を文字にする。本人の Markdown の
 * 相対リンクは Tasken の中の置き場を指していて、View の中では切れたリンクになるため。
 * 画像は代わりの文字にする。URL（https: など）と # のリンクはそのまま。
 */
function unlinkRelative(line) {
  return line
    .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (match, alt, href) =>
      /^[a-z][a-z0-9+.-]*:/i.test(href.trim()) ? match : alt,
    )
    .replace(/(?<![\\!])\[([^\]]*)\]\(([^)]*)\)/g, (match, label, href) => {
      const target = href.trim().replace(/^<|>$/g, "");
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) return match;
      return target ? `${label}（${target}）` : label;
    });
}

/**
 * 埋め込む本文を整える。見出しを下げて、ファイルの見出しの並びを崩さないようにし、
 * 相対リンクを文字にする。コードの囲みの中は触らない。
 */
function demoteHeadings(markdown, minLevel) {
  // 行ごとに、コードの囲みの外の見出しか（その段）を見分ける。
  let fence = "";
  const lines = String(markdown)
    .split("\n")
    .map((line) => {
      const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fenceMatch) {
        if (!fence) fence = fenceMatch[1][0];
        else if (fenceMatch[1][0] === fence) fence = "";
        return { line, code: true };
      }
      if (fence) return { line, code: true };
      const heading = line.match(/^(#{1,6})(\s.*|)$/);
      return heading ? { line, level: heading[1].length, rest: heading[2] } : { line };
    });
  // いちばん上の見出しが minLevel になるように、全体を同じ段だけ下げる（形は保つ）。
  const top = Math.min(7, ...lines.filter((entry) => entry.level).map((entry) => entry.level));
  const shift = Math.max(0, minLevel - top);
  return lines
    .map((entry) => {
      if (entry.code) return entry.line;
      if (!entry.level) return unlinkRelative(entry.line);
      return `${"#".repeat(Math.min(6, entry.level + shift))}${unlinkRelative(entry.rest)}`;
    })
    .join("\n");
}

function referenceText(reference, from) {
  const label = KIND_LABELS[reference.kind] || reference.kind;
  if (!reference.path) return `${label}「${plain(reference.title)}」（ID: ${reference.id}）`;
  return `${link(reference.title, taskenViewRelativeHref(from, reference.path))}（${label}）`;
}

function renderTask(task, level, from) {
  const lines = [`${"#".repeat(level)} ${plain(task.title)}`];
  const facts = [`ID: ${task.id}`, `状態: ${task.stateLabel}`];
  if (task.due) facts.push(`期日: ${task.due}`);
  if (task.planned) facts.push(`予定: ${task.planned}`);
  for (const reminder of task.reminders) facts.push(`知らせ: ${reminder}`);
  if (task.placeReminder) facts.push(`場所の知らせ: ${task.placeReminder}`);
  lines.push(`- ${facts.join(" ／ ")}`);
  if (task.references.length) {
    lines.push(`- 参照: ${task.references.map((ref) => referenceText(ref, from)).join("、")}`);
  }
  if (task.summary) lines.push(`- 概要: ${unlinkRelative(task.summary)}`);
  for (const progress of task.progress) {
    const head = [progress.at, progress.by].filter(Boolean).join(" ");
    lines.push(`- 最新の進捗: ${head ? `${head} — ` : ""}${unlinkRelative(progress.summary)}`);
  }
  if (task.attachments.length) lines.push(`- 添付: ${task.attachments.join(", ")}`);
  if (task.description) lines.push("", demoteHeadings(task.description, Math.min(6, level + 1)));
  if (task.checklist.length) {
    lines.push("");
    for (const item of task.checklist)
      lines.push(`- [${item.done ? "x" : " "}] ${plain(item.title)}`);
  }
  for (const child of task.children) {
    lines.push("", ...renderTask(child, Math.min(6, level + 1), from));
  }
  return lines;
}

function renderTheme(model) {
  const from = model.path;
  const lines = [fileFrontMatter(model.frontMatter), "", `# ${plain(model.heading)}`];
  if (model.description) lines.push("", demoteHeadings(model.description, 2));
  // 完了した Task はここに出さない。ドライブ側の AI が Theme のファイルだけを読んでも完了の在り処に
  // 気づけるよう、時計に依らない固定の一文で index の月ごとの保管へ導く（保管へ直に結ぶと、窓が
  // 動くたびに Theme のファイルが書き換わる）。
  lines.push(
    "",
    `[全体の地図（index）](${taskenViewRelativeHref(from, "index.md")})。完了した Task は、index から月ごとの完了の保管へ。`,
  );
  lines.push("", `## 未完了の Task（${model.openCount}）`, "");
  if (!model.tasks.length) lines.push("（ありません）");
  model.tasks.forEach((task, index) => {
    if (index) lines.push("");
    lines.push(...renderTask(task, 3, from));
  });
  if (model.notes.length) {
    lines.push("", "## ノート");
    for (const note of model.notes) {
      lines.push("", `### ${plain(note.title)}`);
      if (note.mode === "inline") {
        lines.push(`- ID: ${note.id}`);
        if (note.body) lines.push("", demoteHeadings(note.body, 4));
      } else if (note.mode === "doc") {
        lines.push(
          `- ID: ${note.id} ／ 本文: ${link("別のファイル", taskenViewRelativeHref(from, note.path))}`,
        );
      } else {
        lines.push(`- ID: ${note.id} ／ 本文: ${link("正本 Markdown", note.href)}`);
      }
    }
  }
  if (model.documents.length) {
    lines.push("", "## 文書", "");
    for (const document of model.documents) {
      // 持ち主の Task が閉じていれば、docs/ の側と同じ印（完了／中止）を付ける。
      const closed = document.ownerTaskClosedLabel ? `（${document.ownerTaskClosedLabel}）` : "";
      const owner = document.ownerTaskTitle
        ? ` — Task「${plain(document.ownerTaskTitle)}」${closed}`
        : "";
      lines.push(
        `- ${link(document.title, taskenViewRelativeHref(from, document.path))}${owner}（ID: ${document.id}）`,
      );
    }
  }
  if (model.chatRefs.length) {
    lines.push("", "## 会話録", "");
    for (const chat of model.chatRefs) {
      lines.push(
        `- ${[plain(chat.title), chat.at, `ID: ${chat.id}`].filter(Boolean).join(" ／ ")}`,
      );
    }
  }
  return finishFile(lines.join("\n"));
}

function renderDoc(model) {
  const from = model.path;
  const facts = [
    `種類: ${KIND_LABELS[model.kind] || model.kind}`,
    `ID: ${model.frontMatter.id}`,
    `Theme: ${link(model.themeTitle, taskenViewRelativeHref(from, model.themePath))}`,
  ];
  if (model.ownerTask) {
    facts.push(
      model.ownerTask.open
        ? `Task: ${link(model.ownerTask.title, taskenViewRelativeHref(from, model.themePath))}（ID: ${model.ownerTask.id}）`
        : `Task: ${plain(model.ownerTask.title)}（ID: ${model.ownerTask.id}・${model.ownerTask.closedLabel || "完了"}）`,
    );
  }
  const lines = [
    fileFrontMatter(model.frontMatter),
    "",
    `# ${plain(model.title)}`,
    "",
    `- ${facts.join(" ／ ")}`,
  ];
  if (model.body) lines.push("", demoteHeadings(model.body, 2));
  return finishFile(lines.join("\n"));
}

/**
 * 完了の保管の 1 か月（completed/YYYY-MM.md、#852）。Theme ごとの見出しの下に、完了した
 * Task を見出しとメタ行で並べる。Theme のファイルと docs/ へは結ぶ（どちらも時計に
 * 依らず在る）。ほかの月への行き来は index から（隣の月を結ぶと、窓が動くたびに
 * すべての月のファイルが書き換わるため）。
 */
function renderCompleted(model) {
  const from = model.path;
  const lines = [
    fileFrontMatter(model.frontMatter),
    "",
    `# ${plain(model.frontMatter.title)}`,
    "",
    `${model.month} に完了した Task（${model.count} 件）。中止した Task は含みません。`,
    "",
    `[全体の地図（index）](${taskenViewRelativeHref(from, "index.md")})`,
  ];
  for (const group of model.groups) {
    lines.push("", `## ${plain(group.title)}（${group.tasks.length}）`);
    if (group.path) {
      lines.push("", link("Theme のファイル", taskenViewRelativeHref(from, group.path)));
    }
    for (const task of group.tasks) {
      lines.push("", `### ${plain(task.title)}`, `- ID: ${task.id} ／ 完了: ${task.completedAt}`);
      if (task.note) lines.push(`- 完了メモ: ${unlinkRelative(task.note)}`);
      if (task.summary) lines.push(`- 概要: ${unlinkRelative(task.summary)}`);
      if (task.documents.length) {
        const documents = task.documents.map((document) =>
          document.path
            ? link(document.title, taskenViewRelativeHref(from, document.path))
            : `${plain(document.title)}（ID: ${document.id}）`,
        );
        lines.push(`- 文書: ${documents.join("、")}`);
      }
    }
  }
  if (model.omitted > 0) {
    lines.push(
      "",
      `ほかに、この月の早い方に完了した ${model.omitted} 件は載せていません（Tasken 本体で見られます）。`,
    );
  }
  return finishFile(lines.join("\n"));
}

/** +09:00 の ISO（YYYY-MM-DDTHH:mm:ss+09:00）を「YYYY-MM-DD HH:mm」にする。 */
function displayTime(iso) {
  const match = String(iso || "").match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return match ? `${match[1]} ${match[2]}` : "";
}

function renderIndex(model, { generatedAt }) {
  const lines = [
    frontMatterBlock([
      ["source_as_of", model.marks.source_as_of],
      ["generated_at", generatedAt],
      ["source_watermark", model.marks.source_watermark],
      ["publisher_device", model.marks.publisher_device],
    ]),
    "",
    "# Tasken の現在形",
    "",
    `Tasken の内容を写した生成物です${
      model.marks.source_as_of ? `（${displayTime(model.marks.source_as_of)} 時点）` : ""
    }。ここを編集しても Tasken には戻りません。`,
    "",
    "## Focus",
  ];
  const focusLine = (entry, extra) =>
    `- ${link(entry.title, entry.path)} — ${[plain(entry.themeTitle), extra, `ID: ${entry.id}`]
      .filter(Boolean)
      .join(" ／ ")}`;
  const sections = [
    ["期限切れ", model.focus.overdue, (entry) => focusLine(entry, `期日: ${entry.due}`)],
    ["7 日以内に期限", model.focus.dueSoon, (entry) => focusLine(entry, `期日: ${entry.due}`)],
    ["知らせあり", model.focus.reminders, (entry) => focusLine(entry, `知らせ: ${entry.reminder}`)],
  ].filter(([, entries]) => entries.length);
  if (!sections.length) lines.push("", "今、急ぐものはありません。");
  for (const [title, entries, line] of sections) {
    lines.push("", `### ${title}（${entries.length}）`, "", ...entries.map(line));
  }
  lines.push("", "## Theme", "");
  if (!model.themes.length) {
    lines.push("（ありません）");
  } else {
    lines.push("| Theme | 状態 | 未完了 | 期限切れ |", "| --- | --- | ---: | ---: |");
    for (const row of model.themes) {
      lines.push(
        `| ${tableCell(link(row.title, row.path))} | ${tableCell(row.status || "—")} | ${row.openCount} | ${row.overdueCount} |`,
      );
    }
  }
  if (model.docs.length) {
    lines.push("", "## 文書", "");
    for (const doc of model.docs) {
      lines.push(
        `- ${link(doc.title, doc.path)} — ${KIND_LABELS[doc.kind] || doc.kind} ／ ${plain(doc.themeTitle)}`,
      );
    }
  }
  // 完了の保管（#852）は、保管のファイルがあるときだけ結ぶ（リンクを切らさない）。
  if (model.completedArchives.length) {
    lines.push(
      "",
      "## 完了の保管",
      "",
      "当月と前 2 か月に完了した Task を、月ごとに置いています（中止は含みません）。",
      "",
    );
    for (const archive of model.completedArchives) {
      lines.push(
        `- ${link(archive.title || archive.path, archive.path)}${
          Number.isFinite(archive.count) ? ` — ${archive.count} 件` : ""
        }`,
      );
    }
  }
  return finishFile(lines.join("\n"));
}

/**
 * 内容モデルを Markdown にする。
 * @param {Map<string, object>} models buildTaskenViewModel の返り値
 * @param {{ generatedAt?: string | null }} [options] index の generated_at（書き手が決める）
 * @returns {Map<string, string>} 相対パス → 中身
 */
export function renderTaskenViewMarkdown(models, { generatedAt = null } = {}) {
  const files = new Map();
  for (const [relative, model] of models) {
    if (model.kind === "index") files.set(relative, renderIndex(model, { generatedAt }));
    else if (model.kind === "theme") files.set(relative, renderTheme(model));
    else if (model.kind === "completed") files.set(relative, renderCompleted(model));
    else files.set(relative, renderDoc(model));
  }
  return files;
}

/**
 * snapshot から Markdown のファイル群まで一度に作る。
 * @param {Record<string, unknown>} snapshot collectTaskenViewSnapshot の返り値（の形）
 * @param {{ now?: Date, generatedAt?: string | null }} [options]
 */
export function buildTaskenViewFiles(snapshot, { now, generatedAt = null } = {}) {
  return renderTaskenViewMarkdown(buildTaskenViewModel(snapshot, { now }), { generatedAt });
}
