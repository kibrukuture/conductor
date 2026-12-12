import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { storedAcceptance } from "#src/agent/acceptance.ts";
import { attributeFailure, type JudgeContext, runAcceptance } from "#src/agent/verify.ts";
import type { ConductorCheck, ProjectPreparation } from "#src/capabilities/enforcement/index.ts";
import { checkStepCommit } from "#src/capabilities/plans/application/evidence/step-check.ts";
import {
  captureStepEvidence,
  splitRecorded,
  stepEvidenceGap,
} from "#src/capabilities/plans/application/evidence/step-evidence.ts";
import {
  classifyFailure,
  digestFor,
  MAX_ATTEMPTS,
  shouldRepair,
} from "#src/capabilities/plans/application/failure/classes.ts";
import { requestRepair } from "#src/capabilities/plans/application/failure/request.ts";
import { classifyFinalGateFailure } from "#src/capabilities/plans/application/final-gates.ts";
import { readVerdict, recordVerdict } from "#src/capabilities/plans/application/verdict-cache.ts";
import { acceptancePaths } from "#src/capabilities/plans/application/verification-paths.ts";
import { verifyWithFrames } from "#src/capabilities/plans/application/visual-frames.ts";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import {
  assertStepBound,
  captureRunFileChanges,
  deleteRunWorktree,
  getLatestRunForStep,
  mergeRunWorktree,
  reapWorktrees,
  recordRunBinding,
  refusedGateChange,
} from "#src/capabilities/runs/index.ts";
import { commitStep, readGitChanges, shouldCommit } from "#src/capabilities/truth/index.ts";
import type { FrameSource } from "#src/capabilities/visual/index.ts";
import { audit, completeVerification, getWorkspace } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { getPlan, getSession } from "#src/engine/store.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { toJson } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import type { Logger } from "#src/shared/logging.ts";
import { checkedJson, checkedRow, checkedRows, textListSchema } from "#src/shared/schema.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

const verifyStepRowSchema = z.object({
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  untracked_paths_json: z.string(),
});

const verifiedRunRowSchema = z.object({ result_commit: z.string().nullable(), evidence_hash: z.string().nullable() });

/** The engine state a verification pass reads. */
export interface VerificationHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  now(): number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly tracer?: Tracer;
  readonly judge?: (rubric: string, context: JudgeContext) => Promise<{ hasPassed: boolean; reason: string }>;
  changedFiles(rootPath: string): string[];
  /** Conductor's own check. Production always wires the real checker. */
  readonly checkTarget: ConductorCheck;
  readonly prepareProject: ProjectPreparation;
  /** Renders the surface under test; when absent, artifact proof is the fallback. */
  readonly renderSurface?: (step: StepRow) => Promise<FrameSource> | FrameSource;
}

function transientDelayMs(elapsedMs: number): number {
  const step = Math.min(4, Math.floor(elapsedMs / 60_000));
  return Math.min(8 * 60_000, 15_000 * 2 ** step) * (0.5 + Math.random() * 0.5);
}

/**
 * Names the verdict a commit carries when the run recorded no evidence
 * manifest: the step, the run, its criteria and the acceptance output.
 */
function verdictHash(step: StepRow, runId: string, output: string): string {
  return new Bun.CryptoHasher("sha256").update([step.id, runId, step.acceptance_json, output].join("\0")).digest("hex");
}

const agentMessageRowSchema = z.object({ summary: z.string().nullable(), agentMessage: z.string().nullable() });

/** Stores why a run was sent back, where the next attempt's prompt reads it. */
function recordFailure(
  db: Database,
  runId: string,
  failure: {
    readonly summary: string;
    readonly output: string;
    readonly isRetryable: boolean;
    /** Which of the step's criteria failed, by their place in its list. */
    readonly failedCriteria: readonly number[];
  },
  now: number,
): void {
  // The failure takes the place of the agent's last message, which may say why
  // the step cannot be passed. A step verified twice already kept it.
  const earlierRow = checkedRow(
    agentMessageRowSchema,
    db
      .query(
        `SELECT r.summary, json_extract(a.failure_json, '$.agentMessage') AS agentMessage
         FROM runs r LEFT JOIN attempts a ON a.run_id = r.id WHERE r.id = ? ORDER BY a.number DESC LIMIT 1`,
      )
      .get(runId),
  );
  const agentMessage = (earlierRow?.agentMessage ?? earlierRow?.summary ?? "").slice(0, 4000);
  db.query("UPDATE runs SET summary = ?, updated_at = ? WHERE id = ?").run(
    `${failure.summary}\n${failure.output}`.slice(0, 4000),
    now,
    runId,
  );
  db.query("UPDATE attempts SET failure_json = ?, updated_at = ? WHERE run_id = ?").run(
    toJson({ ...failure, agentMessage }),
    now,
    runId,
  );
}

interface VerifiedWork {
  readonly worktree: string;
  readonly planId: string;
  readonly step: StepRow;
  readonly runId: string;
  readonly attempt: number;
  readonly evidenceHash: string;
}

/**
 * With `git.autoCommit: "onStep"`, Conductor commits a verified step's work
 * itself before merging it: the agent is not trusted to commit, and the merge
 * needs a clean worktree. Every change in a run's own worktree belongs to that
 * run. Returns why the commit was refused, or null when there is nothing left
 * uncommitted.
 */
function commitVerifiedWork(host: VerificationHost, work: VerifiedWork): string | null {
  if (!shouldCommit(host.config.git)) return null;
  const changes = readGitChanges(work.worktree);
  if (changes === null) return "git status could not be read in the run worktree";
  if (changes.length === 0) return null;
  const outcome = commitStep({
    root: work.worktree,
    planId: work.planId,
    stepId: work.step.id,
    stepKey: work.step.key,
    title: work.step.title,
    attempt: work.attempt,
    evidenceHash: work.evidenceHash,
    acceptance: work.step.acceptance_json,
    changedPaths: changes.map((change) => change.path),
    secretScan: host.config.git.secretScan,
    db: host.db,
    runId: work.runId,
    now: host.now(),
  });
  if (outcome.committed) {
    audit(host.db, host.now(), "system", "step.auto_committed", "step", work.step.id, undefined, {
      runId: work.runId,
      commit: outcome.commit,
      paths: outcome.changedPaths,
    });
    return null;
  }
  if (outcome.kind === "nothing") return null;
  return `${outcome.kind}: ${outcome.reason}`;
}

function readHead(worktree: string): string {
  const run = Bun.spawnSync(["git", "-C", worktree, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  return run.exitCode === 0 ? run.stdout.toString().trim() : "HEAD";
}

export async function verifyStep(host: VerificationHost, step: StepRow): Promise<boolean> {
  if (step.status !== "verifying") return false;
  const plan = getPlan(host.db, step.plan_id);
  if (!plan) return false;
  const session = getSession(host.db, plan.session_id);
  if (!session) return false;
  const workspace = getWorkspace(host.db, session.workspace_id);
  if (!workspace) return false;
  const criteria = storedAcceptance(step.acceptance_json);
  const run = getLatestRunForStep(host.db, step.id);
  if (run?.result_commit && run.evidence_hash) {
    const cached = readVerdict(host.db, {
      stepId: step.id,
      runId: run.id,
      resultCommit: run.result_commit,
      evidenceHash: run.evidence_hash,
    });
    if (cached === true) {
      tx(host.db, () => {
        completeVerification(host.db, { stepId: step.id, hasPassed: true, now: host.now(), failure: "" });
        audit(host.db, host.now(), "system", "step.verdict_reused", "step", step.id, undefined, {
          runId: run.id,
          resultCommit: run.result_commit,
          evidenceHash: run.evidence_hash,
        });
      });
      return true;
    }
  }
  const span = host.tracer?.startSpan("conductor.verify", {
    planId: plan.id,
    stepKey: step.key,
    ...(run ? { runId: run.id } : {}),
  });
  // The run's product is its worktree. Acceptance, evidence and frames must
  // read that tree, never the shared checkout that happens to be current.
  const acceptanceRoot = run?.worktree_path ?? workspace.root_path;
  // Whatever the agent did to the setup files, the checks meet Conductor's.
  if (run?.worktree_path) host.prepareProject(run.worktree_path);
  if (run) {
    const files = checkedRow(
      verifyStepRowSchema,
      host.db.query("SELECT base_commit, result_commit, untracked_paths_json FROM runs WHERE id = ?").get(run.id),
    );
    if (files) {
      captureRunFileChanges({
        db: host.db,
        runId: run.id,
        cwd: acceptanceRoot,
        baseCommit: files.base_commit,
        resultCommit: files.result_commit,
        untrackedPaths: checkedJson(textListSchema, files.untracked_paths_json, []),
        now: host.now(),
      });
    }
  }
  // Recorded commands run under Conductor's recorder, once; the rest are checks.
  const { recordedCriteria, rest } = splitRecorded(criteria);
  const stateDir = workspaceStateDir(workspace.root_path);
  const checkCriteria = () =>
    runAcceptance(rest, {
      workspaceRoot: acceptanceRoot,
      judge: host.judge,
      stepTitle: step.title,
      maxOutputBytes: host.config.tuning.verifyOutputBytes,
      defaultTimeoutMs: host.config.acceptance.defaultTimeoutMs,
      db: host.db,
      sinceMs: run?.started_at ?? step.created_at,
      resultCommit: run?.result_commit ?? null,
    });
  const acceptance = host.renderSurface
    ? (
        await verifyWithFrames({
          db: host.db,
          now: host.now(),
          stepId: step.id,
          stepKey: step.key,
          // Conductor's frames, kept where the agent cannot rewrite them.
          outputDir: join(stateDir, "frames", step.id),
          render: () => host.renderSurface?.(step) ?? { html: "<html><body></body></html>" },
          check: checkCriteria,
          logger: host.logger,
        })
      ).acceptance
    : await checkCriteria();
  span?.end(acceptance.hasPassed ? "ok" : "error", {
    criteria: criteria.length,
    failures: acceptance.results.filter((r) => !r.hasPassed).length,
  });
  // If the failure only names files this step never touched, it is not ours
  // to retry: block once instead of burning every attempt.
  let hasPassed = acceptance.hasPassed;
  let isRetryable = acceptance.isRetryable;
  let failureSummary = acceptance.failureSummary;
  const failedCriteria = rest.flatMap((criterion, index) =>
    acceptance.results[index]?.hasPassed === false ? [criteria.indexOf(criterion)] : [],
  );
  // Paths the repair digest names, when the failure knows them.
  let repairFiles: readonly string[] = [];
  // The plan branch moved or is checked out elsewhere: nothing is wrong with
  // the work, so the merge is retried with backoff instead of charged.
  let isMergeDeferred = false;
  // Conductor's checker could not run: the step waits, its work untouched.
  let isCheckPostponed = false;
  let failureOutput = acceptance.outputTail;
  // The run's evidence is Conductor's own: the manifest of the commands it
  // recorded, or the hash of the verdict it just reached. Never a file the
  // agent could have written.
  let evidenceHash = run ? verdictHash(step, run.id, acceptance.outputTail) : null;
  let evidencePath: string | null = null;
  // Recorded commands always run when the checks pass, with or without a run:
  // skipping them would pass a step on criteria nobody executed.
  if (hasPassed && recordedCriteria.length > 0) {
    const capture = await captureStepEvidence({
      stateDir,
      stepId: step.id,
      runId: run?.id ?? "no-run",
      cwd: acceptanceRoot,
      now: host.now(),
      recordedCriteria,
    });
    if (capture.hash !== null) {
      evidenceHash = capture.hash;
      evidencePath = capture.path;
    }
    if (capture.failure) {
      hasPassed = false;
      // A command that exited wrong is the work's to fix; a recorder that
      // cannot run is not, and retrying would only repeat it.
      isRetryable = capture.hash !== null;
      failureSummary = capture.failure;
      audit(host.db, host.now(), "system", "step.recorded_command_failed", "step", step.id, undefined, {
        runId: run?.id ?? null,
        reason: capture.failure,
        manifest: capture.path,
      });
    }
  }
  if (hasPassed) {
    const isMissing = stepEvidenceGap(step, acceptanceRoot);
    if (isMissing) {
      hasPassed = false;
      isRetryable = false;
      failureSummary = isMissing.reason;
      audit(host.db, host.now(), "system", isMissing.action, "step", step.id, undefined, { reason: isMissing.reason });
    }
  }
  if (hasPassed && run && host.config.policy.isolateWorktrees && run.worktree_path) {
    const commitReason = commitVerifiedWork(host, {
      worktree: run.worktree_path,
      planId: plan.id,
      step,
      runId: run.id,
      attempt: run.attempt,
      evidenceHash: evidenceHash ?? verdictHash(step, run.id, acceptance.outputTail),
    });
    if (commitReason) {
      hasPassed = false;
      isRetryable = false;
      failureSummary = `auto-commit refused: ${commitReason}`;
      audit(host.db, host.now(), "system", "step.auto_commit_refused", "step", step.id, undefined, {
        runId: run.id,
        reason: commitReason,
      });
    }
  }
  // Judged before the merge: refused work must never reach the plan branch.
  const isMergedFromWorktree = host.config.policy.isolateWorktrees && Boolean(run?.worktree_path);
  if (hasPassed && run?.worktree_path && run.base_commit && isMergedFromWorktree) {
    const refusalReason = refusedGateChange(host.db, {
      cwd: run.worktree_path,
      runId: run.id,
      base: run.base_commit,
      planBase: plan.base_commit,
      now: host.now(),
    });
    if (refusalReason) {
      hasPassed = false;
      isRetryable = false;
      failureSummary = `gate change refused: ${refusalReason}`;
    }
  }
  // The same check the whole plan must pass, on this step's commit alone.
  if (hasPassed && run?.worktree_path && run.base_commit && isMergedFromWorktree) {
    const stepHead = readHead(run.worktree_path);
    const check = checkStepCommit(host.checkTarget, {
      root: workspace.root_path,
      base: run.base_commit,
      head: stepHead,
    });
    if (check.kind !== "passed") {
      hasPassed = false;
      isCheckPostponed = check.kind === "postponed";
      isRetryable = isCheckPostponed;
      failureSummary = check.summary;
      failureOutput = check.output.slice(0, host.config.tuning.verifyOutputBytes);
      if (check.kind === "failed") repairFiles = check.files;
    }
    audit(host.db, host.now(), "system", `step.check_${check.kind}`, "step", step.id, undefined, {
      runId: run.id,
      commit: stepHead,
      ...(check.kind === "passed" ? {} : { summary: check.summary }),
    });
  }
  if (hasPassed && run && host.config.policy.isolateWorktrees && run.worktree_path) {
    const mergeOutcome = await mergeRunWorktree(host.db, {
      root: workspace.root_path,
      planId: plan.id,
      runId: run.id,
      now: host.now(),
      verifyAcceptance: false,
    });
    if (!mergeOutcome.merged) {
      hasPassed = false;
      isMergeDeferred = mergeOutcome.kind === "moved";
      isRetryable = isMergeDeferred;
      repairFiles = mergeOutcome.paths ?? [];
      failureSummary = `worktree merge failed: ${mergeOutcome.kind}: ${mergeOutcome.reason}`;
      audit(host.db, host.now(), "system", "step.worktree_merge_failed", "step", step.id, undefined, {
        runId: run.id,
        reason: mergeOutcome.reason,
      });
    }
  }
  if (hasPassed && run) {
    const recorded = recordRunBinding(host.db, {
      runId: run.id,
      root: workspace.root_path,
      now: host.now(),
      evidence: evidenceHash ? { hash: evidenceHash, path: evidencePath } : null,
      planBase: plan.base_commit,
      hasGateVerdict: isMergedFromWorktree,
    });
    const bindingCheck = assertStepBound(host.db, step.id);
    if (!recorded.bound || !bindingCheck.bound) {
      hasPassed = false;
      isRetryable = false;
      failureSummary = `run binding missing: ${recorded.reason ?? bindingCheck.reason ?? "unknown"}`;
      audit(host.db, host.now(), "system", "step.binding_missing", "step", step.id, undefined, {
        runId: run.id,
        reason: failureSummary,
      });
    }
  }
  if (hasPassed && run) {
    const runFacts = checkedRow(
      verifiedRunRowSchema,
      host.db.query("SELECT result_commit, evidence_hash FROM runs WHERE id = ?").get(run.id),
    );
    if (runFacts?.result_commit && runFacts.evidence_hash) {
      recordVerdict(
        host.db,
        {
          stepId: step.id,
          runId: run.id,
          resultCommit: runFacts.result_commit,
          evidenceHash: runFacts.evidence_hash,
        },
        host.now(),
        acceptance.outputTail,
      );
    }
  }
  if (!acceptance.hasPassed && isRetryable) {
    const changed = host.changedFiles(workspace.root_path);
    // The step's own test files are related by definition: a failure there is
    // this step's to repair, even when only the imported source changed.
    const relatedPaths = acceptancePaths(criteria);
    // Attribution needs a known change set; without git there is nothing to compare.
    const attribution =
      changed.length > 0
        ? attributeFailure(`${acceptance.failureSummary}\n${acceptance.outputTail}`, changed, relatedPaths)
        : null;
    if (attribution && !attribution.related) {
      isRetryable = false;
      failureSummary = `unrelated failure (no changed file in the output; saw ${attribution.foreignFiles
        .slice(0, 3)
        .join(", ")}): ${acceptance.failureSummary}`;
      audit(host.db, host.now(), "system", "step.failure_unrelated", "step", step.id, undefined, {
        mentioned: attribution.mentioned.slice(0, 10),
        changed: changed.slice(0, 10),
      });
    }
  }
  const now = host.now();
  const repairKind = hasPassed ? null : classifyFailure(failureSummary ?? "");
  // Repair replaces an immediate block. A failure that is already retryable
  // keeps the existing retry path, with its transient budget and session.
  if (
    !hasPassed &&
    !isRetryable &&
    repairKind &&
    run &&
    shouldRepair(repairKind, step.attempt_count, step.max_attempts)
  ) {
    recordFailure(
      host.db,
      run.id,
      { summary: failureSummary, output: failureOutput, isRetryable, failedCriteria },
      now,
    );
    requestRepair(host.db, step, repairKind, now, { files: repairFiles });
    host.logger.info("step repair requested", { stepId: step.id, kind: repairKind });
    return false;
  }
  const failureKind = hasPassed
    ? null
    : isMergeDeferred || isCheckPostponed
      ? "transient"
      : repairKind === "check_failed"
        ? "deterministic"
        : classifyFinalGateFailure(failureSummary, failureOutput);
  let isPostponed = false;
  tx(host.db, () => {
    if (!hasPassed && run) {
      recordFailure(
        host.db,
        run.id,
        { summary: failureSummary, output: failureOutput, isRetryable, failedCriteria },
        now,
      );
    }
    if (!hasPassed && failureKind === "transient") {
      const startedAt = step.transient_started_at ?? now;
      const elapsedMs = now - startedAt;
      const budgetMs = host.config.acceptance.transientBudgetMs;
      // A branch that is busy elsewhere is never the agent's to fix: wait as long as it takes.
      if (isMergeDeferred || elapsedMs < budgetMs) {
        const nextRetryAt = Math.round(now + transientDelayMs(elapsedMs));
        host.db
          .query(
            "UPDATE steps SET verify_next_at = ?, transient_started_at = ?, updated_at = ? WHERE id = ? AND status = 'verifying'",
          )
          .run(nextRetryAt, startedAt, now, step.id);
        audit(host.db, now, "system", "step.verify_retried", "step", step.id, undefined, {
          kind: "transient",
          summary: failureSummary,
          nextRetryAt,
          elapsedMs,
          budgetMs,
        });
        isPostponed = true;
        return;
      }
      audit(host.db, now, "system", "step.verify_budget_exhausted", "step", step.id, undefined, {
        summary: failureSummary,
        elapsedMs,
        budgetMs,
      });
      // Waited out long enough: a command that still times out is the work's to
      // fix, so it goes back to the agent instead of blocking the step for good.
      completeVerification(host.db, {
        stepId: step.id,
        hasPassed: false,
        isRetryable: true,
        now,
        failure: `${failureSummary} (still failing after ${elapsedMs}ms of retries)`,
      });
      return;
    }
    completeVerification(host.db, {
      stepId: step.id,
      hasPassed,
      isRetryable,
      now,
      failure: failureSummary,
    });
    if (!hasPassed && repairKind && step.attempt_count >= Math.max(MAX_ATTEMPTS, step.max_attempts)) {
      const digest = digestFor(repairKind);
      host.db
        .query("UPDATE steps SET dispatch_blocked_json = ? WHERE id = ?")
        .run(JSON.stringify({ gate: "blocked", digest, rung: "cap" }), step.id);
      audit(host.db, now, "system", "step.blocked", "step", step.id, undefined, {
        kind: repairKind,
        rung: "cap",
        digest,
      });
    }
  });
  // The same work is verified again later, so it has to be there then.
  if (isPostponed) return false;
  if (run) {
    try {
      deleteRunWorktree(host.db, { root: workspace.root_path, runId: run.id, now, force: true });
    } catch (error) {
      host.logger.warn("could not reap the run worktree", { runId: run.id, error: String(error) });
      reapWorktrees(host.db, { root: workspace.root_path, now });
    }
  }
  if (!hasPassed) host.metrics?.increment("verifications_failed");
  host.logger.info("step verified", { stepId: step.id, hasPassed, isRetryable });
  return hasPassed;
}

export async function verifyPendingSteps(
  host: VerificationHost,
  limit = host.config.tuning.verifyBatch,
): Promise<number> {
  const steps = checkedRows(
    stepRowSchema,
    host.db
      .query(
        "SELECT * FROM steps WHERE status = 'verifying' AND (verify_next_at IS NULL OR verify_next_at <= ?) ORDER BY updated_at LIMIT ?",
      )
      .all(host.now(), limit),
  );
  let verified = 0;
  for (const step of steps) {
    if (await verifyStep(host, step)) verified++;
  }
  return verified;
}
