import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONDUCTOR_SKILLS_DIR, loadSkills, type Skill } from "#src/agent/skills.ts";
import { EngineMaintenance } from "#src/capabilities/compaction/index.ts";
import { type ConductorCheck, runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { type EventRow, EventStream } from "#src/capabilities/events/index.ts";
import type { ModelCatalogSource } from "#src/capabilities/models/index.ts";
import { requeueBlockedRepairs } from "#src/capabilities/plans/application/failure/request.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import { reapOrphanWorktrees, TickLoop } from "#src/capabilities/runs/index.ts";
import { SessionAuth } from "#src/capabilities/sessions/index.ts";
import { audit } from "#src/engine/domain.ts";
import { buildHandlers } from "#src/engine/handlers.ts";
import { createRunPort } from "#src/engine/run-port.ts";
import type { ConductorOptions } from "#src/engine/service-options.ts";
import { ServiceRuntime } from "#src/engine/service-runtime.ts";
import { ConnectionHealth } from "#src/runtime/health.ts";
import type { Integration } from "#src/runtime/integrations.ts";
import type { Notifier } from "#src/runtime/notify.ts";
import type { OAuthSession } from "#src/runtime/oauth.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { missingRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { type Clock, ConductorError, systemClock } from "#src/shared/core.ts";
import type { Database } from "#src/shared/db.ts";
import { jsonLogger, type Logger, silentLogger } from "#src/shared/logging.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import { type SoundPlayer, silentSound } from "#src/telemetry/sound.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

export type { Logger };
export { jsonLogger, silentLogger };
export const APPROACH_STEP_KEY = "__approach";
export const APPROACH_FILE = ".conductor/approach.md";
export { parseCompletion } from "#src/agent/planner.ts";
export { normalizeRuntimeType } from "#src/capabilities/events/index.ts";
export { kindRole, nextEffort } from "#src/capabilities/models/index.ts";
export type { AttachmentResult } from "#src/capabilities/sessions/index.ts";
export type { ConductorOptions };

export class Conductor extends ServiceRuntime {
  override readonly db: Database;
  readonly clock: Clock;
  override readonly config: ConductorConfig;
  override readonly configPath?: string;
  readonly modelCatalogSource?: ModelCatalogSource;
  override readonly runtime: RuntimeAdapter;
  override readonly runtimes: Record<string, RuntimeAdapter>;
  override readonly integrations: Integration[];
  override readonly ownerId: string;
  override readonly workspaceRoot: string;
  readonly judge?: ConductorOptions["judge"];
  override readonly checkTarget: ConductorCheck;
  override readonly logger: Logger;
  override readonly notifiers: Notifier[];
  override readonly skills: Skill[];
  override readonly health: ConnectionHealth;
  override readonly metrics?: Metrics;
  override readonly sound: SoundPlayer;
  override readonly tracer?: Tracer;
  readonly reauthOAuth?: (capture: (url: string) => void) => OAuthSession;
  readonly reauthMintCode?: () => { code: string; expiresAt: string };
  override readonly handlers: Record<string, (event: EventRow, now: number) => void> = {};
  override readonly runs: RunPort;
  override readonly maintenance: EngineMaintenance;
  override readonly sessionAuth: SessionAuth;
  override readonly tickLoop: TickLoop;
  override readonly eventStream: EventStream;

  constructor(options: ConductorOptions) {
    super();
    this.db = options.db;
    this.clock = options.clock ?? systemClock;
    // Each instance owns its config: a model switch or an MCP update in one
    // Conductor must not leak into another instance or the exported default.
    this.config = structuredClone(options.config ?? DEFAULT_CONFIG);
    // The Steward lease must outlive one tick, or a wake-up races its own
    // expiry and the fencing token churns without protecting anything.
    if (this.config.daemon.leaseTtlMs <= this.config.daemon.tickMs) {
      throw new ConductorError(
        "invalid_input",
        `daemon.leaseTtlMs (${this.config.daemon.leaseTtlMs}) must exceed daemon.tickMs (${this.config.daemon.tickMs})`,
      );
    }
    this.runtime = options.runtime ?? missingRuntime();
    this.runtimes = { [this.runtime.id]: this.runtime, ...(options.runtimes ?? {}) };
    this.integrations = options.integrations ?? [];
    this.ownerId = options.ownerId ?? `conductor:${process.pid}:${Date.now()}`;
    this.workspaceRoot = options.workspaceRoot ?? this.config.workspaceRoot ?? process.cwd();
    this.judge = options.judge;
    this.checkTarget = options.checkTarget ?? runConductorCheck;
    this.logger = options.logger ?? silentLogger;
    this.notifiers = options.notifiers ?? [];
    // Conductor's own rule notes, from Conductor's own folder. A project's
    // skills, AGENTS.md or any other instruction file is never read.
    this.skills = loadSkills(CONDUCTOR_SKILLS_DIR);
    this.health = new ConnectionHealth({
      intervalMs: this.config.auth.healthIntervalMs,
      maxBackoffMs: this.config.auth.maxBackoffMs,
    });
    if (options.metrics !== undefined) this.metrics = options.metrics;
    this.sound = options.sound ?? silentSound;
    if (options.tracer !== undefined) this.tracer = options.tracer;
    if (options.reauthOAuth !== undefined) this.reauthOAuth = options.reauthOAuth;
    if (options.reauthMintCode !== undefined) this.reauthMintCode = options.reauthMintCode;
    if (options.configPath !== undefined) this.configPath = options.configPath;
    if (options.modelCatalog !== undefined) this.modelCatalogSource = options.modelCatalog;
    this.runs = createRunPort(this.db);
    this.maintenance = new EngineMaintenance(this);
    this.sessionAuth = new SessionAuth(this);
    this.tickLoop = new TickLoop(this);
    this.eventStream = new EventStream(this);
    this.handlers = buildHandlers(this);
    // A crash can leave worktrees no transition ever reached. Clear them before
    // the first dispatch, so a restart starts from a known directory set.
    const isKnownWorkspace = this.db
      .query("SELECT id FROM workspaces WHERE root_path = ? AND id IS NOT NULL")
      .get(this.workspaceRoot);
    try {
      if (isKnownWorkspace) reapOrphanWorktrees(this.db, { root: this.workspaceRoot, now: this.now });
      requeueBlockedRepairs(this.db, this.now, this.ownerId);
    } catch (error) {
      this.logger.warn("startup worktree sweep failed", { error: String(error) });
    }
  }

  override get now(): number {
    return this.clock.now();
  }

  private killFile: string | null = null;

  // The kill switch is in Conductor's own state folder: inside the project,
  // the agent could delete it to resume a stopped daemon.
  private killPath(): string {
    this.killFile ??= join(workspaceStateDir(this.workspaceRoot), "KILL");
    return this.killFile;
  }

  override isKilled(): boolean {
    return process.env["CONDUCTOR_KILL"] === "1" || existsSync(this.killPath());
  }

  stop(reason: string, actor = "cli"): void {
    const now = this.now;
    writeFileSync(this.killPath(), reason, { mode: 0o600 });
    audit(this.db, now, actor, "daemon.stopped", "workspace", this.workspaceRoot, undefined, { reason });
  }

  resume(actor = "cli"): void {
    rmSync(this.killPath(), { force: true });
    audit(this.db, this.now, actor, "daemon.resumed", "workspace", this.workspaceRoot);
  }
}
