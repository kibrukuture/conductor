import type { Database } from "bun:sqlite";
import { z } from "zod";
import { planRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { audit, remember } from "#src/engine/domain.ts";
import { decodeMemoryRows } from "#src/engine/row-decoders.ts";
import type { PlanRow } from "#src/engine/rows.ts";
import { getPlan, getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";

const compactionStatsRowSchema = z.object({ action: z.string(), after_json: z.string().nullable() });

/** The state periodic maintenance reads. */
export interface MaintenanceHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly workspaceRoot: string;
}

export class EngineMaintenance {
  private lastPruneAt = 0;
  private lastOptimizeAt = 0;
  private lastConsolidateAt = 0;

  private readonly host: MaintenanceHost;

  constructor(host: MaintenanceHost) {
    this.host = host;
  }

  /** True when the consolidation interval has elapsed; updates the clock. */
  dueForConsolidation(now = this.host.now): boolean {
    if (now - this.lastConsolidateAt < this.host.config.tuning.consolidateIntervalMs) return false;
    this.lastConsolidateAt = now;
    return true;
  }

  /**
   * One memory per finished plan, so a later plan can recall what happened.
   * Idempotent: a plan that already has an outcome memory is skipped.
   */
  recordPlanOutcomes(now = this.host.now): number {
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

  optimizeDatabase(now = this.host.now): boolean {
    if (now - this.lastOptimizeAt < this.host.config.tuning.optimizeIntervalMs) return false;
    this.lastOptimizeAt = now;
    this.host.db.exec("PRAGMA optimize;");
    return true;
  }

  /**
   * Keeps the memory store healthy: one copy per normalized text, no stale
   * unlinked memories, and a bounded number per workspace. A memory whose plan
   * still exists is never deleted.
   */
  consolidateMemories(now = this.host.now): { duplicates: number; stale: number; overflow: number } {
    const counts = { duplicates: 0, stale: 0, overflow: 0 };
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
      const days = this.host.config.memory.consolidateDays;
      if (days > 0 && row.created_at < now - days * 86_400_000) {
        remove(row.id);
        counts.stale++;
        continue;
      }
      const count = (perWorkspace.get(row.workspace_id) ?? 0) + 1;
      perWorkspace.set(row.workspace_id, count);
      if (count > this.host.config.memory.maxPerWorkspace) {
        remove(row.id);
        counts.overflow++;
      }
    }
    if (counts.duplicates + counts.stale + counts.overflow > 0) {
      audit(this.host.db, now, "system", "memory.consolidated", "workspace", "*", undefined, counts);
    }
    return counts;
  }

  /**
   * Deletes only what is safely old: processed events and audit rows past their
   * windows. Pending events are never touched. Throttled to once an hour.
   */
  pruneHistory(now = this.host.now): { events: number; audit: number; outbox: number } {
    if (now - this.lastPruneAt < this.host.config.tuning.pruneIntervalMs) return { events: 0, audit: 0, outbox: 0 };
    this.lastPruneAt = now;
    const { eventsDays, auditDays, outboxDays } = this.host.config.retention;
    let events = 0;
    let auditRows = 0;
    let outbox = 0;
    if (eventsDays > 0) {
      const cutoff = now - eventsDays * 86_400_000;
      events = this.host.db
        .query("DELETE FROM events WHERE status = 'processed' AND received_at < ?")
        .run(cutoff).changes;
      // Pruned events must not leave searchable ghosts behind.
      if (events > 0) {
        this.host.db
          .query("DELETE FROM search_index WHERE kind = 'event' AND entity_id NOT IN (SELECT id FROM events)")
          .run();
      }
    }
    if (auditDays > 0) {
      const cutoff = now - auditDays * 86_400_000;
      auditRows = this.host.db.query("DELETE FROM audit_log WHERE at < ?").run(cutoff).changes;
    }
    if (outboxDays > 0) {
      const cutoff = now - outboxDays * 86_400_000;
      // Only dead letters: pending and processing work is never dropped.
      outbox = this.host.db.query("DELETE FROM outbox WHERE status = 'failed' AND updated_at < ?").run(cutoff).changes;
    }
    if (events + auditRows + outbox > 0) {
      audit(this.host.db, now, "system", "retention.pruned", "workspace", this.host.workspaceRoot, undefined, {
        events,
        audit: auditRows,
        outbox,
      });
    }
    return { events, audit: auditRows, outbox };
  }

  /**
   * What compaction has actually done over a window, and whether the policy
   * should get more or less eager. It recommends; it never changes thresholds.
   */
  compactionStats(
    days = 7,
    now = this.host.now,
  ): {
    windowDays: number;
    compactions: number;
    canaryPassed: number;
    canaryFailed: number;
    averageTokenReduction: number;
    averageRunMs: number | null;
    averageBaselineMs: number | null;
    improved: number;
    worsened: number;
    recommendation: "lower-threshold" | "raise-threshold" | "keep";
    reason: string;
  } {
    const since = now - days * 86_400_000;
    const rows = checkedRows(
      compactionStatsRowSchema,
      this.host.db
        .query(
          "SELECT action, after_json FROM audit_log WHERE at >= ? AND action IN ('session.compacted','session.canary_passed','session.canary_failed','session.compaction_outcome')",
        )
        .all(since),
    );
    let compactions = 0;
    let canaryPassed = 0;
    let canaryFailed = 0;
    let reductionSum = 0;
    let runSum = 0;
    let runCount = 0;
    let baselineSum = 0;
    let baselineCount = 0;
    let improved = 0;
    let worsened = 0;
    for (const row of rows) {
      const payload = parseJson<Record<string, unknown>>(row.after_json, {});
      if (row.action === "session.compacted") {
        compactions++;
        const before = Number(payload["tokensBefore"] ?? 0);
        const after = Number(payload["tokensAfter"] ?? 0);
        if (before > 0) reductionSum += 1 - after / before;
      } else if (row.action === "session.canary_passed") {
        canaryPassed++;
      } else if (row.action === "session.canary_failed") {
        canaryFailed++;
      } else {
        if (typeof payload["runDurationMs"] === "number") {
          runSum += payload["runDurationMs"];
          runCount++;
        }
        if (typeof payload["baselineAvgMs"] === "number") {
          baselineSum += payload["baselineAvgMs"];
          baselineCount++;
        }
        if (payload["improved"] === true) improved++;
        if (payload["improved"] === false) worsened++;
      }
    }
    const averageTokenReduction = compactions > 0 ? reductionSum / compactions : 0;
    const averageRunMs = runCount > 0 ? runSum / runCount : null;
    const averageBaselineMs = baselineCount > 0 ? baselineSum / baselineCount : null;
    let recommendation: "lower-threshold" | "raise-threshold" | "keep" = "keep";
    let reason = "not enough evidence yet";
    if (canaryFailed > 0) {
      recommendation = "raise-threshold";
      reason = `${canaryFailed} canary failure(s): the context was not good enough after compacting`;
    } else if (compactions >= 5 && canaryPassed > 0 && improved > worsened && averageTokenReduction >= 0.4) {
      recommendation = "lower-threshold";
      reason = `compaction is helping (${improved} improved vs ${worsened} worsened, ${(averageTokenReduction * 100).toFixed(0)}% average reduction)`;
    } else if (compactions >= 5 && worsened > improved) {
      recommendation = "raise-threshold";
      reason = `${worsened} worsened vs ${improved} improved: it is compacting too eagerly`;
    } else if (compactions > 0) {
      reason = `${compactions} compaction(s), ${canaryPassed} canary pass(es), no clear signal`;
    }
    return {
      windowDays: days,
      compactions,
      canaryPassed,
      canaryFailed,
      averageTokenReduction,
      averageRunMs,
      averageBaselineMs,
      improved,
      worsened,
      recommendation,
      reason,
    };
  }
}
