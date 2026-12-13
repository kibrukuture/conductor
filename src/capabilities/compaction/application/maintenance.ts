import type { Database } from "bun:sqlite";
import { audit, remember } from "#src/engine/domain.ts";
import { decodeMemoryRows } from "#src/engine/row-decoders.ts";
import { planRowSchema } from "#src/engine/rows.ts";
import { getPlan, getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { checkedRows } from "#src/shared/schema.ts";

/** The state periodic maintenance reads. */
export interface MaintenanceHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  now(): number;
  readonly workspaceRoot: string;
}

export class EngineMaintenance {
  private lastOptimizeAt = 0;
  private lastConsolidateAt = 0;

  private readonly host: MaintenanceHost;

  constructor(host: MaintenanceHost) {
    this.host = host;
  }

  /** True when the consolidation interval has elapsed; updates the clock. */
  dueForConsolidation(now = this.host.now()): boolean {
    if (now - this.lastConsolidateAt < this.host.config.tuning.consolidateIntervalMs) return false;
    this.lastConsolidateAt = now;
    return true;
  }

  /**
   * One memory per finished plan, so a later plan can recall what happened.
   * Idempotent: a plan that already has an outcome memory is skipped.
   */
  recordPlanOutcomes(now = this.host.now()): number {
    const plans = checkedRows(
      planRowSchema,
      this.host.db
        .query(
          `SELECT p.* FROM plans p
         WHERE p.status IN ('done','blocked')
           AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.plan_id = p.id AND m.kind = 'plan_outcome')`,
        )
        .all(),
    );
    let recorded = 0;
    for (const plan of plans) {
      const session = getSession(this.host.db, plan.session_id);
      if (!session) continue;
      const steps = getPlanSteps(this.host.db, plan.id);
      remember(this.host.db, {
        workspaceId: session.workspace_id,
        planId: plan.id,
        kind: "plan_outcome",
        text: `Plan "${plan.title}" ended ${plan.status}. Goal: ${plan.goal}. Steps: ${steps
          .map((s) => `${s.key}:${s.status}`)
          .join(", ")}`,
        tags: [plan.status],
        now,
      });
      recorded++;
    }
    return recorded;
  }

  optimizeDatabase(now = this.host.now()): boolean {
    if (now - this.lastOptimizeAt < this.host.config.tuning.optimizeIntervalMs) return false;
    this.lastOptimizeAt = now;
    this.host.db.exec("PRAGMA optimize;");
    return true;
  }

  /**
   * Keeps the memory store healthy: one copy per normalized text and a
   * bounded number per workspace. A memory whose plan
   * still exists is never deleted.
   */
  consolidateMemories(now = this.host.now()): { duplicates: number; overflow: number } {
    const counts = { duplicates: 0, overflow: 0 };
    const rows = decodeMemoryRows(
      this.host.db.query("SELECT * FROM memories ORDER BY created_at DESC, rowid DESC").all(),
    );
    const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
    const seen = new Set<string>();
    const perWorkspace = new Map<string, number>();
    const remove = (id: string) => this.host.db.query("DELETE FROM memories WHERE id = ?").run(id);
    for (const row of rows) {
      if (row.plan_id && getPlan(this.host.db, row.plan_id)) {
        perWorkspace.set(row.workspace_id, (perWorkspace.get(row.workspace_id) ?? 0) + 1);
        continue;
      }
      const key = `${row.workspace_id}:${normalize(row.text)}`;
      if (seen.has(key)) {
        remove(row.id);
        counts.duplicates++;
        continue;
      }
      seen.add(key);
      const count = (perWorkspace.get(row.workspace_id) ?? 0) + 1;
      perWorkspace.set(row.workspace_id, count);
      if (count > this.host.config.maxMemories) {
        remove(row.id);
        counts.overflow++;
      }
    }
    if (counts.duplicates + counts.overflow > 0) {
      audit(this.host.db, now, "system", "memory.consolidated", "workspace", "*", undefined, counts);
    }
    return counts;
  }
}
