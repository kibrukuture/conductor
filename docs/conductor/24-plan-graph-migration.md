# The migration: additive, flagged, and safe for running plans

Status: survey, first program. The highest applied migration is 31 (`steward_state` at `src/shared/migrations-late.ts:254-258`). The new work is 32, 33 and 34 in the same file. Nothing is dropped, nothing is rewritten in place, and no running plan is stopped.

## Order

The order is fixed. Each step is a separate migration with one purpose.

1. **32, plan graph.** `campaigns.mode` with default `serial` and a CHECK for `serial` and `graph`. `plans.cohort` nullable, `plans.graph_priority` default 0, `plans.isolation` default `own-worktree` with a CHECK for `own-worktree` only. `plan_edges` and `plan_claims`, with the active-claim partial index. Indexes on `plan_edges.campaign_id`, `plan_claims.plan_id` and the active claim surface.
2. **33, seats.** The `seats` table from the seat-graph design, with one active seat per plan and one active seat per worktree, plus an index on status.
3. **34, facts.** The `facts` table with author, scope, subject, claim, evidence JSON, confidence, version, supersedes and created_at, unique on author, subject and version, with an index on scope and subject.

Every new column is nullable or has a default. Every foreign key is indexed. Every status column has a CHECK. Every JSON column is TEXT with `json_valid`. The migrations are append-only; the early file is closed history.

## What the backfill does

- Existing plans get `cohort = NULL`, `graph_priority = 0`, `isolation = 'own-worktree'`. They keep their status, branch and base.
- Existing campaigns get `mode = 'serial'`. Nothing about their behavior changes.
- `plan_edges` and `plan_claims` start empty. There is no guessed edge. A guessed edge is worse than no edge.
- `seats` and `facts` start empty.
- The one deliberate backfill is at the serial-to-graph switch, below.

## The feature flag

The flag is `campaigns.mode`, not an environment variable. It is per campaign, durable, and visible in the status view.

- `mode = 'serial'`: the old path. `advanceCampaigns` and the Steward behave exactly as today. The four one-active gates still apply.
- `mode = 'graph'`: `advancePlanGraph` computes the frontier and admits through the existing activation path. The four gates are replaced by claims, and the Steward allows more than one active plan when the claims are disjoint.

A graph campaign with no `plan_edges` is a serial campaign with extra columns. That is the safe default.

## How a serial campaign becomes a graph campaign

The switch is explicit and audited. It is never inferred from a manifest on disk.

1. The campaign must have no `draft`, `awaiting_approval`, `active` or `paused` plan, or the operator must accept that those plans finish under the serial rules.
2. In one transaction, set `campaigns.mode = 'graph'` and write an audit row with the actor and the manifest version.
3. For each plan still active in the campaign, backfill its claims from its branch diff: `git diff --name-only <base>..<branch>` becomes `plan_claims` rows of kind `path`. This is the only way to know a legacy plan's surfaces. If the diff is empty, the plan holds no surface claim; the worktree index still prevents a second writer in its worktree.
4. The running plan is not interrupted. The claims are inserted around it. New admissions see them and wait if they overlap; unrelated plans admit.
5. If the branch diff cannot be read, the switch is refused. Do not guess a wildcard.

A graph campaign becomes serial the same way: set `mode = 'serial'` in one transaction, keep the rows, and let the old path take over. The tables are not dropped.

## Claims without blocking a running plan

This is the part that decides whether the migration is safe.

- Claims are additive. Inserting a claim never changes a plan's status, never pauses a run and never touches a worktree.
- The claim check is advisory for new admissions only. It does not retroactively refuse a plan that is already active.
- A legacy active plan gets claims from its branch diff at the switch. Its own run continues. A new graph plan that overlaps those paths waits and names the holder.
- A legacy plan that is `blocked` or `paused` also gets claims from its branch diff. It keeps them until it merges or is abandoned.
- A plan with no branch diff holds no surface claim. The worktree unique index is still the backstop for one writer.
- Claims are released on `plan.merged` or `plan.abandoned`, never on `done` alone. A finish gap keeps its claims.

The old gates are removed only after the claim check is live and tested. The order is claims first, then the lifecycle gates, then the Steward decision, then the seat resolution. The reverse order produces two writers.

## The base refresh at admission

Every draft branch is created at `createPlan` time (`attachPlanBranch` at `src/capabilities/plans/application/plan-lifecycle.ts:365-374`). By the time the plan is admitted, its dependencies have merged and its base is stale. The Nx program already hit this: a draft cut before the previous plan landed had none of that plan's files.

`refreshPlanBranch` is added to `src/capabilities/truth/application/plan-branch.ts` and called from `submitPlan` before activation:

1. Resolve the current `master` head.
2. If the plan branch has no commits beyond its recorded base, force-update the branch ref to the merge commit of its dependencies, or to `master` when there are none.
3. If the branch has commits, refuse. A branch with work is not a draft; it is a plan in progress.
4. Record the new base on the plan and in the run binding.

A plan with no dependencies is refreshed to `master`. A plan with dependencies is refreshed to the latest dependency merge commit, which is an ancestor of `master` after the merge queue. The refresh is idempotent: a second admission at the same head is a no-op.

## Rollback

The migration is additive, so rollback is a flag, not a schema operation.

- Set `campaigns.mode = 'serial'`. The old path ignores `plan_edges`, `plan_claims`, `seats` and `facts`.
- Stop the graph driver. The serial campaign path resumes.
- Do not drop the tables. A later program may need the rows, and a destructive down migration is a data loss risk with no benefit.
- If the program is abandoned, the tables stay as evidence, exactly as the Nx project files did.

## Tests

| File | Case |
|---|---|
| `test/graph-schema.test.ts` | fresh database, upgrade database, serial default, edge and claim uniqueness, seat uniqueness, fact version uniqueness |
| `test/graph-base.test.ts` | a stale draft branch is moved to master at activation; a branch with commits is refused; a second refresh is a no-op |
| `test/graph-migration.test.ts` | a running serial plan keeps running after the switch; its branch diff becomes claims; an overlapping graph plan waits; an unrelated one admits |
| `test/graph-serial.test.ts` | a serial campaign behaves exactly as before; no graph admission; the four gates still apply |

The acceptance for this step is the document. The code steps run `bun test test/graph-schema.test.ts`, `bun test test/graph-base.test.ts` and `bun run gate`.

## Verification

```
bun test test/graph-schema.test.ts test/graph-base.test.ts test/graph-migration.test.ts
bunx tsc --noEmit
bun run gate
```

The upgrade test opens an existing database at version 31, applies 32 to 34, and proves the serial path still works. The fresh test opens an empty database and proves the same. A migration that only works on a fresh database is not a migration.

## Closeout

Versions 32 to 37 are applied. The upgrade test opens an existing database at
version 31 and applies the graph migrations; the fresh test opens an empty
database. Version 35 adds the contract key, 36 the plan surfaces and 37 the
admission wave. The serial path is unchanged, and no table was dropped.
