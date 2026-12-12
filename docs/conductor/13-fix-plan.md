# Fix plan: proxy transport, context economics, Conductor resilience

Status: handed to Conductor as an executable plan.

## Model

Every Conductor role and the T3 runtime use one model:

```
opencode-go/deepseek-v4.1-flash#high
```

- Provider: `opencode-go` (OpenCode Go subscription)
- Catalog id: `deepseek-v4.1-flash`
- Catalog label: `DeepSeek V4.1 Flash 1017`
- Variant: `high`
- Release: 2026-10-17
- Context: 1,000,000 tokens
- Set in `conductor.json`: `runtime.t3code.model` and `models.roles.plan`, `execute`, `review`

The `1017` is the model version and the display name, not part of the provider id.
The OpenCode Go console lists the row as `DeepSeek V4.1 Flash 1017` with
`deepseek-v4.1-flash` on the line beneath it; that is the same model. OpenCode Go
does not carry the older DeepSeek V4.1 Flash, so this selection cannot fall back to it.

## Why this plan exists

The observed failure is a nine-to-ten attempt retry loop that returns zero output and
re-sends a 2.1M token context each lap. The chain is:

```
T3 thread -> opencode provider -> Conductor role model -> Savant rotation proxy :8787 -> SubQ
```

The proxy runs `Bun.serve` with no `idleTimeout`, so the default 10 second idle timer
closes the SSE stream whenever the upstream is silent for more than 10 seconds. The
client sees `ECONNRESET`, retries, and each retry re-sends the full context.

Conductor's own compaction exists and passes its tests, but it never executes on the
T3 runtime because the T3 adapters expose no `contextUsage`, and the projection reads
Conductor's event tape rather than the T3 thread.

Switching every Conductor role to `opencode-go/deepseek-v4.1-flash#high` removes the
proxy from Conductor's own path. The proxy and SubQ fixes still matter for any other
consumer and for honesty of the accounting.

## The nineteen defects

| ID  | Defect                                                          | Fix step                     |
| --- | --------------------------------------------------------------- | ---------------------------- |
| A1  | `Bun.serve` has no `idleTimeout`; 10s default kills streams     | proxy-idle-timeout           |
| A2  | Zero-token 200s are recorded as `served`                        | proxy-accounting             |
| A3  | No SSE heartbeat, so a slow prefill looks like a dead socket    | proxy-heartbeat              |
| B1  | 10 transport retries per run, counter resets per run            | mitigated by A1 + C1         |
| B2  | Each retry re-sends the full context                            | mitigated by A1 + C1         |
| B3  | No circuit breaker on repeated identical failure                | mitigated by A1 + C1         |
| C1  | SubQ models declare a hard-coded 4M context                     | subq-window                  |
| C2  | Auto-compaction never triggers below the declared limit         | subq-window                  |
| C3  | Conductor's prompt budget is 12k, not the source of 2.1M        | model-lock                   |
| D1  | `checkContextPressure` returns early without `contextUsage`     | compaction-gate              |
| D2  | T3 adapters expose no `compact` or `contextUsage`               | compaction-gate              |
| D3  | `readTape` is scoped to the runtime, not the session            | tape-session-scope           |
| D4  | Compaction projects Conductor's tape, never the T3 thread       | compaction-gate              |
| D5  | Compaction has zero executions ever                             | compaction-gate + live-proof |
| D6  | T3 adapters report no token usage; budgets are blind            | compaction-gate              |
| E1  | Daemon plist has a placeholder and is not installed             | daemon-supervisor            |
| E2  | Daemon died at 14:58; an orphan run is still `running`          | recover-on-tick              |
| E3  | `recover()` runs only at start; `poll()` ignores tracked runs   | recover-on-tick              |
| E4  | No `activity()`, so `reapStalledRuns` is a no-op                | stall-activity               |
| E5  | `t3 thread` has no interrupt                                    | stall-activity               |
| F1  | Dead-thread errors map to `internal`, not `not_found`           | reconnect-taxonomy           |
| F2  | `policy.rematerializeSession` is off                            | reconnect-taxonomy           |
| F3  | CLI adapter has no `createSession`                              | reconnect-taxonomy           |
| F4  | T3 to Conductor MCP registration is manual after an update      | reconnect-taxonomy           |
| F5  | OAuth auto-reauth times out at 5 minutes, not the configured 10 | reconnect-taxonomy           |

## Steps

Every step has machine acceptance. The DAG is acyclic and each step is independently
recoverable. Nothing here edits T3 Code itself; it is a signed application.

### 1. model-lock

Verify and record that every Conductor role and the T3 runtime use
`opencode-go/deepseek-v4.1-flash#high`. Fail if any SubQ model remains in an active
role.

Acceptance:

- `python3 -c` asserts `conductor.json` roles and runtime model contain the DeepSeek
  slug and no `subq`.
- `bun run bin/conductor.ts models` runs without error.

### 2. proxy-idle-timeout

In `/Users/kibrukuture/.config/opencode/savant-rotation/proxy.ts`:

- Add `idleTimeout: 255` to the `Bun.serve` options.
- Call `server.timeout(req, 0)` inside the fetch handler.
- Restart `ai.subq.savant-rotation` through launchd.
- Keep routing and key rotation unchanged.

Acceptance:

- The file contains `idleTimeout: 255` and `server.timeout(req, 0)`.
- `bun test proxy.test.ts` passes in the rotation directory.
- The launchd job reports a running pid.

### 3. proxy-heartbeat

Send an SSE comment heartbeat every 5 seconds while the upstream has no bytes, so a
long prefill cannot idle out. Heartbeats must not be counted as output tokens.

Acceptance:

- A unit test holds the upstream silent for 15 seconds and asserts the client receives
  at least two heartbeats and the stream completes.

### 4. proxy-accounting

Record a 200 response that delivered zero output tokens as `outcome = "empty"`, log at
warn, and expose the count. Do not keep calling it `served`.

Acceptance:

- A unit test forces an empty upstream and asserts the stored outcome is `empty`.
- `grep` confirms the new outcome string.

### 5. subq-window

Replace the hard-coded `"context": 4000000` for both SubQ models with a measured
usable window (start at 500000) in `~/.config/opencode/opencode.jsonc` and the dryrun
copy. Add a comment explaining that the number is measured, not the model maximum.
Conductor no longer uses SubQ, so this is for any other consumer.

Acceptance:

- Both files contain `"context": 500000` for the SubQ models and no `4000000`.
- JSONC parses after comment stripping.

### 6. compaction-gate

Decouple compaction from `contextUsage`. In `checkContextPressure`, do not return
early when the adapter has no usage source; compute signals with zero fill and let
failures, resets, repairs and a failed canary drive the decision. Keep the fill-based
path for adapters that do expose usage. Make `compactSession` skip `adapter.compact`
when absent instead of failing the step.

Acceptance:

- A test with a fake T3-like adapter (no `contextUsage`) and two recent failures
  produces a compaction decision and an audit row.

### 7. tape-session-scope

Add a nullable `session_id` column to `events` with an index, write it in
`ingestRuntimeEvent`, backfill where a run makes the session unambiguous, and scope
`readTape` by it. Two sessions must never project each other's events.

Acceptance:

- A migration test creates two sessions and asserts each projection contains only its
  own events.

### 8. daemon-supervisor

Fix `deploy/com.conductor.daemon.plist`: replace `CONDUCTOR_DIR` with the absolute
repo path, set `ProgramArguments`, `WorkingDirectory`, `KeepAlive`, `RunAtLoad`, and
log paths. Install it to `~/Library/LaunchAgents` with a documented idempotent script.
Do not kill the currently running daemon from inside the step; load the job and let
`KeepAlive` take over at the next exit.

Acceptance:

- `plutil -lint` passes.
- `launchctl print gui/$(id -u)/com.conductor.daemon` shows the job loaded.
- The plist contains no placeholder.

### 9. recover-on-tick

Move uncertain-run reconciliation and `rematerializeLostSessions` into a throttled
`tick()` path, not only `recover()`. Make `T3CliAdapter.poll` accept the tracked runs
and re-attach any whose thread is still busy with the same run.

Acceptance:

- A restart-simulation test passes a tracked running run to `poll(tracked)` and
  asserts an event or a reconciled status, never silence.

### 10. stall-activity

Implement `activity(sessionId)` on both T3 adapters using the thread's `updatedAt`
and `latestRunId`. `reapStalledRuns` must then detect a hung T3 turn. Record that
`t3 thread` has no interrupt and cap the wait at `maxRunMs`.

Acceptance:

- A test with a stale activity timestamp reaps the run before `maxRunMs`.

### 11. reconnect-taxonomy

Map the CLI string `Thread ... is no longer available` to
`ConductorError("not_found")`. Map MCP tool errors with a not-found code the same way.
Set `policy.rematerializeSession: true`. Add `createSession` to `T3CliAdapter` using
`t3 thread start` and seed it from the plan checkpoint. Also fix the OAuth callback
timeout so the configured `reauthTimeoutMs` is actually used, or mark the CLI path as
the only supported one and remove the browser flow from the hot path.

Acceptance:

- A dead-thread test returns `not_found` and `rematerializeLostSessions` creates a new
  session and swaps `runtime_session_id`.
- A 401 on the MCP path performs exactly one refresh, then reauth, and the timeout
  matches config.

### 12. canary-loop

Ensure every compaction schedules a canary on the next prompt and that a wrong canary
reply forces a handoff instead of continuing. Record pass/fail and duration.

Acceptance:

- `bun test test/compaction-canary*.test.ts` passes.
- A wrong reply produces `session.canary_failed` and `force_handoff_at`.

### 13. full-suite

Run the whole gate: `bun test`, `bun run typecheck`, `bun run lint`.

Acceptance:

- All three exit 0.

### 14. live-proof

Restart the daemon through the installed supervisor. Run one real plan step on
DeepSeek. Capture:

- `conductor status` with a live daemon.
- The newest `session.compacted` audit row.
- Proxy request rows for the last hour: zero `empty` outcomes.
- A restart test: kill the daemon, observe a new pid within 15 seconds.

Acceptance:

- `.conductor/artifacts/live-proof.md` exists and contains all four evidence blocks.

## Ordering

1. model-lock
2. proxy-idle-timeout -> proxy-heartbeat -> proxy-accounting
3. subq-window
4. compaction-gate -> tape-session-scope -> canary-loop
5. daemon-supervisor -> recover-on-tick -> stall-activity -> reconnect-taxonomy
6. full-suite -> live-proof

## Runtime constraints

`t3 thread` exposes only `list`, `start`, `send` and `show`. There is no
interrupt subcommand, so Conductor cannot cancel a stuck T3 turn. It can only
time it out.

Stall detection uses the thread's `updatedAt` (with the observed `latestRunId`
as a fallback). `reapStalledRuns` fails a run after `daemon.stallMs` without
activity, 45 minutes by default. `daemon.maxRunMs` (60 minutes) remains the
final backstop for a run that never reports terminal state. Both T3 adapters
return `null` from `activity()` only when the thread is genuinely unreadable, so
an unreachable thread is not mistaken for a stall.

## Out of scope

- Editing the signed T3 Code application.
- Changing the user's thread history or deleting plans.
- Re-enabling SubQ for any Conductor role.
