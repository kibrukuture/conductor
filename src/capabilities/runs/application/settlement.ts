import type { Database } from "bun:sqlite";
import { chargeBudget, recordBudgetLedger } from "../../../engine/domain";
import { getSession, getStep } from "../../../engine/store";
import type { ConductorConfig } from "../../../shared/config";
import { parseJson } from "../../../shared/core";
import { modelCost, readUsage } from "../../models";
import type { RunPort } from "./port";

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
