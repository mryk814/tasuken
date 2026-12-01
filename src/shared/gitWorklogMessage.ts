/**
 * git のコミットメッセージから読む物（#836・#854）。画面（gitWorklogView.ts）と、同期フォルダへの
 * 書き出し（main の gitWorklogExport）が同じ決まりで読むよう、ここに置く。
 *
 * - 書いた AI は本文末尾の `Co-Authored-By:` trailer から読む。作者（git の author）はどのリポでも
 *   本人なので、誰が書いたかはここにしか残らない。書き方の決まりは共通の指示（~/.codex/AGENTS.md）。
 * - 参照リンクは、読み取り器が拾ったトークンと manifest の基底 URL から、ホスト種別ごとの決まりで組む。
 *   種別が分からないリポはリンクにしない（壊れたリンクを出さない）。
 */

import type {
  GitWorklogCommit,
  GitWorklogManifestRepo,
  GitWorklogReference,
} from "./gitWorklogTypes.ts";

/**
 * コミットを書いた AI。作者（git の author）はどのリポでも本人なので、誰が書いたかは
 * メッセージ末尾の `Co-Authored-By:` trailer にしか残らない（Claude Code・Cursor が付ける）。
 */
export interface WorklogAgent {
  /** 絞り込みと色の鍵。家族とモデルの小文字（例 `claude:opus 5.5`）。 */
  key: string;
  family: "claude" | "codex" | "opencode" | "cursor" | "gemini" | "antigravity" | "copilot";
  /** 画面に出す短い名前（例 `Opus 5.5`・`Codex`）。 */
  label: string;
  /** trailer に書かれた名前のまま（例 `Claude Opus 5.5`）。 */
  name: string;
  /** 色（カテゴリ色 chart-1〜6 の番号）。 */
  colorIndex: number;
}

const CO_AUTHOR_LINE = /^co-authored-by:[ \t]*(.+?)[ \t]*<([^>\n]*)>[ \t]*$/gim;

/**
 * 名前の頭か、道具が使う決まったメールで AI と読む。メールは会社のドメイン全体（@google.com など）では
 * なく、道具の noreply の宛先だけにする（その会社の人が共著者に入っても AI にしない）。
 */
const AGENT_FAMILIES: Array<{
  family: WorklogAgent["family"];
  prefix: RegExp;
  email: RegExp | null;
  fallback: string;
}> = [
  {
    family: "claude",
    prefix: /^claude\b\s*/i,
    email: /^noreply@anthropic\.com$/i,
    fallback: "Claude",
  },
  { family: "codex", prefix: /^codex\b\s*/i, email: /^noreply@openai\.com$/i, fallback: "Codex" },
  {
    family: "opencode",
    prefix: /^opencode\b\s*/i,
    email: /^noreply@opencode\.ai$/i,
    fallback: "OpenCode",
  },
  {
    family: "cursor",
    prefix: /^cursor(?: agent)?\b\s*/i,
    email: /^cursoragent@cursor\.com$/i,
    fallback: "Cursor",
  },
  { family: "gemini", prefix: /^gemini\b\s*/i, email: null, fallback: "Gemini" },
  {
    family: "antigravity",
    prefix: /^antigravity\b\s*/i,
    email: null,
    fallback: "Antigravity",
  },
  { family: "copilot", prefix: /^copilot\b\s*/i, email: null, fallback: "Copilot" },
];

/**
 * AI の色（カテゴリ色 chart-1〜6 の番号）。細い列では点だけで見分けるので、よく出る組み合わせ
 * （Claude のモデルどうし、Claude と Codex）が同じ色にならないよう決めておき、知らない物は名前から決める。
 */
function agentColorIndex(family: WorklogAgent["family"], label: string): number {
  const lower = label.toLowerCase();
  if (family === "claude") {
    if (lower.startsWith("opus")) return 3;
    if (lower.startsWith("fable")) return 4;
    if (lower.startsWith("sonnet")) return 1;
    if (lower.startsWith("haiku")) return 2;
  }
  if (family === "codex") return 2;
  if (family === "opencode") return 0;
  if (family === "antigravity") return 1;
  if (family === "cursor" || family === "copilot") return 5;
  let hash = 0;
  for (const char of lower) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 6;
}

/** trailer の名前とメール 1 組を AI として読む。人の共著者は null。 */
export function parseAgent(name: string, email: string): WorklogAgent | null {
  const trimmed = name.trim();
  for (const entry of AGENT_FAMILIES) {
    const byName = entry.prefix.test(trimmed);
    if (!byName && !entry.email?.test(email.trim())) continue;
    // Claude は家族名を外したモデル名（Opus 5.5）、ほかはモデルが無ければ家族名だけ。
    const model = byName ? trimmed.replace(entry.prefix, "").trim() : trimmed;
    const label =
      entry.family === "claude"
        ? model || entry.fallback
        : model && model.toLowerCase() !== entry.fallback.toLowerCase()
          ? `${entry.fallback} ${model}`
          : entry.fallback;
    return {
      key: `${entry.family}:${label.toLowerCase()}`,
      family: entry.family,
      label,
      name: trimmed,
      colorIndex: agentColorIndex(entry.family, label),
    };
  }
  return null;
}

const agentCache = new WeakMap<GitWorklogCommit, WorklogAgent[]>();

/** コミットの本文の trailer から、書いた AI を出現順に返す（同じ AI は 1 回）。 */
export function commitAgents(commit: Pick<GitWorklogCommit, "body">): WorklogAgent[] {
  const cached = agentCache.get(commit as GitWorklogCommit);
  if (cached) return cached;
  const agents: WorklogAgent[] = [];
  for (const match of commit.body.matchAll(CO_AUTHOR_LINE)) {
    const agent = parseAgent(match[1], match[2]);
    if (agent && !agents.some((known) => known.key === agent.key)) agents.push(agent);
  }
  agentCache.set(commit as GitWorklogCommit, agents);
  return agents;
}

/**
 * 画面に出す本文。AI の `Co-Authored-By:` 行は印で出すので本文から外す（人の共著者と他の trailer は残す）。
 */
export function displayBody(body: string): string {
  return body
    .replace(CO_AUTHOR_LINE, (line, name: string, email: string) =>
      parseAgent(name, email) ? "\u0000" : line,
    )
    .split("\n")
    .filter((line) => line !== "\u0000")
    .join("\n")
    .replace(/\s+$/, "");
}

// ---- 参照リンク ---------------------------------------------------------------------

export type WorklogLinkTarget = Pick<GitWorklogManifestRepo, "hostKind" | "baseUrl"> & {
  /** 登録したリポの名前（小文字）。持ち主を省いた別リポの参照（`awai#125`）は、これに当たるときだけつなぐ。 */
  knownRepos?: ReadonlySet<string>;
};

const isHttpUrl = (value: string): boolean => /^https?:\/\/[^\s/]+/i.test(value);

/**
 * 参照トークン 1 件の行き先。リンクにできないものは null（素の文字のまま出す）。
 *  - GitHub `#N` → `{base}/issues/N`（PR の番号でも GitHub が振り替える）
 *  - GitLab `!N` → `{base}/-/merge_requests/N`、`#N` → `{base}/-/issues/N`
 *  - 生の URL はそのまま（リポのホスト種別に依らない）
 *  - ホスト種別が分からない・基底 URL が無い → null
 */
export function buildReferenceUrl(
  reference: GitWorklogReference,
  repo: WorklogLinkTarget | null | undefined,
): string | null {
  if (reference.kind === "url") return isHttpUrl(reference.raw) ? reference.raw : null;
  if (!repo || !repo.baseUrl || !isHttpUrl(repo.baseUrl)) return null;
  const id = typeof reference.id === "number" ? reference.id : Number(reference.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const base = repo.baseUrl.replace(/\/+$/, "");
  const isMergeRequest = reference.kind === "mr" || reference.kind === "merge_request";
  if (repo.hostKind === "github") {
    return reference.kind === "number" ? `${base}/issues/${id}` : null;
  }
  if (repo.hostKind === "gitlab") {
    if (isMergeRequest) return `${base}/-/merge_requests/${id}`;
    return reference.kind === "number" ? `${base}/-/issues/${id}` : null;
  }
  return null;
}

export interface WorklogTextSegment {
  text: string;
  /** リンクにする部分だけ行き先が入る。 */
  href: string | null;
}

/**
 * `#12`・`!12` を当ててよい位置か。読み取り器の抽出（tools/git-worklog/projection.mjs の
 * extractReferences）と同じ境目：後ろに英数字が続かず、前は英数字・`&`・`!`・`#`・`/` でない。
 * ただし GitLab の定型 `group/proj!12` のように、パスの直後は当てる。
 */
function isTokenBoundary(text: string, start: number, end: number): boolean {
  if (/^\w/.test(text.slice(end, end + 1))) return false;
  const before = text.slice(0, start);
  return !/[\w&!#/]$/.test(before) || /[\w.-]\/[\w.-]+$/.test(before);
}

/**
 * 別リポの番号参照（`awai#125`・`mryk814/awai#125`）。読み取り器は拾わない（前が英数字なので）。
 */
const CROSS_REPO_REF = /(?<![\w./#-])(?:([A-Za-z0-9][\w.-]*)\/)?([A-Za-z][\w.-]*)#(\d{1,9})(?!\w)/g;
/** GitHub の持ち主（ユーザー・組織）の名前の形。`foo.example/page#12` のドメインを持ち主にしない。 */
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * 別リポの番号参照の行き先。GitHub は同じホストの `{持ち主}/{名前}/issues/N`、GitLab は同じ名前空間の
 * `{名前空間}/{名前}/-/issues/N`。持ち主を省いたら、いま見ているリポと同じ持ち主（名前空間）とみなす。
 * 持ち主を省いた形は、登録したリポの名前（knownRepos）に当たるときだけつなぐ。`fix#3`・`issue#12`・
 * `C#12` のような、ただの語に `#` が続いた物を別リポにしない。
 */
export function buildCrossRepoUrl(
  owner: string | null,
  name: string,
  id: number,
  repo: WorklogLinkTarget | null | undefined,
): string | null {
  if (!repo?.baseUrl || !isHttpUrl(repo.baseUrl) || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }
  if (owner === null && !repo.knownRepos?.has(name.toLowerCase())) return null;
  if (owner !== null && repo.hostKind === "github" && !GITHUB_OWNER.test(owner)) return null;
  let base: URL;
  try {
    base = new URL(repo.baseUrl);
  } catch {
    return null;
  }
  const segments = base.pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const namespace = owner ?? segments.slice(0, -1).join("/");
  if (repo.hostKind === "github") return `${base.origin}/${namespace}/${name}/issues/${id}`;
  if (repo.hostKind === "gitlab") return `${base.origin}/${namespace}/${name}/-/issues/${id}`;
  return null;
}

/** 文（件名や本文）を、参照リンクとそれ以外に分ける。リンクにできない参照は素の文字に残す。 */
export function linkifyWorklogText(
  text: string,
  references: readonly GitWorklogReference[],
  repo: WorklogLinkTarget | null | undefined,
): WorklogTextSegment[] {
  const targets = references
    .map((reference) => ({ reference, href: buildReferenceUrl(reference, repo) }))
    .filter(
      (entry): entry is { reference: GitWorklogReference; href: string } =>
        entry.href !== null && entry.reference.raw !== "",
    )
    // 長い原文から当てる（URL の中の `#12` を番号参照として切らない）。
    .sort((a, b) => b.reference.raw.length - a.reference.raw.length);
  if (text === "") return [{ text, href: null }];

  const hits: Array<{ start: number; end: number; href: string }> = [];
  const overlaps = (start: number, end: number) =>
    hits.some((hit) => start < hit.end && end > hit.start);
  // URL → 別リポの参照 → 同じリポの番号の順に当てる（`mryk814/awai#23` の `#23` を今のリポの 23 にしない）。
  const urls = targets.filter((target) => target.reference.kind === "url");
  const others = targets.filter((target) => target.reference.kind !== "url");
  const place = (list: typeof targets) => {
    for (const { reference, href } of list) {
      let from = 0;
      while (from <= text.length) {
        const start = text.indexOf(reference.raw, from);
        if (start < 0) break;
        const end = start + reference.raw.length;
        from = end;
        if (overlaps(start, end)) continue;
        if (reference.kind !== "url" && !isTokenBoundary(text, start, end)) continue;
        hits.push({ start, end, href });
      }
    }
  };
  place(urls);
  for (const match of text.matchAll(CROSS_REPO_REF)) {
    const start = match.index;
    const end = start + match[0].length;
    const href = buildCrossRepoUrl(match[1] ?? null, match[2], Number(match[3]), repo);
    if (href && !overlaps(start, end)) hits.push({ start, end, href });
  }
  place(others);
  if (hits.length === 0) return [{ text, href: null }];
  hits.sort((a, b) => a.start - b.start);
  const segments: WorklogTextSegment[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start > cursor) segments.push({ text: text.slice(cursor, hit.start), href: null });
    segments.push({ text: text.slice(hit.start, hit.end), href: hit.href });
    cursor = hit.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), href: null });
  return segments;
}
