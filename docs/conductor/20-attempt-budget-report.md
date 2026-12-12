# 20. Attempt budget: a report for independent verification

**Status: UNVERIFIED LEAD, not a finding.**
**Do not act on this document without reproducing it yourself.**
**A negative result is a valid and useful outcome.**

- Reported: 2026-12-07, roughly 19:25 UTC, by a forked session working read-only
  alongside the bootstrap plan.
- Subject: the day attempt budget, how attempts are charged, and what happens when
  it is exhausted.
- Scope: evidence and reproduction only. No fix is proposed as decided, and no
  engine, config or database change was made.
- Written to disk while plan `01M98M8KMRX3MNQCD41WVYSB5K` was running. This file
  is untracked and will show up in `git status` as it sits. That is deliberate.
  Do not delete it as stray contamination, and do not assume it was produced by
  the plan.

---

## 0. Read this first

This document exists so a later session can check three claims without trusting
the session that wrote them. The writer was a separate agent with read access to
the same SQLite database and the same working tree. It could be wrong. It could
have read a snapshot that no longer means what it meant. It could have mistaken a
deliberate policy for a defect.

Three rules for whoever picks this up:

1. **Reproduce before believing.** Section 6 has the procedure. Run it on a
   scratch database, not the live one.
2. **Confirm two ways.** A code path plus an observed row is one confirmation. A
   clean-fixture reproduction is the second. Without both, this stays a lead.
3. **Do not fix by hiding.** Raising the cap, resetting `used_attempts`, or
   removing the budget row makes the symptom disappear and destroys the evidence.
   If the accounting is wrong, the fix is in the accounting, not in the number.

If nothing reproduces, replace the body of this file with a short negative result
and the queries you ran. That is a complete outcome.

---

## 1. What was observed

At 19:18 UTC the active plan could not dispatch its first step. `conductor
status` reported `ready_steps: 1` and nothing else. The daemon was alive, the
lease was owned, and the thread was idle. The day budget row was at 40 of 40.

An operator raised the row to 200 with a direct SQL update and an audit entry:

```
1796660316376 | 2026-12-07 19:18:36 | actor=bootstrap | action=budget.topped_up
before: {"max_attempts":40,"used_attempts":40}
after:  {"maxAttempts":200}
```

Step 1 dispatched two minutes later and the plan has been running since.

The question this document leaves open: the cap was real, but was the number it
reached real? The row says 42 attempts used. The runs table says 32 runs ran.

---

## 2. Facts, as read from the live database

Database: `.conductor/conductor.db` in the workspace root.
Snapshot: 2026-12-07 between 19:24 and 19:30 UTC. Values drift; re-query.

Day budget row:

```
id             01M97SBW1KNV48ATFPEEEY0CRG
scope          day
period         2026-12-07
max_attempts   200      used_attempts  42
max_tokens     2000000  used_tokens    0
max_minutes    480      used_minutes   0
max_concurrent 2
```

Runs:

```
total runs                        42
runs with started_at              32
runs with started_at IS NULL      10
```

Status of the 32 timestamped runs at the snapshot: 26 succeeded, 3 failed, 2
cancelled, 1 running.

The 10 runs with no start time:

```
3  step artifact-criterion    plan 01M97S34MZ4CZ14RJAHW1J1CYC  attempts 1..3
7  step reauth-refresh-retry  plan 01M97TENSDP0WCTJWVQZRSETZH  attempts 1..7
```

All 10 carry the same `runs.summary`, and every one ended at its `created_at`
(no measurable duration):

```
ConductorError: MCP http://127.0.0.1:3773/mcp failed: 401
(Bearer resource_metadata="http://127.0.0.1:3773/.well-known/oauth-protected-resource/mcp")
```

Each of the 10 has one row in `attempts` with an empty `failure_json`.

Active plan at the snapshot:

```
plan steps                     16
sum(steps.max_attempts)        32
steps done                     3
```

The 16-step plan has a worst-case attempt cost of 32. The day cap was 40. Ten of
those 40 had already been spent on the 401 failures.

---

## 3. Candidate defect A: the day cap is implicit

**Claim.** The day budget number is not configured anywhere. It is inherited
from the workspace default, so the value that stops the daemon is invisible in
`conductor.json`, survives no restart, and resets to 40 at the next UTC day.

**Mechanism.**

- `ConductorConfig.budgets` declares `workspace`, `plan` and `day`, all optional
  (`src/shared/config.ts:34`).
- The default object defines only `budgets.workspace` with
  `maxAttempts: 40` (`src/shared/config.ts:182`).
- `conductor.json` defines no `budgets` key at all.
- `ensureDayBudget` reads `this.config.budgets.day ?? this.config.budgets.workspace`
  and creates the day row from whatever that resolves to
  (`src/service.ts:2435`).
- The row is keyed by UTC date: `new Date(now).toISOString().slice(0, 10)`.

**Consequence.** The operator's 200 exists only in today's row. Tomorrow the
engine creates a new row from config and the cap is 40 again. Nothing in the
repository records that 200 was ever intended.

**Why it might not be a defect.** 40 may be a deliberate cost control. The
defect, if there is one, is not the number. It is that the number is implicit,
undocumented at the config level, and cannot be changed through a supported
command.

**Falsify it by.** Setting `budgets.day.maxAttempts` in `conductor.json`,
deleting the day row, restarting the daemon, and checking the new row. If the
row picks up the configured value, the mechanism is as described. If it does
not, this section is wrong.

---

## 4. Candidate defect B: an attempt is charged before the send succeeds

**Claim.** The engine charges one attempt, then sends the prompt. If the send
fails, the attempt stays charged. A runtime outage therefore consumes the day
budget without producing a single agent turn.

**Mechanism.**

- `dispatchStep` checks the budget (`src/service.ts:1923`), creates the run row
  (queued, no `started_at`, `domain.ts:1078`), then charges
  (`src/service.ts:1968`).
- Only after that does it append the prompt hash and call `sendPrompt`
  (`src/service.ts:1981`, `src/service.ts:1983`).
- `markRunRunning` is what sets `started_at` (`domain.ts:1111`). A send that
  throws before it leaves the run at `started_at IS NULL`.

**Evidence.** 10 runs in the table have `started_at IS NULL`, each with a 401
summary, each ended at its creation time. `used_attempts` is 42 and only 32 runs
ever started: 42 minus 32 is exactly 10.

**Why it might not be a defect.** Charging before the send is the conservative
choice. It bounds spend even when the runtime is unreliable, and it prevents a
crash loop from becoming an unbounded retry loop. The cost is that failures
outside the agent's control are billed to the plan.

**What would make it a real defect.** If the policy is "one attempt per dispatch
attempt", it is correct. If the policy is "one attempt per agent turn", it is
wrong, and the 401 storm proves it. The code does not state which policy it
means. That ambiguity is the finding, not the arithmetic.

**Falsify it by.** On a scratch database, point the runtime at a dead endpoint,
dispatch a ready step, and read the budget row. If `used_attempts` rises while
`runs.started_at` stays null, the mechanism holds.

---

## 5. Candidate defect C: the refusal was silent

**Claim.** When a gate refuses, `dispatchStep` returns `false` and the operator
sees `ready_steps: 1` with no reason.

**Status: already owned.** This is written up in
[19-dispatch.md](19-dispatch.md), sections "Nothing refuses silently" and "The
plan", steps 1 and 2. Do not investigate it a second time from scratch. Verify
that 19's six steps exist and are accurate, then close this section.

The only thing to add here: the 401 failures in section 4 are also a refusal
class. A dispatch that dies after the charge is as invisible as one that never
started. `19-dispatch.md` names `attempt_start_failed` as a gate; confirm it
covers this path.

---

## 6. Reproduction procedure

Use a scratch database. Do not run this against `.conductor/conductor.db` while
a plan is active.

1. Copy the workspace or use a throwaway root with `databasePath` pointed at a
   temp file.
2. Create a workspace, a session, a plan and one ready step. `conductor plan
   create` plus `conductor plan approve` is enough.
3. Set the day row to `max_attempts = 2, used_attempts = 0`.
4. Dispatch twice with a healthy runtime. Expect both to run.
5. Dispatch a third time. Expect the refusal. Check what `conductor status`
   prints. This tests candidate A's visibility half.
6. Reset the row to an ample cap. Point the runtime at a closed port.
7. Dispatch once. Then read the row and the run. This tests candidate B.
8. Repeat step 7 ten times. If `used_attempts` climbs by ten and ten runs have
   no `started_at`, candidate B is confirmed.

For the live-data version, these are the exact queries used:

```sql
select id, scope, period, max_attempts, used_attempts, max_tokens, used_tokens,
       max_minutes, used_minutes, max_concurrent
from budgets;

select count(*) from runs;
select count(*) from runs where started_at is null;
select substr(summary, 1, 60), count(*) from runs
where started_at is null group by 1;

select key, status, attempt_count, max_attempts from steps
where plan_id = '01M98M8KMRX3MNQCD41WVYSB5K';

select at, actor, action, before_json, after_json from audit_log
where action like '%budget%' order by at desc;
```

---

## 7. What a real fix has to prove

Not a proposal, a checklist. Any change that claims to close this must carry a
test for each line it touches.

| #   | Statement                                                              | Test                                                                              |
| --- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 1   | The day cap is explicit in config and survives a new day and a restart | create a row from config with `budgets.day.maxAttempts: N`, assert N              |
| 2   | A dispatch that never reaches the runtime does not consume an attempt  | dead endpoint, dispatch, assert `used_attempts` unchanged and the run is recorded |
| 3   | A dispatch that reaches the runtime consumes exactly one               | healthy fake runtime, dispatch, assert `+1`                                       |
| 4   | Exhaustion names the gate in `status` and in the plan document         | assert the string and the audit row                                               |
| 5   | A plan's worst-case cost is visible before it starts                   | assert `sum(step.maxAttempts)` against the remaining day budget at activation     |

If only item 1 is real, fix item 1. Do not bundle.

---

## 8. Open questions the writer could not answer

- Was 40 chosen for a reason, or was it a placeholder? There is no comment in
  config and no design note that names it.
- Should the day cap exist at all for a local, single-operator install? The
  budget also caps tokens and minutes, both currently at 0 used, so the attempt
  cap is doing all the work.
- Is `budgets.plan` ever created? The schema and `ensureBudget` support it, and
  `19-dispatch.md` recommends per-plan budgets, but nothing in the current code
  path appears to create a plan-scoped row.
- Did the 401 storm come from an expired OAuth token, and is that already fixed
  by the reauth work in `01M97TENSDP0WCTJWVQZRSETZH`? If yes, candidate B is
  still real but its trigger is gone. Confirm before downgrading it.

---

## 9. Provenance and limits

- All evidence was gathered read-only: `sqlite3` SELECTs, `git status`, `lsof`,
  `ps`, and source reads. The only write performed was creating this file.
- Line numbers refer to commit `6537eac` plus the live working tree. The
  structure plan is moving files right now (`src/config.ts` became
  `src/shared/config.ts` during the investigation). Resolve by symbol, never by
  line number alone.
- The database is shared with the running daemon. Values in this document are a
  snapshot and will not match later reads.
- The writer shares the working tree with the active plan. If any statement here
  contradicts what the code says when you read it, the code wins.

## 9. Resolution, 2026-12-08

The two real defects in this report are fixed at the config and accounting layers.

- The day cap is explicit in `conductor.json` (`budgets.day.maxAttempts: 1000`) and in
  `DEFAULT_CONFIG` (day 1000, workspace 500). No install falls back to 40.
- `ensureDayBudget` now aligns an existing day row to the configured caps, so a row
  left at 40 by an older process is lifted on its next dispatch. Usage is untouched.
- `budget set --scope day` persists the new cap to `conductor.json` through
  `persistBudgetLimits`. A manual raise survives the next period, a new session and a
  process restart.
- Attempts are charged only after `sendPrompt` succeeds. A dead endpoint, a 401 or a
  refused prompt records the failed run but does not consume the day budget.
- `conductor status` already names the dispatch gate (`dispatch_blocked`); the budget
  refusal is no longer an empty queue.

Tests: `test/budget-config.test.ts` covers the explicit cap, the old 40 row alignment,
config persistence and next-day inheritance. `test/budget-accounting.test.ts` covers
the dead send charging nothing, the healthy send charging one, and exhaustion being
named in status.
