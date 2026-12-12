import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COMPILER_OPTIONS, libsFor } from "#src/capabilities/enforcement/domain/compiler-options.ts";
import { openProjectCommand } from "#src/runtime/program/project-command.ts";
import { asRecord } from "#src/shared/core.ts";

/** Puts Conductor's setup and formatting into a folder an agent works in. */
export type ProjectPreparation = (rootPath: string) => void;

const FORMATTER_PATH = Bun.resolveSync("@biomejs/biome/bin/biome", import.meta.dir);
const FORMATTER_SETTINGS = /(?:^|\/)\.?biome\.jsonc?$/;
const FORMATTED_FILE = /\.(?:tsx?|css|jsonc?)$/;
const FORMATTER_CONFIG = join(import.meta.dir, "..", "domain", "formatter.json");
const FORMAT_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 2 * 60_000;
const BUN_TYPES_VERSION = "^1.4.5";
const IMPORT_PATHS = { "#src/*": "./src/*", "#test/*": "./test/*" } as const;
/** What a build, an install or a person's machine leaves behind. */
const IGNORED_PATHS = ["node_modules/", "dist/", "coverage/", ".env", ".env.*", "!.env.example", "*.log", ".DS_Store"];

function pathsOf(rootPath: string, args: readonly string[]): string[] {
  const run = Bun.spawnSync(["git", "-C", rootPath, ...args, "-z"], { stdout: "pipe", stderr: "ignore" });
  return run.stdout.toString().split("\0").filter(Boolean);
}

/** The file as JSON, `{}` when there is none, or null when it cannot be read. */
function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = Bun.JSONC.parse(readFileSync(path, "utf8"));
    return asRecord(parsed);
  } catch {
    return null;
  }
}

/** Writes only what says something else, so a file already right is left as it is written. */
function writeJson(path: string, before: Record<string, unknown> | null, after: Record<string, unknown>): boolean {
  if (existsSync(path) && before && Bun.deepEquals(before, after)) return false;
  writeFileSync(path, `${JSON.stringify(after, null, 2)}\n`);
  return true;
}

function writeTsconfig(rootPath: string, files: readonly string[]): void {
  const path = join(rootPath, "tsconfig.json");
  writeJson(path, readJson(path), { compilerOptions: { ...COMPILER_OPTIONS, lib: libsFor(files) } });
}

/** `#src/...` has to mean the same in every package. Returns whether the packages to install changed. */
function writePackageFile(rootPath: string, file: string): boolean {
  const path = join(rootPath, file);
  const before = readJson(path);
  // A broken file is the agent's to repair: the check says where it is broken.
  if (!before) return false;
  const after: Record<string, unknown> = {
    ...before,
    type: "module",
    imports: { ...IMPORT_PATHS, ...asRecord(before["imports"]) },
  };
  if (file !== "package.json") {
    writeJson(path, before, after);
    return false;
  }
  const declared = { ...asRecord(before["dependencies"]), ...asRecord(before["devDependencies"]) };
  if ("@types/bun" in declared) {
    writeJson(path, before, after);
    return false;
  }
  after["private"] ??= true;
  after["devDependencies"] = { ...asRecord(before["devDependencies"]), "@types/bun": BUN_TYPES_VERSION };
  return writeJson(path, before, after);
}

function writeIgnoreFile(rootPath: string): void {
  const path = join(rootPath, ".gitignore");
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const known = new Set(before.split("\n").map((line) => line.trim().replace(/^\/|\/$/g, "")));
  const missing = IGNORED_PATHS.filter((line) => !known.has(line.replace(/\/$/, "")));
  if (missing.length === 0) return;
  const start = before === "" || before.endsWith("\n") ? before : `${before}\n`;
  writeFileSync(path, `${start}${missing.join("\n")}\n`);
}

/** Keeps the lockfile in step. Without a network it stays behind, and the next install catches up. */
function installPackages(rootPath: string): void {
  const projectCommand = openProjectCommand({ args: [process.execPath, "install", "--ignore-scripts"], rootPath });
  Bun.spawnSync(projectCommand.args, {
    cwd: rootPath,
    env: projectCommand.env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: INSTALL_TIMEOUT_MS,
  });
  projectCommand.close();
}

/**
 * Formats the files with uncommitted changes, so no one's diff is about spaces.
 * It happens on copies in a folder of their own: a formatter reads every
 * settings file it finds around a file, and the project's do not count.
 */
function formatChangedFiles(rootPath: string): void {
  const changedFiles = [
    ...pathsOf(rootPath, ["diff", "--name-only", "--no-renames", "--diff-filter=d", "HEAD"]),
    ...pathsOf(rootPath, ["ls-files", "--others", "--exclude-standard"]),
  ].filter((file) => FORMATTED_FILE.test(file) && !FORMATTER_SETTINGS.test(file));
  if (changedFiles.length === 0) return;
  const copyRoot = mkdtempSync(join(tmpdir(), "conductor-format-"));
  try {
    for (const file of changedFiles) {
      const path = join(rootPath, file);
      if (lstatSync(path).isFile()) writeIn(copyRoot, file, readFileSync(path, "utf8"));
    }
    // A file that does not parse stays as it is; the check says what is wrong with it.
    Bun.spawnSync([process.execPath, FORMATTER_PATH, "check", "--write", `--config-path=${FORMATTER_CONFIG}`, "."], {
      cwd: copyRoot,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: FORMAT_TIMEOUT_MS,
    });
    for (const file of changedFiles) {
      const copyPath = join(copyRoot, file);
      if (!existsSync(copyPath)) continue;
      const formatted = readFileSync(copyPath, "utf8");
      if (formatted !== readFileSync(join(rootPath, file), "utf8")) writeFileSync(join(rootPath, file), formatted);
    }
  } finally {
    rmSync(copyRoot, { recursive: true, force: true });
  }
}

function writeIn(rootPath: string, file: string, text: string): void {
  const path = join(rootPath, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/**
 * Conductor owns how a project is set up: the compiler settings, what `#src`
 * means, what git leaves out, and how code is laid out on the page. It writes
 * them before the agent starts and again before its work is checked, so what an
 * agent does to these files lasts until then and no longer.
 */
export const prepareProject: ProjectPreparation = (rootPath) => {
  const files = pathsOf(rootPath, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  writeIgnoreFile(rootPath);
  writeTsconfig(rootPath, files);
  const packageFiles = new Set(["package.json", ...files.filter((file) => file.endsWith("/package.json"))]);
  const hasNewPackages = [...packageFiles].map((file) => writePackageFile(rootPath, file)).includes(true);
  if (hasNewPackages) installPackages(rootPath);
  formatChangedFiles(rootPath);
};
