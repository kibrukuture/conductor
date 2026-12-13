import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ImportNeeds, rewriteImports } from "#src/capabilities/enforcement/application/import-paths.ts";
import { COMPILER_OPTIONS, libsFor } from "#src/capabilities/enforcement/domain/compiler-options.ts";
import { openProjectCommand } from "#src/runtime/program/project-command.ts";
import { asRecord } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";

/**
 * `changed`: the code this step wrote. `all`: every source file, which is how a
 * project Conductor did not write gets the one import style and layout.
 */
export type PreparationScope = "changed" | "all";

/** Puts Conductor's setup and formatting into a folder an agent works in. */
export type ProjectPreparation = (rootPath: string, scope?: PreparationScope) => void;

const FORMATTER_PATH = Bun.resolveSync("@biomejs/biome/bin/biome", import.meta.dir);
const FORMATTER_SETTINGS = /(?:^|\/)\.?biome\.jsonc?$/;
const SOURCE_FILE = /\.tsx?$/;
const FORMATTED_FILE = /\.(?:tsx?|css|jsonc?)$/;
const FORMATTER_CONFIG = join(import.meta.dir, "..", "domain", "formatter.json");
const FORMAT_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 2 * 60_000;
const BUN_TYPES_VERSION = "^1.4.5";
const IMPORT_PATHS = { "#src/*": "./src/*", "#test/*": "./test/*" } as const;
/** What a build, an install or a person's machine leaves behind. */
const IGNORED_PATHS = ["node_modules/", "dist/", "coverage/", ".env", ".env.*", "!.env.example", "*.log", ".DS_Store"];

function pathsOf(rootPath: string, args: readonly string[]): string[] {
  const run = Bun.spawnSync([...GIT, "-C", rootPath, ...args, "-z"], { stdout: "pipe", stderr: "ignore" });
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

/** `#lib/*` for each top folder that is imported from, `#root/*` for files next to package.json. */
function importPathsFor(folders: ReadonlySet<string> | undefined): Record<string, string> {
  const importPaths: Record<string, string> = { ...IMPORT_PATHS };
  for (const folder of folders ?? [])
    importPaths[folder ? `#${folder}/*` : "#root/*"] = `./${folder ? `${folder}/` : ""}*`;
  return importPaths;
}

/** `#src/...` has to mean the same in every package. Returns whether the packages to install changed. */
function writePackageFile(rootPath: string, file: string, needs: ImportNeeds): boolean {
  const path = join(rootPath, file);
  const before = readJson(path);
  // A broken file is the agent's to repair: the check says where it is broken.
  if (!before) return false;
  const packageDir = dirname(file) === "." ? "" : dirname(file);
  const declared = { ...asRecord(before["dependencies"]), ...asRecord(before["devDependencies"]) };
  const missingPackages = [...(needs.packages.get(packageDir) ?? [])].filter((name) => !(name in declared));
  const after: Record<string, unknown> = {
    ...before,
    type: "module",
    imports: { ...importPathsFor(needs.folders.get(packageDir)), ...asRecord(before["imports"]) },
  };
  if (missingPackages.length > 0) {
    const ownPackages = Object.fromEntries(missingPackages.map((name) => [name, "workspace:*"]));
    after["dependencies"] = { ...asRecord(before["dependencies"]), ...ownPackages };
  }
  if (file !== "package.json" || "@types/bun" in declared) {
    return writeJson(path, before, after) && missingPackages.length > 0;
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

/** The files with uncommitted changes. */
function changedPaths(rootPath: string): string[] {
  return [
    ...pathsOf(rootPath, ["diff", "--name-only", "--no-renames", "--diff-filter=d", "HEAD"]),
    ...pathsOf(rootPath, ["ls-files", "--others", "--exclude-standard"]),
  ];
}

/**
 * Formats the files with uncommitted changes, so no one's diff is about spaces.
 * It happens on copies in a folder of their own: a formatter reads every
 * settings file it finds around a file, and the project's do not count.
 */
function formatFiles(rootPath: string, paths: readonly string[]): void {
  const changedFiles = paths.filter((file) => FORMATTED_FILE.test(file) && !FORMATTER_SETTINGS.test(file));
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

/** Writes the settings and the imports of `sourceFiles`. Returns whether the packages to install changed. */
function writeSetup(rootPath: string, files: readonly string[], sourceFiles: readonly string[]): boolean {
  writeIgnoreFile(rootPath);
  writeTsconfig(rootPath, files);
  const packageFiles = [...new Set(["package.json", ...files.filter((file) => file.endsWith("/package.json"))])];
  const needs = rewriteImports({ rootPath, packageFiles, sourceFiles });
  return packageFiles.map((file) => writePackageFile(rootPath, file, needs)).includes(true);
}

/** Sets up a copy of a whole project, so the check can tell what would be left for an agent to clean up. */
export function setUpCopy(rootPath: string, files: readonly string[]): void {
  const sourceFiles = files.filter((file) => SOURCE_FILE.test(file));
  writeSetup(rootPath, files, sourceFiles);
  formatFiles(rootPath, sourceFiles);
}

/**
 * Conductor owns how a project is set up: the compiler settings, what `#src`
 * means, how files import each other, what git leaves out, and how code is laid
 * out on the page. It writes them before the agent starts and again before its
 * work is checked, so what an agent does to these files lasts until then and no
 * longer.
 */
export const prepareProject: ProjectPreparation = (rootPath, scope = "changed") => {
  const files = pathsOf(rootPath, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  const allSources = scope === "all" ? files.filter((file) => SOURCE_FILE.test(file)) : [];
  if (writeSetup(rootPath, files, [...new Set([...allSources, ...changedPaths(rootPath)])])) installPackages(rootPath);
  formatFiles(
    rootPath,
    [...new Set([...allSources, ...changedPaths(rootPath)])].filter((file) => existsSync(join(rootPath, file))),
  );
};
