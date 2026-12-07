# Dispatch diagnostics: no silent refusal

Written 2026-12-07, after the first plan failed to start for four minutes with no visible
reason. The built parts are listed at the end.

## What happened

The plan `01M98M8KMRX3MNQCD41WVYSB5K` was active, the session was attached, the step
`structure-gate-report` was `ready`, the daemon was running, and nothing dispatched.

The cause was the day budget:

```
id         = 01M97SBW1KNV48ATFPEEEY0CRG
scope      = day
period     = 2026-12-07
max_attempts = 40
used_attempts = 40
```

`checkBudget` failed on every tick, `dispatchStep` returned false, and the only trace was
an outbox row:

```
budget.exhausted | done | 1796660044860
```

`conductor status` showed `ready_steps: 1` and nothing else. The user saw a plan that would
not start. The engine saw a normal false.

This is the defect: **a dispatch gate can refuse silently.** The budget was real, but the
refusal was invisible.

## The rule

Every gate that can stop dispatch returns a reason. There is no bare `return false`.

```
type DispatchDecision =
  | { ok: true }
  | { ok: false; gate: DispatchGate; detail: string; since?: number };

type DispatchGate =
  | "kill_switch"
  | "disk"
  | "plan_not_active"
  | "session_missing"
  | "session_detached"
  | "runtime_unknown"
  | "thread_busy"
  | "runtime_unhealthy"
  | "lease_held"
  | "budget_exhausted"
  | "concurrency_limit"
  | "attempt_start_failed"
  | "send_failed";
```

`dispatchStep` calls `explainDispatch(step)` first, and if the decision is not ok it writes
`dispatch.blocked` with the gate, the detail and the timestamp, then returns. The gate is
also attached to the step as `dispatch_blocked_reason` for the next prompt and the UI.

## What the user can see

- `conductor status` gains:
  - `budget_attempts_used`, `budget_attempts_max`, `budget_period`
  - `thread_status` and `thread_busy_since`
  - `runtime_health`
  - `lease_owner`
  - `dispatch_blocked` with the gate and detail
- `conductor why <step>` prints the full decision, one line per gate, ok or not.
- `conductor status --json` includes the same fields for the UI.
- The plan document header includes `Dispatch: waiting on budget_exhausted (40/40)`.

## Budget

The day budget is a cost control, not a trap.

- `conductor budget set --scope day --attempts N --reason "..."` updates the existing row
  and writes `budget.changed` with before and after. It requires a destructive approval
  token, because it changes spend.
- `budget.exhausted` is an alert: it writes an audit row and sets `dispatch_blocked` on
  every ready step. It is not only an outbox event.
- `conductor status` shows the budget on every call, not only when it is exhausted.
- A new plan activation checks the budget before it claims the plan is running.

The default `max_attempts: 40` was too small for a fourteen-step plan with retries. The
default should be derived from the plan: `sum(step.maxAttempts)` plus a margin, or the
budget should be per plan rather than per day. Recommendation: per-plan budgets for
long refactors, with a day cap as the outer limit.

## Thread status

`getSession` maps `running` to `busy`. That is correct while a turn is active. It is wrong
when a thread is stuck.

- Record `thread_busy_since` when the status becomes `running`.
- If `running` persists longer than `daemon.stallMs` and `updatedAt` has not moved, mark
  the thread `stale`, audit `thread.stale_running`, and let the reaper reconcile it.
- The dispatch decision for a stale thread is `thread_busy` with `since`, not a silent
  wait.
- `conductor why <step>` shows the run id and the last activity timestamp.

## T3 CLI contract

The adapter depends on `t3 thread show --json` returning parseable JSON. A CLI update can
break that contract silently.

- `selfcheck` runs `t3 --version` and one `t3 thread show <id> --json` and records the
  result. A parse failure is `blocked`, not `ok`.
- The CLI version, migration divergence warning and JSON parse status are stored in the
  audit row for the daemon start.
- If the contract fails, dispatch refuses with `runtime_unknown` and the exact command
  output, not a generic error.

## Plan activation preflight

When a plan is submitted or activated, run `explainDispatch` for its first ready step.

- If ok, activate and dispatch immediately.
- If not ok, keep the plan active but record `plan.dispatch_blocked` with the gate and
  detail, and show it in the plan document. The user does not have to guess.
- The daemon retries on the next tick, but the reason is already visible.

## The plan

1. **dispatch-explain**: `explainDispatch`, `DispatchGate`, `conductor why`, status fields,
   audit rows, tests for every gate. Acceptance: `bun test test/dispatch-explain.test.ts`.
2. **budget-visibility**: status shows the budget; `conductor budget set` with an approval
   token and `budget.changed`; `budget.exhausted` writes `dispatch_blocked`. Acceptance:
   `bun test test/budget-visibility.test.ts`, including an exhausted budget that refuses
   with the gate.
3. **preflight-on-activate**: submit and activate run the decision and record
   `plan.dispatch_blocked`. Acceptance: `bun test test/plan-preflight.test.ts`.
4. **thread-stale**: `thread_busy_since`, stale-running detection, reaper handoff.
   Acceptance: `bun test test/thread-stale.test.ts`.
5. **t3-contract**: version and JSON contract check in selfcheck and daemon start.
   Acceptance: `bun test test/t3-contract.test.ts`.
6. **full-suite**: the whole gate.

## What this would have caught

- The budget exhaustion would have appeared in `conductor status` as
  `dispatch_blocked: budget_exhausted (40/40)` on the first tick, not after four minutes of
  silence.
- The plan document would have said `Dispatch: waiting on budget_exhausted`.
- `conductor why structure-gate-report` would have named the exact gate and the fix.
- A stale thread would have shown `thread_busy_since` and been reaped, instead of looking
  like a healthy wait.

## Built (2026-12-07)

The consolidated step implements the plan above:

- `dispatchTrace` and `explainDispatch` in
  `runs/application/dispatch-diagnostics.ts` return one check per gate:
  kill switch, disk, plan status, step status, session, runtime, lease, budget,
  concurrency, active run, runtime busy and runtime health.
- `dispatchStep` runs the decision first and records a refusal on every ready
  step of the plan (`dispatch_blocked_json`) plus a `dispatch.blocked` audit
  row, deduplicated to one per minute. An unknown runtime still blocks the
  step, because no tick will fix it.
- `conductor why <step>` prints the decision and the full check list.
  `conductor status` carries the budget (period, attempts, tokens, minutes,
  concurrency), `dispatch_blocked`, `thread_status`, `thread_busy_since`,
  `lease_owner` and `runtime_health`.
- `preflightDispatch` runs the local gates when a plan is submitted or its
  approval is approved, records `plan.dispatch_blocked`, and the plan document
  gains `Dispatch: waiting on <gate> (<detail>)`. The thread-busy gate needs a
  runtime call, so preflight deliberately stops at the local gates and dispatch
  names the busy thread.
- `budget set --scope day --attempts N --reason ...` requires a destructive
  approval token and writes `budget.changed` with before and after.
- `sessions.thread_busy_since` is set when a run starts and cleared when it
  ends; `reapStaleThreads` audits `thread.stale_running` once, releases the
  marker and lets the run reaper reconcile the run.
- `checkT3Cli` runs `t3 --version` and one `t3 thread show <id> --json`, records
  `t3.contract_checked`; a missing version or unparseable JSON blocks selfcheck.

Not built: a status endpoint per gate beyond the earliest refusal (the full
list is `conductor why`), and pushing the CLI contract check into daemon start.
