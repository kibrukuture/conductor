import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Compiler, scanSource } from "#src/capabilities/enforcement/index.ts";

/**
 * Tiny git repositories for the Conductor check, built at test time so no
 * fixture `.git` folder is committed. Each test states its files in full.
 */
export const STRICT_TSCONFIG = JSON.stringify({ compilerOptions: { types: [] } });

export function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

export function commitAll(root: string, message: string): void {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
}

/** An empty folder that is no repository. */
export function projectFolder(): string {
  return mkdtempSync(join(tmpdir(), "conductor-folder-"));
}

/** A repository on `master` with the files committed. A tsconfig is added unless one is given. */
export function fixtureRepo(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-fixture-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "fixture@example.invalid"]);
  git(root, ["config", "user.name", "fixture"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  writeFiles(root, { "tsconfig.json": STRICT_TSCONFIG, ...files });
  commitAll(root, "fixture");
  return root;
}

export const CLEAN_SOURCE = `export interface Settings {
  readonly port: number;
}

export function portOf(settings: Settings): number {
  return settings.port;
}
`;

/** One compiler for all tests of a file; it ends with them. */
const COMPILER = new Compiler("/");
process.on("exit", () => COMPILER.close());

export function parseText(file: string, text: string) {
  return COMPILER.parse(file, text);
}

/** The findings of one file that exists only as text. */
export function scanSyntax(source: string, file: string, packageDir = "") {
  return scanSource(COMPILER.parse(file, source), file, packageDir);
}
