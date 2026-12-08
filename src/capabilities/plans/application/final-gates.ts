import type { Database } from "bun:sqlite";
import { type AcceptanceCriterion, runAcceptance } from "#src/agent/verify.ts";
import type { PlanRow } from "#src/capabilities/plans/domain/plan.ts";
import { audit, evaluatePlan, getWorkspace, setFinalCheckStatus } from "#src/engine/domain.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import type { Logger } from "#src/shared/logging.ts";

/** The state a plan-level final check reads. */
export interface FinalGateHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly logger: Logger;
}

export async function runFinalGates(host: FinalGateHost): Promise<number> {
  const now = host.now;
  const plans = rowsOf<PlanRow>(
    host.db.query("SELECT * FROM plans WHERE status = 'active' AND final_check_status = 'pending'").all(),
  );
  let ran = 0;
  for (const plan of plans) {
    const steps = getPlanSteps(host.db, plan.id);
    const settled = steps.every((s) => s.status === "done" || s.status === "cancelled");
    if (!settled) continue;
    const session = getSession(host.db, plan.session_id);
    const workspace = session ? getWorkspace(host.db, session.workspace_id) : null;
    if (!workspace) continue;
    const criteria = parseJson<AcceptanceCriterion[]>(plan.final_check_json, []);
    const acceptance = await runAcceptance(criteria, {
      workspaceRoot: workspace.root_path,
      maxOutputBytes: host.config.tuning.verifyOutputBytes,
    });
    ran++;
    tx(host.db, () => {
      if (acceptance.passed) {
        setFinalCheckStatus(host.db, plan.id, "passed", now);
        evaluatePlan(host.db, plan.id, now);
        audit(host.db, now, "system", "plan.final_check_passed", "plan", plan.id);
      } else {
        setFinalCheckStatus(host.db, plan.id, "failed", now);
        host.db
          .query("UPDATE plans SET status = 'blocked', updated_at = ? WHERE id = ? AND status = 'active'")
          .run(now, plan.id);
        audit(host.db, now, "system", "plan.final_check_failed", "plan", plan.id, undefined, {
          summary: acceptance.failureSummary,
          output: acceptance.outputTail,
        });
      }
    });
    host.logger.info("final gate ran", { planId: plan.id, passed: acceptance.passed });
  }
  return ran;
}
