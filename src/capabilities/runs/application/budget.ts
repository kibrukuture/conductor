import type { Database } from "bun:sqlite";
import { alignBudgetLimits, ensureBudget } from "#src/engine/domain.ts";
import type { ConductorConfig } from "#src/shared/config.ts";

/** The per-day workspace budget, created on first use. */
export function ensureDayBudget(
  db: Database,
  config: ConductorConfig,
  now: number,
  workspaceId: string,
): ReturnType<typeof ensureBudget> {
  const period = new Date(now).toISOString().slice(0, 10);
  const limits = config.budgets.day ?? config.budgets.workspace;
  const row = ensureBudget(db, {
    scope: "day",
    scopeId: workspaceId,
    period,
    limits: limits
      ? {
          maxTokens: limits.maxTokens,
          maxMinutes: limits.maxMinutes,
          maxAttempts: limits.maxAttempts,
          maxConcurrent: limits.maxConcurrent,
        }
      : undefined,
    now,
  });
  return alignBudgetLimits(
    db,
    row.id,
    {
      maxTokens: limits?.maxTokens,
      maxMinutes: limits?.maxMinutes,
      maxAttempts: limits?.maxAttempts,
      maxConcurrent: limits?.maxConcurrent,
    },
    now,
  );
}
