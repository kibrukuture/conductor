import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ConductorError } from "#src/shared/core.ts";

/**
 * Where Conductor keeps what it trusts: the database, the HTTP token, the kill
 * switch and the daemon lock. It is never inside a project Conductor drives,
 * because the agent working in that project can read and write everything
 * there. Only the owner's environment can move it (CONDUCTOR_STATE_HOME).
 */
export function stateHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const explicit = env["CONDUCTOR_STATE_HOME"]?.trim();
  if (explicit) return resolve(explicit);
  const homeDir = env["HOME"]?.trim() || homedir();
  if (process.platform === "darwin") return join(homeDir, "Library", "Application Support", "Conductor");
  const xdgState = env["XDG_STATE_HOME"]?.trim();
  return join(xdgState ? resolve(xdgState) : join(homeDir, ".local", "state"), "conductor");
}

/**
 * The real path, resolved through the nearest folder that exists, so a path
 * not created yet still compares correctly across symlinks (/var on macOS).
 */
function realOrResolved(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    existing = parent;
  }
  return join(realpathSync(existing), relative(existing, absolute));
}

/** True when `path` is `root` itself or lies below it. */
export function isInside(root: string, path: string): boolean {
  const offset = relative(realOrResolved(root), realOrResolved(path));
  if (offset === "") return true;
  return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

/** The folder this program's own source runs from. */
const OWN_SOURCE_DIR = resolve(import.meta.dir, "..", "..");

/**
 * Refuses a project that holds the source Conductor is running from: a step
 * merged there would rewrite the rules in the middle of the run they judge.
 * Conductor works on itself from another copy, such as the installed one.
 */
export function assertNotOwnSource(projectRoot: string, sourceDir: string = OWN_SOURCE_DIR): void {
  if (!isInside(projectRoot, sourceDir)) return;
  throw new ConductorError(
    "policy_denied",
    `${projectRoot} holds the Conductor that is running now, so it cannot be worked on from here; use the installed \`conduct\` in that folder`,
  );
}

/** A stable, readable folder name for one workspace: its name and a hash of its real path. */
export function workspaceKey(workspaceRoot: string): string {
  const realRoot = realOrResolved(workspaceRoot);
  const digest = new Bun.CryptoHasher("sha256").update(realRoot).digest("hex").slice(0, 16);
  const label =
    basename(realRoot)
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 40) || "workspace";
  return `${label}-${digest}`;
}

/**
 * The workspace's own state folder, created with mode 0700. Refuses a folder
 * inside the workspace: state there is state the agent controls.
 */
export function workspaceStateDir(
  workspaceRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const path = join(stateHome(env), "workspaces", workspaceKey(workspaceRoot));
  assertOutsideWorkspace(workspaceRoot, path, "the state folder");
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/**
 * Where the working copies of a project are kept: outside it, so nothing of
 * Conductor's shows up in the owner's folder, and away from the state, so an
 * agent never works next to the database. The path has no spaces, which build
 * tools are known to break on; macOS's own state folder has one.
 */
export function worktreesDir(
  workspaceRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const path = join(workHome(env), "worktrees", workspaceKey(workspaceRoot));
  assertOutsideWorkspace(workspaceRoot, path, "the folder for working copies");
  return path;
}

/**
 * What a program in a worktree must be able to list to find the link to the
 * project's packages: a tool looks in the folder before it follows the link.
 */
export function packageLinkPaths(workspaceRoot: string): string[] {
  const path = worktreesDir(workspaceRoot);
  return existsSync(path) ? [realpathSync(path)] : [];
}

function workHome(env: Readonly<Record<string, string | undefined>>): string {
  const hasExplicitPath = Boolean(env["CONDUCTOR_STATE_HOME"]?.trim());
  if (hasExplicitPath || process.platform !== "darwin") return stateHome(env);
  return join(env["HOME"]?.trim() || homedir(), ".local", "state", "conductor");
}

/** Refuses any Conductor-owned path that lies inside the project it drives. */
export function assertOutsideWorkspace(workspaceRoot: string, path: string, label: string): void {
  // An in-memory database has no file anyone else can open.
  if (path === ":memory:" || path === "") return;
  if (isInside(workspaceRoot, path)) {
    throw new ConductorError(
      "policy_denied",
      `${label} ${path} is inside the workspace ${workspaceRoot}; Conductor's state must live outside every project it drives`,
    );
  }
}

/** The default database for a workspace. */
export function defaultDatabasePath(workspaceRoot: string): string {
  return join(workspaceStateDir(workspaceRoot), "conductor.db");
}

/** Where a workspace kept its state before LOCK-1: inside the project. */
export function legacyStateDir(workspaceRoot: string): string {
  return join(workspaceRoot, ".conductor");
}
