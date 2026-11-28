import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { readFile } from "node:fs/promises";

const root = process.cwd();
const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const releaseDirectory = path.join(root, "release");
const expectedFiles = [
  `Tasken-Setup-${packageJson.version}-x64.exe`,
  `Tasken-Portable-${packageJson.version}-x64.exe`,
];

const missing = expectedFiles.filter((file) => {
  const filePath = path.join(releaseDirectory, file);
  return !existsSync(filePath) || statSync(filePath).size === 0;
});
const unpackedExecutable = path.join(releaseDirectory, "win-unpacked", "Tasken.exe");

if (missing.length > 0) {
  throw new Error(`Windows配布物がありません: ${missing.join(", ")}`);
}
if (!existsSync(unpackedExecutable) || statSync(unpackedExecutable).size === 0) {
  throw new Error(`packaged smoke用の実行ファイルがありません: ${unpackedExecutable}`);
}
// git 作業ログの読み取り器（#835）は asar の外から Tasken 自身を node として起こすので、ファイルで同梱する。
const gitWorklogReader = ["cli.mjs", "reader.mjs", "projection.mjs"].map((file) =>
  path.join(releaseDirectory, "win-unpacked", "resources", "git-worklog", file),
);
const missingReader = gitWorklogReader.filter((file) => !existsSync(file));
if (missingReader.length > 0) {
  throw new Error(`git 作業ログの読み取り器が配布物にありません: ${missingReader.join(", ")}`);
}

console.log(`Windows release artifacts: ${expectedFiles.join(", ")}`);
console.log(`Packaged executable: ${unpackedExecutable}`);
