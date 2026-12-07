import type { Database } from "bun:sqlite";
import { ulid } from "../../shared/core";
import { tx } from "../../shared/db";
import type { BudgetRow } from "./types";

export function ensureBudget(
  db: Database,
  input: {
    scope: "workspace" | "plan" | "day";
    scopeId: string;
    period: string;
    limits?: { maxTokens?: number; maxMinutes?: number; maxAttempts?: number; maxConcurrent?: number };
    now: number;
  },
): BudgetRow {
  return tx(db, () => {
    const existing = db
      .query("SELECT * FROM budgets WHERE scope = ? AND scope_id = ? AND period = ?")
      .get(input.scope, input.scopeId, input.period) as BudgetRow | null;
    if (existing) return existing;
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
    return db.query("SELECT * FROM budgets WHERE id = ?").get(id) as BudgetRow;
  });
}

export function getBudget(db: Database, id: string): BudgetRow | null {
  return (db.query("SELECT * FROM budgets WHERE id = ?").get(id) as BudgetRow | null) ?? null;
}

export function getBudgetByScope(db: Database, scope: string, scopeId: string, period: string): BudgetRow | null {
  return (
    (db
      .query("SELECT * FROM budgets WHERE scope = ? AND scope_id = ? AND period = ?")
      .get(scope, scopeId, period) as BudgetRow | null) ?? null
  );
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
  return db.query("SELECT * FROM budgets ORDER BY created_at").all() as BudgetRow[];
}

// --------------------------------------------------------------------- outbox
