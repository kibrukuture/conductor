export interface SpanHandle {
  end(status?: "ok" | "error", extra?: Record<string, string | number>): void;
}

export interface Tracer {
  startSpan(name: string, attributes?: Record<string, string | number>): SpanHandle;
}

export interface RecordedSpan {
  traceId: string;
  spanId: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, string | number>;
  status: "ok" | "error";
}

function randomHex(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
}

function nowNano(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

/** Keeps spans in memory so they can be inspected or exported. */
export class RecordingTracer implements Tracer {
  readonly spans: RecordedSpan[] = [];
  private traceId = randomHex(16);

  startSpan(name: string, attributes: Record<string, string | number> = {}): SpanHandle {
    const spanId = randomHex(8);
    const startTimeUnixNano = nowNano();
    const base = { ...attributes };
    return {
      end: (status = "ok", extra = {}) => {
        this.spans.push({
          traceId: this.traceId,
          spanId,
          name,
          startTimeUnixNano,
          endTimeUnixNano: nowNano(),
          attributes: { ...base, ...extra },
          status,
        });
      },
    };
  }

  drain(): RecordedSpan[] {
    return this.spans.splice(0, this.spans.length);
  }
}

export interface SpanExporterOptions {
  endpoint: string;
  apiKey?: string;
  serviceName?: string;
  fetch?: typeof fetch;
}

function toAttribute(attributeReading: string | number): Record<string, unknown> {
  if (typeof attributeReading === "number") {
    return Number.isInteger(attributeReading)
      ? { intValue: String(attributeReading) }
      : { doubleValue: attributeReading };
  }
  return { stringValue: attributeReading };
}

/** OTLP/HTTP JSON exporter. A failure is reported, never thrown. */
export class HttpSpanExporter {
  private tracer: RecordingTracer;
  private options: SpanExporterOptions;

  constructor(tracer: RecordingTracer, options: SpanExporterOptions) {
    this.tracer = tracer;
    this.options = options;
  }

  buildPayload(spans: RecordedSpan[] = this.tracer.spans): Record<string, unknown> {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: this.options.serviceName ?? "conductor" } }],
          },
          scopeSpans: [
            {
              scope: { name: "conductor" },
              spans: spans.map((span) => ({
                traceId: span.traceId,
                spanId: span.spanId,
                name: span.name,
                kind: 1,
                startTimeUnixNano: span.startTimeUnixNano,
                endTimeUnixNano: span.endTimeUnixNano,
                attributes: Object.entries(span.attributes).map(([key, attribute]) => ({
                  key,
                  value: toAttribute(attribute),
                })),
                status: { code: span.status === "error" ? 2 : 1 },
              })),
            },
          ],
        },
      ],
    };
  }

  async flush(): Promise<boolean> {
    const spans = this.tracer.spans;
    if (spans.length === 0) return true;
    try {
      const response = await (this.options.fetch ?? fetch)(this.options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        },
        body: JSON.stringify(this.buildPayload(spans)),
      });
      if (response.ok) this.tracer.drain();
      return response.ok;
    } catch {
      return false;
    }
  }
}
