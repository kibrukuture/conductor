import type { Database } from "bun:sqlite";
import { z } from "zod";
import { selectNext } from "#src/capabilities/steward/application/policy.ts";
import { competingStewardPlans } from "#src/capabilities/steward/application/slot.ts";
import type { StewardDecision } from "#src/capabilities/steward/application/view.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const handoffTimeRowSchema = z.object({ at: z.number() });

export type StewardStatusState = "driving" | "waiting" | "blocked" | "paused" | "idle";

export interface StewardStatusRow {
  readonly workspaceId: string;
  readonly state: StewardStatusState;
  readonly activePlanId: string | null;
  readonly activeTitle: string | null;
  readonly nextPlanId: string | null;
  readonly draftCount: number;
  readonly lastHandoffAt: number | null;
  readonly lastDecision: StewardDecision | null;
  readonly consecutiveFailures: number;
  readonly paused: boolean;
  readonly lastMissing: string | null;
}

function handoffTime(db: Database, workspaceId: string): number | null {
  const handoffRow = checkedRow(
    handoffTimeRowSchema,
    db
      .query(
        `SELECT created_at AS at FROM steward_decisions
         WHERE workspace_id = ? AND action IN ('handoff','awaiting_approval')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(workspaceId),
  );
  return handoffRow?.at ?? null;
}

/**
 * The one Steward row every surface reads. The state answers three questions
 * without a click: what the Steward is doing, what it waits on, and whether a
 * human must act.
 */
export function stewardStatus(db: Database, workspaceId: string, now: number): StewardStatusRow | null {
  const stewardSnapshot = stewardView(db, workspaceId, now);
  if (!stewardSnapshot) return null;

  const activePlan = stewardSnapshot.plans.find((plan) => plan.status === "active") ?? null;
  const draftCount = stewardSnapshot.plans.filter((plan) => plan.status === "draft").length;
  const selectionDecision = selectNext(db, stewardSnapshot);
  // "Next" names the successor, so it is only meaningful when nothing is active.
  const nextPlanId = activePlan === null && "planId" in selectionDecision ? selectionDecision.planId : null;
  const lastDecision = stewardSnapshot.lastDecision;
  const lastAction = lastDecision?.action ?? null;
  const hasMultipleActive = competingStewardPlans(stewardSnapshot).length > 1;
  const lastMissing = lastAction === "finish_gap" ? (lastDecision?.reason ?? null) : null;
  const failureCount = stewardSnapshot.stewardState?.consecutiveFailures ?? 0;
  const isCircuitOpen = lastAction === "circuit_open" && failureCount >= 3;
  const paused = stewardSnapshot.stewardState?.paused ?? false;
  const hasBlockedStep = activePlan?.steps.some((step) => step.status === "blocked") ?? false;
  const isFinishPending = activePlan?.finish?.finishStatus === "waiting";

  const state: StewardStatusState = paused
    ? "paused"
    : isCircuitOpen ||
        lastAction === "finish_gap" ||
        (lastAction === "multiple_active" && hasMultipleActive) ||
        hasBlockedStep
      ? "blocked"
      : lastAction === "awaiting_approval" ||
          lastAction === "waiting_for_capacity" ||
          lastAction === "waiting" ||
          isFinishPending
        ? "waiting"
        : activePlan
          ? "driving"
          : lastAction === "pool_empty" || draftCount === 0
            ? "idle"
            : "waiting";

  return {
    workspaceId,
    state,
    activePlanId: activePlan?.id ?? null,
    activeTitle: activePlan?.title ?? null,
    nextPlanId,
    draftCount,
    lastHandoffAt: handoffTime(db, workspaceId),
    lastDecision,
    consecutiveFailures: failureCount,
    paused,
    lastMissing,
  };
}
