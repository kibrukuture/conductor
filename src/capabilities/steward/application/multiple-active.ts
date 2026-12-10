import type { Database } from "bun:sqlite";
import type { StewardPlan } from "#src/capabilities/steward/application/view.ts";

/**
 * One active plan per workspace. Plans arrive oldest first, so the oldest is
 * kept and every later active plan is reported as a conflict.
 */
export function conflictingActivePlans(db: Database, activePlans: readonly StewardPlan[]): StewardPlan[] {
  void db;
  if (activePlans.length < 2) return [];
  return activePlans.slice(1);
}
