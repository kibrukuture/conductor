# The finish phase

The finish is part of the plan, not a side loop. A plan has four phases and the
tick drives all four in order:

1. **work**: the plan steps an agent runs.
2. **final check**: the Conductor check on the plan branch's commit ([24-conductor-check.md](24-conductor-check.md)), then the plan's own extra criteria.
3. **finish**: the engine opens or reuses the pull request, waits for the gate on
   the exact head, merges, verifies the merge on the base, records it and deletes
   the branch.
4. **done**: only when the finish is merged, the merge commit is on the base and
   the branch is deleted.

## The record

`plan_finish` has exactly one row per plan, created in the same transaction as
the plan. There is no lazy row and no null record.

| column                     | meaning                                               |
| -------------------------- | ----------------------------------------------------- |
| `plan_id`                  | primary key, references `plans(id)` on delete cascade |
| `finish_status`            | `none`, `pending`, `waiting`, `merged`, `failed`      |
| `finish_error_json`        | `{check, owner, reason, at}` for a failure            |
| `finish_started_at`        | when the engine first entered the finish              |
| `finish_waiting_reason`    | why it is waiting, in one line                        |
| `finish_next_retry_at`     | the earliest next attempt                             |
| `finish_pr_json`           | `{number, url, headSha, state}`                       |
| `finish_gate_json`         | `{status, runUrl, startedAt}`                         |
| `finish_merge_commit`      | the merge commit on the base                          |
| `finish_merged_at`         | when the merge was recorded                           |
| `finish_branch_deleted_at` | when the plan branch was deleted                      |
| `created_at`, `updated_at` | epoch ms, UTC                                         |

JSON columns are `TEXT` with `CHECK (json_valid(...))`. `finish_status` has a
CHECK listing exactly the five states.

The old `plans.finish_status` and `plans.finish_error_json` columns still exist.
They are written **only** by the same transaction that writes the record, for
old readers. The record is the authority; no surface may read the columns
instead.

## The state machine

| from      | to        | trigger                                         | effect                                                       |
| --------- | --------- | ----------------------------------------------- | ------------------------------------------------------------ |
| `none`    | `pending` | work and final check are green                  | record `finish_started_at`                                   |
| `none`    | `failed`  | a permanent check fails before the PR exists    | store check and owner, block                                 |
| `pending` | `waiting` | the PR exists and the gate is pending           | store the PR, the gate, the reason and the next retry        |
| `pending` | `merged`  | the gate passed and the merge was recorded      | store PR, gate, merge commit, merge time, branch delete time |
| `pending` | `failed`  | a permanent check fails while opening or gating | store check and owner, block                                 |
| `waiting` | `pending` | the retry time arrived                          | clear the waiting reason                                     |
| `waiting` | `merged`  | the gate passed and the merge was recorded      | store the merge facts                                        |
| `waiting` | `failed`  | a permanent check fails while waiting           | store check and owner, block                                 |
| `failed`  | `pending` | a repair retry is allowed                       | clear the old error                                          |
| `failed`  | `merged`  | a recorded merge exists                         | store the merge facts                                        |

Every move is a guarded `UPDATE ... WHERE plan_id = ? AND finish_status IN (...)`.
A transition that does not match changes nothing. External effects (push, PR,
merge, delete) are idempotent by the plan and exact head.

## Invariants

- **Waiting is not a block.** A pending or waiting finish keeps the plan
  `active`. Only a permanent failure moves the plan to `blocked`, with the check
  and the owner.
- **Done requires the merge.** `evaluatePlan` marks a plan done only when the
  finish is `merged`, the work steps are done or cancelled, and a `plan.merged`
  event exists for the plan. A plan with no branch (a workspace outside a
  repository) is the one explicit exception.
- **No change is a landing, not a failure.** A plan whose branch adds no commit
  the base lacks has nothing to pull-request. The finish proves that with
  `git merge-base --is-ancestor <head> <origin/base>`, records a no-change merge
  (`pr.state = "none"`, `isNoChange: true`), syncs the base, deletes the branch
  and closes the plan. It never opens a PR the provider would refuse and never
  matches the provider's error text.
- **One writer.** The record moves only through the finish function. No card,
  command or tool writes a finish field.
- **One view.** The card, the status command, the plan document and the MCP
  status render the shared plan view. The card does not query plans, runs or
  truth events itself.
- **No plan without a record.** A plan row without a `plan_finish` row is a
  broken plan. The reader refuses it instead of inventing a default.
- **Backfill, not special cases.** The migration creates a `none` row for every
  existing plan, reads an existing `plan.merged` event once to fill the merge
  facts, and keeps an existing `waiting` or `failed` status and error. Nothing at
  read time compensates for a missing record.
- **An interrupt is not a failure.** An interrupted or cancelled turn cancels
  the run, hands the charged attempt back and returns the step to `ready`. It
  never blocks a step at max attempts. A historical interrupt written as a
  failure is repaired on startup and on the tick, with an audit row naming the
  plan's own runs.

## The driver

The tick order is `runFinalGates`, `finishReadyPlans`, reap and verify, dispatch.
`finishReadyPlans` runs every tick for every candidate: a plan with a branch and
base, all work steps settled, the final check passed, no `plan.merged` event and
a finish status of `none`, `pending`, `waiting` or a transient `failed`. It is
not skipped because the plan is blocked for a real step failure; the finish row
still renders as not started with the blocking step named.

The finish attempt has a backoff, not a three-attempt death. A waiting gate
retries until it resolves or the deadline expires, and both are visible on the
record and the card.
