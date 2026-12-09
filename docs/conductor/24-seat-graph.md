# The seat graph

Status: design, first program. Scope: how a plan gets a seat, a thread, a lease and a worktree, and how many plans may run at once.

The plan graph decides **what may run**. The seat graph decides **where it runs and who is allowed to write**. The plan graph is useless without this half: today every plan is bound to one conversation, and dispatch collapses every plan on an adapter to the first attached session. Removing the one-active-plan cap without a seat graph would produce two plans fighting over one thread.

## Seat

A seat is one session, one lease, one worktree and one plan. It is a row, not an agent process. The thread is the session; the seat is the durable binding that survives a restart.

```
plan 1 ── seat 1 ── session 1 ── lease 1 ── worktree 1 ── branch conductor/<plan 1>
plan 2 ── seat 2 ── session 2 ── lease 2 ── worktree 2 ── branch conductor/<plan 2>
origin ── planner session, no seat, no worktree, never executes
```

The origin is the campaign's planner session. It plans, admits and receives rollups. It never executes a plan step. A draft has no seat. A seat exists only between admission and release.

## Why the current code cannot do this

Four separate gates assume one active plan per workspace, and a fifth assumption collapses seats:

1. `assertPriorPlansMerged` at `src/capabilities/plans/application/plan-lifecycle.ts:427` refuses any plan while a prior branch is unmerged. It is workspace-wide.
2. `assertNoOtherActivePlan` at `plan-lifecycle.ts:460` refuses a second active plan. This is the cap the program removes.
3. `hasOtherActivePlan` at `src/engine/domain/plan-status.ts:48` refuses to reopen a blocked plan while another is active.
4. The Steward's `multiple_active` decision at `src/capabilities/steward/application/advance.ts:121` actively blocks extra actives every tick. Removing only the lifecycle gates changes nothing while this runs.

The fifth assumption is `resolveTarget` at `src/capabilities/runs/application/dispatch-target.ts:27`: it maps a step to the first attached session of the adapter in the workspace, ignoring `plan.session_id`. Two plans on the same adapter collapse to one conversation. This is the real multi-seat blocker.

Two more facts constrain the design:

- `plans.session_id` is `NOT NULL` (`src/shared/migrations-early.ts:77`) and `createPlan` requires an attached, non-detached session (`plan-lifecycle.ts:295`). Drafts therefore keep the origin session. The seat binds the work session separately; `plans.session_id` is not changed.
- `ux_runs_live_worktree` (`src/shared/truth-migrations.ts:82`) allows one live run per worktree path. That is the one-writer rule. Do not drop it to fake a shared worktree.

The three concurrency caps are `budgets.workspace.maxConcurrent` and `budgets.day.maxConcurrent` in `conductor.json`, enforced at `src/capabilities/runs/application/dispatch-checks.ts:100`, plus the unused `daemon.maxConcurrent`. The seat graph replaces the workspace/day refusal with seat quotas, and keeps the old keys for serial campaigns.

## The seat record

Migration 33 adds the table. The exact SQL belongs to the schema plan; the fields are fixed here.

```sql
CREATE TABLE seats (
  id                 TEXT PRIMARY KEY,
  plan_id            TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  cohort             TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN
                       ('reserved','launching','active','waiting','released','quarantined')),
  branch             TEXT,
  base_commit        TEXT,
  worktree_path      TEXT,
  lease_id           TEXT REFERENCES leases(id) ON DELETE SET NULL,
  runtime            TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  released_at        INTEGER
);
CREATE UNIQUE INDEX ux_seats_active_plan ON seats(plan_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX ux_seats_active_worktree ON seats(worktree_path)
  WHERE released_at IS NULL AND worktree_path IS NOT NULL;
CREATE INDEX ix_seats_status ON seats(status);
```

`ux_seats_active_plan` makes "one seat per plan" a database fact. `ux_seats_active_worktree` makes "one seat per worktree" a database fact. A seat in `released` or `quarantined` is history; it no longer holds the unique slot.

## Lifecycle

| From | To | Who | Condition |
|---|---|---|---|
| reserved | launching | scheduler | claims reserved, branch and base resolved |
| launching | active | scheduler | thread created, session row written, lease acquired, worktree bound |
| launching | reserved | recovery | launch timed out and the thread does not exist |
| active | waiting | scheduler | a required fact or approval is missing |
| waiting | active | scheduler | the fact or approval arrives |
| active | released | finish | `plan.merged` or `plan.abandoned` |
| active | quarantined | recovery | restart intensity exceeded |
| waiting | quarantined | recovery | restart intensity exceeded |
| quarantined | reserved | owner | explicit decision and a new attempt budget |
| any | released | owner | explicit abandon |

A seat keeps its claims in `active`, `waiting` and `quarantined`. It releases them only on `plan.merged` or `plan.abandoned`. A plan that is `done` without `plan.merged` is a finish gap: it keeps its seat and its claims, and its successors wait.

## Launch

`allocateSeat(host, planId, waveId)` is the only way a work seat is created.

1. Admission has already reserved the plan's claims and inserted the seat row in `reserved` with the cohort, branch and refreshed base. Admission is idempotent by plan and wave.
2. `launchSeat` calls `runtime.createSession(workspace, { title, message })`. The title is the contract id and title, not a markdown heading. The message is the generated briefing from `graph-briefing`, seeded before the work prompt.
3. On success, insert the `sessions` row (`runtime`, `runtime_session_id`, workspace), acquire the lease (the partial unique index already allows one active lease per session), create the seat worktree, update the seat to `active`.
4. On failure, throw. The step fails. No seat row is promoted, no run is dispatched, and **the parent session is never reused as a fallback**. The parent is the origin; using it would put work back on the planner and silently recreate the queue.
5. A crash between 2 and 3 leaves a `launching` seat. Recovery reaps it: if the thread exists, bind it; otherwise return the seat to `reserved` and retry within the intensity budget.

The failure rule is not a preference. A child launch that fails is a failed step, never a parent run. `test/fixtures/seat-launch-fails.ts` proves the command exits 1 and the parent has no run.

## Worktree and branch

A seat owns exactly one worktree on `conductor/<planId>`, created at the base that admission refreshed to the merge commit of the plan's dependencies. The branch is the plan branch; the worktree is `.conductor/worktrees/<planId>/seat-<seatId>`.

- The first run in the seat creates the worktree. Later runs in the same seat reuse it, one at a time.
- `ux_runs_live_worktree` refuses a second live run in the same worktree. Do not drop it.
- A seat worktree is removed on release; the branch is kept until merge and then deleted by the finish path.
- `shared-worktree` isolation is deferred. The program uses `own-worktree` only. A cohort worktree with one writer is a later change and needs its own proof.

## Dispatch

`resolveTarget` changes to this order:

1. The plan's active seat, if one exists. Use `seat.session_id` and `seat.runtime_session_id`.
2. The plan's own session, for a legacy plan with no seat.
3. Refuse. Never fall back to "the first attached session of this adapter".

The busy gate is scoped to the seat session. A busy seat blocks only its plan. The origin session stays idle and can plan. A plan without a seat is a legacy plan: it uses its own session and the old one-active behavior, one at a time.

## Claims and admission

Admission reserves the plan's claims before the seat launch. A claim is `(plan_id, surface, kind)`, where kind is `path`, `migration`, `capability` or `test-helper`. The partial unique index refuses a second active holder.

- A claim conflict refuses admission and returns the holder. The draft stays a draft.
- The seat keeps its claims while active, waiting or quarantined.
- `plan.merged` or `plan.abandoned` releases the claims in the same tick.
- A blocked plan blocks only its descendants; an unrelated ready plan still admits.

## Quotas and fairness

- Per workspace: `maxActiveSeats`, counted from seats in `launching` or `active` with a live run. Drafts do not count.
- Per cohort: `cohortQuota`, counted the same way. A cohort with many ready plans cannot exceed its quota.
- A small cohort has its own quota, so a large cohort cannot starve it.
- The campaign deadline stops admission, not running seats.
- The old `budgets.workspace.maxConcurrent` and `budgets.day.maxConcurrent` remain for serial campaigns. A graph campaign reads the seat quotas instead.

## Recovery and quarantine

- A `launching` seat older than the launch timeout is reaped.
- An `active` seat whose thread is dead is reattached through the existing rematerialize path. If the thread cannot be recovered, allocate a new seat for the same plan and keep the branch and worktree. Never reuse the parent.
- Restart intensity: at most N restarts in a window, default 3 in 10 minutes. Past that, the seat becomes `quarantined`, the plan becomes `blocked`, and the escalation carries the failure facts to the owner.
- Quarantine is not cancellation. The seat keeps its claims and its worktree until an owner acts.
- `conductor why` and the status view name the seat, its owner, its lease expiry and the restart count.

## Legacy plans and serial campaigns

Existing plans have no seat. At activation, a plan outside a graph campaign gets a legacy seat that points at its own session; no new thread is created. Serial campaigns keep `mode='serial'` and the old gates, so the plans already running are unchanged.

The migration is additive. Existing drafts keep their origin session. A serial campaign becomes a graph campaign only by an explicit mode change and a manifest, never by a backfill that guesses edges.

## Invariants

1. One active seat per plan.
2. One active seat per worktree.
3. One writer per worktree, always.
4. A seat exists only between admission and release.
5. A failed launch fails the step and never reuses the parent.
6. The origin never executes a plan step.
7. Claims are reserved before the thread is created and released only on merge or abandon.
8. A quarantined seat keeps its claims.
9. A draft has no seat, no lease and no worktree.
10. The seat graph survives a restart with no duplicate seat and no orphan thread.

## Tests

| File | Case |
|---|---|
| `test/seat-allocate.test.ts` | seat row, session row, lease, worktree, parent untouched, failed launch |
| `test/seat-dispatch.test.ts` | seat resolution, busy seat, origin idle, two concurrent seats |
| `test/seat-quota.test.ts` | workspace quota, cohort quota, fairness, serial fallback |
| `test/seat-recovery.test.ts` | reattach, new seat, restart intensity, quarantine, claim retention |
| `test/graph-claims.test.ts` | two disjoint actives, same-surface refusal, one writer per worktree |
| `test/graph-parallel.test.ts` | two roots in two worktrees, join waits for both merges, restart |

## Risks

- **Thread creation cost.** A new thread is slower than reusing a session. The launch timeout and the `launching` reaper are mandatory.
- **Orphan threads.** A crash after `createSession` but before the session row leaves a thread with no seat. Recovery must adopt it, not create a second one.
- **Seat leak.** A missed `plan.merged` keeps a seat and its claims. The driver releases on the truth event, and the status view names any seat older than its plan.
- **Parent fallback.** The most dangerous shortcut. It looks like resilience and is the queue returning. The failed-launch test is the guard.
- **Shared worktree.** Tempting for a cohort, but `ux_runs_live_worktree` exists for a reason. Defer it.
- **Quota starvation.** A global pool is not fairness. Per-cohort quotas are.
