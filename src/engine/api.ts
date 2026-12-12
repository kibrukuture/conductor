import type { Database } from "bun:sqlite";
import type { PressureSignals } from "#src/capabilities/compaction/index.ts";
import { checkContextPressure, compactSession, pressureSignals } from "#src/capabilities/compaction/index.ts";
import * as eventLifecycle from "#src/capabilities/events/index.ts";
import * as leaseLifecycle from "#src/capabilities/leases/index.ts";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import type { PlanRow, StepRow } from "#src/capabilities/plans/index.ts";
import * as runLifecycle from "#src/capabilities/runs/index.ts";
import type { SessionRow } from "#src/capabilities/sessions/index.ts";
import {
  type ensureBudget,
  type SearchHit,
  setBudgetLimits,
  type setTaskStatus,
  type TaskRow,
} from "#src/engine/domain.ts";
import * as readModel from "#src/engine/read-model.ts";
import type { ApprovalRow } from "#src/engine/rows.ts";
import { getPlan } from "#src/engine/store.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { Integration, NormalizedEvent } from "#src/runtime/integrations.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { type ConductorConfig, persistBudgetLimits } from "#src/shared/config.ts";
import { ConductorError, row as rowOf } from "#src/shared/core.ts";
import { changedFiles as gitChangedFiles } from "#src/shared/fs.ts";
import type { Logger } from "#src/shared/logging.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";

/** Engine state the detached API methods read through `this`. */
export interface ConductorHost {
  readonly db: Database;
  readonly configPath?: string;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly integrations: Integration[];
  readonly ownerId: string;
  readonly workspaceRoot: string;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly health: ConnectionHealth;
  isKilled(): boolean;
  requireDestructiveToken(
    token: string | undefined,
    kinds: string[],
    request: { planId?: string | null; stepId?: string | null; sessionId?: string | null; payload: unknown },
  ): ApprovalRow;
  ingestIntegrationEvent(event: NormalizedEvent, now?: number): boolean;
  activeRunForSession(sessionId: string): { id: string } | null;
}

export abstract class EngineApi {
  abstract readonly db: Database;
  abstract readonly configPath?: string;
  abstract readonly config: ConductorConfig;
  abstract get now(): number;
  abstract readonly runtime: RuntimeAdapter;
  abstract readonly runtimes: Record<string, RuntimeAdapter>;
  abstract readonly integrations: Integration[];
  abstract readonly ownerId: string;
  abstract readonly workspaceRoot: string;
  abstract readonly logger: Logger;
  abstract readonly metrics?: Metrics;
  abstract readonly health: ConnectionHealth;
  abstract isKilled(): boolean;
  abstract requireDestructiveToken(
    token: string | undefined,
    kinds: string[],
    request: { planId?: string | null; stepId?: string | null; sessionId?: string | null; payload: unknown },
  ): ApprovalRow;
  abstract ingestIntegrationEvent(event: NormalizedEvent, now?: number): boolean;
  abstract activeRunForSession(sessionId: string): { id: string } | null;

  changedFiles(rootPath: string): string[] {
    return gitChangedFiles(rootPath);
  }

  ensureDayBudget(workspaceId: string, now: number): ReturnType<typeof ensureBudget> {
    return runLifecycle.ensureDayBudget(this.db, this.config, now, workspaceId);
  }

  heartbeatOwnedLeases(): number {
    return leaseLifecycle.heartbeatOwnedLeases(this.db, this.ownerId, this.config.daemon.leaseTtlMs, this.now);
  }

  /**
   * Flags chats that are close to their context limit so the next prompt
   * tells the agent to go by the plan it carries instead of trusting memory that is about to be
   * compacted away.
   */
  async checkContextPressure(): Promise<number> {
    return checkContextPressure(this);
  }

  pressureSignals(
    this: ConductorHost,
    session: SessionRow,
    usage: { tokens: number; limit?: number },
    now: number,
  ): PressureSignals {
    return pressureSignals(this, session, usage, now);
  }

  async compactSession(
    this: ConductorHost,
    session: SessionRow,
    now = this.now,
    reasons: string[] = [],
  ): Promise<boolean> {
    return compactSession(this, session, now, reasons);
  }

  async pollIntegration(integration: Integration): Promise<number> {
    return eventLifecycle.pollIntegration(this, integration);
  }

  status(): Record<string, unknown> {
    return readModel.status(this);
  }

  listPlans(): PlanRow[] {
    return readModel.listPlans(this);
  }

  listTasks(): TaskRow[] {
    return readModel.listTasks(this);
  }

  getTask(id: string): TaskRow | null {
    return readModel.getTask(this, id);
  }

  remember(
    this: ConductorHost,
    input: {
      workspaceId: string;
      planId?: string | null | undefined;
      kind: string;
      text: string;
      tags?: string[] | undefined;
    },
  ) {
    return readModel.remember(this, input);
  }

  recall(query: string, options: { workspaceId: string; limit?: number | undefined }) {
    return readModel.recall(this, query, options);
  }

  recentRuns(limit = 20): Record<string, unknown>[] {
    return readModel.recentRuns(this, limit);
  }

  recentEvents(limit = 20): Record<string, unknown>[] {
    return readModel.recentEvents(this, limit);
  }

  metricsSnapshot(): {
    counters: Record<string, number>;
    gauges: Record<string, number>;
    note?: string;
  } {
    return readModel.metricsSnapshot(this);
  }

  search(query: string, options: { kind?: string | undefined; limit?: number | undefined } = {}): SearchHit[] {
    return readModel.search(this, query, options);
  }

  updateTaskStatus(id: string, status: Parameters<typeof setTaskStatus>[2]): TaskRow {
    return readModel.updateTaskStatus(this, id, status);
  }

  /** The full dispatch decision for one step, one line per gate. */
  async explainStep(
    this: ConductorHost,
    key: string,
    planId?: string,
  ): Promise<{
    step: { id: string; key: string; status: string; planId: string };
    plan: { id: string; title: string; status: string } | null;
    explanation: runLifecycle.DispatchExplanation;
  }> {
    const step = planId
      ? checkedRow(stepRowSchema, this.db.query("SELECT * FROM steps WHERE key = ? AND plan_id = ?").get(key, planId))
      : checkedRow(
          stepRowSchema,
          this.db.query("SELECT * FROM steps WHERE key = ? ORDER BY created_at DESC LIMIT 1").get(key),
        );
    if (!step) throw new ConductorError("not_found", `step ${key}`);
    const plan = getPlan(this.db, step.plan_id);
    const dispatchReport = await runLifecycle.dispatchTrace(this, step);
    return {
      step: { id: step.id, key: step.key, status: step.status, planId: step.plan_id },
      plan: plan ? { id: plan.id, title: plan.title, status: plan.status } : null,
      explanation: dispatchReport,
    };
  }

  /** Changes a budget's caps; needs a destructive approval like any spend change. */
  setBudget(
    this: ConductorHost,
    input: {
      scope?: "day" | "workspace" | "plan" | undefined;
      scopeId?: string | undefined;
      period?: string | undefined;
      attempts?: number | undefined;
      tokens?: number | undefined;
      minutes?: number | undefined;
      concurrent?: number | undefined;
      reason: string;
      approvalToken?: string | undefined;
    },
  ): ReturnType<typeof setBudgetLimits> {
    if (!input.reason || input.reason.trim().length === 0) {
      throw new ConductorError("invalid_input", "a budget change needs a reason");
    }
    const workspace = checkedRow(
      idRowSchema,
      this.db.query("SELECT id FROM workspaces WHERE root_path = ?").get(this.workspaceRoot),
    );
    const scope = input.scope ?? "day";
    const scopeId = input.scopeId ?? workspace?.id;
    if (!scopeId) throw new ConductorError("not_found", "workspace is not registered");
    const period = input.period ?? new Date(this.now).toISOString().slice(0, 10);
    this.requireDestructiveToken(input.approvalToken, ["destructive_action"], {
      payload: {
        tool: "conductor_budget_set",
        scope,
        scopeId,
        period,
        attempts: input.attempts ?? null,
        tokens: input.tokens ?? null,
        minutes: input.minutes ?? null,
        concurrent: input.concurrent ?? null,
        reason: input.reason,
      },
    });
    const updated = setBudgetLimits(this.db, {
      scope,
      scopeId,
      period,
      reason: input.reason,
      maxAttempts: input.attempts,
      maxTokens: input.tokens,
      maxMinutes: input.minutes,
      maxConcurrent: input.concurrent,
      now: this.now,
    });
    if (this.configPath && (scope === "day" || scope === "workspace")) {
      const limits = {
        ...(input.attempts === undefined ? {} : { maxAttempts: input.attempts }),
        ...(input.tokens === undefined ? {} : { maxTokens: input.tokens }),
        ...(input.minutes === undefined ? {} : { maxMinutes: input.minutes }),
        ...(input.concurrent === undefined ? {} : { maxConcurrent: input.concurrent }),
      };
      persistBudgetLimits(this.configPath, scope, limits);
    }
    return updated;
  }

  reapStaleThreads(now = this.now): number {
    return runLifecycle.reapStaleThreads(this.db, now, this.config.daemon.stallMs);
  }
}
