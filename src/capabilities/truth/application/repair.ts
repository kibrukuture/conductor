import type { Database } from "bun:sqlite";
import { parseTrailers } from "#src/capabilities/truth/application/commit-graph.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { advancePlanReadiness, releaseDependentSteps } from "#src/engine/domain/plan-readiness.ts";
import { evaluatePlan } from "#src/engine/domain/plans.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

/**
 * An unverified step in a base plan is not terminal. Inside the truth tick it
 * is rebound from its Conductor-Step trailer when the commit is an ancestor of
 * the plan branch, or requeued with one attempt restored. A workspace outside
 * git is the only case that blocks, because there is nothing to search.
 */

export interface RepairReport {
  readonly rebound: number;
  readonly requeued: number;
  readonly blockedNoRepository: number;
  readonly planIds: readonly string[];
}

interface UnverifiedRow {
  readonly step_id: string;
  readonly plan_id: string;
  readonly plan_version: number;
  readonly key: string;
  readonly attempt_count: number;
  readonly max_attempts: number;
  readonly branch: string | null;
  readonly base_commit: string;
  readonly root_path: string;
}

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

function isRepository(root: string): boolean {
  return gitText(root, ["rev-parse", "--is-inside-work-tree"]) === "true";
}

function isAncestor(root: string, commitRef: string, ref: string): boolean {
  return gitOutput(root, ["merge-base", "--is-ancestor", commitRef, ref]).code === 0;
}

/** The newest commit in any branch carrying this step's trailer and on ref. */
function findTrailerCommit(root: string, stepId: string, ref: string): string | null {
  const commitList = gitText(root, [
    "log",
    "--all",
    "--format=%H",
    "--fixed-strings",
    "--grep",
    `Conductor-Step: ${stepId}`,
  ]);
  for (const entry of (commitList ?? "").split("\n")) {
    if (entry.length === 0) continue;
    if (isAncestor(root, entry, ref)) return entry;
  }
  return null;
}

function readUnverified(db: Database): UnverifiedRow[] {
  return rowsOf<UnverifiedRow>(
    db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.plan_version, s.key, s.attempt_count, s.max_attempts,
                p.branch, p.base_commit, w.root_path
         FROM steps s
         JOIN plans p ON p.id = s.plan_id AND p.version = s.plan_version
         JOIN sessions se ON se.id = p.session_id
         JOIN workspaces w ON w.id = se.workspace_id
         WHERE s.status = 'unverified'
           AND p.base_commit IS NOT NULL
           AND p.status IN ('active','blocked')
         ORDER BY s.plan_id, s.created_at`,
      )
      .all(),
  );
}

function rebind(db: Database, unverifiedRow: UnverifiedRow, commitRef: string, runId: string, now: number): boolean {
  const baseCommit = gitText(unverifiedRow.root_path, ["rev-parse", `${commitRef}^`]);
  const treeHash = gitText(unverifiedRow.root_path, ["rev-parse", `${commitRef}^{tree}`]);
  if (!baseCommit || !treeHash) return false;
  const paths = (
    gitText(unverifiedRow.root_path, ["diff-tree", "--no-commit-id", "--name-only", "-r", commitRef]) ?? ""
  )
    .split("\n")
    .filter((entry) => entry.length > 0)
    .sort();
  const message = gitText(unverifiedRow.root_path, ["log", "-1", "--format=%B", commitRef]) ?? "";
  const evidenceHash = parseTrailers(message)["Conductor-Evidence"]?.replace(/^sha256:/, "") ?? null;
  return tx(db, () => {
    const changed = db
      .query(
        "UPDATE steps SET status = 'done', stale_reason = NULL, updated_at = ? WHERE id = ? AND status = 'unverified'",
      )
      .run(now, unverifiedRow.step_id).changes;
    if (changed !== 1) return false;
    db.query(
      `UPDATE runs SET base_commit = ?, result_commit = ?, result_tree = ?, changed_paths_json = ?,
         evidence_hash = ?, no_code_change = 0, updated_at = ? WHERE id = ?`,
    ).run(baseCommit, commitRef, treeHash, JSON.stringify(paths), evidenceHash, now, runId);
    appendTruthEvent(db, {
      stepId: unverifiedRow.step_id,
      runId,
      event: "step.rebound",
      commitSha: commitRef,
      payload: { key: unverifiedRow.key, previous: "unverified", source: "trailer", paths },
      now,
    });
    return true;
  });
}

function requeue(db: Database, unverifiedRow: UnverifiedRow, now: number): boolean {
  const isRestored = unverifiedRow.attempt_count >= unverifiedRow.max_attempts;
  return tx(db, () => {
    const changed = db
      .query(
        `UPDATE steps
         SET status = 'pending', stale_reason = NULL,
             attempt_count = CASE WHEN attempt_count >= max_attempts THEN max(0, attempt_count - 1) ELSE attempt_count END,
             updated_at = ?
         WHERE id = ? AND status = 'unverified'`,
      )
      .run(now, unverifiedRow.step_id).changes;
    if (changed !== 1) return false;
    appendTruthEvent(db, {
      stepId: unverifiedRow.step_id,
      runId: null,
      event: "step.requeued",
      commitSha: null,
      payload: {
        key: unverifiedRow.key,
        previous: "unverified",
        reason: "no_trailer_commit",
        restoredAttempt: isRestored,
      },
      now,
    });
    return true;
  });
}

function blockNoRepository(db: Database, unverifiedRow: UnverifiedRow, now: number): boolean {
  return tx(db, () => {
    const changed = db
      .query(
        "UPDATE steps SET status = 'blocked', stale_reason = 'no_repository', updated_at = ? WHERE id = ? AND status = 'unverified'",
      )
      .run(now, unverifiedRow.step_id).changes;
    if (changed !== 1) return false;
    appendTruthEvent(db, {
      stepId: unverifiedRow.step_id,
      runId: null,
      event: "step.blocked",
      commitSha: null,
      payload: { key: unverifiedRow.key, previous: "unverified", reason: "no_repository" },
      now,
    });
    return true;
  });
}

/**
 * The one repair pass. It runs on the truth cadence, after the done/stale
 * candidate loop and before the touched-plan release and evaluation, so a
 * requeued plan unblocks in the same tick.
 */
export function repairUnverifiedSteps(db: Database, now: number): RepairReport {
  const stepRows = readUnverified(db);
  let reboundCount = 0;
  let requeuedCount = 0;
  let noRepositoryCount = 0;
  const planIds = new Set<string>();
  for (const unverifiedRow of stepRows) {
    planIds.add(unverifiedRow.plan_id);
    if (!isRepository(unverifiedRow.root_path)) {
      if (blockNoRepository(db, unverifiedRow, now)) noRepositoryCount++;
      continue;
    }
    const ref = unverifiedRow.branch ?? "HEAD";
    const commitRef = findTrailerCommit(unverifiedRow.root_path, unverifiedRow.step_id, ref);
    if (!commitRef) {
      if (requeue(db, unverifiedRow, now)) requeuedCount++;
      continue;
    }
    const runRow = rowOf<{ id: string }>(
      db
        .query(
          "SELECT id FROM runs WHERE step_id = ? AND status = 'succeeded' ORDER BY attempt DESC, created_at DESC LIMIT 1",
        )
        .get(unverifiedRow.step_id),
    );
    if (!runRow) {
      if (requeue(db, unverifiedRow, now)) requeuedCount++;
      continue;
    }
    if (rebind(db, unverifiedRow, commitRef, runRow.id, now)) {
      reboundCount++;
    } else if (requeue(db, unverifiedRow, now)) {
      requeuedCount++;
    }
  }
  for (const planId of planIds) advancePlanReadiness(db, planId, now);
  return {
    rebound: reboundCount,
    requeued: requeuedCount,
    blockedNoRepository: noRepositoryCount,
    planIds: [...planIds],
  };
}

/** Release dependents and evaluate every plan the repair or drift touched. */
export function settleTouchedPlans(db: Database, now: number, extraPlanIdList: readonly string[]): void {
  const touchedPlans = rowsOf<{ plan_id: string }>(
    db.query("SELECT DISTINCT plan_id FROM steps WHERE status IN ('unverified','stale','done')").all(),
  );
  const touchedPlanIds = new Set(touchedPlans.map((entry) => entry.plan_id));
  for (const planId of extraPlanIdList) touchedPlanIds.add(planId);
  for (const planId of touchedPlanIds) {
    releaseDependentSteps(db, planId, now);
    evaluatePlan(db, planId, now);
  }
}
