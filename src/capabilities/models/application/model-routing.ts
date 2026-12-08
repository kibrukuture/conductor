import type { Database } from "bun:sqlite";
import { estimatedCost, inferRole, resolveModel, SqliteModelHealth } from "#src/capabilities/models/routing.ts";
import { audit } from "#src/engine/domain.ts";
import type { SessionRow, StepRow } from "#src/engine/rows.ts";
import { getSession } from "#src/engine/store.ts";
import type { ModelTarget, RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError } from "#src/shared/core.ts";

/** The engine state model selection reads and the runtime it switches. */
export interface ModelRoutingHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly runtime: RuntimeAdapter;
  readonly now: number;
}

export async function switchSessionModel(host: ModelRoutingHost, sessionId: string, spec: ModelTarget): Promise<void> {
  const session = getSession(host.db, sessionId);
  if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
  if (!host.runtime.switchModel) {
    throw new ConductorError("policy_denied", "this runtime cannot switch models");
  }
  await host.runtime.switchModel(session.runtime_session_id, spec);
  recordModelSuccess(host, spec.model, host.now);
  audit(host.db, host.now, "system", "session.model_switched", "session", session.id, undefined, spec);
}

export function recordModelFailure(host: ModelRoutingHost, model: string, now: number): void {
  const cooldown = now + host.config.models.cooldownMs;
  host.db
    .query(
      `INSERT INTO model_health (model, failures, cooldown_until, updated_at) VALUES (?, 1, ?, ?)
       ON CONFLICT(model) DO UPDATE SET failures = failures + 1, cooldown_until = ?, updated_at = ?`,
    )
    .run(model, cooldown, now, cooldown, now);
}

export function recordModelSuccess(host: ModelRoutingHost, model: string, now: number): void {
  host.db
    .query(
      `INSERT INTO model_health (model, failures, cooldown_until, updated_at) VALUES (?, 0, NULL, ?)
       ON CONFLICT(model) DO UPDATE SET failures = 0, cooldown_until = NULL, updated_at = ?`,
    )
    .run(model, now, now);
}

/**
 * Picks the model for a step: an explicit step model first, then the healthy
 * candidates for the step's role. A candidate that refuses to switch is
 * cooled down and the next one is tried, so one dead model never blocks work.
 */
export async function applyModelRouting(
  host: ModelRoutingHost,
  step: StepRow,
  session: SessionRow,
  now: number,
): Promise<string | null> {
  const catalog = host.config.models.roles;
  const hasCatalog = catalog.plan.length + catalog.execute.length + catalog.review.length > 0;
  if (!hasCatalog) {
    if (!step.model) return null;
    if (host.runtime.switchModel) {
      await host.runtime.switchModel(session.runtime_session_id, { model: step.model });
      audit(host.db, now, "system", "session.model_switched", "session", session.id, undefined, {
        model: step.model,
      });
    } else {
      audit(host.db, now, "system", "session.model_unsupported", "session", session.id, undefined, {
        model: step.model,
      });
    }
    return step.model;
  }

  const role = inferRole(step);
  const health = new SqliteModelHealth(host.db);
  let requested = step.model ?? undefined;
  for (;;) {
    const prices = host.config.models.prices;
    const rank =
      role === "execute" && host.config.policy.preferCheapExecution && Object.keys(prices).length > 0
        ? (a: { model: string }, b: { model: string }) =>
            estimatedCost(a.model, prices) - estimatedCost(b.model, prices)
        : undefined;
    const resolved = resolveModel({ roles: catalog }, role, health, now, requested, { rank });
    if (!resolved.model) {
      audit(host.db, now, "system", "session.model_exhausted", "session", session.id, undefined, {
        role,
        skippedModels: resolved.skippedModels,
      });
      return null;
    }
    if (!host.runtime.switchModel) {
      audit(host.db, now, "system", "session.model_unsupported", "session", session.id, undefined, {
        model: resolved.model,
      });
      return resolved.model;
    }
    try {
      await host.runtime.switchModel(session.runtime_session_id, resolved.spec ?? { model: resolved.model });
      recordModelSuccess(host, resolved.model, now);
      // The step now runs on this model, so cost accounting can price it.
      host.db
        .query("UPDATE steps SET model = ?, model_variant = ?, updated_at = ? WHERE id = ?")
        .run(resolved.model, resolved.spec?.variant ?? null, now, step.id);
      audit(host.db, now, "system", "session.model_selected", "session", session.id, undefined, {
        model: resolved.model,
        role,
        skippedModels: resolved.skippedModels,
      });
      return resolved.model;
    } catch (error) {
      recordModelFailure(host, resolved.model, now);
      audit(host.db, now, "system", "session.model_failed", "session", session.id, undefined, {
        model: resolved.model,
        role,
        error: String(error),
      });
      requested = undefined;
    }
  }
}
