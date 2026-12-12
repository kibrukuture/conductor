import type { Database } from "bun:sqlite";
import { type AcceptanceCriterion, runAcceptance } from "#src/agent/verify.ts";
import { readGateDiff } from "#src/capabilities/approvals/index.ts";
import { repairUnverifiedSteps, settleTouchedPlans } from "#src/capabilities/truth/application/repair.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import {
  type FindingReason,
  type TruthCandidate,
  type TruthFinding,
  type TruthOptions,
  type TruthReport,
  truthCandidateSchema,
} from "#src/capabilities/truth/domain/reconcile.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { PROTECTED_GATE_FILES } from "#src/shared/gates.ts";
import { checkedRows } from "#src/shared/schema.ts";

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

/**
 * Every done step of an unfinished plan that has a succeeded run to prove it. A
 * merged plan is history: the project moves on, and that never undoes it.
 */
function readCandidates(db: Database): TruthCandidate[] {
  return checkedRows(
    truthCandidateSchema,
    db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.plan_version, s.key, s.status AS step_status,
                s.stale_reason, s.acceptance_json, s.depends_on_json,
                w.root_path, p.branch, p.base_commit AS plan_base_commit, r.id AS run_id, r.base_commit, r.result_commit, r.result_tree,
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
           AND p.status != 'cancelled'
           AND p.id NOT IN (${MERGED_PLAN_IDS})
         ORDER BY s.plan_id, s.key`,
      )
      .all(),
  );
}

interface CommitCheck {
  readonly reason: FindingReason;
  readonly detail: string;
}

export type ProofReachability = "ancestor" | "content" | "missing" | "unknown";

/**
 * How a done step's proof relates to the plan ref. An ancestor commit is the
 * proof; a ref commit with the recorded tree is the same content after a
 * replay; anything else means the proof is gone.
 */
export function proofState(root: string, commit: string, tree: string | null, ref: string): ProofReachability {
  const ancestor = gitOutput(root, ["merge-base", "--is-ancestor", commit, ref]);
  if (ancestor.code === 0) return "ancestor";
  if (ancestor.code !== 1) return "unknown";
  if (!tree) return "missing";
  const history = gitText(root, ["log", "--format=%T", ref])?.split("\n").filter(Boolean) ?? [];
  return history.includes(tree) ? "content" : "missing";
}

/** Commit-bound facts first; the replay, when enabled, checks behaviour. */
async function checkStep(
  db: Database,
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

  const state = proofState(root, commit, candidate.result_tree, ref);
  if (state === "missing") {
    return {
      reason: "commit_unreachable",
      detail: `${commit} is not an ancestor of ${ref} and no replayed tree matches`,
    };
  }
  if (state === "unknown") {
    return { reason: "commit_unreachable", detail: `git could not compare ${commit} with ${ref}` };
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

  const approvedSet = options.approvedPaths ?? new Set<string>();
  const gateDiff = readGateDiff({ cwd: root, base: commit, head: ref, planBase: candidate.plan_base_commit });
  const weakenedPaths = gateDiff.weakenedFiles.map((entry) => entry.path).filter((path) => !approvedSet.has(path));
  if (weakenedPaths.length > 0) {
    return {
      reason: "protected_path_changed",
      detail: `${weakenedPaths.slice(0, 5).join(", ")} changed after ${commit}`,
    };
  }

  if (options.verifyAcceptance) {
    const criteria = parseJson<AcceptanceCriterion[]>(candidate.acceptance_json, []);
    const acceptanceRun = await runAcceptance(criteria, {
      workspaceRoot: root,
      db,
      maxOutputBytes: options.maxOutputBytes ?? 8000,
      defaultTimeoutMs: options.timeoutMs ?? 10 * 60_000,
    });
    if (!acceptanceRun.hasPassed) {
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

import {
  blockDependentSteps,
  MERGED_PLAN_IDS,
  readStaleSteps,
  restoreMergedPlans,
  staleStep,
} from "#src/capabilities/truth/application/reconcile-stale.ts";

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

/**
 * Where a plan's work is: its own branch until that is merged. The main folder
 * has none of it yet, so comparing with that would call all of it lost.
 */
function planRef(root: string, branch: string | null): string {
  return branch && gitText(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) ? branch : "HEAD";
}

export async function reconcileTruth(db: Database, options: TruthOptions): Promise<TruthReport> {
  const now = options.now;
  restoreMergedPlans(db, now);
  const findings: TruthFinding[] = [];
  let checkedSteps = 0;
  let unboundSteps = 0;
  let unverifiedSteps = 0;
  let staleSteps = 0;
  let reprovenSteps = 0;

  const approvedByRef = new Map<string, ReadonlySet<string>>();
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
    const ref = options.ref ?? planRef(root, candidate.branch);
    const refKey = `${root}\0${ref}`;
    let approvedPaths = approvedByRef.get(refKey);
    if (!approvedPaths) {
      approvedPaths = options.approvedPaths ?? gateWorkPaths(root, ref);
      approvedByRef.set(refKey, approvedPaths);
    }
    const check = await checkStep(db, candidate, commit, root, ref, { ...options, approvedPaths });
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
  const repair = repairUnverifiedSteps(db, now);
  settleTouchedPlans(db, now, repair.planIds);

  return {
    checkedSteps,
    unboundSteps,
    unverifiedSteps,
    staleSteps,
    reprovenSteps,
    blockedSteps,
    reboundSteps: repair.rebound,
    requeuedSteps: repair.requeued,
    noRepositorySteps: repair.blockedNoRepository,
    findings,
  };
}
