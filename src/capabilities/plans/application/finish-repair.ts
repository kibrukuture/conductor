import { getPlan } from "#src/capabilities/plans/adapters/plan-repository.ts";
import {
  addRepairStep,
  type RepairHost,
  type RepairOccasion,
  unchangedRepairCount,
} from "#src/capabilities/plans/application/final-gates.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { setPlanFinishStatus } from "#src/engine/domain/plan-status.ts";
import { hashString } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { withoutSecrets } from "#src/shared/secret-shapes.ts";

/** The same failure this often, unchanged by any repair, is not in the code: a person has to look. */
const UNCHANGED_LIMIT = 4;

/** Text that differs in every run says nothing about whether a failure is a new one. */
function withoutTimes(text: string): string {
  return text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "").replace(/\b\d+(?:\.\d+)?m?s\b/g, "");
}

export interface FinishProblem extends RepairOccasion {
  readonly planId: string;
  readonly head: string | null;
  readonly summary: string;
  readonly output: string;
}

/**
 * What went wrong while merging goes back to the agent like any other failure,
 * instead of stopping the plan. False when repairs no longer change anything.
 */
export function sendBackFinish(host: RepairHost, problem: FinishProblem): boolean {
  const { db } = host;
  const now = host.now();
  const output = withoutTimes(withoutSecrets(problem.output));
  if (unchangedRepairCount(db, problem.planId, hashString(output)) >= UNCHANGED_LIMIT) return false;
  const plan = getPlan(db, problem.planId);
  if (plan?.status !== "active" && plan?.status !== "blocked") return false;
  tx(db, () => {
    if (plan.status === "blocked") transition(db, "plans", plan.id, ["blocked"], "active", {}, now);
    setPlanFinishStatus(db, plan.id, "pending", now);
    addRepairStep(
      host,
      { token: 0, isCurrent: () => true },
      {
        planId: plan.id,
        kind: "deterministic",
        attempts: 0,
        head: problem.head,
        summary: problem.summary,
        output,
        check: {},
      },
      problem,
    );
    audit(db, now, "system", "plan.finish_sent_back", "plan", plan.id, undefined, { summary: problem.summary });
  });
  return true;
}
