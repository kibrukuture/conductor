import { releaseStewardLease } from "#src/capabilities/steward/index.ts";
import { getWorkspaceByRoot } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import type { HttpMetricsExporter } from "#src/telemetry/metrics.ts";

export class Daemon {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private isStopped = false;
  private isTicking = false;
  private lastFlush = 0;

  private conductor: Conductor;
  private tickMs: number;
  private exporter: HttpMetricsExporter | undefined;
  private flushMs: number;

  constructor(conductor: Conductor, tickMs = 1000, exporter?: HttpMetricsExporter, flushMs = 30_000) {
    this.conductor = conductor;
    this.tickMs = tickMs;
    this.exporter = exporter;
    this.flushMs = flushMs;
  }

  async start(): Promise<void> {
    this.isStopped = false;
    await this.conductor.recover();
    this.conductor.startEventStream();
    await this.schedule();
  }

  private async schedule(): Promise<void> {
    if (this.isStopped) return;
    if (!this.isTicking) {
      this.isTicking = true;
      try {
        await this.conductor.tick();
      } catch (error) {
        this.conductor.logger.error("tick failed", { error: String(error) });
      } finally {
        this.isTicking = false;
      }
      if (this.exporter && Date.now() - this.lastFlush >= this.flushMs) {
        this.lastFlush = Date.now();
        await this.exporter.flush();
      }
    }
    this.timer = setTimeout(() => {
      void this.schedule();
    }, this.tickMs);
  }

  async runOnce(): Promise<unknown> {
    return this.conductor.tick();
  }

  stop(): Promise<void> {
    this.isStopped = true;
    this.conductor.stopEventStream();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // The next process need not wait until this one's claim runs out.
    const { db, ownerId, workspaceRoot } = this.conductor;
    const workspace = getWorkspaceByRoot(db, workspaceRoot);
    if (workspace) releaseStewardLease(db, workspace.id, ownerId, this.conductor.now());
    return Promise.resolve();
  }
}
