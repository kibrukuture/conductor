import type { Database } from "bun:sqlite";
import { authorizeGateChange, gateWeakening } from "#src/capabilities/approvals/index.ts";
import { audit } from "#src/engine/domain.ts";
import { isGateFile } from "#src/shared/gates.ts";

/** Protected in every project; the other gate files are Conductor's own sources. */
const PROJECT_GATE_FILES = [".github/workflows/ci.yml", "package.json", "tsconfig.json"];

/** Only Conductor's own repository has this file. */
const CONDUCTOR_MARKER = "src/capabilities/enforcement/domain/rule-catalog.ts";

export interface GateGuardRequest {
  readonly cwd: string;
  readonly runId: string;
  /** The commit this run started from. */
  readonly base: string;
  /** The commit the whole plan started from. */
  readonly planBase: string | null;
  readonly now: number;
}

function fileAt(cwd: string, commit: string, path: string): string | null {
  const run = Bun.spawnSync(["git", "-C", cwd, "show", `${commit}:${path}`], { stdout: "pipe", stderr: "ignore" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

/**
 * Judges the protected files a run changed, before its work is merged. Nobody
 * is asked: a file the project did not have when the plan started is the
 * plan's own work, and a change that weakens nothing is allowed. A change is
 * refused only when it leaves the file weaker than both the run and the plan
 * found it. The owner's approval id in the commit still allows any change.
 *
 * Returns why the change is refused, or null.
 */
export function refusedGateChange(db: Database, request: GateGuardRequest): string | null {
  const { cwd, base, now } = request;
  // Without --no-renames a protected file moved away would be listed only under its new name.
  const diffRun = Bun.spawnSync(["git", "-C", cwd, "diff", "--no-renames", "--name-only", "-z", `${base}..HEAD`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (diffRun.exitCode !== 0) return `the changed files could not be read: ${diffRun.stderr.toString().trim()}`;
  const isConductor = fileAt(cwd, base, CONDUCTOR_MARKER) !== null;
  const gatePaths = diffRun.stdout
    .toString()
    .split("\0")
    .filter((path) => isGateFile(path) && (isConductor || PROJECT_GATE_FILES.includes(path)));
  if (gatePaths.length === 0) return null;

  const weakenedPaths: string[] = [];
  const reasons: string[] = [];
  for (const path of gatePaths) {
    const after = fileAt(cwd, "HEAD", path);
    const reason = gateWeakening(path, fileAt(cwd, base, path), after);
    if (reason === null) continue;
    if (request.planBase && gateWeakening(path, fileAt(cwd, request.planBase, path), after) === null) continue;
    weakenedPaths.push(path);
    reasons.push(`${path}: ${reason}`);
  }
  if (weakenedPaths.length === 0) {
    audit(db, now, "system", "gate.change_allowed", "run", request.runId, undefined, { paths: gatePaths });
    return null;
  }
  const message = Bun.spawnSync(["git", "-C", cwd, "show", "-s", "--format=%B", "HEAD"], { stdout: "pipe" });
  return authorizeGateChange(db, message.stdout.toString(), weakenedPaths, now).ok ? null : reasons.join("; ");
}
