import type { Database } from "bun:sqlite";
import { type AcceptanceCriterion, runAcceptance } from "#src/agent/verify.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { PROTECTED_GATE_FILES } from "#src/capabilities/truth/domain/gates.ts";
import type {
  FindingReason,
  TruthCandidate,
  TruthFinding,
  TruthOptions,
  TruthReport,
} from "#src/capabilities/truth/domain/reconcile.ts";
import { evaluatePlan } from "#src/engine/domain/plans.ts";
import { parseJson, row, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

/** Files whose change after a step's commit invalidates that step's proof. */

const BLOCKABLE_STATES = new Set(["pending", "ready", "running", "verifying", "repairing"]);

interface GitOutcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function gitOutput(root: string, args: readonly string[]): GitOutcome {
  const outcome = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    code: outcome.exitCode,
    stdout: outcome.stdout.toString().trim(),
    stderr: outcome.stderr.toString().trim(),
  };
}

function gitText(root: string, args: readonly string[]): string | null {
  const outcome = gitOutput(root, args);
  return outcome.code === 0 ? outcome.stdout : null;
}

function pathList(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

/** Every done step that has a succeeded run to prove it. */
function readCandidates(db: Database): TruthCandidate[] {
  return rowsOf<TruthCandidate>(
    db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.plan_version, s.key, s.status AS step_status,
                s.stale_reason, s.acceptance_json, s.depends_on_json,
                w.root_path, r.id AS run_id, r.base_commit, r.result_commit, r.result_tree,
                r.changed_paths_json, r.evidence_hash, r.no_code_change
         FROM steps s
         JOIN plans p ON p.id = s.plan_id AND p.version = s.plan_version
         JOIN sessions se ON se.id = p.session_id
         JOIN workspaces w ON w.id = se.workspace_id
         LEFT JOIN runs r ON r.id = (
           SELECT id FROM runs WHERE step_id = s.id AND status = 'succeeded'
           ORDER BY attempt DESC, created_at DESC LIMIT 1
         )
         WHERE s.status IN ('done','stale')
         ORDER BY s.plan_id, s.key`,
      )
      .all(),
  );
}

interface CommitCheck {
  readonly reason: FindingReason;
  readonly detail: string;
}

/** Commit-bound facts first; the replay, when enabled, checks behaviour. */
async function checkStep(
  candidate: TruthCandidate,
  commit: string,
  root: string,
  ref: string,
  options: TruthOptions,
): Promise<CommitCheck | null> {
  const exists = gitOutput(root, ["cat-file", "-e", `${commit}^{commit}`]);
  if (exists.code !== 0) {
    return { reason: "commit_missing", detail: `${commit} is not a commit in ${root}` };
  }

  const ancestorCheck = gitOutput(root, ["merge-base", "--is-ancestor", commit, ref]);
  if (ancestorCheck.code === 1) {
    return { reason: "commit_unreachable", detail: `${commit} is not an ancestor of ${ref}` };
  }
  if (ancestorCheck.code !== 0) {
    return {
      reason: "commit_unreachable",
      detail: `git could not compare ${commit} with ${ref}: ${ancestorCheck.stderr || `exit ${ancestorCheck.code}`}`,
    };
  }

  const treeHash = gitText(root, ["rev-parse", `${commit}^{tree}`]);
  if (candidate.result_tree && treeHash !== candidate.result_tree) {
    return {
      reason: "tree_mismatch",
      detail: `commit tree is ${treeHash ?? "unknown"}, recorded ${candidate.result_tree}`,
    };
  }

  const revertHistory = gitText(root, [
    "log",
    "--fixed-strings",
    "--grep",
    `This reverts commit ${commit}`,
    "--format=%H",
    ref,
  ]);
  if (revertHistory) {
    const revertCommit = revertHistory.split("\n")[0] ?? "";
    return { reason: "reverted", detail: `${commit} was reverted by ${revertCommit}` };
  }

  const protectedPaths = options.protectedPaths ?? PROTECTED_GATE_FILES;
  const approvedSet = options.approvedPaths ?? new Set<string>();
  const changedProtectedPaths = pathList(
    gitText(root, ["diff", "--name-only", `${commit}..${ref}`, "--", ...protectedPaths]) ?? "",
  ).filter((path) => !approvedSet.has(path));
  if (changedProtectedPaths.length > 0) {
    return {
      reason: "protected_path_changed",
      detail: `${changedProtectedPaths.slice(0, 5).join(", ")} changed after ${commit}`,
    };
  }

  if (options.verifyAcceptance) {
    const criteria = parseJson<AcceptanceCriterion[]>(candidate.acceptance_json, []);
    const acceptanceRun = await runAcceptance(criteria, {
      workspaceRoot: root,
      maxOutputBytes: options.maxOutputBytes ?? 8000,
      defaultTimeoutMs: options.timeoutMs ?? 10 * 60_000,
    });
    if (!acceptanceRun.passed) {
      return { reason: "acceptance_failed", detail: acceptanceRun.failureSummary || "acceptance no longer passes" };
    }
  }

  return null;
}

/** A bound step has a commit claim or an explicit no-code-change record. */
function isBound(candidate: TruthCandidate): boolean {
  if (candidate.run_id === null) return false;
  if (candidate.no_code_change === 1) return true;
  return candidate.result_commit !== null;
}

function unverifyStep(db: Database, candidate: TruthCandidate, now: number): boolean {
  return tx(db, () => {
    const changed = db
      .query(
        "UPDATE steps SET status = 'unverified', stale_reason = 'unbound', updated_at = ? WHERE id = ? AND status = 'done'",
      )
      .run(now, candidate.step_id).changes;
    if (changed !== 1) return false;
    appendTruthEvent(db, {
      stepId: candidate.step_id,
      runId: candidate.run_id,
      event: "step.stale",
      payload: { key: candidate.key, reason: "unbound", detail: "the step has no committed run binding" },
      now,
    });
    return true;
  });
}

/** A stale step whose cause has disappeared returns to done, with an audit row. */
function reproveStep(db: Database, candidate: TruthCandidate, now: number): boolean {
  return tx(db, () => {
    const changed = db
      .query("UPDATE steps SET status = 'done', stale_reason = NULL, updated_at = ? WHERE id = ? AND status = 'stale'")
      .run(now, candidate.step_id).changes;
    if (changed !== 1) return false;
    appendTruthEvent(db, {
      stepId: candidate.step_id,
      runId: candidate.run_id,
      event: "step.reproven",
      payload: { key: candidate.key, previous: candidate.stale_reason },
      now,
    });
    return true;
  });
}

interface StaleRow {
  readonly id: string;
  readonly plan_id: string;
  readonly plan_version: number;
  readonly key: string;
}

/** Protected paths a declared gate-work commit was allowed to change. */
function gateWorkPaths(root: string, ref: string): Set<string> {
  const paths = new Set<string>();
  const commits = gitText(root, ["log", ref, "--format=%H", "--fixed-strings", "--grep", "Conductor-Gate-Work:"]) ?? "";
  for (const commitHash of commits.split("\n").filter((entry) => entry.length > 0)) {
    const changed = gitText(root, ["show", "--name-only", "--format=", commitHash]) ?? "";
    for (const path of pathList(changed)) paths.add(path);
    // A declaration may also name a gate file it approves, so an intentional
    // policy change can be recorded without touching the file a second time.
    const message = gitText(root, ["show", "-s", "--format=%B", commitHash]) ?? "";
    const approval = message
      .split("\n")
      .filter((line) => line.startsWith("Conductor-Gate-Work:"))
      .join(" ");
    for (const gate of PROTECTED_GATE_FILES) if (approval.includes(gate)) paths.add(gate);
  }
  return paths;
}

function readStaleSteps(db: Database): StaleRow[] {
  return rowsOf<StaleRow>(db.query("SELECT id, plan_id, plan_version, key FROM steps WHERE status = 'stale'").all());
}

function staleStep(db: Database, candidate: TruthCandidate, commit: string, check: CommitCheck, now: number): boolean {
  return tx(db, () => {
    const changed = db
      .query("UPDATE steps SET status = 'stale', stale_reason = ?, updated_at = ? WHERE id = ? AND status = 'done'")
      .run(check.reason, now, candidate.step_id).changes;
    if (changed !== 1) return false;
    appendTruthEvent(db, {
      stepId: candidate.step_id,
      runId: candidate.run_id,
      event: "step.truth_drift_detected",
      commitSha: commit,
      treeSha: candidate.result_tree,
      evidenceHash: candidate.evidence_hash,
      payload: { key: candidate.key, reason: check.reason, detail: check.detail },
      now,
    });
    appendTruthEvent(db, {
      stepId: candidate.step_id,
      runId: candidate.run_id,
      event: "step.stale",
      commitSha: commit,
      treeSha: candidate.result_tree,
      evidenceHash: candidate.evidence_hash,
      payload: { key: candidate.key, reason: check.reason },
      now,
    });
    return true;
  });
}

function blockDependentSteps(
  db: Database,
  planId: string,
  planVersion: number,
  staleKeys: ReadonlySet<string>,
  now: number,
): number {
  if (staleKeys.size === 0) return 0;
  const planSteps = rowsOf<{ id: string; key: string; status: string; depends_on_json: string }>(
    db
      .query("SELECT id, key, status, depends_on_json FROM steps WHERE plan_id = ? AND plan_version = ?")
      .all(planId, planVersion),
  );
  const dependentSteps = new Map<string, typeof planSteps>();
  for (const step of planSteps) {
    for (const dependency of parseJson<string[]>(step.depends_on_json, [])) {
      const list = dependentSteps.get(dependency) ?? [];
      list.push(step);
      dependentSteps.set(dependency, list);
    }
  }

  let blocked = 0;
  const seen = new Set<string>();
  const queue = [...staleKeys];
  while (queue.length > 0) {
    const key = queue.shift();
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    for (const step of dependentSteps.get(key) ?? []) {
      if (seen.has(step.key)) continue;
      queue.push(step.key);
      if (!BLOCKABLE_STATES.has(step.status)) continue;
      const changed = db
        .query(
          "UPDATE steps SET status = 'blocked', stale_reason = 'dependency_stale', updated_at = ? WHERE id = ? AND status = ?",
        )
        .run(now, step.id, step.status).changes;
      if (changed !== 1) continue;
      blocked++;
      appendTruthEvent(db, {
        stepId: step.id,
        runId: null,
        event: "step.dependent_blocked",
        payload: { key: step.key, dependency: key, reason: "dependency_stale" },
        now,
      });
    }
  }
  return blocked;
}

/**
 * Releases steps that were blocked only because a dependency was stale, once
 * every dependency is done again. Without this a re-proved plan stays blocked
 * through its dependents forever.
 */
function releaseDependentSteps(db: Database, now: number): number {
  const blocked = rowsOf<{ id: string; plan_id: string; depends_on_json: string }>(
    db
      .query(
        "SELECT id, plan_id, depends_on_json FROM steps WHERE status = 'blocked' AND stale_reason = 'dependency_stale'",
      )
      .all(),
  );
  let released = 0;
  for (const step of blocked) {
    const staleCount = row<{ n: number }>(
      db
        .query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND status IN ('stale','unverified')")
        .get(step.plan_id),
    );
    if ((staleCount?.n ?? 0) > 0) continue;
    const deps = parseJson<string[]>(step.depends_on_json, []);
    const done = rowsOf<{ key: string }>(
      db.query("SELECT key FROM steps WHERE plan_id = ? AND status IN ('done','cancelled')").all(step.plan_id),
    );
    const doneKeys = new Set(done.map((entry) => entry.key));
    if (!deps.every((dep) => doneKeys.has(dep))) continue;
    const changed = tx(db, () => {
      const updated = db
        .query(
          "UPDATE steps SET status = 'ready', stale_reason = NULL, updated_at = ? WHERE id = ? AND status = 'blocked'",
        )
        .run(now, step.id).changes;
      if (updated !== 1) return 0;
      appendTruthEvent(db, {
        stepId: step.id,
        runId: null,
        event: "step.dependent_released",
        payload: { dependencies: deps },
        now,
      });
      return updated;
    });
    released += changed;
  }
  return released;
}

/**
 * Re-proves done steps on tick: the recorded commit must still exist, belong
 * to the plan branch, carry the recorded tree and paths, and survive reverts
 * and protected-file changes. A broken claim becomes `stale`; every dependent
 * step that could still run is blocked and the plan is left for repair.
 */
export async function reconcileTruth(db: Database, options: TruthOptions): Promise<TruthReport> {
  const now = options.now;
  const ref = options.ref ?? "HEAD";
  const findings: TruthFinding[] = [];
  let checkedSteps = 0;
  let unboundSteps = 0;
  let unverifiedSteps = 0;
  let staleSteps = 0;
  let reprovenSteps = 0;

  const approvedByRoot = new Map<string, ReadonlySet<string>>();
  const staleByPlan = new Map<string, { version: number; keys: Set<string> }>();
  const addStaleStep = (planId: string, planVersion: number, key: string) => {
    const entry = staleByPlan.get(planId) ?? { version: planVersion, keys: new Set<string>() };
    entry.keys.add(key);
    staleByPlan.set(planId, entry);
  };
  for (const staleRow of readStaleSteps(db)) addStaleStep(staleRow.plan_id, staleRow.plan_version, staleRow.key);

  for (const candidate of readCandidates(db)) {
    if (!isBound(candidate)) {
      unboundSteps++;
      findings.push({
        stepId: candidate.step_id,
        planId: candidate.plan_id,
        key: candidate.key,
        runId: candidate.run_id,
        reason: "unbound",
        detail: "the step has no committed run binding",
      });
      if (unverifyStep(db, candidate, now)) {
        unverifiedSteps++;
        addStaleStep(candidate.plan_id, candidate.plan_version, candidate.key);
      }
      continue;
    }
    checkedSteps++;
    if (candidate.no_code_change === 1) continue;
    const commit = candidate.result_commit;
    if (!commit) continue;
    const root = options.root ?? candidate.root_path;
    let approvedPaths = approvedByRoot.get(root);
    if (!approvedPaths) {
      approvedPaths = options.approvedPaths ?? gateWorkPaths(root, ref);
      approvedByRoot.set(root, approvedPaths);
    }
    const check = await checkStep(candidate, commit, root, ref, { ...options, approvedPaths });
    if (!check) {
      if (candidate.step_status === "stale" && reproveStep(db, candidate, now)) {
        reprovenSteps++;
        staleByPlan.get(candidate.plan_id)?.keys.delete(candidate.key);
      }
      continue;
    }
    findings.push({
      stepId: candidate.step_id,
      planId: candidate.plan_id,
      key: candidate.key,
      runId: candidate.run_id,
      reason: check.reason,
      detail: check.detail,
    });
    if (staleStep(db, candidate, commit, check, now)) {
      staleSteps++;
      addStaleStep(candidate.plan_id, candidate.plan_version, candidate.key);
    }
  }

  let blockedSteps = 0;
  for (const [planId, entry] of staleByPlan) {
    blockedSteps += blockDependentSteps(db, planId, entry.version, entry.keys, now);
  }
  releaseDependentSteps(db, now);
  // A plan that was closed while its steps were done must reopen when those
  // steps are unverified, even if there was nothing new to re-check.
  const touchedPlans = rowsOf<{ plan_id: string }>(
    db.query("SELECT DISTINCT plan_id FROM steps WHERE status IN ('unverified','stale','done')").all(),
  );
  for (const entry of touchedPlans) evaluatePlan(db, entry.plan_id, now);

  return { checkedSteps, unboundSteps, unverifiedSteps, staleSteps, reprovenSteps, blockedSteps, findings };
}
