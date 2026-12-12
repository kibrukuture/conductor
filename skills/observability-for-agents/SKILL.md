---

name: observability-for-agents
description: Adding metrics, spans, logs or audit events to Conductor, or tracing what a dispatch actually did. Use when a change must stay explainable after it ships.
---

# Observability for agents

- Four signals, four jobs. `audit_log` is who changed what and why; `events` is the normalized runtime tape; metrics are counters and gauges; traces are spans across one operation. Pick the one that answers the question, do not emit all four.
- Every state change with a consequence gets an audit row: actor, action, entity, before and after. If a human would ask "who did this", there is a row.
- One span per operation boundary, for example `conductor.verify` or `conductor.dispatch`. Attributes carry ids and counts, and the span ends `ok` or `error`.
- Metric names are low cardinality and carry their unit: `verifications_failed`, `dispatch_duration_ms`, `queue_bytes`. Never put an id, prompt or path in a metric name or tag.
- Logs are structured fields, one line, and the level means something. `warn` is something a human should look at; `error` is a decision to stop or repair. Neither is a progress bar.
- Never log secrets or prompt bodies. The redactor exists because this was forgotten before; call it on anything that reaches a sink.
- Correlate by `runId`, `stepId`, `planId` or `sessionId`, never by prompt text or timestamps.
- A failure records its reason code and whether it is retryable, so the next reader can decide without re-running.
- Debug from the database first: `audit_log`, `events`, `runs`, `attempts`. The tape is the source of truth, not the console.
- Anything observable must be checkable: add it to `conductor selfcheck` or `doctor` when a wrong state can be detected.
- Bound what you store: truncate output at the configured limit, cap arrays, and keep retention honest.
