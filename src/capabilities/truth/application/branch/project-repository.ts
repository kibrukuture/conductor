import { existsSync, readdirSync, realpathSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { scanSecrets } from "#src/capabilities/truth/application/git-policy.ts";
import { commitIdentityArgs, git, mainBranch } from "#src/capabilities/truth/application/plan-branch.ts";
import { ConductorError } from "#src/shared/core.ts";
import { assertNotOwnSource } from "#src/shared/state-dir.ts";

/** Never part of a first commit, whether or not the project ignores them. */
const LOCAL_ONLY_PATHS = [".conductor/", "node_modules/", ".DS_Store", ".env", ".env.*", "!.env.example"] as const;

const SHARED_FOLDER_NAMES: ReadonlySet<string> = new Set(["Desktop", "Documents", "Downloads"]);

export interface ProjectRepositoryResult {
  /** True when Conductor made the first commit. */
  readonly isCreated: boolean;
  /** The owner's uncommitted files that Conductor committed before starting. */
  readonly savedPaths: readonly string[];
  /** True when the saved changes conflict with the remote, so work starts without them. */
  readonly isApart: boolean;
  /** Why the owner's uncommitted changes were left as they are, when they were. */
  readonly unsavedReason: string | null;
  /** Files that look like they hold a secret. They stay on disk, uncommitted. */
  readonly secretPaths: readonly string[];
}

/**
 * Makes sure the project is a git repository with a commit, because every plan
 * works on a branch and is merged. Uncommitted changes on the main branch are
 * committed too, so the agent sees them and the merge cannot collide with
 * them. Nothing is written into the project's own files: what must not be
 * committed goes into git's private exclude file.
 */
export async function ensureProjectRepository(root: string): Promise<ProjectRepositoryResult> {
  if (root === homedir() || dirname(root) === root) {
    throw new ConductorError("invalid_input", "this is not a project folder; go into one first: cd my-project");
  }
  assertNotOwnSource(root);
  const topLevel = git(root, ["rev-parse", "--show-toplevel"]);
  // A home folder kept in git is not the project of everything below it.
  const isRepository = topLevel.code === 0 && topLevel.stdout.length > 0 && !isHomeFolder(topLevel.stdout);
  if (isRepository && realpathSync(topLevel.stdout) !== realpathSync(root)) {
    throw new ConductorError(
      "invalid_input",
      `${root} is inside the repository ${topLevel.stdout}; run Conductor from that folder`,
    );
  }
  if (!isRepository && isSharedFolder(root)) {
    throw new ConductorError(
      "invalid_input",
      "this folder holds many things of yours, not one project, so nothing is built in it; make a folder for it and open Conductor there: mkdir my-project && cd my-project && conduct",
    );
  }
  if (!isRepository) must(root, ["init", "-q", "-b", "main"]);
  if (git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).code === 0) return await saveChanges(root);

  await exclude(root, LOCAL_ONLY_PATHS);
  const candidatePaths = listPaths(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const secretPaths = [...new Set(scanSecrets(root, candidatePaths).map((finding) => finding.path))];
  await exclude(root, secretPaths.map(excludeLine));
  for (const path of secretPaths) git(root, ["rm", "-q", "--cached", "--", path]);
  must(root, ["add", "--all"]);
  must(root, [...commitIdentityArgs(root), "commit", "-q", "--no-verify", "--allow-empty", "-m", "Start the project"]);
  return { isCreated: true, savedPaths: [], isApart: false, unsavedReason: null, secretPaths };
}

function isHomeFolder(path: string): boolean {
  return realpathSync(path) === realpathSync(homedir());
}

/** Desktop and the like, or a folder of projects: making it one repository would swallow all of them. */
function isSharedFolder(root: string): boolean {
  if (SHARED_FOLDER_NAMES.has(basename(root)) && isHomeFolder(dirname(root))) return true;
  return readdirSync(root, { withFileTypes: true }).some((entry) => {
    return entry.isDirectory() && existsSync(join(root, entry.name, ".git"));
  });
}

/** Commits what the owner left uncommitted on the main branch, except secrets. */
async function saveChanges(root: string): Promise<ProjectRepositoryResult> {
  const unsavedOutcome = (unsavedReason: string | null, secretPaths: readonly string[] = []) => ({
    isCreated: false,
    savedPaths: [],
    isApart: false,
    unsavedReason,
    secretPaths,
  });
  await exclude(root, LOCAL_ONLY_PATHS);
  const untrackedPaths = listPaths(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const trackedPaths = listPaths(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]);
  const changedPaths = [...new Set([...trackedPaths, ...untrackedPaths])];
  if (changedPaths.length === 0) return unsavedOutcome(null);

  const base = mainBranch(root);
  const checkedOut = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout;
  if (checkedOut !== base)
    return unsavedOutcome(`they are on ${checkedOut || "no branch"}, and work starts from ${base}`);
  const unfinished = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].find(
    (ref) => git(root, ["rev-parse", "--verify", "--quiet", ref]).code === 0,
  );
  if (unfinished) return unsavedOutcome("a merge of yours is not finished");

  const secretPaths = [...new Set(scanSecrets(root, changedPaths).map((finding) => finding.path))];
  const untrackedNames = new Set(untrackedPaths);
  await exclude(root, secretPaths.filter((path) => untrackedNames.has(path)).map(excludeLine));
  const savedPaths = changedPaths.filter((path) => !secretPaths.includes(path));
  if (savedPaths.length === 0) return unsavedOutcome(null, secretPaths);

  must(root, ["add", "--all"]);
  for (const path of secretPaths) git(root, ["reset", "-q", "--", `:(literal)${path}`]);
  must(root, [...commitIdentityArgs(root), "commit", "-q", "--no-verify", "-m", "Save my changes"]);
  return { isCreated: false, savedPaths, isApart: !joinRemote(root, base), unsavedReason: null, secretPaths };
}

/**
 * When the remote moved on too, the saved changes and its commits become one
 * history. False when they conflict: both stay as they are, and work starts
 * from the remote's version.
 */
function joinRemote(root: string, base: string): boolean {
  if (git(root, ["remote", "get-url", "origin"]).code !== 0) return true;
  git(root, ["fetch", "-q", "origin"]);
  const remoteBase = `refs/remotes/origin/${base}`;
  if (git(root, ["rev-parse", "--verify", "--quiet", remoteBase]).code !== 0) return true;
  const merge = git(root, [...commitIdentityArgs(root), "merge", "-q", "--no-edit", "--no-verify", remoteBase]);
  if (merge.code === 0) return true;
  git(root, ["merge", "--abort"]);
  return false;
}

function listPaths(root: string, args: readonly string[]): string[] {
  return must(root, args)
    .split("\0")
    .filter((path) => path.length > 0);
}

/** Escaped and anchored, so the line names exactly one file. */
function excludeLine(path: string): string {
  return `/${path.replace(/[\\*?[\]#! ]/g, "\\$&")}`;
}

async function exclude(root: string, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return;
  const path = resolve(root, must(root, ["rev-parse", "--git-path", "info/exclude"]));
  const file = Bun.file(path);
  const presentLines = new Set((await file.exists()) ? (await file.text()).split("\n") : []);
  const missingLines = lines.filter((line) => !presentLines.has(line));
  if (missingLines.length === 0) return;
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `\n${missingLines.join("\n")}\n`);
}

function must(root: string, args: readonly string[]): string {
  const run = git(root, args);
  if (run.code !== 0) {
    throw new ConductorError("internal", `cannot prepare the project: git ${args.join(" ")}: ${run.stderr}`);
  }
  return run.stdout;
}
