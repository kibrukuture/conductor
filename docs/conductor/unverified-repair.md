# Unverified is not terminal

This note records the defect, the verified evidence, the status contract and the
repair policy. It is the design the repair steps implement.

## The defect

`unverified` and `stale` are step states with no guarded transition out.

- `src/capabilities/truth/application/reconcile.ts` reads only `done` and `stale`
  candidates (`readCandidates`). A step that reaches `unverified` is never read
  again.
- `unverifyStep` writes `unverified` only from `done`.
- `reproveStep` returns only `stale` steps to `done`.
- `src/engine/domain/plan-status.ts` adds `unverified` to the drift list and
  blocks the plan. Its unblock branch requires a non-empty `unfinished` list, and
  an unverified step is neither unfinished nor done, so the plan never leaves
  `blocked`.
- `src/engine/status-model.ts` orders every status, so `currentStep` can return
  an unverified step. `prompt-composition.ts` then tells the agent to continue
  from the literal word `currentStep`.
- `src/engine/domain/attempts.ts` `completeVerification` sets `done` when
  `hasPassed` and does not check the run binding itself, even though the current
  caller does.
- `src/capabilities/runs/adapters/run-repository.ts` refuses an exhausted step,
  so a blocked or unverified step at max attempts cannot be dispatched.

V25 (`src/shared/truth-migrations.ts`, `V25_STRICT_TRUTH`) moved old `done` rows
without a bound succeeded run to `unverified` with `stale_reason = unbound`. The
rows predate the binding columns, so no recovery path was ever provided.

## Verified evidence

Live database, 2026-12-09:

- 244 steps: 90 `unverified`, 0 `stale`, 76 `done`, 63 `cancelled`, 13 `pending`,
  1 `blocked`, 1 `ready`.
- 90 unverified steps across 9 plans: 6 plans blocked, 1 paused, 2 cancelled.
- 8 of the 9 plans have `base_commit` and `branch` NULL. The exception is
  `01M994TGC1`, which has both but is cancelled.
- 92 succeeded runs exist for the 90 steps. All have `result_commit` NULL and
  `changed_paths_json` NULL. Five steps are at `max_attempts`.
- 14 unverified steps have a commit in `git log --all` that contains
  `Conductor-Step: <step id>`, and all 14 commits are ancestors of `HEAD`:
  8 in `01M98QTPGZ`, 6 in `01M99RW4ZZ`.
- The other 76 have no commit trailer, no backup, and no proof anywhere. That
  proof must not be invented.
- `.conductor/rebind-history.ts` is a hard-coded one-off for `01M994TGC1`; it
  proved the trailer technique and was never generalised.

The per-plan expected split is: 6 rebind and 0 archive; 8 and 21; 0 and 15;
0 and 16; 0 and 14; 0 and 3; 0 and 4 with the plan staying paused; 0 and 2; 0 and

1. That is 14 rebinds and 76 archives.

## The status contract

The `steps.status` CHECK lists exactly these states:

`pending`, `ready`, `running`, `verifying`, `done`, `repairing`, `blocked`,
`cancelled`, `stale`, `unverified`.

`STEP_EXITS` in `src/capabilities/plans/domain/step-status.ts` gives every
state at least one guarded exit. `cancelled` is the one intentional terminal
state: an owner cancellation closes the step, it does not reopen by an
automatic recovery. The two states that caused this plan must have explicit
exits:

- `unverified` leads to `done` (rebind from a valid trailer), `pending` or
  `ready` (requeue), `blocked` (`no_repository`), and `cancelled` (legacy
  archive).
- `stale` leads to `done` (reprove), `pending` or `ready` (requeue), and
  `cancelled`.

The test `test/step-status-contract.test.ts` reads the CHECK constraint from
`sqlite_master`, compares it to `STEP_STATUSES`, checks every transition target,
rejects self transitions, and asserts every non-terminal state has an exit.

## The repair policy

- A plan with a `base_commit` that is active or blocked is a normal repository
  plan. Its unverified steps resolve inside the truth tick:
  1. Rebind when a `Conductor-Step: <step id>` commit is an ancestor of
     `plans.branch` when set, else `HEAD`. The latest succeeded run gets
     `base_commit`, `result_commit`, `result_tree`, `changed_paths_json` and
     `no_code_change = 0`. The step becomes `done` with `step.rebound`.
  2. Otherwise requeue: `pending`, or `ready` through readiness when dependencies
     are done. One attempt is restored when exhausted. Emit `step.requeued`.
  3. If the workspace is not a git repository, block with `no_repository`.
- A legacy plan (base NULL, or cancelled, or paused) is not a normal plan and
  must not be reactivated by the engine. The one-time `conductor repair --legacy`
  rebinds the 14 provable steps and cancels the rest with
  `stale_reason = legacy_unbound`. Base-NULL blocked plans become cancelled; a
  paused plan stays paused; an already cancelled plan stays cancelled.
- A NULL `changed_paths_json` is unrecorded, never evidence of no code change.
- The archive is not a repair. The event and reason say `legacy_unbound` so the
  record shows the proof is absent, not that the work was undone.

## Counts

Statuses are the source of truth. After the one-time run the direct result is:

- `unverified` 0.
- `done` plus 14.
- `cancelled` plus 76.
- exactly 76 steps with `stale_reason = legacy_unbound`.

The task text's "87 proven and 153 cancelled" counts steps by the status of
their plan, which mixes done steps inside cancelled plans into the cancelled
figure. It is not a step-status total. The live proof asserts the direct counts
and the per-plan split, not those ambiguous totals.

## The guard for new plans

- A top-level plan with `base_commit` NULL inside a git repository can never be
  done. It blocks the finish with `no_base_commit`. A child or verifier plan is
  not merge-bearing; it inherits the parent branch, so the guard does not apply.
- `currentStep` selects only dispatchable states: `running`, `verifying`,
  `ready`, `blocked`, `repairing`, `pending`.
- The prompt names the actual step key.
- `completeVerification` refuses to set `done` on an unbound run, so no caller
  can recreate this class.
