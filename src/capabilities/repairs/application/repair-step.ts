import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readStepFacts, recordRepair } from "#src/capabilities/repairs/application/repair-record.ts";
import type { RepairHost, RepairOutcome, RepairRequest, RepairRule } from "#src/capabilities/repairs/domain/repair.ts";
import { rebindStepFromTrailer } from "#src/capabilities/truth/index.ts";
import { transition } from "#src/engine/domain/audit.ts";
import { advancePlanReadiness } from "#src/engine/domain/plan-readiness.ts";
import { evaluatePlan } from "#src/engine/domain/plan-status.ts";
import { ConductorError, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";

const completeStepRowSchema = z.object({ plan_id: z.string() });

/** A manual completion: a reason, a commit or no_commit, and any live run cancelled. */
export function completeStep(
  host: RepairHost,
  request: RepairRequest,
  rule: RepairRule,
  fromStatus: string,
  now: number,
): RepairOutcome {
  return tx(host.db, () => {
    const facts = readStepFacts(host.db, request.entityId);
    if (!facts) throw new ConductorError("not_found", `step ${request.entityId}`);
    const isRepo = existsSync(join(facts.rootPath, ".git"));
    const commit = typeof request.evidence?.["commit"] === "string" ? request.evidence["commit"].trim() : "";
    const hasNoCommit = request.evidence?.["no_commit"] === true;
    if (isRepo && commit.length === 0 && !hasNoCommit) {
      throw new ConductorError(
        "invalid_input",
        "a manual completion in a repository needs evidence.commit or evidence.no_commit",
      );
    }
    const liveRuns = checkedRows(
      idRowSchema,
      host.db
        .query("SELECT id FROM runs WHERE step_id = ? AND status IN ('queued','running','uncertain')")
        .all(request.entityId),
    );
    for (const liveRun of liveRuns) {
      host.db
        .query(
          "UPDATE runs SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued','running','uncertain')",
        )
        .run(now, now, liveRun.id);
    }
    const hasChanged = transition(host.db, "steps", request.entityId, [...rule.from], "done", {}, now);
    if (!hasChanged) {
      throw new ConductorError("conflict", `step ${request.entityId} changed while repairing`);
    }
    const stepPlan = checkedRow(
      completeStepRowSchema,
      host.db.query("SELECT plan_id FROM steps WHERE id = ?").get(request.entityId),
    );
    if (stepPlan) {
      advancePlanReadiness(host.db, stepPlan.plan_id, now);
      evaluatePlan(host.db, stepPlan.plan_id, now);
    }
    return {
      status: "repaired",
      repair: recordRepair(
        host.db,
        request,
        fromStatus,
        "done",
        {
          ...request.evidence,
          commit: commit.length > 0 ? commit : null,
          no_commit: hasNoCommit,
          cancelledRuns: liveRuns.map((liveRun) => liveRun.id),
        },
        now,
      ),
    };
  });
}

/** A rebind: the one truth rebind path, which proves the trailer commit. */
export function rebindStep(
  host: RepairHost,
  request: RepairRequest,
  rule: RepairRule,
  fromStatus: string,
  now: number,
): RepairOutcome {
  return tx(host.db, () => {
    const facts = readStepFacts(host.db, request.entityId);
    if (!facts) throw new ConductorError("not_found", `step ${request.entityId}`);
    const commit = rebindStepFromTrailer(host.db, facts, now);
    if (!commit) {
      throw new ConductorError(
        "conflict",
        `step ${request.entityId} has no reachable Conductor-Step commit; commit the work with the trailer first`,
      );
    }
    return {
      status: "repaired",
      repair: recordRepair(host.db, request, fromStatus, rule.to, { ...request.evidence, commit }, now),
    };
  });
}
