import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ConductorError, messageOf } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";
import { legacyStateDir, worktreesDir } from "#src/shared/state-dir.ts";

const MODULES_DIR = "node_modules";

export function safeName(text: string): string {
  const name = text
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!name) throw new ConductorError("invalid_input", "a worktree name needs an id");
  return name;
}

/** Where worktrees were kept before: inside the project. One that is still there is finished there. */
function legacyWorktreesDir(root: string): string {
  return join(legacyStateDir(root), "worktrees");
}

function worktreePathIn(base: string, planId: string, runId: string): string {
  const path = resolve(base, safeName(planId), safeName(runId));
  if (!path.startsWith(base + sep)) {
    throw new ConductorError("invalid_input", `worktree path escapes ${base}: ${path}`);
  }
  return path;
}

export function worktreePath(root: string, planId: string, runId: string): string {
  return worktreePathIn(worktreesDir(root), planId, runId);
}

/** Whether `path` is the one folder this run may work in. */
export function isRunWorktree(root: string, planId: string, runId: string, path: string): boolean {
  return [worktreesDir(root), legacyWorktreesDir(root)].some(
    (base) => resolve(path) === worktreePathIn(resolve(base), planId, runId),
  );
}

export function realPath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = dirname(resolved);
    if (parent === resolved) return resolved;
    return join(realPath(parent), basename(resolved));
  }
}

/** Both spellings of a path: resolved and symlink-free. */
export function bothPaths(path: string): string[] {
  const resolved = resolve(path);
  const real = realPath(path);
  return resolved === real ? [resolved] : [resolved, real];
}

function managedPaths(root: string): string[] {
  return [worktreesDir(root), legacyWorktreesDir(root)].flatMap(bothPaths);
}

/** Only a folder strictly below one of Conductor's own is ever cleared. */
export function isManagedWorktree(root: string, worktree: string): boolean {
  const targets = bothPaths(worktree);
  return managedPaths(root).some((base) => targets.some((target) => target.startsWith(base + sep)));
}

/**
 * The project's packages, next to its worktrees. Tools look for packages in
 * every folder above the one they run in, so a worktree finds them here as if
 * it still lay inside the project. An agent that installs packages gets its
 * own folder in its worktree, and the project's stay as they are.
 */
export function linkProjectPackages(root: string): void {
  const source = join(resolve(root), MODULES_DIR);
  const linkPath = join(worktreesDir(root), MODULES_DIR);
  if (!existsSync(source) || lstatSync(linkPath, { throwIfNoEntry: false })) return;
  try {
    symlinkSync(source, linkPath, "dir");
  } catch (error) {
    // Two plans may start at once; the other one's link is the same.
    if (!lstatSync(linkPath, { throwIfNoEntry: false })) throw new ConductorError("internal", messageOf(error));
  }
}

/**
 * An app inside the project keeps packages of its own next to its package.json.
 * Its folder in a worktree gets a `node_modules` that points at them one by
 * one, so installing there replaces the pointers and never the project's files.
 */
export function linkAppPackages(root: string, worktree: string): void {
  const listing = Bun.spawnSync([...GIT, "-C", worktree, "ls-files", "-z", "--", "*/package.json"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  for (const file of listing.stdout.toString().split("\0").filter(Boolean)) {
    const source = join(resolve(root), dirname(file), MODULES_DIR);
    const target = join(worktree, dirname(file), MODULES_DIR);
    if (existsSync(source) && !existsSync(target)) linkEach(source, target);
  }
}

/** A pointer for each package; a folder of a scope, `@name`, holds packages itself. */
function linkEach(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (name.startsWith("@")) linkEach(join(source, name), join(target, name));
    else symlinkSync(join(source, name), join(target, name));
  }
}

function deleteEmptyDir(path: string): boolean {
  try {
    rmdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Clears the folders above a removed worktree that hold nothing any more. */
export function deleteEmptyParents(path: string, root: string): void {
  const basePaths = managedPaths(root);
  let current = dirname(resolve(path));
  while (basePaths.some((base) => current.startsWith(base + sep))) {
    if (!deleteEmptyDir(current)) return;
    current = dirname(current);
  }
}

/** Clears Conductor's folders for this project once no worktree is left, so none stays in the project. */
export function deleteEmptyWorktreeDirs(root: string): void {
  const base = worktreesDir(root);
  if (existsSync(base) && readdirSync(base).every((name) => name === MODULES_DIR)) {
    const linkPath = join(base, MODULES_DIR);
    if (lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(linkPath);
    deleteEmptyDir(base);
  }
  const legacyDir = legacyWorktreesDir(root);
  if (!existsSync(legacyDir) || deleteEmptyDir(legacyDir)) deleteEmptyDir(legacyStateDir(root));
}
