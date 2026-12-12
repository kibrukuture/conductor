import { cpSync, type Dirent, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { projectFolder } from "#src/app/project-folder.ts";
import { ConductorError } from "#src/shared/core.ts";
import { isInside, stateHome, workspaceStateDir } from "#src/shared/state-dir.ts";

type Env = Readonly<Record<string, string | undefined>>;

const KEPT_DAYS = 7;
const MIN_NAME_SIZE = 3;
/** Looking into these makes macOS ask the owner for permission, so it waits until they name one. */
const ASKING_NAMES: ReadonlySet<string> = new Set([
  ...["Desktop", "Documents", "Downloads"],
  ...["Library", "Movies", "Music", "Pictures", "Public"],
]);
/** How deep projects are looked for in a folder the agent may write to. */
const PROJECT_DEPTH = 3;

/**
 * The folder the owner means, checked by Conductor. The agent proposes it, but
 * the owner's own words must name it or a folder it lies in: a web page or a
 * file the agent read can never send it anywhere. Private folders stay closed.
 */
export function ownerPlace(proposal: string, ownerWords: string, env: Env): string {
  const homeDir = realpathSync(env["HOME"]?.trim() || homedir());
  const path = realTarget(resolve(homeDir, proposal.trim().replace(/^~(?=\/|$)/, homeDir)));
  const names = relative(homeDir, path).split(sep).filter(Boolean);
  if (names.length === 0 || names[0] === "..") {
    throw new ConductorError("invalid_input", "only a folder inside the home folder can be opened");
  }
  const hasHiddenName = names.some((name) => name.startsWith(".")) || names[0] === "Library";
  if (hasHiddenName || isInside(stateHome(env), path) || isInside(path, stateHome(env))) {
    throw new ConductorError("policy_denied", `${tidyPath(path, env)} holds private settings and stays closed`);
  }
  const words = new Set(ownerWords.toLowerCase().match(/[\p{L}\p{N}._-]+/gu) ?? []);
  const letterWords = new Set([...words].map(sortedLetters));
  const isNamed = names.some((name) => {
    const word = name.toLowerCase();
    if (word.length < MIN_NAME_SIZE) return false;
    // Two letters swapped while typing is still the same word.
    return (
      words.has(word) || letterWords.has(sortedLetters(word)) || word.split(/[\s._-]+/).every((part) => words.has(part))
    );
  });
  if (!isNamed) {
    throw new ConductorError(
      "policy_denied",
      `the owner did not name ${tidyPath(path, env)}; ask which folder they mean`,
    );
  }
  return path;
}

/** The project an order for this folder belongs to; a new folder is made. */
export function openProjectFolder(path: string, env: Env): string {
  mkdirSync(path, { recursive: true });
  return projectFolder(path, env);
}

export function tidyPath(path: string, env: Env): string {
  const homeDir = env["HOME"]?.trim() || homedir();
  return isInside(homeDir, path) ? join("~", relative(realpathSync(homeDir), realTarget(path))) : path;
}

/** The projects in a folder. Their code changes only through orders, so a job there leaves them alone. */
export function projectsIn(path: string, depth = PROJECT_DEPTH): string[] {
  if (existsSync(join(path, ".git"))) return [path];
  if (depth === 0) return [];
  return readableEntries(path)
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith("."))
    .flatMap((entry) => projectsIn(join(path, entry.name), depth - 1));
}

/** The owner's projects, so "my shop" is found without asking: those in the home folder, newest first. */
export function homeProjects(env: Env, limit: number): string[] {
  const homeDir = env["HOME"]?.trim() || homedir();
  return readdirSync(homeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !ASKING_NAMES.has(entry.name))
    .flatMap((entry) => projectsIn(join(homeDir, entry.name), PROJECT_DEPTH - 1))
    .map((path) => ({ path, at: statSync(join(path, ".git")).mtimeMs }))
    .toSorted((a, b) => b.at - a.at)
    .slice(0, limit)
    .map(({ path }) => path);
}

/**
 * A copy of the folder from before the agent changes it. On a Mac disk it
 * shares the space with the original until one of them changes.
 */
export function keepFolderCopy(workspaceRoot: string, path: string, now: number): string {
  const copiesDir = join(workspaceStateDir(workspaceRoot), "copies");
  mkdirSync(copiesDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(copiesDir)) {
    const dir = join(copiesDir, name);
    if (now - statSync(dir).birthtimeMs > KEPT_DAYS * 86_400_000) rmSync(dir, { recursive: true, force: true });
  }
  const copyPath = join(copiesDir, `${basename(path)}-${new Date(now).toISOString().replace(/[:.]/g, "-")}`);
  const projects = new Set(projectsIn(path));
  cpSync(path, copyPath, { recursive: true, filter: (source) => !projects.has(source), verbatimSymlinks: true });
  return copyPath;
}

/** A folder the system keeps closed holds nothing Conductor could use. */
function readableEntries(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** A folder that does not exist yet still compares correctly through its nearest real parent. */
function realTarget(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realTarget(parent), basename(path));
}

function sortedLetters(word: string): string {
  return [...word].toSorted().join("");
}
