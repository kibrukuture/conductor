import type { Database } from "bun:sqlite";
import { type AcceptanceCriterion, attributeFailure, type JudgeContext, runAcceptance } from "#src/agent/verify.ts";
import { designReviewSections } from "#src/capabilities/compaction/index.ts";
import { stepEvidenceGap } from "#src/capabilities/plans/application/evidence/step-evidence.ts";
import { touchesUiSurface } from "#src/capabilities/plans/application/evidence/visual-evidence.ts";
import {
  classifyFailure,
  digestFor,
  MAX_ATTEMPTS,
  shouldRepair,
} from "#src/capabilities/plans/application/failure/classes.ts";
import { requestRepair } from "#src/capabilities/plans/application/failure/request.ts";
import { classifyFinalGateFailure } from "#src/capabilities/plans/application/final-gates.ts";
import { readVerdict, recordVerdict } from "#src/capabilities/plans/application/verdict-cache.ts";
import { VERDICT_DIR } from "#src/capabilities/plans/application/verdict-read.ts";
import { acceptancePaths } from "#src/capabilities/plans/application/verification-paths.ts";
import { verifyWithFrames } from "#src/capabilities/plans/application/visual-frames.ts";
import {
  assertStepBound,
  deleteRunWorktree,
  getLatestRunForStep,
  mergeRunWorktree,
  reapWorktrees,
  recordRunBinding,
} from "#src/capabilities/runs/index.ts";
import type { FrameSource } from "#src/capabilities/visual/index.ts";
import {
  activatePlan,
  audit,
  completeVerification,
  createPlan as createPlanRow,
  getWorkspace,
  submitPlan as submitPlanRow,
} from "#src/engine/domain.ts";
import type { PlanRow, SessionRow, StepRow } from "#src/engine/rows.ts";
import { getPlan, getSession, markSessionAttached, upsertSession } from "#src/engine/store.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, row as rowOf, rows as rowsOf, toJson } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import type { Logger } from "#src/shared/logging.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

/** The engine state a verification pass reads. */
export interface VerificationHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly tracer?: Tracer;
  readonly judge?: (rubric: string, context: JudgeContext) => Promise<{ hasPassed: boolean; reason: string }>;
  changedFiles(rootPath: string): string[];
  /** Renders the surface under test; when absent, artifact proof is the fallback. */
  readonly renderSurface?: (step: StepRow) => Promise<FrameSource> | FrameSource;
}

function transientDelayMs(elapsedMs: number): number {
  const step = Math.min(4, Math.floor(elapsedMs / 60_000));
  return Math.min(8 * 60_000, 15_000 * 2 ** step) * (0.5 + Math.random() * 0.5);
}

export async function verifyStep(host: VerificationHost, step: StepRow): Promise<boolean> {
  if (step.status !== "verifying") return false;
  const plan = getPlan(host.db, step.plan_id);
  if (!plan) return false;
  const session = getSession(host.db, plan.session_id);
  if (!session) return false;
  const workspace = getWorkspace(host.db, session.workspace_id);
  if (!workspace) return false;
  const criteria = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []);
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
        completeVerification(host.db, { stepId: step.id, hasPassed: true, now: host.now, failure: "" });
        audit(host.db, host.now, "system", "step.verdict_reused", "step", step.id, undefined, {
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
  const checkCriteria = () =>
    runAcceptance(criteria, {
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
          now: host.now,
          stepId: step.id,
          stepKey: step.key,
          outputDir: `${acceptanceRoot}/${VERDICT_DIR}/${step.id}`,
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
  // Acceptance passed but the step asks for an independent verdict first.
  if (acceptance.hasPassed && step.verifier_json && !step.verifier_plan_id) {
    await spawnVerifier(host, step, plan, session, workspace, host.now);
    return false;
  }
  // If the failure only names files this step never touched, it is not ours
  // to retry: block once instead of burning every attempt.
  let hasPassed = acceptance.hasPassed;
  let isRetryable = acceptance.isRetryable;
  let failureSummary = acceptance.failureSummary;
  if (hasPassed) {
    const isMissing = stepEvidenceGap(step, run, acceptanceRoot);
    if (isMissing) {
      hasPassed = false;
      isRetryable = false;
      failureSummary = isMissing.reason;
      audit(host.db, host.now, "system", isMissing.action, "step", step.id, undefined, { reason: isMissing.reason });
    }
  }
  if (hasPassed && run && host.config.policy.isolateWorktrees && run.worktree_path) {
    const mergeOutcome = await mergeRunWorktree(host.db, {
      root: workspace.root_path,
      planId: plan.id,
      runId: run.id,
      now: host.now,
      verifyAcceptance: false,
    });
    if (!mergeOutcome.merged) {
      hasPassed = false;
      isRetryable = false;
      failureSummary = `worktree merge failed: ${mergeOutcome.kind}: ${mergeOutcome.reason}`;
      audit(host.db, host.now, "system", "step.worktree_merge_failed", "step", step.id, undefined, {
        runId: run.id,
        reason: mergeOutcome.reason,
      });
    }
  }
  if (hasPassed && run) {
    const recorded = recordRunBinding(host.db, {
      runId: run.id,
      root: workspace.root_path,
      now: host.now,
    });
    const bindingCheck = assertStepBound(host.db, step.id);
    if (!recorded.bound || !bindingCheck.bound) {
      hasPassed = false;
      isRetryable = false;
      failureSummary = `run binding missing: ${recorded.reason ?? bindingCheck.reason ?? "unknown"}`;
      audit(host.db, host.now, "system", "step.binding_missing", "step", step.id, undefined, {
        runId: run.id,
        reason: failureSummary,
      });
    }
  }
  if (hasPassed && run) {
    const runFacts = rowOf<{ result_commit: string | null; evidence_hash: string | null }>(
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
        host.now,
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
      audit(host.db, host.now, "system", "step.failure_unrelated", "step", step.id, undefined, {
        mentioned: attribution.mentioned.slice(0, 10),
        changed: changed.slice(0, 10),
      });
    }
  }
  const now = host.now;
  const repairKind = hasPassed ? null : classifyFailure(failureSummary ?? "");
  // Repair replaces an immediate block. A failure that is already retryable
  // keeps the existing retry path, with its transient budget and session.
  if (!hasPassed && !isRetryable && repairKind && run && shouldRepair(repairKind, step.attempt_count)) {
    requestRepair(host.db, step, repairKind, now);
    host.logger.info("step repair requested", { stepId: step.id, kind: repairKind });
    return false;
  }
  const failureKind = hasPassed ? null : classifyFinalGateFailure(failureSummary, acceptance.outputTail);
  tx(host.db, () => {
    if (!hasPassed && run) {
      const failure = {
        summary: failureSummary,
        output: acceptance.outputTail,
        isRetryable,
      };
      host.db
        .query("UPDATE runs SET summary = ?, updated_at = ? WHERE id = ?")
        .run(`${acceptance.failureSummary}\n${acceptance.outputTail}`.slice(0, 4000), now, run.id);
      host.db
        .query("UPDATE attempts SET failure_json = ?, updated_at = ? WHERE run_id = ?")
        .run(toJson(failure), now, run.id);
    }
    if (!hasPassed && failureKind === "transient") {
      const startedAt = step.transient_started_at ?? now;
      const elapsedMs = now - startedAt;
      const budgetMs = host.config.acceptance.transientBudgetMs;
      if (elapsedMs < budgetMs) {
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
        return;
      }
      audit(host.db, now, "system", "step.verify_budget_exhausted", "step", step.id, undefined, {
        summary: failureSummary,
        elapsedMs,
        budgetMs,
      });
      completeVerification(host.db, {
        stepId: step.id,
        hasPassed: false,
        isRetryable: false,
        now,
        failure: `${failureSummary} (transient budget exhausted after ${elapsedMs}ms)`,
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
    if (!hasPassed && repairKind && step.attempt_count >= MAX_ATTEMPTS) {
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
  const steps = rowsOf<StepRow>(
    host.db
      .query(
        "SELECT * FROM steps WHERE status = 'verifying' AND (verify_next_at IS NULL OR verify_next_at <= ?) ORDER BY updated_at LIMIT ?",
      )
      .all(host.now, limit),
  );
  let verified = 0;
  for (const step of steps) {
    if (await verifyStep(host, step)) verified++;
  }
  return verified;
}

// --------------------------------------------------------------- dispatch
async function spawnVerifier(
  host: VerificationHost,
  step: StepRow,
  plan: PlanRow,
  session: SessionRow,
  workspace: { id: string; root_path: string },
  now: number,
): Promise<void> {
  const config = parseJson<{ rubric: string; maxAttempts?: number }>(step.verifier_json, { rubric: "" });
  const adapter = host.runtimes[session.runtime] ?? host.runtime;
  let verifierSession = session;
  if (adapter.createSession) {
    try {
      const created = await adapter.createSession(
        { id: workspace.id, rootPath: workspace.root_path },
        { title: `Verifier: ${step.title}`, message: "Reply with exactly: ready" },
      );
      verifierSession = upsertSession(host.db, {
        workspaceId: workspace.id,
        runtime: adapter.id,
        runtimeSessionId: created.id,
        now,
      });
      markSessionAttached(host.db, verifierSession.id, now);
    } catch (error) {
      host.logger.warn("could not create a verifier session; using the parent session", {
        error: String(error),
      });
    }
  }
  const verdictPath = `${VERDICT_DIR}/${step.id}.json`;
  const designSections = designReviewSections(
    config.rubric,
    host.config.policy.requireDesignReview &&
      touchesUiSurface({
        title: step.title,
        description: step.description,
        acceptance: [step.acceptance_json],
      }),
  );
  // A design review needs a finding for every section, enforced by the
  // verdict command itself, not by hoping the reviewer is thorough.
  const verdictCommand =
    designSections.length > 0
      ? `bun -e 'const v = require(process.cwd() + "/${verdictPath}"); const need = ${JSON.stringify(designSections)}; const miss = need.filter((k) => !v.findings || !v.findings[k]); process.exit(v.pass && miss.length === 0 ? 0 : 1)'`
      : `bun -e 'const v = require(process.cwd() + "/${verdictPath}"); process.exit(v.pass ? 0 : 1)'`;
  const child = createPlanRow(host.db, {
    sessionId: verifierSession.id,
    title: `Verify: ${step.title}`,
    goal: `Independent review of step ${step.key}: ${config.rubric}`,
    steps: [
      {
        key: "verdict",
        title: "Independent review",
        description: [
          `You are reviewing the work for step ${step.key} (${step.title}). You did not write it; judge it strictly.`,
          `Rubric: ${config.rubric}`,
          `Write ${verdictPath} as {"pass": boolean, "reasons": string[]${
            designSections.length > 0 ? ', "findings": { "<section>": string }' : ""
          }}.`,
          "Pass only if the rubric is genuinely met. Give concrete reasons for a rejection.",
          ...(designSections.length > 0
            ? [`Design review sections, one finding each: ${designSections.join(", ")}.`]
            : []),
        ].join("\n"),
        acceptance: [{ kind: "command", command: verdictCommand }],
        maxAttempts: config.maxAttempts ?? 1,
      },
    ],
    parentPlanId: plan.id,
    parentStepId: step.id,
    author: "verifier",
    now,
  });
  submitPlanRow(host.db, child.id, now);
  activatePlan(host.db, child.id, now);
  // The parent waits in `running` while the verifier owns the outcome;
  // leaving it in `verifying` would re-verify it and mark it done.
  host.db
    .query(
      "UPDATE steps SET status = 'running', verifier_plan_id = ?, updated_at = ? WHERE id = ? AND verifier_plan_id IS NULL",
    )
    .run(child.id, now, step.id);
  audit(host.db, now, "system", "step.verifier_spawned", "step", step.id, undefined, {
    verifierPlanId: child.id,
    sessionId: verifierSession.id,
  });
}

/**
 * A delegate step waits on its child plan without holding a runtime turn.
 * Child done promotes the parent to verifying, child failed repairs it.
 */
