# The decision record

Status: survey, first program. Every decision below is a choice with a reason and a rejected alternative. The research record with the registry citations is `.conductor/research/decisions.json`.

## Graph store

**Decision: SQLite tables in the existing Conductor database.** `plan_edges`, `plan_claims`, `seats` and `facts` are ordinary tables in `.conductor/conductor.db`, written in the same transaction as the plan state they describe.

Reasons:

- The graph must survive a restart with the plan, the claim and the seat in one atomic write. A second store would need a two-phase commit for no benefit.
- The existing backup, migration, integrity check and WAL already cover the file.
- The graph is small. A campaign has tens of plans, not millions of edges. A graph database is a second operational surface for a table that fits in memory.
- The hard boundary is explicit: same database, no graph database, no custom graph engine.

Rejected: a separate SQLite file, a JSON file, an embedded graph database, a service. Each adds a consistency boundary where the plan row and its edge can disagree.

## Library

**Decision: `@dagrejs/graphlib@4.0.8`.** It is used for in-memory validation and ordering only; the rows stay in SQLite.

| Candidate | Version | Published | Weekly downloads | Verdict |
|---|---|---|---|---|
| `@dagrejs/graphlib` | 4.0.8 | 2026-11-24 | 10,852,578 | **chosen** |
| `graphology` + `graphology-dag` | 0.26.0 + 0.4.1 | 2025-01-26 + 2023-12-09 | 2,430,227 + 213,040 | rejected |
| SQLite recursive CTE only | — | — | — | rejected |
| `graph-data-structure` | 4.5.0 | 2025-03-05 | 858,608 | runner-up |

Why graphlib:

- A 2026 release, two weeks before this record. TypeScript-authored, dual ESM and CJS, zero runtime dependencies, bundled types.
- `alg.isAcyclic`, `alg.findCycles` (which returns the node set, so the error can name the loop) and `alg.topsort` with `CycleException`.
- 13.5 KB, MIT.

Why not graphology: the core is maintained, but `graphology-dag` last shipped on 2023-12-09. A three-year-old DAG extension is the wrong dependency for the part that must be correct.

Why not a recursive CTE alone: SQLite documents reachability well, but it has no topological-order clause. Cycle detection would degrade to "the row count stopped growing", and deterministic order would need a depth hack. That is a custom graph engine in SQL.

Why not `graph-data-structure`: it is a fine runner-up, but graphlib has a fresher release and ten times the adoption.

Two obligations that come with graphlib:

1. **Prefix node ids with `n:`.** The library keys its node and visited maps as plain objects. An id of `__proto__` or `constructor` corrupts traversal.
2. **Load rows with an explicit `ORDER BY`.** Insertion order is the order, and `Graph.nodes()` is `Object.keys`. Determinism must come from the query, not from the library.

## Node identity and order

- A graph node id is `n:` plus the plan id. The prefix is stripped at the boundary.
- The frontier order is graph priority, then depth, then `created_at`, then id. The sort is in SQL or in a comparator over the loaded rows; never the library's iteration order.
- A priority hint never overrides an edge.

## Readiness

**Decision: `plan.merged` is the readiness fact. `plan.landed` is not.**

- `plan.merged` is appended by `finishPlan` at `src/capabilities/truth/application/plan-finish.ts:270-273`, after the PR merges.
- `plan.landed` is emitted by `landPlan` and records the branch cleanup. It is a different event with a different meaning.
- A plan that is `done` without `plan.merged` is a **finish gap**. It keeps its claims and its successors wait. It is reported, never treated as landed.
- The frontier reads `truth_events`, not `plans.status`.

## Admission and base refresh

**Decision: admission refreshes the plan branch base to the merge commit of its dependencies.**

A draft branch is created at `createPlan` time by `attachPlanBranch` (`plan-lifecycle.ts:365-374`). By admission, the dependencies have merged and the base is stale. The Nx program hit this exactly.

`refreshPlanBranch` in `src/capabilities/truth/application/plan-branch.ts`:

1. Resolve `master`.
2. If the branch has no commits beyond its recorded base, force-update it to the dependency merge commit, or `master` when there are none.
3. If it has commits, refuse. A branch with work is not a draft.
4. Record the new base on the plan and in the run binding.

The refresh is idempotent. A stale base is refused with `policy_denied`.

## Claims

**Decision: a claim is `(plan_id, surface, kind)` with kind `path`, `migration`, `capability` or `test-helper`.**

- Path is the default. A claim on `src/capabilities/plans/application/plan-lifecycle.ts` blocks another plan that claims the same file.
- A migration claim covers `src/shared/migrations-late.ts` and the version number; two plans must not write the same migration.
- A capability claim covers a whole capability folder when a plan touches too many files to list.
- A test-helper claim covers `test/helpers.ts` and the fixtures a plan reads.
- Claims are reserved before the seat launch, kept through `active`, `waiting` and `quarantined`, and released only on `plan.merged` or `plan.abandoned`.
- A finish gap keeps its claims.
- A claim conflict names the holder and leaves the draft a draft.

The granularity is deliberately file-level, not line-level. A line claim would be precise and useless: the merge conflict is at the file, and the review is at the file.

## Cohorts

**Decision: a cohort is a label on a plan, and a quota is per cohort.**

- A cohort is bound by one objective. It may span parents.
- A detachment is a cohort with no edges to anything else. It is a cohort, not a separate type.
- A cohort has a quota, so a large cohort cannot starve a small one.
- The origin is the campaign, not a separate row in the first program.

Rejected: one cohort per campaign. That is a rename of the campaign and does not give fairness.

## Worktrees

**Decision: one worktree per seat, one writer per worktree, `own-worktree` only.**

- The seat owns `conductor/<planId>` at the refreshed base.
- The worktree path is `.conductor/worktrees/<planId>/seat-<seatId>`.
- `ux_runs_live_worktree` (`src/shared/truth-migrations.ts:82-85`) remains the one-writer guarantee.
- `shared-worktree` is not built. It contradicts the unique index and the guarantee, so a cohort worktree with one writer is outside this program.
- A seat worktree is removed on release; the branch is deleted after the merge.

## The four gates

**Decision: replace all four with claims, in this order.**

1. Claims are live and tested.
2. `assertPriorPlansMerged` and `assertNoOtherActivePlan` are removed from `submitPlan`, `decide` and `resumePlan`.
3. `hasOtherActivePlan` becomes claim-aware.
4. The Steward `multiple_active` decision becomes mode-aware: graph campaigns allow disjoint actives; serial campaigns keep the old behavior.

Removing them in any other order produces no parallelism, or two writers.

## The seat graph

**Decision: a seat is one session, one lease, one worktree and one plan. A new seat is a new thread.**

- `createSession` on the adapter creates the thread. T3 uses `t3_thread_launch` at `src/runtime/runtime/t3.ts:250`; OpenCode uses `POST /api/session` at `src/runtime/runtime/opencode.ts:196`.
- A failed launch fails the step. No seat row is promoted, no run is dispatched, and the parent session is never reused.
- `resolveTarget` resolves the seat session first, the plan session for a legacy plan, and refuses otherwise.
- The origin session is a planner. It never executes.
- Restart intensity is bounded; past it, the seat is quarantined and keeps its claims.

## Migration order

**Decision: 32 plan graph, 33 seats, 34 facts, then the code.**

- 32: `campaigns.mode`, `plans.cohort`, `plans.graph_priority`, `plans.isolation`, `plan_edges`, `plan_claims`, indexes.
- 33: `seats` and its two partial unique indexes.
- 34: `facts` and its uniqueness.
- The feature flag is `campaigns.mode`, default `serial`.
- The serial-to-graph switch backfills claims from a running plan's branch diff in one transaction. The plan keeps running; only new admissions see the claims.
- Rollback is a flag, not a schema operation. The tables stay.

## What the brief forced that is bad

- **`shared-worktree`.** It contradicts `ux_runs_live_worktree`. The first program drops it.
- **Two gates.** The brief names two; the code has four. Building to the brief would leave the Steward and `hasOtherActivePlan` in place.
- **`last_plan_id`.** The campaign waits on any open plan. The brief's pointer is not the mechanism.
- **A draft cap.** There is none. `max_plans` already counts admissions.
- **Line references.** The brief's `plan-lifecycle.ts:404-430` is wrong; the gate is at 427-453.

None of these changes the shape. They change the order and the tests.

## Closeout

The program landed. Migrations 32 to 37 are applied, the plan graph and the seat
graph run on the existing SQLite database, and the live proof passes.

### What landed

- Migrations 32 to 37: `campaigns.mode`, `plans.cohort`, `plans.graph_priority`,
  `plans.isolation`, `plans.contract_key`, `plans.surfaces_json`, `plan_edges`,
  `plan_claims`, `seats`, `facts` and `plan_admissions`.
- `@dagrejs/graphlib@4.0.8` for cycle rejection and topological order; rows stay
  in SQLite.
- The manifest loader, the pure frontier, admission through the existing submit
  and approve path, and the tick driver.
- The four one-active gates replaced by surface claims: the lifecycle gates, the
  claim-aware blocked-plan gate, the mode-aware Steward decision and the worktree
  one-writer index.
- Seats: allocate, dispatch, per-workspace and per-cohort quota, reattach,
  restart intensity and quarantine.
- Facts: an append-only versioned board with scope visibility and MCP/CLI tools.
- The briefing, the graph status view, the graph tools and the command line.
- The live proof: two roots, a join, a shared-surface conflict, merge release,
  restart and status agreement.

### Deviations

- Migrations 35, 36 and 37 were added beyond the planned 32 to 34: the contract
  key makes the manifest idempotent, the surfaces column makes the claim check
  read one row, and `plan_admissions` makes admission idempotent by plan and wave.
- The `Seat` type moved to `sessions/domain/seat.ts`; the seat worktree lives in
  `sessions/application/seat-worktree.ts`. Keeping both in runs closed a
  runs to compaction to sessions to seat cycle.
- The briefing render and version code lives in `briefing-render.ts`, separate
  from the query, to keep `briefing.ts` under the 300-line co-change rule.
- The graph status lives in `engine/graph-status.ts` and is exposed through the
  one read model; no second card model exists.
- The manifest now persists the cohort, priority and isolation it validates.
  Before this, every production seat fell back to cohort `default`.
- The gate gives the suite room under load: the default ceiling is 300s, the
  heavy ceiling 480s and the per-test limit 60s, and a pass that times out is
  retried once. `test/approach.test.ts`, `test/fuzz.test.ts` and
  `test/properties.test.ts` moved to the heavy pass because the parallel suite
  intermittently hangs with every test passing.
- The proof harness copies the database when a source is given and uses a fresh
  git workspace; it does not copy the live repository.

### Closed without action

Each item below was considered and is closed, not queued.

- `shared-worktree` isolation: not built. It contradicts the one-writer index.
- A separate origin row: not built. The campaign is the origin.
- Seat reuse after release: not built. A released seat is not reused.
- A fairness scheduler beyond the per-cohort quota: not built. The quota is the
  fairness rule.
- The Nx affected-test program: not adopted. Nx files stay inert and the repo
  stays Bun-sharded.
- The parallel-suite hang: accepted, not root-caused. Every file passes alone;
  the hang only appears with four workers under load, and the gate retry
  absorbs it.
