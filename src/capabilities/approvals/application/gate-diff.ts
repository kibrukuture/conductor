import { gateWeakening } from "#src/capabilities/approvals/application/gate-weakening.ts";
import { isGateFile } from "#src/shared/gates.ts";
import { GIT } from "#src/shared/git.ts";

/**
 * Protected in every project; the other gate files are Conductor's own sources.
 * The check reads neither package.json's scripts nor tsconfig.json, so a change
 * there cannot weaken it.
 */
const PROJECT_GATE_FILES = [".github/workflows/ci.yml"];

/** Only Conductor's own repository has this file. */
const CONDUCTOR_MARKER = "src/capabilities/enforcement/domain/rule-catalog.ts";

export interface GateDiffRequest {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  /** The commit the whole plan started from, when it has one. */
  readonly planBase: string | null;
}

export interface WeakenedFile {
  readonly path: string;
  readonly reason: string;
}

export interface GateDiff {
  /** Every protected file that differs between the two commits. */
  readonly gatePaths: readonly string[];
  readonly weakenedFiles: readonly WeakenedFile[];
  /** Why the comparison could not be made, or null. */
  readonly error: string | null;
}

function fileAt(cwd: string, commit: string, path: string): string | null {
  const run = Bun.spawnSync([...GIT, "-C", cwd, "show", `${commit}:${path}`], { stdout: "pipe", stderr: "ignore" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

/**
 * Compares the protected files of two commits. A file is weakened only when it
 * is weaker than both `base` and the plan's own start: what a plan added itself,
 * it may change again.
 */
export function readGateDiff(request: GateDiffRequest): GateDiff {
  const { cwd, base, head, planBase } = request;
  // Without --no-renames a protected file moved away would be listed only under its new name.
  const diffRun = Bun.spawnSync([...GIT, "-C", cwd, "diff", "--no-renames", "--name-only", "-z", `${base}..${head}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (diffRun.exitCode !== 0) {
    const error = `the changed files could not be read: ${diffRun.stderr.toString().trim()}`;
    return { gatePaths: [], weakenedFiles: [], error };
  }
  const isConductor = fileAt(cwd, base, CONDUCTOR_MARKER) !== null;
  const gatePaths = diffRun.stdout
    .toString()
    .split("\0")
    .filter((path) => isGateFile(path) && (isConductor || PROJECT_GATE_FILES.includes(path)));
  const weakenedFiles: WeakenedFile[] = [];
  for (const path of gatePaths) {
    const after = fileAt(cwd, head, path);
    const reason = gateWeakening(path, fileAt(cwd, base, path), after);
    if (reason === null) continue;
    if (planBase && gateWeakening(path, fileAt(cwd, planBase, path), after) === null) continue;
    weakenedFiles.push({ path, reason });
  }
  return { gatePaths, weakenedFiles, error: null };
}
