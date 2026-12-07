import type { Database } from "bun:sqlite";
import { modelCost, readUsage } from "#src/capabilities/models/index.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import { chargeBudget, recordBudgetLedger } from "#src/engine/domain.ts";
import { getSession, getStep } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson } from "#src/shared/core.ts";

export interface RunSettlementHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly runs: RunPort;
  ensureDayBudget(workspaceId: string, now: number): { id: string };
}

/**
 * Prices a finished run's token usage: the ledger gets the dollars, the day
 * budget gets the tokens. Unknown models and missing usage are no-ops.
 */
export function settleRunUsage(host: RunSettlementHost, runId: string, now: number): void {
  const run = host.runs.selectRun(runId);
  if (!run?.token_usage_json) return;
  const step = getStep(host.db, run.step_id);
  const session = getSession(host.db, run.session_id);
  if (!step || !session) return;
  const usage = parseJson<Record<string, unknown>>(run.token_usage_json, {});
  const tokens = readUsage(usage);
  const total = tokens.input + tokens.output;
  if (total === 0) return;
  const cost = modelCost(step.model ?? "", usage, host.config.models.prices);
  const minutes = run.started_at && run.ended_at ? Math.ceil((run.ended_at - run.started_at) / 60_000) : 0;
  const budget = host.ensureDayBudget(session.workspace_id, now);
  chargeBudget(host.db, budget.id, { tokens: total, minutes }, now);
  recordBudgetLedger(host.db, { budgetId: budget.id, runId, tokens: total, minutes, cost, now });
}
