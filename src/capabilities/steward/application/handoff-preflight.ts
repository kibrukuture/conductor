import type { Database } from "bun:sqlite";
import type { StewardDecisionInput } from "#src/capabilities/steward/application/state.ts";
import {
  findStewardDecisionByKey,
  readStewardState,
  stewardIdempotencyKey,
} from "#src/capabilities/steward/application/state.ts";
import type { StewardDecision } from "#src/capabilities/steward/application/view.ts";

export type StewardHandoffPreflight =
  | { readonly kind: "stale" }
  | { readonly kind: "already_done"; readonly decision: StewardDecision }
  | { readonly kind: "proceed" };

/** The handoff decision the Steward writes when it activates a draft. */
export function handoffDecisionInput(chosenPlanId: string): StewardDecisionInput {
  return {
    campaignId: null,
    observedPlanId: null,
    observedStatus: null,
    observedFinish: null,
    chosenPlanId,
    action: "handoff",
    reason: "plan activated by the Steward",
    mergeCommit: null,
  };
}

/**
 * Guards the side effect before submitPlan. A stale fence stops without writing,
 * and an existing decision key means the handoff already happened, so the draft
 * is not submitted twice. Only a new key may activate a plan.
 */
export function preflightHandoff(
  db: Database,
  workspaceId: string,
  token: number,
  input: StewardDecisionInput,
  now: number,
): StewardHandoffPreflight {
  const state = readStewardState(db, workspaceId);
  if (!state || state.fencingToken !== token) return { kind: "stale" };
  const decision = findStewardDecisionByKey(db, workspaceId, stewardIdempotencyKey(workspaceId, input, now));
  if (decision) return { kind: "already_done", decision };
  return { kind: "proceed" };
}
