import type { Database } from "bun:sqlite";
import type { StewardAction } from "#src/capabilities/steward/domain/decision.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";

export interface StewardEventDecision {
  readonly action: StewardAction;
  readonly workspaceId: string;
  readonly planId: string | null;
  readonly chosenPlanId: string | null;
  readonly mergeCommit: string | null;
  readonly token: number;
  readonly key: string;
  readonly reason: string | null;
  readonly missing: string | null;
  readonly now: number;
}

/**
 * One truth event per inserted decision. The payload carries the observed plan,
 * the chosen plan, the merge commit, the fence token and the idempotency key, so
 * a reader can answer why a handoff happened without replaying the ledger.
 */
export function emitStewardEvent(db: Database, decision: StewardEventDecision): void {
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: `steward.${decision.action}`,
    commitSha: decision.mergeCommit,
    payload: {
      workspaceId: decision.workspaceId,
      planId: decision.planId,
      chosenPlanId: decision.chosenPlanId,
      mergeCommit: decision.mergeCommit,
      token: decision.token,
      key: decision.key,
      reason: decision.reason,
      missing: decision.missing,
    },
    now: decision.now,
  });
}
