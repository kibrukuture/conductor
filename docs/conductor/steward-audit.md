# Steward audit: verified findings, fixes and accepted limits

This records the Steward audit, what was checked against the live board, what was fixed in the Steward chain, and what is deliberately accepted for v1. The source report was a bug list; this document answers each finding with a code path and a test.

The audit read every file under `src/capabilities/steward/`, the Steward phase in `src/capabilities/runs/application/tick.ts`, the one-active guard in `src/capabilities/plans/application/plan-lifecycle.ts`, migration 31 in `src/shared/steward-migrations.ts`, the Steward tests, and the live `.conductor/conductor.db`.

## The live ledger

### Before the Steward fixes

| Time     | Action    | Observed                     | Chosen                       | Reason                        |
| -------- | --------- | ---------------------------- | ---------------------------- | ----------------------------- |
| 04:56:49 | `waiting` | `01M994TWGJNFX89RF2ZNMCPK2G` | -                            | plan is blocked               |
| 04:57:00 | `waiting` | `01M994TWGJNFX89RF2ZNMCPK2G` | -                            | plan is blocked               |
| 04:58:00 | `waiting` | `01M994TWGJNFX89RF2ZNMCPK2G` | -                            | plan is blocked               |
| 04:58:45 | `handoff` | -                            | `01M9CE457TW43ESDGP9FSKM8MB` | plan activated by the Steward |

No `landed` decision exists before the first handoff. The Steward waited three times on an unrelated blocked plan, then handed off one second after that plan and three other legacy plans were cancelled. That is P0.1 and P0.2 with causality in the tape, not an inference.

### After the Steward fixes

| Time     | Action    | Observed                     | Chosen                       | Reason                        |
| -------- | --------- | ---------------------------- | ---------------------------- | ----------------------------- |
| 05:33:57 | `landed`  | `01M9CE457TW43ESDGP9FSKM8MB` | -                            | every landed fact agrees      |
| 05:33:57 | `handoff` | -                            | `01M9CE4N8KD0CHJ2R7A1X33CGT` | plan activated by the Steward |
| 05:55:43 | `landed`  | `01M9CE4N8KD0CHJ2R7A1X33CGT` | -                            | every landed fact agrees      |
| 05:55:43 | `handoff` | -                            | `01M9CNY7KM9WF05J90D6GAY0NP` | plan activated by the Steward |

Every handoff now follows a `landed` for the plan it replaces. `steward_state` holds `last_plan_id = 01M9CNY7KM9WF05J90D6GAY0NP`, `consecutive_failures = 0`, `paused = 0`.

## Fixed findings

| Finding                                                        | Fix                                                                                                                                                                                                                                                                                                                                                                | Tests                                                                                              |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| **P0.1** bootstrap handoff without a landed check              | With `last_plan_id` null and no active plan, the Steward seeds the most recent unresolved done plan (or a cancelled plan with a merge event) and sends it through `isPlanLanded`. Landed records and continues; a gap records `finish_gap` and stops. An active plan with no handoff decision is never claimed. A resolved plan is not re-seeded on the next tick. | `test/steward-bootstrap.test.ts`                                                                   |
| **P0.2** any blocked, paused or awaiting plan stalled the pool | The slot follows the handed-off plan first, whatever its status, then only the oldest active plan. An unrelated blocked, paused or awaiting plan is not the Steward's work.                                                                                                                                                                                        | `test/steward-no-handoff.test.ts`, `test/steward-approval.test.ts`, `test/steward-handoff.test.ts` |
| P1 fence ordering                                              | `preflightHandoff` reads `steward_state` and stops before `submitPlan` when the fencing token is not the lease token.                                                                                                                                                                                                                                              | `test/steward-handoff-preflight.test.ts`, `test/steward-fencing.test.ts`                           |
| P2 idempotency ordering                                        | The handoff key is computed before submit. An existing decision returns `already_done` without a second submission; two ticks over the same world produce one handoff and a replay is never a refusal.                                                                                                                                                             | `test/steward-handoff-preflight.test.ts`, `test/steward-idempotent.test.ts`                        |
| P1 revised plan ignored its kept steps                         | `isPlanLanded` requires every kept key's old row to be done or cancelled, the Steward view merges kept steps back into the display list without duplication, and `updatePlan` carries earlier kept keys into the next diff.                                                                                                                                        | `test/steward-revised-plan.test.ts`, `test/steward-landed.test.ts`, `test/steward-view.test.ts`    |
| P1 a Steward failure escaped the tick                          | `TickLoop` catches `advanceStewardState`, logs one structured error with phase, redacted message, code and retryable, and still runs escalate, verify and dispatch.                                                                                                                                                                                                | `test/steward-tick-order.test.ts`                                                                  |
| P1 two schedulers (campaign and Steward)                       | The campaign only proposes. `settlePlanningRequest` leaves the draft, `advanceCampaigns` never submits or approves, `submitPlan` counts admissions, and `oldestCampaignId` requires an eligible draft so an older empty campaign cannot starve a newer one.                                                                                                        | `test/steward-campaign.test.ts`, `test/campaign.test.ts`, `test/campaign-thread-lock.test.ts`      |
| P2 multiple-active was recorded, never resolved                | The oldest competing active plan is kept; every newer one is blocked through the guarded transition with an audited reason and owner, and one `multiple_active` decision names them. A delegated child inside its active parent is one unit, not an anomaly. `evaluatePlan` does not reopen the blocked plan while another unrelated plan is active.               | `test/steward-multiple-active.test.ts`, `test/steward-status.test.ts`                              |
| P2 capacity ignored a lease                                    | The Steward waits with `waiting_for_capacity` when the selected session carries an unexpired lease from another driver, mirroring the dispatch gate.                                                                                                                                                                                                               | `test/steward-capacity.test.ts`                                                                    |
| P3 status gaps                                                 | `nextPlanId` is null while a plan is active, `lastMissing` clears when the latest decision is not `finish_gap`, and `multiple_active` is blocked only while more than one competing plan remains.                                                                                                                                                                  | `test/steward-status.test.ts`                                                                      |
| P3 base-null draft selected in a repository                    | Selection requires a base commit inside a git work tree and keeps base-null drafts valid outside a repository.                                                                                                                                                                                                                                                     | `test/steward-order.test.ts`                                                                       |
| P2 base-null done plan could never land                        | The landed predicate reports `base_commit`; the Steward records `finish_gap` and does not hand off. The legacy repair archives a done base-null plan in a repository as cancelled with `legacy_unbound`, idempotently.                                                                                                                                             | `test/steward-bootstrap.test.ts`, `test/legacy-repair.test.ts`                                     |
| P2 a revision could erase the blocker                          | `updatePlan` refuses to cancel a blocked step without an explicit reason, records the reason on the version and audit row, and allows the revision after the blocker is explicitly cancelled.                                                                                                                                                                      | `test/plan-lifecycle.test.ts`, `test/version-slices.test.ts`                                       |

## Already fixed after the audit

These findings were closed by the later Steward safety work before this documentation pass. They are named here so the report is not left implying a gap.

| Finding                                | Evidence                                                                                                                 | Tests                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| Circuit breaker written but never read | `advance` reads `consecutive_failures`, records `circuit_open` at 3 and resume clears the count.                         | `test/steward-circuit.test.ts` |
| Dead-man switch not implemented        | `STEWARD_STALL_MS`, `last_progress_at`, `last_progress_plan_id` and the stalled decision are implemented.                | `test/steward-deadman.test.ts` |
| Truth events for some actions only     | `recordDecision` emits `steward.<action>` inside its transaction on insert, so a handoff decision cannot lose its event. | `test/steward-events.test.ts`  |

## Accepted limits

Each limit has a reason, so it is not mistaken for an unfinished fix.

- **The base ref is `master` for v1.** `advanceStewardState` calls `isPlanLanded(..., "master")`. One default branch is assumed; a repository with a different default needs a configurable base before the Steward can prove landing.
- **The view is O(plans + current-version steps) per tick.** The snapshot reads every plan in the workspace plus current steps, open leases, queued/running runs, the latest decision and deferrals. At the documented scale (tens to low hundreds of plans) this is a small query set. It is not a drafts-only query, and it should be indexed or narrowed before thousands of plans share a workspace.
- **The lease TTL must exceed the tick.** The `Conductor` constructor refuses `daemon.leaseTtlMs <= daemon.tickMs`, because a lease that expires inside its own tick churns the fencing token without protecting anything. `test/daemon-config.test.ts` holds it.
- **The daemon serves one host workspace.** `advanceStewardState` resolves the workspace from `host.workspaceRoot`. A second workspace needs its own daemon and its own Steward lease; one process does not multiplex Stewards.
- **A base-null done plan is visible, not silently landed.** Outside a repository a base is absent by design, so the landed predicate reports `finish_gap`; a done base-null plan inside a repository is archived by `conductor repair --legacy`. Operators see the gap instead of a false proof.
- **A denied campaign plan still consumes one admission.** `plan_count` moves once on `submitPlan`, not on draft creation, and not on approval. A denial does not refund it; the campaign had its admission.
- **The gate that verifies this document is the code and the suite.** Counts and statuses in this file were read from `.conductor/conductor.db` on 2026-12-09. Rows added later are not backfilled here; the database is the live tape.

## Verification

The proof is the CI gate on the exact merged head, not the local suite.

`.github/workflows/ci.yml` runs two jobs:

- `shard` — a four-job matrix, each running `bun test --shard=<n>/<job-total>` over about 57 of the 228 test files. No shard runs the full suite in one process, and every shard installs the visual and terminal tools.
- `gate` — the required check. It fails if any shard did not succeed, then runs `bun run gate:checks` (structure, imports, assertions, schemas, naming, strict lint, strict typecheck, tsc and biome).

The local gate is the fast pre-check: `bun run gate` runs `gate:checks` and then `scripts/default-suite.ts --check`, which is the default pass over 208 files. The heavy pass is a separate measured command, `bun run scripts/default-suite.ts --heavy`, over the 20 files that took 48.5s of the 79s test time; it runs in the CI shards. Measured on 2026-12-09: heavy 18.4s against a 240s ceiling, default 12.9s against a 120s ceiling; the previous single serial run was 94s locally and exceeded 120s on CI. No test is skipped and neither ceiling was raised.

Do not call this audit clean until the CI gate is green on the merged head and the plan finish records the merge commit and the deleted branch.
