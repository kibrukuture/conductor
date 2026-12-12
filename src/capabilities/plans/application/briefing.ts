import type { Database } from "bun:sqlite";
import { z } from "zod";
import { CHECKER_VERSION } from "#src/capabilities/enforcement/index.ts";
import { getPlan, getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, row as rowOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const dayBudgetOfRowSchema = z.object({
  max_tokens: z.number().nullable(),
  max_minutes: z.number().nullable(),
  max_attempts: z.number().nullable(),
  max_concurrent: z.number().nullable(),
});

const briefingInputRowSchema = z.object({ root_path: z.string() });

export interface BriefingHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
}

export interface BriefingAcceptance {
  readonly steps: readonly { key: string; acceptance: readonly unknown[] }[];
  readonly finalCheck: readonly unknown[];
}

export interface BriefingBudget {
  readonly dayTokens: number | null;
  readonly dayMinutes: number | null;
  readonly dayAttempts: number | null;
  readonly dayConcurrent: number | null;
}

export interface BriefingRepo {
  readonly workspaceRoot: string;
  readonly branch: string | null;
  readonly baseCommit: string | null;
}

export interface BriefingVerification {
  /** The Conductor checker every plan must pass; not configurable. */
  readonly checker: string;
  readonly requireVisualEvidence: boolean;
  readonly requireResearchEvidence: boolean;
  readonly requireDogfood: boolean;
}

export interface BriefingInput {
  readonly planId: string;
  readonly title: string;
  readonly acceptance: BriefingAcceptance;
  readonly budget: BriefingBudget;
  readonly repo: BriefingRepo;
  readonly verification: BriefingVerification;
}

function dayBudgetOf(db: Database, workspaceId: string, now: number) {
  const period = new Date(now).toISOString().slice(0, 10);
  return checkedRow(
    dayBudgetOfRowSchema,
    db
      .query(
        `SELECT max_tokens, max_minutes, max_attempts, max_concurrent FROM budgets
         WHERE scope = 'day' AND scope_id = ? AND period = ?`,
      )
      .get(workspaceId, period),
  );
}

/** Everything one plan's first message needs, each field read from a durable row. */
export function briefingInput(host: BriefingHost, planId: string): BriefingInput | null {
  const plan = getPlan(host.db, planId);
  if (!plan) return null;
  const session = getSession(host.db, plan.session_id);
  if (!session) return null;
  const workspace = checkedRow(
    briefingInputRowSchema,
    host.db.query("SELECT root_path FROM workspaces WHERE id = ?").get(session.workspace_id),
  );
  const budget = dayBudgetOf(host.db, session.workspace_id, host.now);

  return {
    planId,
    title: plan.title,
    acceptance: {
      steps: getPlanSteps(host.db, planId).map((step) => ({
        key: step.key,
        acceptance: parseJson<unknown[]>(step.acceptance_json, []),
      })),
      finalCheck: parseJson<unknown[]>(plan.final_check_json, []),
    },
    budget: {
      dayTokens: budget?.max_tokens ?? null,
      dayMinutes: budget?.max_minutes ?? null,
      dayAttempts: budget?.max_attempts ?? null,
      dayConcurrent: budget?.max_concurrent ?? null,
    },
    repo: {
      workspaceRoot: workspace?.root_path ?? "",
      branch: plan.branch,
      baseCommit: plan.base_commit,
    },
    verification: {
      checker: CHECKER_VERSION,
      requireVisualEvidence: host.config.policy.requireVisualEvidence,
      requireResearchEvidence: host.config.policy.requireResearchEvidence,
      requireDogfood: host.config.policy.requireDogfood,
    },
  };
}
