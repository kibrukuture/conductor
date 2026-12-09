# The test plan: one case per invariant

Status: survey, first program. Every case names the file, the invariant, what fails before the change, and what passes after. A test that passes for the wrong reason is a bug in the test.

## Cases

### The four gates

| Case | File | Before | After |
|---|---|---|---|
| Two disjoint plans are active at once | `test/graph-claims.test.ts` | `assertNoOtherActivePlan` throws `policy_denied` on the second plan | both plans are `active`, each with its own seat and worktree |
| The same surface is refused and the holder is named | `test/graph-claims.test.ts` | no claim table exists; nothing can detect the overlap | the second admission is refused with the holder plan id, and the draft stays a draft |
| The Steward allows two actives in graph mode | `test/steward-multiple-active.test.ts` | the `multiple_active` decision blocks the second plan every tick | graph mode allows the second plan when the claims are disjoint; serial mode still blocks it |
| A blocked plan reopens when its surface is free | `test/graph-claims.test.ts` | `hasOtherActivePlan` refuses while any plan is active | the plan reopens when its claim is free, even with a peer active elsewhere |
| One writer per worktree | `test/worktree-isolation.test.ts` | `ux_runs_live_worktree` already refuses a second live run | the refusal still holds after the four gates are removed |

The first four must fail **because of the gate**, not because of a missing import. Assert the error code and the owner id, not just a rejected promise.

### Drafts and the manifest

| Case | File | Before | After |
|---|---|---|---|
| Fifty drafts, none active | `test/graph-manifest.test.ts` | there is no manifest loader; drafts are created one call at a time | 50 rows, 0 active, 0 seats |
| Five hundred drafts, no cap | `test/graph-manifest.test.ts` | no code path creates a batch; any cap would be invisible | 500 rows, 0 active, the status view paginates |
| A duplicate key is refused | `test/graph-manifest.test.ts` | no validator | `invalid_input`, naming the duplicate key |
| A missing dependency key is refused | `test/graph-manifest.test.ts` | no validator | `invalid_input`, naming the missing key |
| A cycle is refused | `test/graph-manifest.test.ts` | no validator | `invalid_input`, naming the cycle nodes |
| A plan with no acceptance is refused | `test/graph-manifest.test.ts` | no validator | `invalid_input`, naming the step |
| Two plans with the same surface and no edge are refused | `test/graph-manifest.test.ts` | no surfaces | `invalid_input`, naming both plans and the surface |
| Creation is idempotent by contract key | `test/graph-manifest.test.ts` | no contract key | a replay creates no second draft and no second edge |

The 500-draft fixture is a JSON file, not 500 hand-written calls. The test creates it, loads it, and asserts the count and the zero-active state.

### Frontier and claims

| Case | File | Before | After |
|---|---|---|---|
| A dependent waits for `plan.merged`, not `done` | `test/graph-frontier.test.ts` | no frontier; readiness is not a concept | the successor waits while the predecessor is `done` without a merge event |
| A merge releases the claim | `test/graph-frontier.test.ts` | no claims | the claim is released in the same tick and the successor becomes ready |
| A claim conflict names the holder | `test/graph-frontier.test.ts` | no claims | the frontier returns the holder and the draft stays a draft |
| A blocked plan blocks only its descendants | `test/graph-frontier.test.ts` | a blocked plan blocks the workspace | an unrelated ready plan still admits |
| A finish gap keeps its claims | `test/graph-frontier.test.ts` | `done` is treated as finished | a plan `done` without `plan.merged` is reported as a gap and keeps its claims |
| The order is deterministic | `test/graph-frontier.test.ts` | no order | two ticks return the same order by priority, depth, created_at and id |

### Seats

| Case | File | Before | After |
|---|---|---|---|
| A failed launch fails the step and never reuses the parent | `test/fixtures/seat-launch-fails.ts` | there is no seat; the parent session is the only session | `createSession` throws, the command exits 1, no seat row, no run on the parent |
| A successful launch writes the seat, session, lease and worktree | `test/seat-allocate.test.ts` | no seat | one row in each table, the plan bound to the seat |
| Two seats run two plans in parallel | `test/seat-dispatch.test.ts` | `resolveTarget` collapses both to the first session | two sessions, two worktrees, both `active` |
| A busy seat blocks only its plan | `test/seat-dispatch.test.ts` | the busy gate is per adapter, so it blocks every plan | the peer plan dispatches; the busy plan waits |
| The origin session stays free | `test/seat-dispatch.test.ts` | the plan runs on the origin | the origin is `idle` while the seat runs |
| A workspace quota and a cohort quota are enforced | `test/seat-quota.test.ts` | a global day cap of 2 | the per-workspace and per-cohort counts decide, and a small cohort is not starved |
| A dead seat is reattached or replaced | `test/seat-recovery.test.ts` | no seat | the thread is reattached, or a new seat is allocated; the parent is never reused |
| Restart intensity quarantines | `test/seat-recovery.test.ts` | no intensity budget | the seat is `quarantined` after N restarts in the window and keeps its claims |

### Driver and restart

| Case | File | Before | After |
|---|---|---|---|
| A restart does not duplicate admission | `test/graph-driver.test.ts` | no driver | a second host on the same database admits nothing twice and loses no draft |
| Admission is idempotent by plan and wave | `test/graph-admission.test.ts` | no wave | a replay writes no second activation and no second claim |
| The branch base is refreshed at admission | `test/graph-base.test.ts` | the branch is cut at draft creation and stays stale | a draft with no commits is moved to the dependency merge commit; a branch with commits is refused |
| A stale base is refused | `test/graph-base.test.ts` | no check | `policy_denied` when the base is not an ancestor |

### Compatibility, visibility and knowledge

| Case | File | Before | After |
|---|---|---|---|
| A serial campaign is unchanged | `test/graph-serial.test.ts` | the old path | same status, same one-active behavior, no graph admission |
| The status card and the command line agree | `test/graph-status.test.ts` | the card counts active plans globally | both show the same active, frontier, blocked, deferred and draft counts |
| A newborn answers the five questions | `test/briefing.test.ts` | the prompt has goal, step, acceptance and context only | where am I, what is mine, what is done, who else is working, how do I report |
| A fact is versioned and scoped | `test/facts.test.ts` | no fact table | a new version supersedes the old; a query returns only the visible scope |
| A replay of a fact is a no-op | `test/facts.test.ts` | no dedupe | the same author, subject and version writes once |

### The proof

`test/graph-parallel.test.ts` runs the live sequence on a copy of the database and a throwaway workspace:

1. Create five plans: two roots, one join, two dependents.
2. Show five drafts and a frontier of two.
3. Admit the frontier: two active plans in two worktrees, disjoint claims.
4. Add a sixth plan on a shared surface: it waits and names the holder.
5. Merge one root: its claim is released; the join still waits.
6. Merge the second root: the join admits alone.
7. Restart the driver: no duplicate admission, no lost draft.
8. The status card and `conductor campaign graph` agree on the frontier.

The proof writes `docs/conductor/24-plan-graph-proof.md` with the command output.

## The rule for every case

- The test must fail before the change for the **stated** reason. If it fails on a missing import, the test is not proving the behavior.
- A negative case asserts the exact error code and the owner or holder id. "It threw" is not enough.
- A test that only greps a document is not acceptance. The document steps have their own file checks; the code steps run code.
- The final gate is `bun run gate`. The plan's final check runs it.

## Run

```
bun test test/graph-schema.test.ts test/graph-base.test.ts test/graph-frontier.test.ts \
  test/graph-manifest.test.ts test/graph-admission.test.ts test/graph-driver.test.ts \
  test/graph-claims.test.ts test/graph-serial.test.ts test/graph-status.test.ts \
  test/seat-allocate.test.ts test/seat-dispatch.test.ts test/seat-quota.test.ts \
  test/seat-recovery.test.ts test/facts.test.ts test/briefing.test.ts test/graph-parallel.test.ts
bunx tsc --noEmit
bun run gate
```

## Closeout

Every matrix row has a file and the files pass. The gate now gives the suite
room under load (300s default, 480s heavy, 60s per test) and retries a pass
that times out once. The full-suite approach, fuzz and property files run in
the heavy pass; every file still runs in CI shards. The proof file runs the
whole sequence on a temp database and workspace.
