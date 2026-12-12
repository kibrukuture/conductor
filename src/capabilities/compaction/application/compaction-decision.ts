import type { Database } from "bun:sqlite";
import { z } from "zod";
import { estimateTokens } from "#src/agent/prompt.ts";
import { type AcceptanceCriterion, acceptanceToCommand } from "#src/agent/verify.ts";
import type { CompactionPolicy } from "#src/capabilities/compaction/application/compaction.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { getPlan, getPlanSteps } from "#src/engine/store.ts";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const buildCheckpointRowSchema = z.object({ text: z.string() });

const checkpointSummaryRowSchema = z.object({ summary: z.string().nullable() });

const checkpointPathRowSchema = z.object({ path: z.string() });

export interface PressureSignals {
  fillRatio: number;
  projectedRatio: number;
  latencyFactor: number;
  failuresLastHour: number;
  resets: number;
  repairs: number;
  canaryFailed: boolean;
  minutesSinceLastCompaction: number | null;
  /** True when the runtime reports no usage at all: fill is unknown, not zero. */
  fillUnknown?: boolean;
}

export interface CompactionDecision {
  compact: boolean;
  score: number;
  reasons: string[];
}

export interface CompactionPolicyFull extends CompactionPolicy {
  pressureRatio: number;
  minFillRatio: number;
  cooldownMs: number;
  scoreThreshold: number;
  weights: {
    fill: number;
    projected: number;
    latency: number;
    failures: number;
    resets: number;
    repairs: number;
    canary: number;
  };
}

/**
 * Compaction is a decision, not a threshold: fill is the leading indicator,
 * degradation is the evidence, hysteresis keeps it from thrashing, and a
 * failed canary overrides everything because the context is provably bad.
 */
export function decideCompaction(signals: PressureSignals, policy: CompactionPolicyFull): CompactionDecision {
  const reasons: string[] = [];
  let score = 0;
  const add = (isTriggered: boolean, weight: number, reason: string) => {
    if (!isTriggered) return;
    score += weight;
    reasons.push(reason);
  };

  if (signals.fillRatio >= policy.pressureRatio)
    add(true, policy.weights.fill, `context ${(signals.fillRatio * 100).toFixed(0)}% full`);
  if (signals.projectedRatio >= policy.pressureRatio)
    add(true, policy.weights.projected, `next turn would reach ${(signals.projectedRatio * 100).toFixed(0)}%`);
  if (signals.latencyFactor >= 1.5)
    add(true, policy.weights.latency, `turns ${signals.latencyFactor.toFixed(1)}x slower than baseline`);
  if (signals.failuresLastHour >= 2)
    add(true, policy.weights.failures, `${signals.failuresLastHour} failures in the last hour`);
  if (signals.resets >= 2) add(true, policy.weights.resets, `${signals.resets} provider resets`);
  if (signals.repairs >= 2) add(true, policy.weights.repairs, `${signals.repairs} repairs on the open step`);
  if (signals.canaryFailed)
    add(true, policy.weights.canary, "the canary failed: the context no longer carries the task");

  // An unknown fill is not a small fill: a runtime with no usage source must be
  // able to compact on degradation. A known small context stays alone unless
  // its canary proved the context is already bad.
  const tooSmall =
    signals.fillUnknown === true ? false : signals.fillRatio < policy.minFillRatio && !signals.canaryFailed;
  if (tooSmall) reasons.push(`below the minimum fill ${(policy.minFillRatio * 100).toFixed(0)}%`);
  const cooling =
    signals.minutesSinceLastCompaction !== null && signals.minutesSinceLastCompaction * 60_000 < policy.cooldownMs;
  const minutesSince = signals.minutesSinceLastCompaction;
  if (cooling && minutesSince !== null) reasons.push(`compacted ${minutesSince.toFixed(0)} minutes ago`);

  const compact = !tooSmall && !cooling && score >= policy.scoreThreshold;
  return { compact, score, reasons };
}

// -------------------------------------------------------------- checkpoint

export interface Checkpoint {
  objective: string;
  requirements: string;
  decisions: string;
  workState: string;
  nextMove: string;
  relevantFiles: string;
  importantContext: string;
}

const CHECKPOINT_SECTIONS: [keyof Checkpoint, string][] = [
  ["objective", "Objective"],
  ["requirements", "Requirements"],
  ["decisions", "Decisions"],
  ["workState", "Work state"],
  ["nextMove", "Next move"],
  ["relevantFiles", "Relevant files"],
  ["importantContext", "Important context"],
];

/** The seven-section handoff, every value taken from the database. */
export function buildCheckpoint(db: Database, planId: string): Checkpoint {
  const plan = getPlan(db, planId);
  if (!plan) throw new Error(`unknown plan: ${planId}`);
  const steps = getPlanSteps(db, planId);
  const session = getSession(db, plan.session_id);
  const decisions = session
    ? checkedRows(
        buildCheckpointRowSchema,
        db
          .query(
            "SELECT text FROM memories WHERE workspace_id = ? AND kind = 'decision' ORDER BY created_at DESC LIMIT 5",
          )
          .all(session.workspace_id),
      )
    : [];
  const open = steps.find((step) => ["ready", "running", "verifying", "repairing", "blocked"].includes(step.status));
  const lastFailure = checkedRow(
    checkpointSummaryRowSchema,
    db
      .query(
        `SELECT r.summary FROM runs r JOIN steps s ON s.id = r.step_id
       WHERE s.plan_id = ? AND r.status = 'failed' ORDER BY r.created_at DESC LIMIT 1`,
      )
      .get(planId),
  );
  const artifacts = checkedRows(
    checkpointPathRowSchema,
    db
      .query(
        `SELECT a.path FROM artifacts a JOIN runs r ON r.id = a.run_id JOIN steps s ON s.id = r.step_id
       WHERE s.plan_id = ? ORDER BY a.created_at DESC LIMIT 5`,
      )
      .all(planId),
  );
  const files = new Set(artifacts.map((artifact) => artifact.path));
  for (const step of steps) {
    for (const criterion of parseJson<AcceptanceCriterion[]>(step.acceptance_json, [])) {
      if (criterion.kind === "file") files.add(criterion.path);
    }
  }

  return {
    objective: plan.goal.trim() || "none",
    requirements:
      steps
        .map(
          (step) =>
            `${step.key}: ${acceptanceToCommand(parseJson<AcceptanceCriterion[]>(step.acceptance_json, [])).command}`,
        )
        .join("; ") || "none",
    decisions: decisions.map((decision) => `- ${decision.text}`).join("\n") || "none",
    workState:
      steps
        .map((step) => `${step.key}: ${step.status} (attempt ${step.attempt_count}/${step.max_attempts})`)
        .join("; ") || "none",
    nextMove: open
      ? `${open.status === "blocked" ? "unblock" : "continue"} ${open.key}: ${open.title}`
      : plan.status === "done"
        ? "none"
        : "plan the next step",
    relevantFiles: [...files].join(", ") || "none",
    importantContext: [plan.status, lastFailure?.summary ?? null].filter(Boolean).join(": ") || "none",
  };
}

/** Renders the checkpoint under a token cap, truncating whole sections first. */
export function renderCheckpoint(checkpoint: Checkpoint, maxTokens = 500): string {
  const lines: string[] = [];
  for (const [key, label] of CHECKPOINT_SECTIONS) {
    const candidate = [...lines, `### ${label}`, checkpoint[key]].join("\n");
    if (estimateTokens(candidate) > maxTokens) {
      lines.push(`### ${label}`, "[...truncated]");
      break;
    }
    lines.push(`### ${label}`, checkpoint[key]);
  }
  return lines.join("\n");
}
