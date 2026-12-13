import type { Database } from "bun:sqlite";
import { authorizeGateChange, readGateDiff } from "#src/capabilities/approvals/index.ts";
import { findRemovedTests } from "#src/capabilities/enforcement/index.ts";
import { audit } from "#src/engine/domain.ts";
import { GIT } from "#src/shared/git.ts";

export interface GateGuardRequest {
  readonly cwd: string;
  readonly runId: string;
  /** The commit this run started from. */
  readonly base: string;
  /** The commit the whole plan started from. */
  readonly planBase: string | null;
  readonly now: number;
}

function reasonsOf(changes: readonly { readonly path: string; readonly reason: string }[]): string {
  return changes.map((entry) => `${entry.path}: ${entry.reason}`).join("; ");
}

/**
 * Judges the protected files and the tests a run changed, before its work is merged. Nobody
 * is asked: a file the project did not have when the plan started is the
 * plan's own work, and a change that weakens nothing is allowed. A change is
 * refused only when it leaves the file weaker than both the run and the plan
 * found it. The owner's approval id in the commit still allows such a change.
 * A test that is gone while what it tests is not is always refused.
 *
 * Returns why the change is refused, or null.
 */
export function refusedGateChange(db: Database, request: GateGuardRequest): string | null {
  const { cwd, base, planBase, now } = request;
  const gateDiff = readGateDiff({ cwd, base, head: "HEAD", planBase });
  if (gateDiff.error !== null) return gateDiff.error;
  const removedTests = findRemovedTests({ cwd, base, head: "HEAD", planBase });
  if (removedTests.length > 0) {
    const reason = reasonsOf(removedTests);
    const paths = removedTests.map((entry) => entry.path);
    audit(db, now, "system", "gate.change_refused", "run", request.runId, undefined, { paths, reason });
    return reason;
  }
  if (gateDiff.gatePaths.length === 0) return null;
  if (gateDiff.weakenedFiles.length === 0) {
    audit(db, now, "system", "gate.change_allowed", "run", request.runId, undefined, { paths: gateDiff.gatePaths });
    return null;
  }
  const message = Bun.spawnSync([...GIT, "-C", cwd, "show", "-s", "--format=%B", "HEAD"], { stdout: "pipe" });
  const weakenedPaths = gateDiff.weakenedFiles.map((entry) => entry.path);
  if (authorizeGateChange(db, message.stdout.toString(), weakenedPaths, now).ok) return null;
  return reasonsOf(gateDiff.weakenedFiles);
}
