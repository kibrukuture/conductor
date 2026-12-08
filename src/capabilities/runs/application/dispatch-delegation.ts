import type { Database } from "bun:sqlite";
import { kindRole, parseModelSpec, resolveModel, SqliteModelHealth } from "#src/capabilities/models/index.ts";
import {
  activatePlan,
  audit,
  cancelPlan,
  createPlan as createPlanRow,
  getWorkspace,
  submitPlan as submitPlanRow,
} from "#src/engine/domain.ts";
import type { PlanRow, SessionRow, StepInput, StepRow } from "#src/engine/rows.ts";
import { markSessionAttached, upsertSession } from "#src/engine/store.ts";
import type { SessionPool } from "#src/runtime/pool.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";

/** The subset of the engine a delegation expansion reads. */
export interface RunDelegationHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly pool: SessionPool;
}

export interface Delegation {
  title: string;
  goal: string;
  steps: StepInput[];
  kind?: "explore" | "review" | "implement" | "test";
  tier?: "small" | "standard" | "large";
}

/**
 * A delegation step expands into a child plan instead of sending a prompt.
 * The child is activated here; the parent step waits for it to finish.
 */
export async function expandDelegation(
  host: RunDelegationHost,
  step: StepRow,
  plan: PlanRow,
  session: SessionRow,
  adapter: RuntimeAdapter,
  delegation: Delegation,
): Promise<void> {
  // A warm subagent session is reused when the pool has one for this role.
  const role = delegation.kind ? kindRole(delegation.kind) : "execute";
  let childSessionId = session.id;
  if (host.config.pool.maxIdle > 0 && adapter.createSession) {
    const pooled = host.pool.acquire(role);
    if (pooled) {
      childSessionId = pooled.id;
      audit(host.db, host.now, "system", "session.reused", "session", pooled.id, undefined, { role });
    } else {
      const workspaceForChild = getWorkspace(host.db, session.workspace_id);
      if (!workspaceForChild) throw new Error("workspace disappeared");
      try {
        const created = await adapter.createSession(
          { id: workspaceForChild.id, rootPath: workspaceForChild.root_path },
          { title: `Subagent: ${delegation.title}`, message: "Reply with exactly: ready" },
        );
        const childSession = upsertSession(host.db, {
          workspaceId: workspaceForChild.id,
          runtime: adapter.id,
          runtimeSessionId: created.id,
          now: host.now,
        });
        markSessionAttached(host.db, childSession.id, host.now);
        childSessionId = childSession.id;
        audit(host.db, host.now, "system", "session.pool_created", "session", childSession.id, undefined, { role });
      } catch {
        childSessionId = session.id;
      }
    }
  }
  const child = createPlanRow(host.db, {
    sessionId: childSessionId,
    title: delegation.title,
    goal: delegation.goal,
    steps: delegation.steps,
    parentPlanId: plan.id,
    parentStepId: step.id,
    author: "delegation",
    now: host.now,
  });
  const changed = host.db
    .query(
      "UPDATE steps SET child_plan_id = ?, status = 'running', updated_at = ? WHERE id = ? AND status IN ('ready','repairing')",
    )
    .run(child.id, host.now, step.id).changes;
  if (changed === 1) {
    // Kind selects the model role, tier the position in that role's catalog.
    let model: string | null = null;
    if (delegation.kind) {
      const role = kindRole(delegation.kind);
      const catalog = host.config.models.roles[role] ?? [];
      const position = (spec: { model: string }) =>
        catalog.findIndex((candidate) => parseModelSpec(candidate).model === spec.model);
      const rank =
        delegation.tier === "small"
          ? (a: { model: string }, b: { model: string }) => position(b) - position(a)
          : undefined;
      const resolved = resolveModel(
        { roles: host.config.models.roles },
        role,
        new SqliteModelHealth(host.db),
        host.now,
        undefined,
        { rank },
      );
      model = resolved.model;
      if (model) {
        host.db
          .query("UPDATE steps SET model = ?, updated_at = ? WHERE plan_id = ? AND model IS NULL")
          .run(model, host.now, child.id);
      }
    }
    // The parent plan was already approved: the child is its execution detail.
    submitPlanRow(host.db, child.id, host.now);
    activatePlan(host.db, child.id, host.now);
    audit(host.db, host.now, "system", "step.delegated", "step", step.id, undefined, {
      childPlanId: child.id,
      kind: delegation.kind ?? null,
      tier: delegation.tier ?? null,
      model,
    });
    return;
  }
  cancelPlan(host.db, child.id, host.now, "parent step was not dispatchable");
  return;
}
