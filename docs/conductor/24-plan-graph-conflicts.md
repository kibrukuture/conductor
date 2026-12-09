# The conflicts: every assumption that serializes Conductor

Status: survey, first program. This is the list the plan graph and the seat graph must remove. It is deliberately blunt. A conflict that is softened here becomes a stall in production.

## Gates

There are **four** one-active-plan gates, not two. Removing one changes nothing.

1. **`assertPriorPlansMerged`** at `src/capabilities/plans/application/plan-lifecycle.ts:427-453`. Called from `submitPlan` at `:504` and from `decide` at `:250`. It scans every plan in the workspace whose status is `active`, `blocked`, `paused` or `done`, and refuses if any branch is not merged and not abandoned. It is workspace-wide, not surface-wide. A plan that touches nothing in common with an earlier plan still waits. This is the biggest source of linearity.
2. **`assertNoOtherActivePlan`** at `plan-lifecycle.ts:460-478`. Called from `submitPlan` at `:503`, from `decide` at `:251`, and from `resumePlan` at `:552`. It refuses a second `active` plan in the workspace, regardless of surfaces. This is the cap the program removes.
3. **`hasOtherActivePlan`** at `src/engine/domain/plan-status.ts:48-70`. It stops `evaluatePlan` from reopening a blocked plan while another plan is active. Even after the first two are gone, a repaired plan cannot come back while a peer runs.
4. **The Steward `multiple_active` decision** at `src/capabilities/steward/application/advance.ts:121-163`. The Steward runs every tick and actively resolves extra actives, blocking them. This is not a passive check. Removing the lifecycle gates while this runs produces no parallelism.

The brief names the first two only. That is the most important correction in this document.

## Concurrency caps

There are **three** caps, not one.

1. `budgets.workspace.maxConcurrent` in `conductor.json`, default 2, enforced by `checkBudget` at `src/capabilities/runs/application/dispatch-checks.ts:100-116`.
2. `budgets.day.maxConcurrent` in `conductor.json`, default 2, the same enforcement path. The dispatch counts every `running` or `uncertain` run in the workspace.
3. `daemon.maxConcurrent` in `conductor.json:86`, default 2. It is in the config type at `src/shared/config-types.ts:109` but is not read by the dispatch path. It is a trap: changing it does nothing.

The real cap is the day and workspace budget. A graph campaign needs a per-workspace and per-cohort seat quota, and the old keys must keep working for serial campaigns.

## Seat collapse

**`resolveTarget`** at `src/capabilities/runs/application/dispatch-target.ts:27-34` maps a step to the **first attached session of the adapter in the workspace**, ignoring `plan.session_id`. Two plans on the same adapter collapse to one conversation. This is the real multi-seat blocker. Changing `plans.session_id` does not fix it.

The order must become: the plan's active seat session, then the plan's own session for a legacy plan, then refuse. Never "the first attached session of this adapter".

## Worktree

**`ux_runs_live_worktree`** at `src/shared/truth-migrations.ts:82-85` allows one live run per worktree path. `claimWorktree` at `src/capabilities/runs/application/worktree.ts:82-95` enforces it in the same transaction. This is the one-writer guarantee. Do not drop it to fake a shared worktree.

`shared-worktree` isolation in the brief contradicts this index. The first program uses `own-worktree` only. A cohort worktree with one writer is a later change and needs its own proof.

## Session binding

**`plans.session_id` is `NOT NULL`** at `src/shared/migrations-early.ts:77`. **`createPlan` requires an attached, non-detached session** at `plan-lifecycle.ts:295-299`. Drafts therefore share the origin session. A seat must bind the work session separately; `plans.session_id` is not changed.

The brief's "unlimited drafts needs a thousand attached sessions" fear is wrong. One origin session owns every draft. The seat is allocated at admission, not at draft creation.

## Campaign assumptions

1. **One active campaign per session** at `src/capabilities/campaigns/application/campaign-lifecycle.ts:30-36`, backed by the partial unique index `ux_campaigns_active_session` at `src/shared/migrations-late.ts:164-167`. That is fine for seats, but it is not one campaign per workspace.
2. **The campaign waits on any open plan** at `campaign-lifecycle.ts:100-109`: `draft`, `awaiting_approval`, `active` or `paused`. The brief says `last_plan_id`; that is false. `last_plan_id` is written at `plan-draft.ts:167` and never read there. A graph campaign must not wait on a draft it did not just create.
3. **`max_plans` is already an admission budget** at `campaign-lifecycle.ts:67`, and `plan_count` moves only in `submitPlan` at `plan-lifecycle.ts:511-515`. There is no draft cap to remove. Correction 1 in the brief describes a bug that does not exist.
4. **The planner emits one plan per turn** at `plan-draft.ts:29-99`. A graph needs a manifest of plans and edges, not one plan.

## Status and tools

- The status view counts `plans WHERE status='active'` globally at `src/engine/status-surface.ts:41`. There is no per-cohort dimension and no frontier.
- There are **no campaign tools** in the MCP surface. `conductor_plan_create` exists at `src/app/mcp/tools-observability.ts:132`; `conductor_plan_propose_turn` at `:160`; the plan tools at `tools-plans.ts:41-121`. No `conductor_campaign_*` and no `conductor_graph_*`.
- The CLI has `campaign start|list` at `src/app/cli/commands-system.ts:30-55`, not `campaign graph`.

## What happens if you remove only one gate

- Remove only `assertPriorPlansMerged`: `assertNoOtherActivePlan` still refuses the second active plan. No parallelism.
- Remove both lifecycle gates: the Steward `multiple_active` decision blocks the second plan on the next tick. No parallelism.
- Remove the Steward decision too: `hasOtherActivePlan` still refuses to reopen a blocked plan, and `resolveTarget` sends both plans to the first session, so the second plan waits on the same thread. No parallelism.
- Remove all four and leave `resolveTarget`: two plans share one conversation. The second plan's prompt stacks or is refused. This is the worst outcome: the gates are gone, the safety is gone, and the work still serializes.

The removal order is fixed: claims first, then the lifecycle gates, then the Steward decision, then the seat resolution. Never the reverse.

## What the plans change

1. `plan_edges`, `plan_claims`, `seats`, `facts`, and `campaigns.mode` in migrations 32-34.
2. A frontier that requires `plan.merged`, not `status='done'`, and refuses an overlapping claim.
3. Admission through the existing `submitPlan` and `activatePlan` path, with a base refresh.
4. The four gates replaced by surface claims, with the Steward mode-aware.
5. `resolveTarget` resolving the seat session first.
6. A per-workspace and per-cohort seat quota replacing the day and workspace refusal for graph campaigns.
7. A failed child launch fails the step and never reuses the parent.

## Test cases

| Case | File |
|---|---|
| Two disjoint plans active at once | `test/graph-claims.test.ts` |
| Same surface refused, holder named | `test/graph-claims.test.ts` |
| Blocked plan does not block an unrelated ready plan | `test/graph-frontier.test.ts` |
| Steward allows two actives in graph mode, not serial | `test/steward-multiple-active.test.ts` |
| Two writers in one worktree refused | `test/worktree-isolation.test.ts` |
| Two seats resolve to two sessions, not the first | `test/seat-dispatch.test.ts` |
| Failed launch fails the step, parent untouched | `test/fixtures/seat-launch-fails.ts` |
| Finish gap keeps claims | `test/graph-frontier.test.ts` |
| Restart does not duplicate admission | `test/graph-driver.test.ts` |

## Closeout

All four gates are replaced. The two lifecycle gates are gone; the blocked-plan
gate and the Steward decision are claim-aware and mode-aware; the worktree
one-writer index is unchanged. A graph campaign admits disjoint claims and a
serial campaign keeps the old one-active behavior. The tests listed above are
the proof.
