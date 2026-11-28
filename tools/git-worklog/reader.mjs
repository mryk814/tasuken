// git 作業ログ読み取り器（#834）。設定に登録したリポの git log を、manifest.json ＋ リポ別 JSONL にする。
//
// 本体（Tasken）とはコマンドライン境界（cli.mjs）だけでつながる。ここは Node の組み込みと git の実行ファイルだけに頼る。
// 出力の置き場は引数で受け取るだけで、どこにも決め打ちしない（プロファイルのキャッシュでも同期フォルダーでもよい）。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import path from "node:path";

import {
  DEFAULT_WINDOW_DAYS,
  GIT_LOG_FORMAT,
  SCHEMA_VERSION,
  buildCommitLine,
  compareText,
  computeRefDigest,
  createBranchHinter,
  computeBranchEvidence,
  inferBaseUrl,
  inferHostKind,
  jsonlFileName,
  normalizeRemoteUrl,
  parseGitLog,
  repoIdentifier,
  sanitizeRemoteUrl,
  serializeJsonl,
  serializeManifest,
  sortCommitLines,
} from "./projection.mjs";

const MAX_BUFFER = 1024 * 1024 * 1024;

// ロケール・ページャ・名前対応表・色・改名検出・署名表示の個人設定を切り離す（出力を環境に依存させない）。
const GIT_NEUTRAL_ARGS = [
  "--no-pager",
  "--no-optional-locks",
  "-c",
  "core.quotepath=off",
  "-c",
  "core.pager=cat",
  "-c",
  "color.ui=false",
  "-c",
  "log.mailmap=false",
  "-c",
  "log.showSignature=false",
  "-c",
  "log.decorate=short",
  "-c",
  "diff.renames=false",
  "-c",
  "i18n.logOutputEncoding=UTF-8",
];

function gitEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    // 親が git のフック等から呼ばれていても、別のリポを指す変数を引き継がない。
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return {
    ...env,
    LC_ALL: "C",
    LANG: "C",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** git を実行して UTF-8 の文字列で返す。不正なバイト列は置換文字になり、落ちない。 */
export function runGit(cwd, args) {
  const result = spawnSync("git", [...GIT_NEUTRAL_ARGS, ...args], {
    cwd,
    env: gitEnvironment(),
    encoding: "buffer",
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    ok: !result.error && result.status === 0,
    stdout: decoder.decode(result.stdout ?? new Uint8Array()),
    stderr: decoder.decode(result.stderr ?? new Uint8Array()),
    spawnError: result.error ?? null,
  };
}

function gitOrThrow(cwd, args) {
  const result = runGit(cwd, args);
  if (!result.ok) {
    if (result.spawnError) throw new Error("git を実行できません");
    throw new Error(`git ${args[0]} が失敗しました`);
  }
  return result.stdout;
}

// ---- 設定 ---------------------------------------------------------------------

/** 設定ファイルを読んで検証する。相対パスは設定ファイルの場所からの相対。 */
export function loadConfig(configPath) {
  const absolute = path.resolve(configPath);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absolute, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`設定ファイルを読めません: ${error instanceof Error ? error.message : error}`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.repos)) {
    throw new Error("設定ファイルに repos の配列がありません");
  }
  const base = path.dirname(absolute);
  const repos = parsed.repos.map((entry, index) => {
    if (!entry || typeof entry.path !== "string" || !entry.path) {
      throw new Error(`repos[${index}] に path がありません`);
    }
    for (const key of ["name", "hostKind", "baseUrl"]) {
      if (entry[key] != null && typeof entry[key] !== "string") {
        throw new Error(`repos[${index}].${key} は文字列で指定してください`);
      }
    }
    return {
      path: path.resolve(base, entry.path),
      name: entry.name || null,
      hostKind: entry.hostKind || null,
      baseUrl: entry.baseUrl || null,
    };
  });
  const windowDays = parsed.windowDays == null ? null : Number(parsed.windowDays);
  if (windowDays !== null && !(windowDays > 0))
    throw new Error("windowDays は正の数にしてください");
  return { repos, windowDays };
}

// ---- 対象期間 -----------------------------------------------------------------

/** 対象期間の開始（UTC の日の頭）。since が日付で渡されればそれ、無ければ now から days 日前。 */
export function computeWindowStart({ now, days, since }) {
  if (since) {
    const parsed = new Date(since);
    if (Number.isNaN(parsed.getTime())) throw new Error(`--since を読めません: ${since}`);
    return startOfUtcDay(parsed);
  }
  return startOfUtcDay(new Date(now.getTime() - days * 86400000));
}

function startOfUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

// ---- 1リポの下調べ ------------------------------------------------------------

function refDump(cwd) {
  return gitOrThrow(cwd, [
    "for-each-ref",
    "--format=%(refname)\t%(objectname)",
    "refs/heads",
    "refs/remotes",
    "refs/tags",
  ])
    .split("\n")
    .filter(Boolean)
    .sort(compareText);
}

function refExists(cwd, ref) {
  return runGit(cwd, ["show-ref", "--verify", "--quiet", ref]).ok;
}

/** 既定ブランチを origin/HEAD から、無ければ main／master／develop の順に存在を確かめて特定する。 */
function resolveDefaultBranch(cwd) {
  const symbolic = runGit(cwd, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const candidates = [];
  if (symbolic.ok) {
    const name = symbolic.stdout.trim().replace(/^refs\/remotes\/origin\//, "");
    if (name) candidates.push(name);
  }
  candidates.push("main", "master", "develop");
  for (const name of candidates) {
    if (refExists(cwd, `refs/heads/${name}`)) return { name, ref: `refs/heads/${name}` };
    if (refExists(cwd, `refs/remotes/origin/${name}`)) {
      return { name, ref: `refs/remotes/origin/${name}` };
    }
  }
  return { name: null, ref: null };
}

function pickRemoteUrl(cwd) {
  const origin = runGit(cwd, ["config", "--get", "remote.origin.url"]);
  if (origin.ok && origin.stdout.trim()) return origin.stdout.trim();
  const remotes = runGit(cwd, ["remote"])
    .stdout.split("\n")
    .map((name) => name.trim())
    .filter(Boolean)
    .sort(compareText);
  for (const name of remotes) {
    const url = runGit(cwd, ["config", "--get", `remote.${name}.url`]);
    if (url.ok && url.stdout.trim()) return url.stdout.trim();
  }
  return null;
}

/** 設定の1件を読み、識別子や ref ダイジェストまで決める。壊れていれば status=error の項目にする。 */
export function probeRepo(entry, { windowStartIso }) {
  const failed = (message, partial = {}) => ({
    ok: false,
    entry,
    manifest: {
      id: partial.id ?? repoIdentifier(null, entry.path),
      name: entry.name || path.basename(entry.path),
      path: entry.path,
      remoteUrl: null,
      hostKind: entry.hostKind || "unknown",
      baseUrl: entry.baseUrl ? entry.baseUrl.replace(/\/+$/, "") : null,
      defaultBranch: null,
      refDigest: null,
      status: "error",
      error: message,
      file: null,
      commitCount: 0,
    },
  });
  if (!existsSync(entry.path)) return failed("パスが存在しません");
  const inside = runGit(entry.path, ["rev-parse", "--git-dir"]);
  if (!inside.ok) {
    return failed(inside.spawnError ? "git を実行できません" : "git リポジトリではありません");
  }
  try {
    const remoteRaw = pickRemoteUrl(entry.path);
    const normalized = normalizeRemoteUrl(remoteRaw);
    const id = repoIdentifier(normalized, entry.path);
    const hostKind = inferHostKind(normalized, entry.hostKind);
    const baseUrl = inferBaseUrl(normalized, hostKind, entry.baseUrl);
    const defaultBranch = resolveDefaultBranch(entry.path);
    const refs = refDump(entry.path);
    const head = runGit(entry.path, ["rev-parse", "--verify", "-q", "HEAD"]);
    const remoteUrl = remoteRaw ? sanitizeRemoteUrl(remoteRaw) : null;
    const refDigest = computeRefDigest({
      schemaVersion: SCHEMA_VERSION,
      windowStart: windowStartIso,
      id,
      remoteUrl,
      defaultBranch: defaultBranch.name,
      head: head.ok ? head.stdout.trim() : null,
      refs,
    });
    const name =
      entry.name ||
      (normalized ? normalized.split("/").slice(-1)[0] : null) ||
      path.basename(entry.path);
    return {
      ok: true,
      entry,
      defaultRef: defaultBranch.ref,
      hasHead: head.ok,
      manifest: {
        id,
        name,
        path: entry.path,
        remoteUrl,
        hostKind,
        baseUrl,
        defaultBranch: defaultBranch.name,
        refDigest,
        status: "ok",
        error: null,
        file: jsonlFileName(id),
        commitCount: 0,
      },
    };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

// ---- コミットの取得 -----------------------------------------------------------

/** 各ブランチの先端（ローカル優先で名前を畳む。既定ブランチは除く）。 */
function listBranchTips(cwd, defaultName) {
  const byName = new Map();
  const output = gitOrThrow(cwd, [
    "for-each-ref",
    "--format=%(refname)\t%(objectname)",
    "refs/heads",
    "refs/remotes",
  ]);
  for (const line of output.split("\n").filter(Boolean)) {
    const [ref, tip] = line.split("\t");
    const isLocal = ref.startsWith("refs/heads/");
    const name = isLocal
      ? ref.slice("refs/heads/".length)
      : ref.replace(/^refs\/remotes\/[^/]+\//, "");
    if (name === "HEAD" || name === defaultName) continue;
    const known = byName.get(name);
    if (!known || (isLocal && !known.isLocal)) byName.set(name, { name, isLocal, tip });
  }
  return [...byName.values()];
}

function readCommitLines(probe, { windowEpoch }) {
  const cwd = probe.entry.path;
  const repoId = probe.manifest.id;
  const logArgs = [
    "log",
    "--no-mailmap",
    "--encoding=UTF-8",
    "--no-renames",
    "--no-color",
    "--numstat",
    "--decorate=short",
    "--decorate-refs-exclude=refs/stash",
    `--max-age=${windowEpoch}`,
    `--format=${GIT_LOG_FORMAT}`,
    "--branches",
    "--remotes",
  ];
  if (probe.hasHead) logArgs.push("HEAD");
  const records = parseGitLog(gitOrThrow(cwd, logArgs));

  const defaultName = probe.manifest.defaultBranch;
  const defaultTip = probe.defaultRef
    ? runGit(cwd, ["rev-parse", "--verify", "-q", probe.defaultRef]).stdout.trim()
    : "";
  // 系譜・固有コミット・マージの取り込みは、取得済みの親子関係から計算する（git を何度も呼ばない）。
  const evidence =
    defaultName !== null && defaultTip
      ? computeBranchEvidence({ records, defaultTip, branchTips: listBranchTips(cwd, defaultName) })
      : { lineage: new Set(), branches: [], mergeAttributions: [] };
  const hintFor = createBranchHinter({ defaultBranch: defaultName, ...evidence });
  return sortCommitLines(
    records.map((record) => buildCommitLine(record, { repoId, hint: hintFor(record.hash) })),
  );
}

// ---- 書き出し -----------------------------------------------------------------

function writeFileAtomic(target, content) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, target);
}

function readPreviousManifest(outDir) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(outDir, "manifest.json"), "utf8"));
    return parsed?.schemaVersion === SCHEMA_VERSION ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 読み取り器の本体。
 * @param {{ configPath: string, outDir: string, days?: number, since?: string, force?: boolean, now?: Date }} options
 * @returns manifest と実行の要約（どのリポを飛ばしたか等。時間依存の値は manifest にしか入れない）
 */
export function runWorklog({ configPath, outDir, days, since, force = false, now = new Date() }) {
  const config = loadConfig(configPath);
  const windowDays = days ?? config.windowDays ?? DEFAULT_WINDOW_DAYS;
  const windowStart = computeWindowStart({ now, days: windowDays, since });
  const windowStartIso = windowStart.toISOString();
  const windowEpoch = Math.floor(windowStart.getTime() / 1000);
  const absoluteOut = path.resolve(outDir);
  const previous = readPreviousManifest(absoluteOut);
  const previousById = new Map((previous?.repos ?? []).map((repo) => [repo.id, repo]));

  const repos = [];
  const duplicates = [];
  const claimed = new Map();
  const summary = { generated: [], skipped: [], failed: [] };

  for (const entry of config.repos) {
    const probe = probeRepo(entry, { windowStartIso });
    const id = probe.manifest.id;
    if (claimed.has(id)) {
      duplicates.push({ id, path: entry.path, duplicateOf: claimed.get(id) });
      continue;
    }
    claimed.set(id, entry.path);
    if (!probe.ok) {
      repos.push(probe.manifest);
      summary.failed.push(id);
      continue;
    }
    const target = path.join(absoluteOut, probe.manifest.file);
    const before = previousById.get(id);
    try {
      if (
        !force &&
        before?.status === "ok" &&
        before.refDigest === probe.manifest.refDigest &&
        existsSync(target)
      ) {
        probe.manifest.commitCount = before.commitCount;
        summary.skipped.push(id);
      } else {
        const lines = readCommitLines(probe, { windowEpoch });
        writeFileAtomic(target, serializeJsonl(lines));
        probe.manifest.commitCount = lines.length;
        summary.generated.push(id);
      }
    } catch (error) {
      probe.manifest.status = "error";
      probe.manifest.error = error instanceof Error ? error.message : String(error);
      probe.manifest.file = null;
      probe.manifest.refDigest = null;
      summary.failed.push(id);
    }
    repos.push(probe.manifest);
  }

  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    windowStart: windowStartIso,
    repos,
    duplicates,
  };
  writeFileAtomic(path.join(absoluteOut, "manifest.json"), serializeManifest(manifest));
  removeOrphans(absoluteOut, repos);
  return { manifest, summary };
}

/** manifest に載らなくなった JSONL（登録から外れたリポ、エラーになったリポ）を消す。再生成できる派生物。 */
function removeOrphans(outDir, repos) {
  const keep = new Set(repos.map((repo) => repo.file).filter(Boolean));
  const directory = path.join(outDir, "repos");
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".jsonl")) continue;
    if (!keep.has(`repos/${name}`)) rmSync(path.join(directory, name), { force: true });
  }
}
