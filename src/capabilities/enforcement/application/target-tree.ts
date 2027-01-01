import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { providePackages } from "#src/capabilities/enforcement/application/package-install.ts";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { isAgentSetup } from "#src/shared/agent-setup.ts";
import { GIT } from "#src/shared/git.ts";

/**
 * The tree under check, read from git objects and written by Conductor into
 * its own temporary folder. No checkout runs, so no hook, smudge filter or
 * attribute of the target can change or hide a file, and the files checked
 * are exactly the committed tree whatever the working folder holds.
 */
export interface TargetTree {
  readonly root: string;
  /** The folder holding the materialised tree, or null when nothing was written. */
  readonly checkRoot: string | null;
  readonly treeHash: string | null;
  /** TypeScript sources, relative to the tree root, `/`-separated. */
  readonly sourceFiles: readonly string[];
  /** Every file of the tree. */
  readonly files: readonly string[];
  readonly diagnostics: readonly CheckDiagnostic[];
  /** Whether all declared packages are there. Without them the types of the code mean nothing. */
  readonly hasPackages: boolean;
}

const TYPESCRIPT_SOURCE = /\.(ts|tsx|mts|cts)$/;
/** `types.d.ts`, `types.d.mts` and `styles.d.css.ts` all declare code nobody checked. */
export const DECLARATION_SOURCE = /\.d\.(?:[^./]+\.)?[mc]?ts$/;
const JAVASCRIPT_SOURCE = /\.(js|jsx|mjs|cjs)$/;
/** How the copies that are judged are called in the folder for temporary files. */
const COPY_NAME = "conductor-check-";
/** No check takes anywhere near as long, so whatever is older was left by one that was killed. */
const LEFT_AFTER_MS = 24 * 60 * 60_000;
function clearLeftCopies(): void {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(COPY_NAME)) continue;
    const path = join(tmpdir(), name);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    // Only what is the owner's own: others may share the folder.
    if (stats?.isDirectory() && stats.uid === process.getuid?.() && Date.now() - stats.mtimeMs > LEFT_AFTER_MS)
      rmSync(path, { recursive: true, force: true });
  }
}
const SYMLINK_MODE = "120000";

interface GitOutput {
  readonly code: number;
  readonly stdout: Uint8Array;
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly object: string;
  readonly path: string;
}

/** Git with the target's fsmonitor off and no inherited GIT_* redirection. */
function gitIn(root: string, args: readonly string[], stdin?: string): GitOutput {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  const run = Bun.spawnSync([...GIT, "-C", root, ...args], {
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  return { code: run.exitCode, stdout: run.stdout };
}

function textOf(gitOutput: GitOutput): string {
  return new TextDecoder().decode(gitOutput.stdout);
}

function finding(rule: CheckRule, file: string, detail?: string): CheckDiagnostic {
  return {
    ruleId: rule.id,
    file,
    line: 1,
    column: 1,
    message: detail ? `${rule.message}: ${detail}` : rule.message,
    fixRecipe: rule.fixRecipe,
  };
}

function nulSeparated(text: string): string[] {
  return text.split("\0").filter((entry) => entry.length > 0);
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export interface SortedFiles {
  readonly files: readonly string[];
  readonly sourceFiles: readonly string[];
  readonly diagnostics: readonly CheckDiagnostic[];
}

/** Which files are judged, and which cannot be. What sets up an agent is no part of the program. */
export function sortFiles(entries: readonly { readonly path: string; readonly isLink: boolean }[]): SortedFiles {
  const files: string[] = [];
  const sourceFiles: string[] = [];
  const diagnostics: CheckDiagnostic[] = [];
  for (const { path, isLink } of entries) {
    if (isAgentSetup(path)) continue;
    const isSource = TYPESCRIPT_SOURCE.test(path);
    if (JAVASCRIPT_SOURCE.test(path)) diagnostics.push(finding(CHECK_RULES.unsupportedFile, path));
    else if (DECLARATION_SOURCE.test(path)) diagnostics.push(finding(CHECK_RULES.declare, path));
    else if (isLink) {
      if (isSource) diagnostics.push(finding(CHECK_RULES.unsupportedFile, path, "a symlinked source file"));
    } else {
      files.push(path);
      if (isSource) sourceFiles.push(path);
    }
  }
  if (sourceFiles.length === 0) diagnostics.push(finding(CHECK_RULES.noSourceFiles, "."));
  return { files, sourceFiles, diagnostics };
}

function failed(root: string, diagnostic: CheckDiagnostic, treeHash: string | null = null): TargetTree {
  return { root, checkRoot: null, treeHash, sourceFiles: [], files: [], diagnostics: [diagnostic], hasPackages: true };
}

function dirtyEntries(root: string): CheckDiagnostic[] {
  const status = gitIn(root, ["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
  if (status.code !== 0) return [finding(CHECK_RULES.checkerFailed, ".", "git status failed")];
  return nulSeparated(textOf(status)).map((entry) =>
    finding(CHECK_RULES.dirtyTree, entry.slice(3), entry.slice(0, 2).trim()),
  );
}

/** "<mode> <type> <object>\t<path>" entries of the whole tree. */
function treeEntries(root: string, commit: string): TreeEntry[] | null {
  const treeOutput = gitIn(root, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (treeOutput.code !== 0) return null;
  return nulSeparated(textOf(treeOutput)).map((line) => {
    const tabIndex = line.indexOf("\t");
    const [mode = "", type = "", object = ""] = line.slice(0, tabIndex).split(" ");
    return { mode, type, object, path: line.slice(tabIndex + 1) };
  });
}

/**
 * Writes every blob through one `git cat-file --batch`, whose output is
 * "<object> blob <size>\n<bytes>\n" per request, in request order.
 */
function materialise(root: string, entries: readonly TreeEntry[], into: string): boolean {
  if (entries.length === 0) return true;
  const batchOutput = gitIn(root, ["cat-file", "--batch"], `${entries.map((entry) => entry.object).join("\n")}\n`);
  if (batchOutput.code !== 0) return false;
  const bytes = batchOutput.stdout;
  let offset = 0;
  for (const entry of entries) {
    const newlineIndex = bytes.indexOf(10, offset);
    if (newlineIndex < 0) return false;
    const header = new TextDecoder().decode(bytes.subarray(offset, newlineIndex)).split(" ");
    const size = Number(header[2]);
    if (header[0] !== entry.object || !Number.isInteger(size)) return false;
    const bodyOffset = newlineIndex + 1;
    const path = join(into, entry.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes.subarray(bodyOffset, bodyOffset + size));
    offset = bodyOffset + size + 1;
  }
  return true;
}

/** Writes the files of a commit into a folder, as git keeps them. Links are left out. Returns their paths, or null when git fails. */
export function writeCommit(root: string, commit: string, into: string): readonly string[] | null {
  const entries = treeEntries(root, commit)?.filter(({ type, mode }) => type === "blob" && mode !== SYMLINK_MODE);
  return entries && materialise(root, entries, into) ? entries.map(({ path }) => path) : null;
}

/**
 * Reads `ref` (or HEAD) of the repository at `targetRoot`. Without a ref the
 * working tree must also match HEAD: a check of files that are not the
 * committed tree proves nothing.
 */
export function readTargetTree(targetRoot: string, ref: string | null): TargetTree {
  const root = canonical(targetRoot);
  // A bare repository has no working folder, only commits; so its commits can be judged, by their name.
  const isBare = ref !== null && textOf(gitIn(root, ["rev-parse", "--is-bare-repository"])).trim() === "true";
  const topLevel = gitIn(root, ["rev-parse", isBare ? "--absolute-git-dir" : "--show-toplevel"]);
  if (topLevel.code !== 0) return failed(root, finding(CHECK_RULES.notARepository, "."));
  const topLevelPath = textOf(topLevel).trim();
  if (canonical(topLevelPath) !== root) {
    return failed(root, finding(CHECK_RULES.notARepository, ".", `the repository root is ${topLevelPath}`));
  }
  const revision = ref ?? "HEAD";
  const commit = gitIn(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
  if (commit.code !== 0) return failed(root, finding(CHECK_RULES.noCommit, ".", `no commit at ${revision}`));
  const commitId = textOf(commit).trim();
  const tree = gitIn(root, ["rev-parse", "--verify", "--quiet", `${commitId}^{tree}`]);
  if (tree.code !== 0) return failed(root, finding(CHECK_RULES.noCommit, ".", `no tree at ${revision}`));
  const treeHash = textOf(tree).trim();
  const entries = treeEntries(root, commitId);
  if (entries === null) return failed(root, finding(CHECK_RULES.checkerFailed, ".", "git ls-tree failed"), treeHash);

  const blobs = entries.filter((entry) => entry.type === "blob");
  const sorted = sortFiles(blobs.map((entry) => ({ path: entry.path, isLink: entry.mode === SYMLINK_MODE })));
  const { files, sourceFiles } = sorted;
  const diagnostics = [...(ref === null ? dirtyEntries(root) : []), ...sorted.diagnostics];
  if (sourceFiles.length === 0)
    return { root, checkRoot: null, treeHash, sourceFiles, files: [], diagnostics, hasPackages: true };
  const known = new Set(files);
  const fileEntries = blobs.filter((entry) => known.has(entry.path));
  clearLeftCopies();
  const checkRoot = realpathSync(mkdtempSync(join(tmpdir(), COPY_NAME)));
  if (!materialise(root, fileEntries, checkRoot)) {
    rmSync(checkRoot, { recursive: true, force: true });
    return failed(root, finding(CHECK_RULES.checkerFailed, ".", "git cat-file failed"), treeHash);
  }
  const packageFiles = files.filter((path) => path === "package.json" || path.endsWith("/package.json"));
  const installFailure = providePackages(root, checkRoot, packageFiles);
  if (installFailure) diagnostics.push(finding(CHECK_RULES.packagesMissing, "package.json", installFailure));
  return { root, checkRoot, treeHash, sourceFiles, files, diagnostics, hasPackages: installFailure === null };
}

export function releaseTargetTree(tree: TargetTree): void {
  if (tree.checkRoot) rmSync(tree.checkRoot, { recursive: true, force: true });
}
