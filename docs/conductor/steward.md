# The Steward

The Steward is the control-plane phase that watches a pool of draft plans, waits
for the active plan to land, and activates the next draft through the existing
Conductor path. It does not do the work, review it, open a pull request, run a
gate, merge, or delete a branch. The finish phase owns all of that. The Steward
reads the facts the finish phase records and hands off one plan at a time.

The one sentence: when the active plan has passed every check, opened its pull
request, passed the CI gate, merged, recorded the merge and deleted its branch,
the Steward activates the oldest eligible draft in the pool and repeats until
the pool is empty.

## The pool

The v1 pool is the drafts in one workspace:

- `plans.status = 'draft'`,
- the owning session is attached and not detached,
- the plan is not in `steward_deferrals`,
- the plan belongs to the workspace through its session.

The order is `plans.created_at ASC, plans.id ASC`. The id tie-break makes the
order total and deterministic. `updated_at`, priority, title and rowid are not
used because they change.

The pool has no cap. A thousand drafts is a query result, not a scheduling
problem. The Steward reads the oldest one it can admit.

One Steward exists per workspace, and one active plan exists per workspace. The
workspace is the writer boundary.

## The loop

`advanceStewardState(host)` runs once per tick. It is the only Steward writer.

1. Resolve the workspace from `host.workspaceRoot`. If there is no workspace,
   stop.
2. Acquire the lease when it is free or expired, or renew it when this owner
   still holds it. Another valid owner stops the tick.
3. Read `stewardView`. The snapshot is the only input. The loop does not trust
   that it saw an earlier transition.
4. If `steward_state.paused` is set, record `paused` once and stop.
5. Recovery: when `last_plan_id` is null and the slot is active or awaiting
   approval, record `handoff` or `awaiting_approval` from the observed plan, set
   `last_plan_id`, and stop. This is how a crash between activation and the
   decision insert converges.
6. Observe the single slot.
7. Act on the slot using the table below.
8. If the slot is free, call `selectNext`. An empty pool records `pool_empty`.
9. If a run is queued or running in the workspace, record
   `waiting_for_capacity` and stop.
10. Call `submitPlan` for the selected draft. An approval records
    `awaiting_approval`. An auto-accept records `handoff`, sets `last_plan_id`,
    resets `consecutive_failures` and emits `steward.handoff`. A refusal records
    `refused` and increments `consecutive_failures`.
11. Return. One tick never activates two plans.

### The slot table

| Observed slot         | Decision            | Next                                        |
| --------------------- | ------------------- | ------------------------------------------- |
| active, exactly one   | none                | stop; the plan is working                   |
| active, more than one | `multiple_active`   | stop; keep the oldest and signal            |
| blocked               | `waiting`           | stop                                        |
| paused                | `waiting`           | stop                                        |
| awaiting_approval     | `awaiting_approval` | stop; a human must decide                   |
| done and landed       | `landed`            | clear `last_plan_id`, select the next draft |
| done and not landed   | `finish_gap`        | stop with the missing facts                 |
| cancelled             | `abandoned`         | clear `last_plan_id`, select the next draft |
| none                  | none                | select the next draft                       |

The order is active, blocked, paused, awaiting_approval, then the plan named by
`last_plan_id` when it is done or cancelled. Done and cancelled are not active
statuses, which is why `last_plan_id` exists.

### The handoff order

```text
lease -> snapshot -> recovery -> slot -> landed check -> selectNext ->
capacity -> submitPlan -> decision -> steward.handoff event
```

The fence is checked before every decision. A stale token changes zero rows, so
it writes no decision and activates nothing. The lease is the first line; the
fence is the resource-side check. The idempotency key is the observed-facts key
described under the ledger, so a repeated tick converges on one row.

### The tick order

```text
truth -> approvals -> final gates -> finish -> steward -> escalate -> verify -> dispatch
```

The Steward is a phase of the existing tick, not a timer. It runs after the
finish so a merge recorded in this tick is visible, and before escalate, verify
and dispatch so a plan activated here can start in the same tick. The exact
call order is `reconcileTruth`, `autoDecideApprovals`, `runFinalGates`,
`finishReadyPlans`, `advanceStewardState`, `escalateBlockedSteps`,
`verifyPendingSteps`, `dispatchReadySteps`.

### Bootstrap

Steward 1 and Steward 2 are activated manually because the Steward does not
exist until Steward 2 lands. From Steward 3 onward the Steward can hand off the
next draft. The daemon must be reloaded on merged master after a plan merges;
the running process keeps the code it started with.

## The landed predicate

`isPlanLanded(db, ports, planId, baseRef)` is the only proof that a handoff is
safe. It reads the plan, the `plan_finish` record, the latest `plan.merged`
event and the current-version steps. It returns `{ landed: true, missing: [] }`
or `{ landed: false, missing: [...] }`. It never writes.

A plan is landed only when all of these hold:

1. `plans.status = 'done'`.
2. `plans.final_check_status = 'passed'`.
3. `plan_finish.finish_status = 'merged'`.
4. `plan_finish.finish_merge_commit IS NOT NULL`.
5. `plan_finish.finish_merged_at IS NOT NULL`.
6. `plan_finish.finish_branch_deleted_at IS NOT NULL`.
7. A `truth_events` row with `event = 'plan.merged'` and
   `json_extract(payload_json, '$.planId') = planId` exists.
8. The event's `mergeCommit` equals `plan_finish.finish_merge_commit`.
9. Every step in the plan's current version is `done` or `cancelled`.
10. No step is `pending`, `ready`, `running`, `verifying`, `repairing`,
    `blocked`, `unverified` or `stale`.
11. The merge commit is an ancestor of `origin/<base>`.
12. The plan branch exists neither locally nor on `origin`.
13. There is no open pull request for the branch, and the finish record's pull
    request is merged or the pull request is gone.

The finish record is the authority. If the record and the event disagree, the
plan is not landed. The predicate reports the missing fact by name and never
infers it.

The read-only port is `LandedPorts`: `localBranchExists`,
`originBranchExists`, `isAncestor`, `findOpenPr`, `findMergedPr`. `GitPlanRepo`
and `GitHubPullRequestPort` implement those reads. `findOpenPr` uses
`gh pr list --state open`; it never creates or updates a pull request.

### The legacy merge-commit exception

Plan `01M9BG40RRRSCWYV8CSNZ2W504` is done and its finish row says merged. Its
`finish_merged_at` and `finish_branch_deleted_at` are set, and a `plan.merged`
event exists. But:

- `plan_finish.finish_merge_commit` is NULL, and
- the event payload has no `mergeCommit`.

PR #9 did merge at `228dbc13`, and that commit is on master. The predicate does
not read the pull request to fill the missing record. It returns
`missing: ["finish_merge_commit"]`. The plan is historical, not in the active
slot, so it does not block a handoff. New plans carry the complete record.

A Steward built on `done` alone would treat that plan as landed. The predicate
exists to make that mistake impossible.

## Durable state

Migration 31 creates three tables. The SQL lives in
`src/shared/steward-migrations.ts` so the late migration file stays cohesive.

`steward_state` is one row per workspace:

- `workspace_id` primary key, foreign key to `workspaces`,
- `lease_owner`, `lease_expires_at`,
- `fencing_token`,
- `paused` with a `0` or `1` CHECK,
- `consecutive_failures`,
- `last_decision_at`, `last_plan_id`,
- `last_progress_at`, `last_progress_plan_id`,
- `updated_at`.

The two progress columns are a correction to the brief. The brief describes a
dead-man switch but has no place to keep the last observed progress. Without
them the Steward cannot distinguish a long run from a silent stall.

`steward_decisions` is the append-only ledger:

- `id`, `workspace_id`,
- the observed plan, status and finish,
- the chosen plan,
- `action` with a CHECK for every state: `handoff`, `waiting`, `landed`,
  `abandoned`, `finish_gap`, `pool_empty`, `multiple_active`,
  `waiting_for_capacity`, `awaiting_approval`, `refused`, `circuit_open`,
  `paused`, `stalled`,
- `reason`, `fencing_token`,
- `idempotency_key` unique,
- `created_at`.

The ledger is append-only, so it has no `updated_at`. A decision is history, not
a row to edit.

`steward_deferrals` has one row per deferred plan: `plan_id` primary key,
`workspace_id`, `deferred_by`, `reason`, `deferred_at`, `created_at` and
`updated_at`. Deferral moves a plan to the end of the pool without cancelling
it.

The indexes are `ix_steward_state_lease`, `ix_steward_decisions_workspace` and
`ix_steward_deferrals_workspace`.

`stewardView(db, workspaceId, now)` returns the single snapshot the loop reads:
the workspace, every plan in the workspace with its finish facts and merge-event
flag, the current-version step statuses, active leases, queued and running runs,
the Steward state, the last decision and the deferrals. It writes nothing. The
state tables arrive in migration 31, so the view returns no state before that
migration instead of failing a tick.

## The lease, the fence and the ledger

`acquireStewardLease` inserts the state row if it is absent, then runs one
guarded update. The lease is taken only when `lease_owner IS NULL` or
`lease_expires_at < now`. A successful takeover increments `fencing_token`.
`renewStewardLease` extends the lease only while the recorded owner matches.
`releaseStewardLease` clears the owner and expiry, but the expiry remains the
safety net if a process dies without releasing.

`assertFenceToken` is the resource-side check. It runs:

```sql
UPDATE steward_state
SET last_decision_at = ?, updated_at = ?
WHERE workspace_id = ? AND fencing_token = ?
```

`changes = 1` means the token is current. `changes = 0` means the caller is a
paused or superseded owner. A stale token writes no decision and no decision
timestamp. The implementation is named `assertFenceToken` because the project
naming gate rejects a bare `fence` head; the behavior is the brief's
`assertFence`.

`recordDecision` runs in a transaction. It fences first, builds the deterministic
key, inserts with `ON CONFLICT(idempotency_key) DO NOTHING`, and sets
`last_plan_id` only when the action is `handoff` or `awaiting_approval`. It
returns the row and `isInserted`.

The key is:

```text
steward:<workspace>:<action>:<observedPlan>:<observedStatus>:
<observedFinish>:<chosenPlan>:<mergeCommit>:<reasonHash>
```

Waiting and stalled include a minute number in the reason hash, so a long wait
is visible without a row on every tick. All other actions use stable observed
facts, so a repeat is a no-op.

Activation happens before the decision insert. If the process dies between
them, the next tick sees an active or awaiting plan with no `last_plan_id` and
reconstructs the handoff by calling `recordDecision` with the observed plan. A
second replay returns the existing row, so the restart does not duplicate the
handoff.

## Surfaces

`stewardStatus(db, workspaceId, now)` is the one row every surface reads. It
returns `workspaceId`, `state`, `activePlanId`, `activeTitle`, `nextPlanId`,
`draftCount`, `lastHandoffAt`, `lastDecision`, `consecutiveFailures`, `paused`
and `lastMissing`.

The state is `paused` when the flag is set, `blocked` for a circuit, a finish
gap, multiple active plans or a blocked active step, `waiting` for an approval,
capacity, a waiting decision or a waiting finish gate, `driving` for an active
plan, and `idle` when the pool is empty. The row answers three questions without
a click: what the Steward is doing, what it waits on, and whether a human must
act.

The surfaces are:

- `conductor steward status` prints the row.
- `conductor steward run` runs one phase and prints the latest decision.
- `conductor steward pause` and `conductor steward resume` set the flag.
- `conductor steward history` prints the last 50 decisions, newest first.
- `conductor steward defer <plan> --reason <text>` and
  `conductor steward undefer <plan>` move one plan in or out of the pool.
- `conductor.status().steward` and the status card's Steward section render the
  same row.
- `conductor_steward_status`, `conductor_steward_run`,
  `conductor_steward_pause`, `conductor_steward_resume` and
  `conductor_steward_history` call the same application functions.

The command and the tools do not run a second query shape. The card is
read-only and is served by the daemon; it is not a second status model.

## Truth events

Every inserted decision appends one `steward.<action>` truth event:

- `steward.handoff`
- `steward.landed`
- `steward.finish_gap`
- `steward.waiting`
- `steward.pool_empty`
- `steward.multiple_active`
- `steward.waiting_for_capacity`
- `steward.awaiting_approval`
- `steward.refused`
- `steward.circuit_open`
- `steward.paused`
- `steward.stalled`
- `steward.abandoned`

The payload is `{workspaceId, planId, chosenPlanId, mergeCommit, token, key,
reason, missing}`. The event's `commitSha` is the merge commit when the decision
has one. A duplicate idempotency key inserts no ledger row and emits no event.

## Safety thresholds

- **Circuit breaker.** Three consecutive `refused` or `finish_gap` failures set
  `consecutive_failures` to 3, record `circuit_open`, emit
  `steward.circuit_open` once, and stop. Resume clears the counter.
- **Dead-man switch.** `STEWARD_STALL_MS` is 30 minutes. An active or blocked
  plan with no step or run change for that window records `stalled` once per
  30-minute bucket, with the last event and commit. It never kills the plan.
- **Capacity.** A queued or running run, or a busy plan session thread, records
  `waiting_for_capacity` and stops. Backpressure is a state, not an error.
- **Multiple active.** The oldest active plan is kept and `multiple_active` is
  recorded once. The Steward does not hand off while the one-writer rule is
  broken.
- **Finish gap.** A done plan that is not landed records `finish_gap` with the
  exact missing fact and stops. The Steward never changes the plan status to
  make the finish phase pick it up.

Every decision is written under `assertFenceToken`. A stale token changes zero
rows, so a superseded owner writes no decision and activates nothing.

## Post-landing proof

The ten-draft live proof is a post-landing run, not a step inside the plan that
is being stewarded. While a plan is active, the one-active guard correctly
refuses the first proof plan, because the proof would be a second writer in the
same workspace. The full proof therefore runs after Plan 4 lands, when the
workspace has no active plan:

1. Check out merged master.
2. `bun run scripts/steward-proof.ts --run` seeds ten drafts under the second
   attached session and submits only the first.
3. The first proof plan lands end to end. The Steward activates the oldest
   remaining draft with no human activation.
4. `bun run scripts/steward-proof.ts --check` asserts the first plan landed,
   exactly one next plan is active, eight remain draft, one `steward.handoff`
   decision exists and the active plan is the oldest candidate.
5. `bun run scripts/steward-proof.ts --check --cleanup` reports ready when no
   proof pool exists.

The two automatic handoffs already observed, Plan 2 to Plan 3 and Plan 3 to
Plan 4, are the live proof of the core. The full ten-draft proof is the
post-landing proof of the full pool, described here.

## Conflicts found against the code

### (a) `done` is not `active`

A done plan is not in the active set. The brief's "active plan landed" and
"active plan cancelled" rows cannot happen. The loop must remember the plan it
handed off in `steward_state.last_plan_id`, then inspect that plan when it
becomes done or cancelled. The tested files are
`test/steward-restart.test.ts`, `test/steward-handoff.test.ts` and the slot
tests.

### (b) `awaiting_approval` is a slot occupant

When `autoAcceptPlans` is false, `submitPlan` moves the draft to
`awaiting_approval` and requests approval. That plan is no longer active and no
longer a draft. If the Steward does not treat it as the slot occupant, the next
tick selects a second draft and activates it. The slot observer must include
`awaiting_approval` and wait.

### (c) There is no plan-level dependency column and no deferral column

`plans` has no `dependsOnPlans`, and no column records a deferral. Step
dependencies are `steps.depends_on_json`. V1 therefore excludes only deferred,
non-draft and other-workspace plans. Deferral is explicit in `steward_deferrals`.

### (d) Draft branches freeze their base at creation

`createPlan` calls `attachPlanBranch` while creating the draft. `ensurePlanBranch`
records the base and returns early when `base_commit` is already set. Drafts
created together all branch from the same master, so a later plan does not
contain its predecessor's code.

The current plan chain handles this with a first `sync-branch` step that merges
`origin/master`. A true draft pool needs branch creation at activation or an
explicit sync, not an assumption that a draft branch is current.

### (e) One active plan per workspace was not enforced

The schema has no partial unique index on active plans, and `submitPlan` did not
check for another active plan in the workspace. `assertPriorPlansMerged` checks
unmerged branches, which is not the same rule, because two plans can have merged
branches. Steward 2 adds `assertNoOtherActivePlan` to `submitPlan`, the approval
path and `resumePlan`. The guard throws `policy_denied` with `ownerPlanId`, and
the branch gate remains a separate refusal.

### (f) A done-not-landed plan cannot be re-finished by the Steward

`finishCandidates` selects plans with status `active` or `blocked`, a passed
final check, a branch and a base, and no merge event. A plan that is already
`done` is not a candidate. If the Steward sees a done plan that is not landed,
it records `finish_gap` with the exact missing fact and stops. A human fixes the
record. The Steward does not change the plan status to make the finish phase
pick it up.

### (g) A handoff receipt would edit the plan

The brief's handoff receipt writes the previous plan's facts into the next
plan's briefing. That edits the plan, which conflicts with invariant 9, "the
Steward never edits, cancels or deletes a plan." The receipt is deferred to a
separate `steward_receipts` table read by the prompt composer, or it is dropped.

## Deferred

The following are not in the correctness core:

- the handoff receipt. Writing it into the next plan's briefing edits the plan,
  which conflicts with invariant 9. A separate `steward_receipts` table read by
  the prompt composer is the only compatible form, and it is not built.
- speculative preparation. It needs branch creation at activation, or an
  explicit sync, because drafts currently freeze their branch at creation.
- the done-not-landed self-heal. The plan stays visible as `finish_gap`; a human
  fixes the missing record. The Steward does not fake a status change.

## Verified map

- `src/capabilities/truth/adapters/finish-candidates.ts:9` is the finish
  readiness query. It answers "ready to finish", not "finished".
- `src/capabilities/truth/application/plan-finish.ts:70` is `finishPlan`.
- `src/capabilities/truth/application/plan-finish.ts:270` appends the
  `plan.merged` event, whose payload names the merge commit.
- `src/shared/migrations-late.ts:183` creates the `plan_finish` record.
- `src/engine/domain/plan-status.ts:112` is `hasMergeEvent`.
- `src/capabilities/plans/application/plan-lifecycle.ts:451` is `submitPlan`.
- `src/capabilities/runs/application/tick.ts:96` starts the truth pass; the
  finish runs at line 103, the Steward at line 104 and dispatch at line 107. The
  Steward is between the finish and dispatch.
- `src/capabilities/steward/application/advance.ts` is the loop.
- `src/capabilities/steward/application/slot.ts` is the slot observer.
- `src/capabilities/steward/application/state.ts` is the lease, fence and
  ledger.
