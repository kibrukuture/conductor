export interface Metrics {
  increment(name: string, tags?: Record<string, string>): void;
  gauge(name: string, gaugeReading: number, tags?: Record<string, string>): void;
  snapshot(): { counters: Record<string, number>; gauges: Record<string, number> };
}

export function metricKey(name: string, tags?: Record<string, string>): string {
  if (!tags) return name;
  const entries = Object.entries(tags).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return name;
  return `${name}{${entries.map(([k, v]) => `${k}=${v}`).join(",")}}`;
}

export class InMemoryMetrics implements Metrics {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();

  increment(name: string, tags?: Record<string, string>): void {
    const key = metricKey(name, tags);
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
  }

  gauge(name: string, gaugeReading: number, tags?: Record<string, string>): void {
    this.gauges.set(metricKey(name, tags), gaugeReading);
  }

  snapshot(): { counters: Record<string, number>; gauges: Record<string, number> } {
    return { counters: Object.fromEntries(this.counters), gauges: Object.fromEntries(this.gauges) };
  }

  /** Clears counters after an export so each batch carries deltas. Gauges are kept. */
  reset(): void {
    this.counters.clear();
  }
}

export interface MetricsEvent {
  event: string;
  properties: Record<string, unknown>;
  timestamp: string;
}

export interface ExporterOptions {
  endpoint: string;
  apiKey?: string | undefined;
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  headers?: Record<string, string> | undefined;
}

/** Batches a snapshot into `{event, properties, timestamp}` records. Never throws. */
export class HttpMetricsExporter {
  private metrics: Metrics;
  private options: ExporterOptions;

  constructor(metrics: Metrics, options: ExporterOptions) {
    this.metrics = metrics;
    this.options = options;
  }

  buildPayload(now = this.options.now?.() ?? Date.now()): MetricsEvent[] {
    const { counters, gauges } = this.metrics.snapshot();
    const timestamp = new Date(now).toISOString();
    return [
      ...Object.entries(counters).map(([event, count]) => ({
        event,
        properties: { count, kind: "counter" },
        timestamp,
      })),
      ...Object.entries(gauges).map(([event, gaugeReading]) => ({
        event,
        properties: { value: gaugeReading, kind: "gauge" },
        timestamp,
      })),
    ];
  }

  async flush(): Promise<boolean> {
    const events = this.buildPayload();
    if (events.length === 0) return true;
    try {
      const response = await (this.options.fetch ?? fetch)(this.options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
          ...(this.options.headers ?? {}),
        },
        body: JSON.stringify(events),
      });
      if (response.ok && this.metrics instanceof InMemoryMetrics) this.metrics.reset();
      return response.ok;
    } catch {
      return false;
    }
  }
}
