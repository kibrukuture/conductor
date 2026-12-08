import type { Database } from "bun:sqlite";
import { audit } from "#src/engine/domain/audit.ts";
import type { BudgetRow } from "#src/engine/domain/types.ts";
import { decodeBudgetRow, decodeBudgetRows } from "#src/engine/row-decoders.ts";
import { ConductorError, mustExist, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export function ensureBudget(
  db: Database,
  input: {
    scope: "workspace" | "plan" | "day";
    scopeId: string;
    period: string;
    limits?:
      | {
          maxTokens?: number | undefined;
          maxMinutes?: number | undefined;
          maxAttempts?: number | undefined;
          maxConcurrent?: number | undefined;
        }
      | undefined;
    now: number;
  },
): BudgetRow {
  return tx(db, () => {
    const existingRaw = db
      .query("SELECT * FROM budgets WHERE scope = ? AND scope_id = ? AND period = ?")
      .get(input.scope, input.scopeId, input.period);
    if (existingRaw !== null) return decodeBudgetRow(existingRaw);
    const id = ulid();
    db.query(
      `INSERT INTO budgets (id, scope, scope_id, period, max_tokens, max_minutes, max_attempts, max_concurrent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.scope,
      input.scopeId,
      input.period,
      input.limits?.maxTokens ?? null,
      input.limits?.maxMinutes ?? null,
      input.limits?.maxAttempts ?? null,
      input.limits?.maxConcurrent ?? null,
      input.now,
      input.now,
    );
    return decodeBudgetRow(db.query("SELECT * FROM budgets WHERE id = ?").get(id));
  });
}

/** Config is authoritative for caps; usage stays untouched. */
export function alignBudgetLimits(
  db: Database,
  budgetId: string,
  limits: {
    maxTokens?: number | undefined;
    maxMinutes?: number | undefined;
    maxAttempts?: number | undefined;
    maxConcurrent?: number | undefined;
  },
  now: number,
): BudgetRow {
  db.query(
    `UPDATE budgets SET max_tokens = COALESCE(?, max_tokens), max_minutes = COALESCE(?, max_minutes),
       max_attempts = COALESCE(?, max_attempts), max_concurrent = COALESCE(?, max_concurrent), updated_at = ?
     WHERE id = ?`,
  ).run(
    limits.maxTokens ?? null,
    limits.maxMinutes ?? null,
    limits.maxAttempts ?? null,
    limits.maxConcurrent ?? null,
    now,
    budgetId,
  );
  return mustExist(getBudget(db, budgetId), "row");
}

export function getBudget(db: Database, id: string): BudgetRow | null {
  const raw = db.query("SELECT * FROM budgets WHERE id = ?").get(id);
  return raw === null ? null : decodeBudgetRow(raw);
}

export function getBudgetByScope(db: Database, scope: string, scopeId: string, period: string): BudgetRow | null {
  const raw = db
    .query("SELECT * FROM budgets WHERE scope = ? AND scope_id = ? AND period = ?")
    .get(scope, scopeId, period);
  return raw === null ? null : decodeBudgetRow(raw);
}

export function checkBudget(
  db: Database,
  budgetId: string,
  need: { tokens?: number; minutes?: number; attempts?: number; concurrent?: number },
): { ok: boolean; reason?: string } {
  const budget = getBudget(db, budgetId);
  if (!budget) return { ok: false, reason: "budget not found" };
  if (budget.max_tokens !== null && budget.used_tokens + (need.tokens ?? 0) > budget.max_tokens) {
    return { ok: false, reason: "token budget exhausted" };
  }
  if (budget.max_minutes !== null && budget.used_minutes + (need.minutes ?? 0) > budget.max_minutes) {
    return { ok: false, reason: "time budget exhausted" };
  }
  if (budget.max_attempts !== null && budget.used_attempts + (need.attempts ?? 1) > budget.max_attempts) {
    return { ok: false, reason: "attempt budget exhausted" };
  }
  if (budget.max_concurrent !== null && (need.concurrent ?? 0) >= budget.max_concurrent) {
    return { ok: false, reason: "concurrency limit reached" };
  }
  return { ok: true };
}

export function chargeBudget(
  db: Database,
  budgetId: string,
  usage: { tokens?: number; minutes?: number; attempts?: number },
  now: number,
): void {
  db.query(
    `UPDATE budgets SET used_tokens = used_tokens + ?, used_minutes = used_minutes + ?, used_attempts = used_attempts + ?, updated_at = ?
     WHERE id = ?`,
  ).run(usage.tokens ?? 0, usage.minutes ?? 0, usage.attempts ?? 0, now, budgetId);
}

export function recordBudgetLedger(
  db: Database,
  input: { budgetId: string; runId?: string | null; tokens: number; minutes: number; cost: number; now: number },
): void {
  db.query(
    `INSERT INTO budget_ledger (id, budget_id, run_id, tokens, minutes, cost, recorded_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ulid(),
    input.budgetId,
    input.runId ?? null,
    input.tokens,
    input.minutes,
    input.cost,
    input.now,
    input.now,
    input.now,
  );
}

export function listBudgets(db: Database): BudgetRow[] {
  return decodeBudgetRows(db.query("SELECT * FROM budgets ORDER BY created_at").all());
}

// --------------------------------------------------------------------- outbox

export interface BudgetSettings {
  readonly scope: "workspace" | "plan" | "day";
  readonly scopeId: string;
  readonly period: string;
  readonly maxAttempts?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly maxMinutes?: number | undefined;
  readonly maxConcurrent?: number | undefined;
  readonly reason: string;
  readonly actor?: string | undefined;
  readonly now: number;
}

/**
 * Changes an existing budget's caps and records the before/after. A budget is
 * never created here: raising a cap on a row that does not exist hides a
 * missing allowance behind a new one.
 */
export function setBudgetLimits(db: Database, settings: BudgetSettings): BudgetRow {
  return tx(db, () => {
    const before = getBudgetByScope(db, settings.scope, settings.scopeId, settings.period);
    if (!before) {
      throw new ConductorError("not_found", `no ${settings.scope} budget for ${settings.scopeId} ${settings.period}`);
    }
    db.query(
      `UPDATE budgets SET max_attempts = COALESCE(?, max_attempts), max_tokens = COALESCE(?, max_tokens),
         max_minutes = COALESCE(?, max_minutes), max_concurrent = COALESCE(?, max_concurrent), updated_at = ?
       WHERE id = ?`,
    ).run(
      settings.maxAttempts ?? null,
      settings.maxTokens ?? null,
      settings.maxMinutes ?? null,
      settings.maxConcurrent ?? null,
      settings.now,
      before.id,
    );
    const after = mustExist(getBudget(db, before.id), "row");
    audit(db, settings.now, settings.actor ?? "cli", "budget.changed", "budget", before.id, before, {
      ...after,
      reason: settings.reason,
    });
    return after;
  });
}
