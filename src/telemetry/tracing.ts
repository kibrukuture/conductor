export interface SpanHandle {
  end(status?: "ok" | "error", extra?: Record<string, string | number>): void;
}

export interface Tracer {
  startSpan(name: string, attributes?: Record<string, string | number>): SpanHandle;
}
