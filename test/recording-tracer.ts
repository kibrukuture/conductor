import type { SpanHandle, Tracer } from "#src/telemetry/tracing.ts";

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
