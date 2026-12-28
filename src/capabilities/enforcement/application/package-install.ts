import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { openProjectCommand } from "#src/shared/closed-box/project-command.ts";
import { asRecord } from "#src/shared/core.ts";

/** A registry that answers needs seconds; one that does not must not hold the check. */
const INSTALL_TIMEOUT_MS = 2 * 60_000;

function readPackageFile(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}

function declaredPackages(path: string): string[] {
  const packageFile = readPackageFile(path);
  return ["dependencies", "devDependencies"].flatMap((key) => Object.keys(asRecord(packageFile[key]) ?? {}));
}

/** The packages that live in this repository, each name with its folder. */
export function workspacePackages(rootPath: string, packageFiles: readonly string[]): ReadonlyMap<string, string> {
  const declared = readPackageFile(join(rootPath, "package.json"))["workspaces"];
  const patterns = Array.isArray(declared) ? declared : asRecord(declared)?.["packages"];
  const globs = (Array.isArray(patterns) ? patterns : [])
    .filter((pattern) => typeof pattern === "string")
    .map((pattern) => new Bun.Glob(pattern.replace(/^\.\/|\/$/g, "")));
  const folders = new Map<string, string>();
  for (const path of packageFiles) {
    const packageDir = dirname(path);
    if (!globs.some((glob) => glob.match(packageDir))) continue;
    const name = readPackageFile(join(rootPath, path))["name"];
    if (typeof name === "string" && name !== "") folders.set(name, packageDir);
  }
  return folders;
}

/**
 * Links what is installed, one package at a time. A package of the repository
 * itself is left out: its installed entry leads to the owner's working folder,
 * and the check judges the committed files.
 */
function linkInstalled(installedDir: string, checkedDir: string, ownNames: ReadonlyMap<string, string>): void {
  mkdirSync(checkedDir, { recursive: true });
  for (const entry of readdirSync(installedDir)) {
    if (!entry.startsWith("@")) {
      if (!ownNames.has(entry)) symlinkSync(join(installedDir, entry), join(checkedDir, entry));
      continue;
    }
    mkdirSync(join(checkedDir, entry));
    for (const name of readdirSync(join(installedDir, entry))) {
      if (ownNames.has(`${entry}/${name}`)) continue;
      symlinkSync(join(installedDir, entry, name), join(checkedDir, entry, name));
    }
  }
}

/** The names `packageDir` cannot resolve, from its own node_modules or a parent's up to the root. */
function missingIn(root: string, packageDir: string, names: readonly string[]): string[] {
  const dirs = [packageDir];
  while (dirs[dirs.length - 1] !== ".") dirs.push(dirname(dirs[dirs.length - 1] ?? "."));
  return names.filter((name) => !dirs.some((dir) => existsSync(join(root, dir, "node_modules", name))));
}
const hasPackages = (root: string, packageDir: string, names: readonly string[]): boolean =>
  missingIn(root, packageDir, names).length === 0;

/** Each folder whose package.json counts, the root first, with what it declares and does not hold itself. */
function declaredIn(root: string, packageFiles: readonly string[], ownPackages: ReadonlyMap<string, string>) {
  const ownDirs = new Set([".", ...ownPackages.values()]);
  // A list of workspaces says which folders belong together; any other package.json is a copy or a sample.
  return packageFiles
    .map((path) => dirname(path))
    .filter((packageDir) => ownPackages.size === 0 || ownDirs.has(packageDir))
    .sort((a, b) => a.length - b.length)
    .map((packageDir) => {
      const declared = declaredPackages(join(root, packageDir, "package.json"));
      return { packageDir, names: declared.filter((name) => !ownPackages.has(name)) };
    });
}

/** The declared packages that are not installed in a folder somebody works in. Nothing is installed there for them. */
export function missingPackages(root: string, files: readonly string[]): readonly string[] {
  const packageFiles = files.filter((path) => path === "package.json" || path.endsWith("/package.json"));
  const missing = declaredIn(root, packageFiles, workspacePackages(root, packageFiles)).flatMap((one) =>
    missingIn(root, one.packageDir, one.names),
  );
  return [...new Set(missing)];
}

/**
 * Gives the checked tree the packages its package.json files declare, for type
 * declarations only: no package script ever runs. The project's installed
 * packages are linked when they hold every declared package. They often do
 * not: whoever wrote the commit may have installed in another working copy, so a new
 * dependency exists nowhere else. Then Conductor installs them itself.
 *
 * Returns why the packages could not be installed, or null.
 */
export function providePackages(root: string, checkRoot: string, packageFiles: readonly string[]): string | null {
  const ownPackages = workspacePackages(checkRoot, packageFiles);
  const failure = installDeclared(root, checkRoot, packageFiles, ownPackages);
  for (const [name, packageDir] of ownPackages) {
    const linkPath = join(checkRoot, "node_modules", name);
    if (existsSync(linkPath)) continue;
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(join(checkRoot, packageDir), linkPath);
  }
  return failure;
}

function installDeclared(
  root: string,
  checkRoot: string,
  packageFiles: readonly string[],
  ownPackages: ReadonlyMap<string, string>,
): string | null {
  for (const { packageDir, names } of declaredIn(checkRoot, packageFiles, ownPackages)) {
    if (names.length === 0 || hasPackages(checkRoot, packageDir, names)) continue;
    const installedDir = join(root, packageDir, "node_modules");
    const checkedDir = join(checkRoot, packageDir, "node_modules");
    if (existsSync(installedDir) && !existsSync(checkedDir) && hasPackages(root, packageDir, names)) {
      linkInstalled(installedDir, checkedDir, ownPackages);
      continue;
    }
    const projectCommand = openProjectCommand({
      args: [process.execPath, "install", "--ignore-scripts"],
      rootPath: checkRoot,
      // The checked copy is new each time. Kept under its name, everything would be downloaded for every check.
      packagesOf: root,
    });
    const run = Bun.spawnSync(projectCommand.args, {
      cwd: join(checkRoot, packageDir),
      env: projectCommand.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: INSTALL_TIMEOUT_MS,
    });
    projectCommand.close();
    if (run.exitCode !== 0) {
      const detail = run.exitCode === null ? "the install timed out" : run.stderr.toString().trim().slice(-1500);
      return `${join(packageDir, "package.json")}: ${detail}`;
    }
  }
  return null;
}
