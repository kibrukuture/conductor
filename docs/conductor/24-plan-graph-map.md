# The plan graph and the seat graph: what exists, what is missing

Status: survey, first program. This is the map the later plans consume. It is checked against the code, not against the brief's summaries.

Method: read the brief, then the plan lifecycle, campaign lifecycle, schema, migrations, truth, dispatch, worktree, prompt composition, MCP, CLI and the tests. Every line reference below was read in this workspace.

## The manual precedent, and why it rotted

`docs/conductor/23-next-master-plan.md:41-60` dispatches four plans by hand: Plan 1 active, Plans 2 to 4 drafts, each successor submitted and activated after the predecessor lands. The pattern was right. The driver was missing.

It rotted for five reasons:

1. No admission driver. The Steward activates the oldest eligible draft, one at a time, and has no notion of an inter-plan edge.
2. The global prior-merge gate (`assertPriorPlansMerged`) made every plan wait for every earlier branch, so the chain was the only safe move even where the plans were independent.
3. No surface claims. Without a claim, two plans could not prove they were disjoint, so serializing was the only defensible choice.
4. No seat graph. Every plan reused one conversation, so even independent plans could not run at once.
5. A blocked plan stopped the chain. There was no rule that an unrelated ready plan may still admit, and no finish-gap distinction between `done` and `plan.merged`.

The four plans are now blocked or unverified. The pattern did not fail because it was wrong. It failed because a human was the scheduler.

## Terms

| Term | Existing mechanism | Gap | Risk |
|---|---|---|---|
| origin | none. `parent_plan_id` at `src/shared/migrations-late.ts:104` is the only hierarchy | no root, no owner tree, no planner of record | "origin" is a new concept, not a rename |
| node | `plans` and `steps`; `parent_step_id`, `child_plan_id` at `migrations-late.ts:105-107` | delegation is step to child plan, one level | node-to-plan mapping is ambiguous |
| line | none | no ancestry query beyond `isPlanOnPath` at `src/engine/domain/plan-status.ts:39-46` | a line cannot be named today |
| peer | none | no relation | — |
| cohort | none | no grouping column on plans or campaigns | — |
| detachment | none | no edge-free cohort | — |
| leaf | none | no position | — |
| planner | `proposePlan` at `src/capabilities/plans/application/plan-draft.ts:29-99` | one fenced JSON plan per turn | cannot emit a manifest of plans |
| coordinator | none | no cohort owner | — |
| executor | `dispatchStep` at `src/capabilities/runs/application/dispatch-step.ts` | one step at a time on one session | — |
| seat | `sessions` and `leases` at `src/shared/migrations-early.ts:20-56`; one active lease per session at `:53` | one session per plan, `plans.session_id` is `NOT NULL` at `:77` | the lease is the seat lock; the seat itself is missing |
| contract | step acceptance plus `final_check_json` (V3) | no plan-level contract row, no budget, deadline or reporting duty | acceptance can pass while the plan is broken |
| briefing | `composePrompt` at `src/agent/prompt.ts`, `prompt-composition.ts` | no graph, board, peer or claim fields | a newborn knows the step, not the situation |
| board | none. Closest are `truth_events` at `src/shared/truth-migrations.ts:60-78` and `memories` (V13) | no scoped, versioned fact table | — |
| fact | `truth_events` is append-only with a hash chain | no scope, version or supersedes; `plan.merged` is read as a fact at `plan-status.ts:158-165` | facts and events are conflated |
| claim | worktree claim at `src/capabilities/runs/application/worktree.ts:82-95` and `ux_runs_live_worktree` at `truth-migrations.ts:82-85` | no surface, path or capability claim | duplicate work is certain without one |
| report | escalation only, `src/capabilities/plans/application/escalation.ts` | no upward report at settlement | — |
| directive | approvals, scoped to a plan | no downward change to a contract | — |
| escalation | `escalation.ts` and approvals | no one-level rule | — |
| settlement | `plan.status='done'` gated on merge at `plan-status.ts:145-150`; `plan.merged` at `plan-finish.ts:270-273` | good; reuse it | `done` and landed are easy to confuse |
| quarantine | `blocked` plus the Steward circuit at `steward/advance.ts` | no restart-intensity budget | — |
| wave | none | no admission batch | — |
| program | `campaigns` at `src/shared/migrations-late.ts:25-39` | no `mode` | — |
| plan graph | none. Only the intra-plan step DAG | no inter-plan edges at all | the brief is right here |
| edge | `depends_on_json` on steps only, `migrations-early.ts:110` | no plan-to-plan edge | — |
| surface | none | no paths, migrations or capabilities | — |
| frontier | none | no readiness query | — |
| admit | `submitPlan` at `src/capabilities/plans/application/plan-lifecycle.ts:499-532` | admission equals submit, gated by two workspace-wide checks | — |
| defer | `deferStewardPlan` at `src/capabilities/steward/application/deferrals.ts:12` | a different meaning: hide a plan from the Steward | the name collides; the graph's defer must be its own state |
| land | `landPlan` at `src/capabilities/truth/application/land-plan.ts:170-354` emits `plan.landed`; `finishPlan` emits `plan.merged` | two events, distinct roles | do not collapse them |

## The four one-active gates

The brief names two. The code has four. Removing one is not enough.

1. `assertPriorPlansMerged` at `plan-lifecycle.ts:427-453`, called at `:504` and `:250`. Workspace-wide, git-backed by `branchIsMerged:408-420`.
2. `assertNoOtherActivePlan` at `plan-lifecycle.ts:460-478`, called at `:503`, `:251` and `:552`. This alone forbids two active plans.
3. `hasOtherActivePlan` at `src/engine/domain/plan-status.ts:48-70`. It stops `evaluatePlan` reopening a blocked plan while another is active.
4. The Steward's `multiple_active` decision at `src/capabilities/steward/application/advance.ts:121-163`. It actively blocks extra actives every tick.

The brief's line references are wrong: `assertPriorPlansMerged` is 427-453, not 404-430. The campaign wait at `src/capabilities/campaigns/application/campaign-lifecycle.ts:100-109` keys on **any** open plan, not `last_plan_id`; `last_plan_id` is written at `plan-draft.ts:167` and never read there.

## The seat blockers

1. `resolveTarget` at `src/capabilities/runs/application/dispatch-target.ts:27-34` maps a step to the first attached session of the adapter in the workspace, ignoring `plan.session_id`. Two plans on one adapter collapse to one conversation. This is the real multi-seat blocker, not `plans.session_id`.
2. `plans.session_id` is `NOT NULL` (`migrations-early.ts:77`) and `createPlan` requires an attached, non-detached session (`plan-lifecycle.ts:295-299`). Drafts therefore share the origin session; a seat must bind the work session separately.
3. `ux_runs_live_worktree` (`truth-migrations.ts:82-85`) allows one live run per worktree. A shared worktree is impossible without dropping it. Do not drop it.
4. The concurrency caps are `budgets.workspace.maxConcurrent` and `budgets.day.maxConcurrent` in `conductor.json`, enforced at `dispatch-checks.ts:100-116`, plus the unused `daemon.maxConcurrent`. There are three caps, not one.

## Schema and migrations

- The chain is `EARLY_MIGRATIONS` 1-7 (`migrations-early.ts:336-344`) plus `LATE_MIGRATIONS` 8-31 (`migrations-late.ts:13-259`). The highest is 31 (`steward_state`, `:254-258`). Version 28 is absent.
- `plans`: `migrations-early.ts:75-88`, plus V3 `:298-302`, V14 `:104-107`, V24 branch and base at `truth-migrations.ts:99-103`, V27 finish at `:170-178`.
- `campaigns`: `migrations-late.ts:25-39`; `plans.campaign_id` at `:41-42`.
- `truth_events`: `truth-migrations.ts:60-78`.
- New work goes in `migrations-late.ts` as version 32 and later. `plan_edges`, `plan_claims`, `campaigns.mode` and `seats` are the additions. `facts` is version 34.

## Lifecycle paths

- Create: `createPlan` at `plan-lifecycle.ts:282-357`, then `createPlanRow`, then `attachPlanBranch:365-374`.
- Submit: `submitPlan:499-532` increments `plan_count` at `:511-515`, then auto-accepts and activates at `:516-521`.
- Activate: `activatePlan` in the engine domain, called from `submitPlan:518` and `decide:254`.
- Finish: `finishPlan` at `plan-finish.ts:70` appends `plan.merged` at `:270-273`; `evaluatePlan` moves the plan to `done` at `plan-status.ts:145-150`.
- Land: `landPlan:170-354` emits `plan.landed`.
- Claim and release: `claimWorktree` and `deleteRunWorktree` at `worktree.ts:82-95,258-274`.

There are no inter-plan edges today.

## Surfaces

- MCP: `conductor_status` at `src/app/mcp/tools-observability.ts:6`; `conductor_plan_create` at `:132`; `conductor_plan_propose_turn` at `:160`; the plan tools at `tools-plans.ts:41-121`; approvals at `:144-166`. There is no campaign or graph tool.
- CLI: `conductor status` at `commands-session.ts:15`; `plan` at `commands-plan.ts:28-121`; approvals at `:219-231`; `why` at `:231`; `campaign start|list` at `commands-system.ts:30-55`. There is no `campaign graph`.

## Where the brief is wrong

- The line references are stale: `assertPriorPlansMerged` is 427-453, and the `max_plans` check is `campaign-lifecycle.ts:67`, not `:68`.
- The campaign waits on any open plan, not `last_plan_id`.
- `plan-draft.ts:165` does not increment `plan_count`; `plan-lifecycle.ts:511-515` does.
- Correction 1 describes a draft cap that does not exist. `max_plans` is already an admission budget; `plan_count` moves only in `submitPlan`.
- Removing the global prior-merge gate alone produces **no parallelism**. The other three gates still hold, and the Steward actively blocks a second active plan.
- `shared-worktree` isolation contradicts `ux_runs_live_worktree`. The first program uses `own-worktree` only.
- "Removing the merge gate will produce two writers in one file" is the wrong fear. The worktrees are separate directories and the branch ref is per plan. The real damage is a semantic merge conflict at `landPlan`, plus the other gates making parallelism impossible.
- Unlimited drafts does not need a thousand attached sessions. One origin session can own every draft; the seat binds the work session at admission. The brief never says this.

## What the later plans change

1. Migrations 32-34: `campaigns.mode`, `plans.cohort`, `plans.graph_priority`, `plans.isolation`, `plan_edges`, `plan_claims`, `seats`, `facts`.
2. A graph store with `@dagrejs/graphlib@4.0.8` for cycle rejection and topological order; rows stay in SQLite.
3. A manifest loader, a pure frontier, admission through the existing submit and activate path, and a tick driver.
4. The four gates replaced by surface claims, with the Steward mode-aware.
5. Seats: one session, one lease, one worktree and one plan; a failed launch fails the step and never reuses the parent.
6. Facts, the briefing, the one plan view, the command line and the tool surface.
7. A live proof with two roots in two worktrees, a join, a claim conflict, a restart and status agreement.

## Open questions

- Whether the origin should be a real row or the campaign row. The plans assume the campaign is the origin; a separate origin row is deferred.
- Whether a settled seat can take a new contract. The first program releases it; reuse is later.
- Whether `shared-worktree` is ever worth the lost one-writer guarantee. Not in this program.

## Closeout

The gaps in this map are closed. The plan graph, the seat graph, the claim
gates, the facts board, the briefing, the status view and the live proof all
landed on the existing SQLite database. The four one-active gates are gone; the
serial path keeps its old behavior through the Steward and the day budget.
Deferred: a separate origin row, seat reuse after release and
`shared-worktree`. See `24-plan-graph-decisions.md` for the full record.
