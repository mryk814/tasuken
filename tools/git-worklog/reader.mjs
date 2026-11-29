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
  parseNumstat,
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

/** git を実行して UTF-8 の文字列で返す。不正なバイト列は置換文字になり、落ちない。input は標準入力。 */
export function runGit(cwd, args, input) {
  const result = spawnSync("git", [...GIT_NEUTRAL_ARGS, ...args], {
    cwd,
    env: gitEnvironment(),
    encoding: "buffer",
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    // encoding: "buffer" のままでは文字列の input を受けないので、バイト列にして渡す。
    ...(input === undefined ? {} : { input: Buffer.from(input, "utf8") }),
  });
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    ok: !result.error && result.status === 0,
    stdout: decoder.decode(result.stdout ?? new Uint8Array()),
    stderr: decoder.decode(result.stderr ?? new Uint8Array()),
    spawnError: result.error ?? null,
  };
}

function gitOrThrow(cwd, args, input) {
  const result = runGit(cwd, args, input);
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

// Windows では git を 1 回起こすだけで 50ms ほどかかり、リポの数だけ掛かる。ref・既定ブランチ・
// ブランチの先端は 1 回の for-each-ref から決め、remote も 1 回で読む（前は 1 リポで 10 回前後起こしていた）。

/** refs/heads・refs/remotes・refs/tags を 1 回で読む。symref は origin/HEAD の向き先を知るため。 */
function readRefs(cwd) {
  return gitOrThrow(cwd, [
    "for-each-ref",
    "--format=%(refname)\t%(objectname)\t%(symref)",
    "refs/heads",
    "refs/remotes",
    "refs/tags",
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, tip, symref] = line.split("\t");
      return { ref, tip, symref: symref || null };
    });
}

/** 参照ダイジェストに入れる ref の一覧（`名前\tオブジェクト` の昇順）。 */
function refDigestLines(refs) {
  return refs.map(({ ref, tip }) => `${ref}\t${tip}`).sort(compareText);
}

/** 既定ブランチを origin/HEAD から、無ければ main／master／develop の順に存在を確かめて特定する。 */
function resolveDefaultBranch(refs) {
  const byRef = new Map(refs.map((entry) => [entry.ref, entry]));
  const candidates = [];
  const originHead = byRef.get("refs/remotes/origin/HEAD")?.symref;
  if (originHead) {
    const name = originHead.replace(/^refs\/remotes\/origin\//, "");
    if (name) candidates.push(name);
  }
  candidates.push("main", "master", "develop");
  for (const name of candidates) {
    for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
      const found = byRef.get(ref);
      if (found) return { name, ref, tip: found.tip };
    }
  }
  return { name: null, ref: null, tip: null };
}

/** origin の URL、無ければ名前の昇順で最初に URL を持つ remote の URL。同じ remote に複数あれば最後。 */
function pickRemoteUrl(cwd) {
  const result = runGit(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]);
  if (!result.ok) return null;
  const urls = new Map();
  for (const line of result.stdout.split("\n")) {
    const at = line.indexOf(" ");
    if (at < 0) continue;
    const key = line.slice(0, at);
    urls.set(key.slice("remote.".length, -".url".length), line.slice(at + 1).trim());
  }
  if (urls.get("origin")) return urls.get("origin");
  for (const name of [...urls.keys()].sort(compareText)) {
    if (urls.get(name)) return urls.get(name);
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
    const refs = readRefs(entry.path);
    const defaultBranch = resolveDefaultBranch(refs);
    const head = runGit(entry.path, ["rev-parse", "--verify", "-q", "HEAD"]);
    const remoteUrl = remoteRaw ? sanitizeRemoteUrl(remoteRaw) : null;
    const refDigest = computeRefDigest({
      schemaVersion: SCHEMA_VERSION,
      windowStart: windowStartIso,
      id,
      remoteUrl,
      defaultBranch: defaultBranch.name,
      head: head.ok ? head.stdout.trim() : null,
      refs: refDigestLines(refs),
    });
    const name =
      entry.name ||
      (normalized ? normalized.split("/").slice(-1)[0] : null) ||
      path.basename(entry.path);
    return {
      ok: true,
      entry,
      defaultTip: defaultBranch.tip,
      refs,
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
function listBranchTips(refs, defaultName) {
  const byName = new Map();
  for (const { ref, tip } of refs) {
    if (ref.startsWith("refs/tags/")) continue;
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

const LOG_NEUTRAL_ARGS = ["--no-mailmap", "--encoding=UTF-8", "--no-renames", "--no-color"];
// numstat だけを取る形式。メッセージを持たないので、区切り文字がメッセージに混じる心配も無い。
const NUMSTAT_ONLY_FORMAT = "%x1e%H" + "%x1f".repeat(7) + "%x1d";

/**
 * 前の出力（同じリポの JSONL）から、コミットごとの numstat の集計を引く。コミットの中身はハッシュで
 * 決まり、差分の取り方（LOG_NEUTRAL_ARGS）も変えていないので、同じハッシュの集計はそのまま使える。
 * 読めない行は飛ばす（その分は git から取り直す）。
 */
export function readPreviousChanges(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return new Map();
  }
  const changes = new Map();
  const count = (value) => Number.isInteger(value) && value >= 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const value = parsed?.changes;
    if (
      typeof parsed?.hash !== "string" ||
      !value ||
      !count(value.files) ||
      !count(value.added) ||
      !count(value.deleted) ||
      !count(value.binary)
    ) {
      continue;
    }
    const { files, added, deleted, binary } = value;
    changes.set(parsed.hash, { files, added, deleted, binary });
  }
  return changes;
}

/**
 * 対象期間のコミットを読む。numstat（差分の計算）が時間の大半を占める（大きなリポで 10 秒を超える）ので、
 * 一覧は numstat 無しの git log で取り、numstat は前の出力に無いコミットの分だけ git に計算させる。
 * ブランチの手がかりは後のマージで古いコミットの分も変わるので、毎回すべてのコミットから計算し直す。
 */
function readCommitLines(probe, { windowEpoch, previousChanges }) {
  const cwd = probe.entry.path;
  const repoId = probe.manifest.id;
  const logArgs = [
    "log",
    ...LOG_NEUTRAL_ARGS,
    "--decorate=short",
    "--decorate-refs-exclude=refs/stash",
    `--max-age=${windowEpoch}`,
    `--format=${GIT_LOG_FORMAT}`,
    "--branches",
    "--remotes",
  ];
  if (probe.hasHead) logArgs.push("HEAD");
  const records = parseGitLog(gitOrThrow(cwd, logArgs));

  const changesOf = new Map();
  const missing = [];
  for (const record of records) {
    if (record.parents.length >= 2) continue; // マージは差分を持たせない（buildCommitLine）
    const known = previousChanges.get(record.hash);
    if (known) changesOf.set(record.hash, known);
    else missing.push(record.hash);
  }
  if (missing.length > 0) {
    // ハッシュは標準入力で渡す（初回は数千件になり、Windows のコマンドラインの長さを超える）。
    const output = gitOrThrow(
      cwd,
      [
        "log",
        ...LOG_NEUTRAL_ARGS,
        "--numstat",
        "--no-walk=unsorted",
        `--format=${NUMSTAT_ONLY_FORMAT}`,
        "--stdin",
      ],
      missing.join("\n") + "\n",
    );
    for (const record of parseGitLog(output)) {
      changesOf.set(record.hash, parseNumstat(record.numstat));
    }
    const lost = missing.find((hash) => !changesOf.has(hash));
    if (lost) throw new Error(`コミット ${lost.slice(0, 12)} の差分を取れませんでした`);
  }

  const defaultName = probe.manifest.defaultBranch;
  // 系譜・固有コミット・マージの取り込みは、取得済みの親子関係から計算する（git を何度も呼ばない）。
  const evidence =
    defaultName !== null && probe.defaultTip
      ? computeBranchEvidence({
          records,
          defaultTip: probe.defaultTip,
          branchTips: listBranchTips(probe.refs, defaultName),
        })
      : { lineage: new Set(), branches: [], mergeAttributions: [] };
  const hintFor = createBranchHinter({ defaultBranch: defaultName, ...evidence });
  return sortCommitLines(
    records.map((record) =>
      buildCommitLine(record, {
        repoId,
        hint: hintFor(record.hash),
        changes: changesOf.get(record.hash),
      }),
    ),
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
        // 強制のときは前の出力を信じない（何かがおかしいときに git から全部を取り直す逃げ道）。
        const previousChanges =
          !force && before?.status === "ok" ? readPreviousChanges(target) : new Map();
        const lines = readCommitLines(probe, { windowEpoch, previousChanges });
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
