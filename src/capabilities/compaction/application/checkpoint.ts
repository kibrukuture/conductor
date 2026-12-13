import type { Database } from "bun:sqlite";
import { z } from "zod";
import { storedAcceptance } from "#src/agent/acceptance.ts";
import { estimateTokens } from "#src/agent/prompt.ts";
import { acceptanceToCommand } from "#src/agent/verify.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { getPlan, getPlanSteps } from "#src/engine/store.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const buildCheckpointRowSchema = z.object({ text: z.string() });

const checkpointSummaryRowSchema = z.object({ summary: z.string().nullable() });

const checkpointPathRowSchema = z.object({ path: z.string() });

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
    for (const criterion of storedAcceptance(step.acceptance_json)) {
      if (criterion.kind === "file") files.add(criterion.path);
    }
  }

  return {
    objective: plan.goal.trim() || "none",
    requirements:
      steps
        .map((step) => `${step.key}: ${acceptanceToCommand(storedAcceptance(step.acceptance_json)).command}`)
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
export function renderCheckpoint(checkpoint: Checkpoint, maxTokens: number): string {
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
