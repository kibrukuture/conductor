import type { EngineMaintenance } from "#src/capabilities/compaction/index.ts";
import {
  applyModelRouting,
  type ModelCatalogView,
  type ModelCatalogWithLiveView,
  type ModelSpecInput,
  type ModelValidationView,
  modelCatalog,
  modelCatalogWithLive,
  recordModelFailure,
  recordModelSuccess,
  setModels,
  setRoleModels,
  switchSessionModel,
  validateModel,
} from "#src/capabilities/models/index.ts";
import type { StepRow } from "#src/capabilities/plans/index.ts";
import { getActiveRunForSession, type RunRow } from "#src/capabilities/runs/index.ts";
import type * as sessionAttachment from "#src/capabilities/sessions/index.ts";
import type { SessionAuth, SessionRow } from "#src/capabilities/sessions/index.ts";
import { EngineApi } from "#src/engine/api.ts";
import type { ModelTarget } from "#src/runtime/runtime.ts";

export abstract class ServiceModels extends EngineApi {
  declare readonly maintenance: EngineMaintenance;
  declare readonly sessionAuth: SessionAuth;
  modelCatalog(): ModelCatalogView {
    return modelCatalog(this);
  }

  /** Changes routing for this process. The CLI persists it to conductor.json. */
  setRoleModels(role: "plan" | "execute" | "review", models: ModelSpecInput[]): void {
    setRoleModels(this, role, models);
  }

  async modelCatalogWithLive(): Promise<ModelCatalogWithLiveView> {
    return modelCatalogWithLive(this);
  }

  async validateModel(model: string, variant?: string): Promise<ModelValidationView> {
    return validateModel(this, model, variant);
  }

  async setModels(input: Parameters<typeof setModels>[1]): Promise<ModelCatalogWithLiveView> {
    return setModels(this, input);
  }

  /** Lets an agent change the model of its own session mid-run. */
  /** Lets an agent change the model of its own session mid-run. */
  async switchSessionModel(sessionId: string, spec: ModelTarget): Promise<void> {
    return switchSessionModel(this, sessionId, spec);
  }

  recordModelFailure(model: string, now: number): void {
    recordModelFailure(this, model, now);
  }

  recordModelSuccess(model: string, now: number): void {
    recordModelSuccess(this, model, now);
  }

  /**
   * Picks the model for a step: an explicit step model first, then the healthy
   * candidates for the step's role. A candidate that refuses to switch is
   * cooled down and the next one is tried, so one dead model never blocks work.
   */
  async applyModelRouting(step: StepRow, session: SessionRow, now: number): Promise<string | null> {
    return applyModelRouting(this, step, session, now);
  }

  // ---------------------------------------------------------------- tick

  /** Sounds once per finished turn and once per terminal plan, based on what changed since the tick started. */

  /** The evidence the compaction decision is made from. */

  recordPlanOutcomes(now = this.now): number {
    return this.maintenance.recordPlanOutcomes(now);
  }

  /** `PRAGMA optimize` once a day keeps the planner statistics fresh. */
  optimizeDatabase(now = this.now): boolean {
    return this.maintenance.optimizeDatabase(now);
  }

  consolidateMemories(now = this.now): { duplicates: number; stale: number; overflow: number } {
    return this.maintenance.consolidateMemories(now);
  }

  pruneHistory(now = this.now): { events: number; audit: number; outbox: number } {
    return this.maintenance.pruneHistory(now);
  }

  compactionStats(days = 7, now = this.now): ReturnType<EngineMaintenance["compactionStats"]> {
    return this.maintenance.compactionStats(days, now);
  }

  async autoReauthorize(sessionId: string): Promise<boolean> {
    return this.sessionAuth.autoReauthorize(sessionId);
  }

  /** After a successful reauth, blocked steps get a fresh attempt and their plans come back. */
  clearReauthBlocks(sessionId: string, now = this.now): number {
    return this.sessionAuth.clearReauthBlocks(sessionId, now);
  }

  async startT3Login(input: sessionAttachment.T3LoginInput): Promise<sessionAttachment.T3LoginResult> {
    return this.sessionAuth.startT3Login(input);
  }

  /** Read-only views for the agent: recent runs, recent events, currentStep metrics. */

  /** Full-text search over events, plans and steps. */

  override activeRunForSession(sessionId: string): RunRow | null {
    return getActiveRunForSession(this.db, sessionId);
  }

  // ---------------------------------------------------------- integrations

  // -------------------------------------------------------------- lifecycle
}
