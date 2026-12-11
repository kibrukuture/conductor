import type { Conductor } from "#src/engine/service.ts";
import type { HttpMetricsExporter } from "#src/telemetry/metrics.ts";

export class Daemon {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private ticking = false;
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
    this.stopped = false;
    await this.conductor.recover();
    this.conductor.startEventStream();
    await this.schedule();
  }

  private async schedule(): Promise<void> {
    if (this.stopped) return;
    if (!this.ticking) {
      this.ticking = true;
      try {
        await this.conductor.tick();
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "tick failed", error: String(error) }));
      } finally {
        this.ticking = false;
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
    this.stopped = true;
    this.conductor.stopEventStream();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return Promise.resolve();
  }
}
