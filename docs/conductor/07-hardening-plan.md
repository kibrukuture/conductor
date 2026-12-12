# Hardening plan: test strength, weak spots and frontier leftovers

Every step keeps `bunx tsc --noEmit && bun test` green and commits when verified.
References: docs/conductor/03-house-rules.md, 04-next-features.md,
05-idempotency.md, 06-frontier-features.md.

## A. Test strength

### A1. Mutation harness

Problem: 500 passing tests do not prove the suite would catch a regression.
Design: `bench/mutation.ts` copies `src` and `test` into a temp directory (with
`node_modules` symlinked), applies one textual mutation at a time from a curated
list (flip `>=` to `>`, remove a guard clause, change `===` to `!==`, swap an
`return true` for `return false` in policy and lease code), runs `bun test` in the
copy, and reports killed versus survived. It exits non-zero when a mutation in a
critical file survives. Acceptance: at least 12 mutations run, every critical one
is killed, and the report is printed.

### A2. State-machine properties

Problem: example tests miss interleavings.
Design: with fast-check, generate sequences of operations (create plan, submit,
approve, dispatch, turn completed, verify pass/fail, crash, recover, cancel,
acquire/release lease) and apply them to a fresh in-memory Conductor. After each
step assert invariants: one active lease per session, a done plan has no open
step, a run in a terminal state never changes, and an uncertain run is never
`succeeded`. Acceptance: 100 random sequences, all invariants hold, and a
deliberately broken invariant is caught.

### A3. Fuzz the parsers

Problem: untrusted input reaches several parsers.
Design: fuzz `normalizeWebhook` for every integration with random bodies and
headers, `handleMcpMessage` with random JSON-RPC params, and `parsePlanProposal`
with random text. The assertion is always: it returns a value or throws a
`ConductorError`, never a raw crash or a hang. Acceptance: 500 runs each.

### A4. Real integration benchmark

Problem: properties cannot reach a booted VM or a live HTTP server.
Design: `bench/integration.ts` (a) starts the HTTP API and fires 50 concurrent
authenticated requests, asserting every response is well-formed and no event is
lost, and (b) boots the Vela OS ISO in QEMU at 8 GB with a serial log, asserting
the log reaches the Vela userspace with no kernel panic, skipping cleanly when
the ISO is absent. Acceptance: both sections run or skip with a reason, and the
HTTP section exercises real concurrency.

## B. Weak spots

### B1. MCP argument validation

Problem: tool arguments are cast, so a wrong type reaches the engine.
Design: a tiny validator driven by each tool's `inputSchema`: required keys,
primitive types, enums and arrays of strings. Invalid input returns the
structured `invalid_input` error with the offending path. Acceptance: a wrong
type, a missing required field and an unknown enum all produce `invalid_input`
and never reach the handler.

### B2. Runtime send idempotency

Problem: a retried turn can duplicate work in the chat.
Design: every prompt gets a trailing marker `<!-- conductor:run:<runId> -->`.
Before sending, the adapter reads the thread's recent messages and skips the
send when the marker is already present, returning the existing runtime run id.
Record `session.prompt_deduplicated` when it happens. Acceptance: sending the
same run twice produces one prompt, and a different run is not deduplicated.

### B3. Audit redaction

Problem: audit before/after payloads can hold secrets.
Design: a `redact` helper applied to every audit payload: known key names
(token, secret, password, authorization, apiKey), bearer strings, and
`sk-...`/`ghp_...`/`xoxb-...` shapes. Acceptance: a payload with each shape is
stored redacted, and ordinary fields are untouched.

### B4. Outbox dead-letter retention

Problem: permanently failed outbox rows accumulate.
Design: `retention.outboxDays` (default 0). Prune `failed` rows older than the
window in the same throttled pass as events, with an audit count. Acceptance:
an old failed row is pruned, a pending one and a recent failed one stay, and 0
keeps everything.

### B5. Database maintenance

Problem: no `PRAGMA optimize` and no proof that hot queries use indexes.
Design: run `PRAGMA optimize` once a day from tick (throttled in memory), and a
test that runs `EXPLAIN QUERY PLAN` for the queue, lease, outbox, event and
search queries and asserts no `SCAN` on a large table.

## C. Frontier leftovers

### C1. Workspace manifest

Problem: the workspace contract is implicit in every adapter.
Design: `WorkspaceManifest { rootPath, files?, env?, mounts? }` in the runtime
interface, with a helper that materializes it and the fake adapter recording it.
The T3 adapter maps it to its thread workspace and the generic adapter to its
base URL. Acceptance: a step dispatches with a manifest, the fake records
exactly it, and an invalid root path is rejected.

### C2. Warm subagent reuse

Problem: every delegate pays a cold start.
Design: a `SessionPool` that keeps idle runtime sessions per role and hands one
back to a delegate instead of creating a new one, capped by config, with a
release on plan completion. Acceptance: two sequential delegates reuse one
session, and a cap of one forces reuse only.

### C3. Effort tuning across attempts

Problem: effort cannot change mid-turn on every runtime.
Design: on a repair, the routed model variant escalates one level (low to
medium to high to max) when the runtime can switch models, recorded in the
audit. On runtimes that cannot, log `session.effort_unsupported` once and
continue. Acceptance: a repair escalates the variant, and a runtime without
switch keeps working.

### C4. Named database registry

Problem: one process serves one database.
Design: `Registry` holding named Conductor instances from config
`databases: { name: path }`, an `openRegistry(config)` factory, CLI
`--database <name>` on every command, and HTTP routes prefixed by
`/<database>/`. Acceptance: two named databases run independent campaigns, and
an unknown name is a typed error.
