#!/usr/bin/env node
// git 作業ログ読み取り器のコマンドライン境界（#834）。本体はこの引数と出力ファイルだけを知ればよい。
//
//   node tools/git-worklog/cli.mjs --config <設定.json> --out <出力フォルダー>
//        [--days N | --since YYYY-MM-DD] [--force] [--now <ISO 日時>]
//
//   --config  対象リポの明示リスト。{ "windowDays"?: 90, "repos": [{ "path", "name"?, "hostKind"?, "baseUrl"? }] }
//   --out     manifest.json と repos/*.jsonl を書く場所（置き場は呼び出し側が決める）
//   --days    対象期間（既定は設定の windowDays、無ければ 90 日）。--since は開始日を直接指定
//   --force   参照ダイジェストが一致していても全リポを再生成する（前の出力の numstat も使わず git から取り直す）
//   --now     生成時刻の差し替え（試験用。同じ入力から同じ出力を出すために使う）
//
// 標準出力に実行の要約を JSON 1行で出す。1つのリポが壊れていても終了コードは 0（manifest に status=error を記録）。
// 設定ファイルや引数が不正なときだけ終了コード 2。

import process from "node:process";

import { runWorklog } from "./reader.mjs";

function parseArgs(argv) {
  const options = { force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} に値がありません`);
      return argv[i];
    };
    if (arg === "--config") options.configPath = value();
    else if (arg === "--out") options.outDir = value();
    else if (arg === "--days") options.days = Number(value());
    else if (arg === "--since") options.since = value();
    else if (arg === "--now") options.now = new Date(value());
    else if (arg === "--force") options.force = true;
    else throw new Error(`知らない引数です: ${arg}`);
  }
  if (!options.configPath) throw new Error("--config が必要です");
  if (!options.outDir) throw new Error("--out が必要です");
  if (options.days !== undefined && !(options.days > 0)) throw new Error("--days は正の数");
  if (options.now && Number.isNaN(options.now.getTime())) throw new Error("--now を読めません");
  return options;
}

try {
  const { manifest, summary } = runWorklog(parseArgs(process.argv.slice(2)));
  const ok = manifest.repos.filter((repo) => repo.status === "ok");
  process.stdout.write(
    JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      repos: manifest.repos.length,
      ok: ok.length,
      failed: summary.failed.length,
      generated: summary.generated.length,
      skipped: summary.skipped.length,
      duplicates: manifest.duplicates.length,
      commits: ok.reduce((sum, repo) => sum + repo.commitCount, 0),
    }) + "\n",
  );
  for (const repo of manifest.repos) {
    if (repo.status !== "ok") process.stderr.write(`[error] ${repo.path}: ${repo.error}\n`);
  }
} catch (error) {
  process.stderr.write(`git-worklog: ${error instanceof Error ? error.message : error}\n`);
  process.exit(2);
}
