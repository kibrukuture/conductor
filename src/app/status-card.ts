import { type StewardStatusRow, stewardStatus } from "#src/capabilities/steward/index.ts";
import { getWorkspaceByRoot } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import {
  type StatusDraft,
  type StatusPlan,
  statusDrafts,
  statusPlans,
  statusRecentPlans,
} from "#src/engine/status-model.ts";
import {
  type StatusBlocker,
  type StatusCounts,
  type StatusError,
  type StatusEvent,
  statusBlockedPlanCount,
  statusBlockers,
  statusCounts,
  statusErrors,
  statusLastEvent,
  statusMergedCount,
  statusOpenPlanCount,
} from "#src/engine/status-surface.ts";

/**
 * The compact live status surface. It is part of the daemon: the same process
 * that drives plans serves the page and its JSON, so the card cannot drift from
 * the engine and no second loop is needed. Read-only and localhost-only.
 */

type CardState = "killed" | "driving" | "blocked" | "waiting" | "idle";

interface CardSnapshot {
  readonly now: number;
  readonly daemon: { readonly pid: number; readonly isKilled: boolean; readonly state: CardState };
  readonly counts: StatusCounts;
  readonly mergedCount: number;
  readonly plans: readonly StatusPlan[];
  readonly drafts: readonly StatusDraft[];
  readonly recentPlans: readonly StatusPlan[];
  readonly revision: number;
  readonly workspaceId: string | null;
  readonly blockers: readonly StatusBlocker[];
  readonly errors: readonly StatusError[];
  readonly attention: readonly string[];
  readonly blockedCount: number;
  readonly isAllDone: boolean;
  readonly lastEvent: StatusEvent | null;
  readonly steward: StewardStatusRow | null;
}

export function statusSnapshot(conductor: Conductor): CardSnapshot {
  const db = conductor.db;
  const now = conductor.clock.now();
  const isKillSet = conductor.isKilled();
  const workspace = getWorkspaceByRoot(db, conductor.workspaceRoot);
  const stewardRow = workspace ? stewardStatus(db, workspace.id, now) : null;
  const counts = statusCounts(db);
  const plans = statusPlans(db, now);
  const drafts = workspace ? statusDrafts(db, workspace.id, 100) : [];
  const recentPlans = statusRecentPlans(db, now, 5);
  const revision = now;
  const attentionList = plans
    .filter((plan) => plan.status === "blocked" || (plan.status === "active" && plan.currentStatus === "blocked"))
    .map((plan) => `${plan.title}: ${plan.currentStep ?? "blocked"}`);
  const blockedPlanCount = plans.filter((plan) => plan.status === "blocked").length;
  const state: CardState = isKillSet
    ? "killed"
    : counts.activePlans > 0
      ? "driving"
      : blockedPlanCount > 0
        ? "blocked"
        : counts.pendingApprovals > 0
          ? "waiting"
          : "idle";
  const isAllDone = plans.length > 0 && plans.every((plan) => plan.status === "done") && statusOpenPlanCount(db) === 0;
  const isQuiet = state === "idle";
  return {
    now,
    daemon: { pid: process.pid, isKilled: isKillSet, state },
    counts,
    mergedCount: statusMergedCount(db),
    plans,
    drafts,
    recentPlans,
    revision,
    workspaceId: workspace?.id ?? null,
    blockers: statusBlockers(db),
    errors: isQuiet ? [] : statusErrors(db),
    attention: isQuiet ? [] : attentionList,
    blockedCount: statusBlockedPlanCount(db),
    isAllDone,
    lastEvent: statusLastEvent(db),
    steward: stewardRow,
  };
}
