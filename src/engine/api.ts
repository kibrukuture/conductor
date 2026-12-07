import type { Database } from "bun:sqlite";
import type { PressureSignals } from "../capabilities/compaction/index";
import { checkContextPressure, compactSession, pressureSignals } from "../capabilities/compaction/index";
import * as eventLifecycle from "../capabilities/events/index";
import * as leaseLifecycle from "../capabilities/leases/index";
import type { PlanRow } from "../capabilities/plans/index";
import * as runLifecycle from "../capabilities/runs/index";
import type { SessionRow } from "../capabilities/sessions/index";
import type { Integration, NormalizedEvent } from "../runtime/integrations";
import type { RuntimeAdapter } from "../runtime/runtime";
import type { ConductorConfig } from "../shared/config";
import { changedFiles as gitChangedFiles } from "../shared/fs";
import type { Logger } from "../shared/logging";
import type { Metrics } from "../telemetry/metrics";
import type { ensureBudget, SearchHit, setTaskStatus, TaskRow } from "./domain";
import * as readModel from "./read-model";

/** Engine state the detached API methods read through `this`. */
export interface ConductorHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly integrations: Integration[];
  readonly ownerId: string;
  readonly workspaceRoot: string;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  isKilled(): boolean;
  ingestIntegrationEvent(event: NormalizedEvent, now?: number): boolean;
  activeRunForSession(sessionId: string): { id: string } | null;
}

export const engineApi = {
  changedFiles(this: ConductorHost, rootPath: string): string[] {
    return gitChangedFiles(rootPath);
  },

  ensureDayBudget(this: ConductorHost, workspaceId: string, now: number): ReturnType<typeof ensureBudget> {
    return runLifecycle.ensureDayBudget(this.db, this.config, now, workspaceId);
  },

  heartbeatOwnedLeases(this: ConductorHost): number {
    return leaseLifecycle.heartbeatOwnedLeases(this.db, this.ownerId, this.config.daemon.leaseTtlMs, this.now);
  },

  /**
   * Flags chats that are close to their context limit so the next prompt
   * re-reads the plan document instead of trusting memory that is about to be
   * compacted away.
   */
  async checkContextPressure(this: ConductorHost): Promise<number> {
    return checkContextPressure(this);
  },

  pressureSignals(
    this: ConductorHost,
    session: SessionRow,
    usage: { tokens: number; limit?: number },
    now: number,
  ): PressureSignals {
    return pressureSignals(this, session, usage, now);
  },

  async compactSession(
    this: ConductorHost,
    session: SessionRow,
    now = this.now,
    reasons: string[] = [],
  ): Promise<boolean> {
    return compactSession(this, session, now, reasons);
  },

  async pollIntegration(this: ConductorHost, integration: Integration): Promise<number> {
    return eventLifecycle.pollIntegration(this, integration);
  },

  status(this: ConductorHost): Record<string, unknown> {
    return readModel.status(this);
  },

  listPlans(this: ConductorHost): PlanRow[] {
    return readModel.listPlans(this);
  },

  listTasks(this: ConductorHost): TaskRow[] {
    return readModel.listTasks(this);
  },

  getTask(this: ConductorHost, id: string): TaskRow | null {
    return readModel.getTask(this, id);
  },

  remember(
    this: ConductorHost,
    input: { workspaceId: string; planId?: string | null; kind: string; text: string; tags?: string[] },
  ) {
    return readModel.remember(this, input);
  },

  recall(this: ConductorHost, query: string, options: { workspaceId: string; limit?: number }) {
    return readModel.recall(this, query, options);
  },

  recentRuns(this: ConductorHost, limit = 20): Record<string, unknown>[] {
    return readModel.recentRuns(this, limit);
  },

  recentEvents(this: ConductorHost, limit = 20): Record<string, unknown>[] {
    return readModel.recentEvents(this, limit);
  },

  metricsSnapshot(this: ConductorHost): {
    counters: Record<string, number>;
    gauges: Record<string, number>;
    note?: string;
  } {
    return readModel.metricsSnapshot(this);
  },

  search(this: ConductorHost, query: string, options: { kind?: string; limit?: number } = {}): SearchHit[] {
    return readModel.search(this, query, options);
  },

  updateTaskStatus(this: ConductorHost, id: string, status: Parameters<typeof setTaskStatus>[2]): TaskRow {
    return readModel.updateTaskStatus(this, id, status);
  },
};

export type EngineApi = typeof engineApi;
