# Truth sync: the database is a projection of git, not a parallel truth

Design, 2026-12-07. This file is a plan, not an implementation. Nothing here is built.

## What went wrong

The database records intent and acceptance. Git records reality. Nothing links them.

Observed in one session:

| Claim                                 | Reality                                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model-config-mcp` is `blocked`       | The code exists in the working tree: `conductor_models_catalog`, `_validate`, `_set`, live-catalog validation, `writeJsonAtomic`, `models.changed` audit, `test/models-mcp.test.ts`. Uncommitted. |
| `subq-window is done` (agent message) | The database says `cancelled`. The config edit is on disk.                                                                                                                                        |
| `compaction-gate` is `done`           | The code was uncommitted when it was marked done.                                                                                                                                                 |
| The tree is clean after a step        | 29 files are dirty across `src/`, `deploy/` and `conductor.json`.                                                                                                                                 |
| A step result is a fact               | `steps` and `runs` have no commit, tree, evidence or worktree column.                                                                                                                             |
| The work was committed and pushed     | It was, but only because the human asked. The engine neither required the commit nor performed the push.                                                                                          |

The database is not lying on purpose. It simply has nothing to compare against. `done`
means an acceptance command exited 0 once, in a workspace that may have been dirty
before, during and after. The same workspace is edited by more than one session, so a
commit can contain someone else's change, and a status can describe a tree that no longer
exists.

## The principle

**A step is done only if the database can re-prove it from git and evidence.**

The database is an index over an append-only evidence log whose root is a git commit. It
does not hold a second opinion about what happened. If the commit and the evidence do not
support the claim, the claim is not `done`.

## The truth chain

Every step result is a chain, and every link is hashable:

```
step
  -> run
    -> base_commit          HEAD before the step
    -> result_commit        the commit the step produced
    -> result_tree          git write-tree of that commit
    -> changed_paths        git diff-tree --name-only base..result
    -> evidence_manifest    commands, exit codes, stdout/stderr hashes, tool versions
    -> artifacts            path + sha256 for every artifact criterion
```

A `done` row is valid only when every link resolves. A missing link is `unverified`, not
`done`.

## Mechanism 1: commit-bound done

1. Before a step runs, record `base_commit` (`git rev-parse HEAD`) and the dirty path set
   (`git status --porcelain`). Unrelated dirty files are recorded, not silently adopted.
2. When acceptance passes, the runner requires a clean tree except for the step's own
   changed paths. Those paths are committed with a message that contains the step id:
   `conductor(step 01M...): verify plan step`.
3. Record `result_commit`, `result_tree`, `changed_paths`.
4. `done` requires:
   - `git cat-file -e <result_commit>^{commit}`;
   - `result_commit` is an ancestor of the recorded branch (`git merge-base --is-ancestor`);
   - `git diff-tree --no-commit-id --name-only -r <result_commit>` is a subset of the
     step's declared or observed changed paths;
   - the acceptance commands pass again on that commit.
5. A step that legitimately changes no code carries `no_code_change = true` and
   `result_commit = base_commit`. That is recorded, not inferred.
6. A dirty unrelated file at the end fails the step. It cannot be attributed to this step.

## Mechanism 2: evidence bundle

The verdict is captured by the engine, never written by the agent. The bundle
lives in Conductor's state folder, outside the project, so the agent can neither
write nor rewrite it. Nothing under the project's `.conductor/evidence/` is ever
read as evidence.

```
<state folder>/evidence/steps/<step-id>/<run-id>/
  manifest.json
  acceptance-01.stdout
  acceptance-01.stderr
  acceptance-01.meta.json
  artifacts.json
```

`manifest.json` contains, per command:

- the command string and the working directory;
- exit code;
- stdout sha256 and byte count;
- stderr sha256 and byte count;
- duration;
- `tsc --version`, `eslint --version`, `bun --version`, git commit;
- the environment variables that affect the run, with secrets redacted.

The database stores `evidence_hash = sha256(manifest.json)` and the manifest path. A
tampered manifest no longer matches the hash.

## Mechanism 3: hash-chained truth log

A new append-only table makes hand-editing visible:

```
truth_events(
  id, step_id, run_id, event, commit_sha, tree_sha,
  evidence_hash, payload_json, prev_hash, hash, created_at
)
```

`hash = sha256(prev_hash || canonical_json(payload))`. `prev_hash` is the previous row's
hash for the same step (or workspace). `conductor truth verify` recomputes the chain.

Any status change without a matching event is a broken chain. Any manual SQL update that
skips the log is detectable. This replaces "do not hand-patch SQLite state" as a rule with
a check that can actually fail.

## Mechanism 4: reconciler and `stale`

A new status, `stale`, means: the claim was true once, and the code no longer supports it.

On every tick and on `conductor status`, for each `done` step:

1. commit exists and is reachable from the recorded branch;
2. `result_tree` matches the commit's tree;
3. the changed paths still match;
4. the acceptance command passes on `result_commit` (or a cheap subset, configurable);
5. protected files (config, migrations, gates) have not changed since the result commit.

Failure on any check marks the step `stale`, writes `step.truth_drift_detected`, blocks
dependents and reopens the plan with a repair step. `stale` is not `blocked`: blocked means
the work has not succeeded; stale means it succeeded and then the world moved.

`conductor truth verify --all` runs the same audit over the whole database on demand.

## Mechanism 5: worktree isolation

Two sessions on one workspace make truth impossible. A commit can contain another
session's dirty file, and a revert can erase another session's work.

- One plan run, one git worktree. The database records `worktree_path`, `base_commit`,
  `result_commit`.
- The daemon refuses to run two steps in the same worktree.
- A step commits only inside its worktree.
- Merge is a guarded operation: fast-forward or rebase onto the branch, run acceptance
  again on the merged tree, then update the branch. A failed merge leaves the worktree
  intact and marks the step `stale` or `blocked`, never `done`.

This is the only mechanism that fixes the concurrency case. The 29 dirty files are the
proof that a shared tree cannot be trusted.

## Mechanism 6: engine-owned response

The agent's prose is not evidence.

- Every MCP and HTTP transition returns the row after the guarded update, plus
  `result_commit`, `evidence_hash` and `status`.
- If the agent's message says "done" and the row says `cancelled`, the engine appends the
  row's status to the response. The UI shows the row, not the narrative.
- The `conductor_step_status` response includes `stale_reason` when applicable.

## Mechanism 7: commit and push policy

Today Conductor does not commit. It reads `git status --porcelain` to detect dirt
(`src/service.ts:2330`) and tells the agent in the prompt "Do not push to the default
branch. Use the conductor/ branch prefix" and "Never force push" (`src/service.ts:1553`).
That is a prompt, not a gate. The agent can ignore it.

Observed 2026-12-07: the other session committed and pushed only after the human asked.
The work reached GitHub, but not because Conductor required it. That is exactly the
difference this mechanism removes.

Commit and push are different decisions and need different gates.

**Commit: mandatory, per verified step.** A commit is the local truth anchor. Without it,
`done` is a claim. The engine commits only the step's changed paths, with a generated
message:

```
conductor(step 01M...): verify plan step

plan: 01M...
step: verify-plan-step
acceptance: bun test test/verify-plan-step.test.ts (exit 0)

Conductor-Plan: 01M...
Conductor-Step: 01M...
Conductor-Attempt: 2
Conductor-Evidence: sha256:...
Change-Id: I...
```

The trailer block is the machine record. `git interpret-trailers --parse` reads it, so no
tool has to parse the prose. Mechanism 8 explains the graph and the Change-Id.

The author is `Conductor <conductor@local>`. Unrelated dirty paths fail the step. A commit
that contains another session's file is a truth violation, not a convenience.

**Push: policy, not reflex.** Push publishes. The default is off, then per plan, then per
step, configurable:

```json
"git": {
  "autoCommit": "onStep",
  "autoPush": "off",
  "branchPrefix": "conductor/",
  "protectedBranches": ["master", "main"],
  "requireFullSuite": true,
  "secretScan": true
}
```

A push is allowed only when all of these hold:

1. the full suite passed on the exact commit being pushed;
2. no protected path changed without an approval token;
3. the secret scan is clean;
4. the target branch is not `master` or `main`;
5. the push is a fast-forward to a `conductor/<plan>/<step>` branch;
6. it is never forced and never deletes a branch;
7. the remote, ref and commit are written to the truth log.

Pushing is not "done". CI must pass on the pushed commit before the branch is mergeable. A
green local suite is evidence, not proof.

My recommendation for Conductor now: `autoCommit: onStep`, `autoPush: onPlan` to a
`conductor/` branch, human merge to `master`. Once the truth chain has run clean for a
while, `autoPush: onStep` to the same branch is reasonable. Auto-push to `master` should
never exist.

"Fully tested end to end, no bugs" is not a state a test can prove. The engine records
which commands ran, their exit codes and their evidence hash. The commit says "these
checks passed on this tree". It does not say "the software is correct". Keeping that
distinction is what stops the next agent from inheriting a false green.

## Mechanism 8: the commit graph is the plan DAG

The plan is a DAG. Git is a DAG. Make them the same graph, and history stops being a
narrative and becomes the record.

### One branch per plan, one worktree per run, one commit per step

- Branch: `conductor/<plan-id>`.
- Worktree: `.conductor/worktrees/<plan-id>` for a serial plan, or
  `.conductor/worktrees/<plan-id>/<step-id>` for parallel steps.
- Each step produces exactly one commit. Its parent is the previous step's commit in
  topological order, so `git log` reads as the plan.
- Parallel steps run in their own worktrees and are merged into the plan branch in
  dependency order. The merge commit, if any, is not a step commit and carries no
  `Conductor-Step` trailer.
- A repair is `git commit --fixup=<step-commit>`. At plan completion,
  `git rebase --autosquash` folds it into the step commit. The Change-Id is preserved, so
  the truth chain survives the rewrite.

### The commit message is a machine record

```
conductor(step 01M...): verify plan step

plan: 01M...
step: verify-plan-step
acceptance: bun test test/verify-plan-step.test.ts (exit 0)

Conductor-Plan: 01M...
Conductor-Step: 01M...
Conductor-Attempt: 2
Conductor-Evidence: sha256:...
Change-Id: I...
```

`git interpret-trailers --parse` reads the trailer block. Every key is required. A commit
without the four `Conductor-*` trailers and a `Change-Id` fails the step.

### Change-Id is the stable identity

The commit SHA changes on amend, rebase, cherry-pick and autosquash. The Change-Id does
not. Conductor generates it deterministically:

```
Change-Id = "I" + sha1(plan_id + ":" + step_key + ":" + attempt_group)
```

`attempt_group` is the repair generation, not the attempt number, so a repaired step keeps
its identity. The database stores `change_id`, not only `result_commit`. The reconciler
resolves the current commit with:

```
git log --all --format=%H --grep="^Change-Id: I<...>$"
```

This is the missing piece in the truth chain: a rebase rewrites `result_commit`, but the
claim still resolves through `change_id`. Gerrit has used exactly this mechanism for years
to keep a review attached to a change across rebases and cherry-picks.

### Push and merge

- Push the plan branch, never trunk. `conductor/<plan-id>` is the only push target.
- Open a pull request when the plan completes, not when a step completes. The PR body is
  generated from the plan document and the step commits.
- Merge is fast-forward only after CI passes on the exact commit. No squash of the whole
  plan: that erases the step history the truth chain depends on.
- A merge queue, or a green-branch rule, keeps trunk green. For Conductor now: branch, CI,
  human merge.
- A branch older than a configured age is stale. It must rebase onto trunk, rerun
  acceptance, and only then merge. The Change-Id keeps the identity through the rebase.
- Never force-push, never delete a branch, never push to `master` or `main`.

### What it buys

- `git log` is the plan. A reader sees the steps in order.
- `git bisect` maps a regression to a step.
- `git revert <step-commit>` is a precise rollback of one step, not the whole plan.
- CI can parse trailers and check that every commit names a plan and a step.
- The database can be rebuilt from git: plan, step, evidence hash and attempt are all in
  the commit.
- A rebase no longer orphans the truth chain, because `change_id` is stable.

### What it rejects

- GitFlow and long-lived develop branches. The plan branch is short-lived.
- One branch per step pushed to trunk. Too many merges, too many conflicts.
- Squashing the whole plan into one commit. It destroys step-level truth and bisect.
- Prose-only commit messages. Unparseable.
- Evidence logs committed to git. Manifests and hashes only; large logs stay as artifacts.
- Auto-push to trunk. The branch is the safety net; the merge is the human decision.

## Schema

```sql
ALTER TABLE steps ADD COLUMN base_commit TEXT;
ALTER TABLE steps ADD COLUMN result_commit TEXT;
ALTER TABLE steps ADD COLUMN result_tree TEXT;
ALTER TABLE steps ADD COLUMN change_id TEXT;
ALTER TABLE steps ADD COLUMN changed_paths_json TEXT;
ALTER TABLE steps ADD COLUMN evidence_manifest TEXT;
ALTER TABLE steps ADD COLUMN evidence_hash TEXT;
ALTER TABLE steps ADD COLUMN worktree_path TEXT;
ALTER TABLE steps ADD COLUMN no_code_change INTEGER NOT NULL DEFAULT 0;
ALTER TABLE steps ADD COLUMN stale_reason TEXT;

CREATE TABLE truth_events (
  id            TEXT PRIMARY KEY,
  step_id       TEXT NOT NULL,
  run_id        TEXT,
  event         TEXT NOT NULL,
  commit_sha    TEXT,
  tree_sha      TEXT,
  evidence_hash TEXT,
  payload_json  TEXT NOT NULL,
  prev_hash     TEXT,
  hash          TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX truth_events_step ON truth_events(step_id, created_at);
CREATE UNIQUE INDEX steps_change_id ON steps(change_id) WHERE change_id IS NOT NULL;
```

`status` gains `stale` and `unverified`. `unverified` is the backfill state for old rows:
neither done nor failed, waiting for proof.

## The plan

Ten steps, each with machine acceptance. Nothing here touches the other session's plan.

1. **truth-schema**: migration, `stale` and `unverified` statuses, guarded transitions,
   `truth_events`. Acceptance: `bun test test/truth-schema.test.ts`.
2. **evidence-bundle**: capture stdout, stderr, exit code, tool versions and artifacts;
   write the manifest; store the hash. Acceptance: `bun test test/evidence-bundle.test.ts`,
   including a tampered-manifest case that fails.
3. **commit-gate**: `done` requires a commit and a clean step delta; unrelated dirty files
   fail. Acceptance: `bun test test/commit-gate.test.ts`, with a temp repo that has a dirty
   unrelated file and a step that tries to finish.
4. **truth-reconciler**: on tick and on demand, re-prove `done` steps; a revert marks
   `stale` and blocks dependents. Acceptance: `bun test test/truth-reconciler.test.ts`.
5. **truth-log**: hash chain, `conductor truth verify`, detection of a hand-edited row.
   Acceptance: `bun test test/truth-log.test.ts`, including a manual SQL tamper.
6. **worktree-isolation**: one worktree per run, record path and commits, refuse two runs
   in one worktree, guarded merge. Acceptance: `bun test test/worktree-isolation.test.ts`.
7. **engine-response**: MCP and HTTP responses include status, commit and evidence; a
   lying agent message is corrected by the row. Acceptance:
   `bun test test/engine-response.test.ts`.
8. **drift-alarm**: HEAD moves, a protected file changes, or a result commit becomes
   unreachable; mark `stale` and audit. Acceptance: `bun test test/drift-alarm.test.ts`.
9. **backfill**: existing `done` rows become `unverified`; `conductor truth backfill`
   maps them to a commit when possible. Acceptance: `bun test test/truth-backfill.test.ts`
   on a fixture database.
10. **commit-graph**: one branch per plan, one worktree per run, one commit per step,
    required trailers, deterministic Change-Id, fixup and autosquash, resolver by
    Change-Id. Acceptance: `bun test test/commit-graph.test.ts`, including a rebase and an
    autosquash that both preserve the Change-Id.
11. **commit-push-policy**: `autoCommit` per step, `autoPush` per plan or off, protected
    branches, secret scan, fast-forward only, truth-log entry for every push. Acceptance:
    `bun test test/commit-push-policy.test.ts`, including a refused push to `master`, a
    refused force push, and a failing-suite push.
12. **truth-gate-policy**: `policy.requireTruth`, automatic gate on every step, protected
    paths, documentation. Acceptance: `bun test test/truth-policy.test.ts` plus the full
    suite.

## Migration

1. Deploy the schema and mark every existing `done` row `unverified`.
2. Run `conductor truth backfill`. For each step, use the step's changed paths and the git
   history to find the commit that contains them. Ambiguous steps stay `unverified`.
3. Run `conductor truth verify --all`. Anything that cannot be re-proved stays
   `unverified` and blocks its dependents until repaired.
4. Only then does the dashboard show `done` again.

This will make some plans look worse. That is the point: the old `done` was a claim, not a
proof.

## What this would have caught in the model MCP case

- `model-config-mcp` blocked in the database while the code exists: the reconciler would
  see an uncommitted change with no `result_commit`, so the step is `in_progress` or
  `unverified`, not blocked and not done.
- `subq-window` message saying done while the database says cancelled: the engine response
  would carry the row's status and the evidence hash. The message would be corrected.
- `compaction-gate` done while uncommitted: no commit, so not done.
- 29 dirty files: a step that ends with unrelated dirty paths fails the commit gate. A
  concurrent session is forced into its own worktree.

## Open decisions

1. Re-run every acceptance on every tick, or a cheap subset with a full audit on demand.
   Full re-run is stronger and slower.
2. Commit per step or per plan. Per step gives the finest truth; per plan is fewer commits.
   Recommendation: per step.
3. Merge strategy: fast-forward only, or rebase with a re-run. Fast-forward only is simpler
   and more honest.
4. Whether to sign commits. Signing gives non-repudiation, but it adds key management. The
   hash chain already makes local tampering visible.
5. Whether `no_code_change` is allowed for documentation steps, or docs are code changes
   too. Recommendation: docs are changes and get a commit.

## Schema built (2026-12-07)

Migrations 19 to 21 implement the storage half of this design:

- `runs` gained `base_commit`, `result_commit`, `result_tree`,
  `changed_paths_json`, `evidence_hash`, `evidence_path`, `worktree_path` and
  `no_code_change`.
- `steps` accepts `stale` and `unverified`. SQLite cannot alter a CHECK, so the
  table is rebuilt; `migrate` now disables foreign keys for the rebuild and
  runs `PRAGMA foreign_key_check` before turning them back on.
- `truth_events` stores `step_id`, `run_id`, `event`, commit and tree, evidence
  hash, payload, `prev_hash` and `hash`, with a unique hash and indexes per step
  and run.

The reconciler, evidence bundle and commit graph are not built yet; only the
storage they will write is.

## Evidence bundle built (2026-12-07)

`captureEvidence` implements the bundle layout from this design:

- one directory per step and run, sanitized against path traversal;
- `acceptance-NN.stdout`, `.stderr` and `.meta.json` per command, with sha256,
  byte count and a truncation flag;
- exit code, timeout flag and duration; a timeout kills the child and records
  `exitCode: null` instead of throwing;
- tool versions for bun, git, tsc and eslint (null when unavailable);
- selected environment variables with secret-looking keys redacted;
- artifact path, byte count and sha256;
- `manifest.json` and its sha256, plus `readEvidenceManifest` with a shape
  check at the boundary.

The database columns for `evidence_hash` and `evidence_path` were added in the
previous step; the verify loop that writes them is still to come.

## Commit graph built (2026-12-07)

`truth/application/commit-graph.ts` turns history into the plan DAG:

- one branch per plan, `conductor/<plan-id>`, sanitized and deterministic;
- one commit per step, with `Conductor-Plan`, `Conductor-Step`,
  `Conductor-Attempt`, `Conductor-Evidence: sha256:...` and `Change-Id`;
- `Change-Id` is `sha256(planId \0 stepId)` truncated to 40 hex, so retries and
  evidence updates keep the same identity;
- `validateCommit` rejects a missing or malformed trailer, a non-numeric
  attempt, an evidence value that is not `sha256:`, and a foreign plan;
- `validateHistory` rejects duplicate non-fixup commits for one step;
- `fixupMessage`, `fixupArgs` and `autosquashArgs` are the git primitives, and a
  real temporary repository proves `commit --fixup` plus `rebase --autosquash`
  folds the fixup into one commit.

The commit that carries this step uses that format; its evidence trailer is the
manifest hash captured by `captureEvidence`.

## Reconciler built (2026-12-07)

`truth/application/reconcile.ts` implements mechanism 4 for bound steps:

- candidates are `done` steps with a succeeded run; a null `result_commit` is
  counted as `unbound` and left alone until the runner records one;
- checks, in order: commit exists, is an ancestor of the ref (HEAD by
  default), `result_tree` matches the commit tree, the commit's changed paths
  match `changed_paths_json` (skipped for `no_code_change`), no commit on the
  ref says `This reverts commit <sha>`, no protected file changed between the
  commit and the ref, and optionally acceptance still passes in the workspace;
- a failure is a guarded `done -> stale` update, two chained events
  (`step.truth_drift_detected`, `step.stale`), and an entry in the report;
- every descendant of a stale step is blocked by key with a
  `step.dependent_blocked` event; done and cancelled dependents are untouched;
- the chain is `hash = sha256(prev_hash || sha256(canonical(event, payload)))`;
  `verifyTruthChain` recomputes it and reports the first edited row.

The tick runs it every `tuning.truthReconcileMs` (10 minutes), and returns the
number of newly stale steps in `TickResult.truth`. Acceptance replay is off by
default; a tick that ran every suite would cost more than the daemon.

Still missing from mechanisms 4 and 6: reopening the plan with a repair step,
and returning `stale_reason` in the status response.

## Worktree primitive built (2026-12-07)

`runs/application/worktree.ts` implements mechanism 5's storage and merge rules:

- `createRunWorktree` places a run at `.conductor/worktrees/<plan>/<run>` on
  `conductor/<plan>-run-<run>`. The run branch is flat because
  `refs/heads/conductor/<plan>` and `refs/heads/conductor/<plan>/...` cannot
  coexist in git.
- The claim is a guarded `UPDATE runs ... WHERE worktree_path IS NULL` plus the
  partial unique index `ux_runs_live_worktree` over live runs. A second live run
  pointing at the same path is a database error, not a convention.
- `mergeRunWorktree` refuses a missing or dirty worktree, refuses when the path
  does not belong to that run, refuses when the plan branch is checked out
  somewhere, fast-forwards when possible and rebases otherwise, runs the step's
  acceptance criteria on the merged tree, then moves the plan branch with a
  compare-and-swap `update-ref`. A conflict aborts the rebase and marks the step
  blocked (stale if it was done); a failed acceptance does the same and leaves
  the branch untouched.
- `removeRunWorktree` refuses a live run unless forced, removes the checkout and
  clears the claim.

Not wired into dispatch yet: the runtime contract cannot yet point a session at
a worktree, so an automatic claim would be a directory the agent never uses.
The commit/push policy step consumes this primitive once runs are given a
worktree session.

## Commit and push policy built (2026-12-07)

`truth/application/git-policy.ts` implements mechanism 7 as an enforced API:

- `commitStep` commits exactly the declared changed paths. Any other dirty
  path, or a change already staged by someone else, refuses the commit as
  `dirty_unrelated`. `.conductor/` is engine state and is never treated as
  owner dirt.
- The commit message is the machine record from `commitMessage`; author and
  committer are `Conductor <conductor@local>`.
- The secret scan reads the exact files being committed and refuses private
  keys, AWS/GitHub/Slack/OpenAI/Google credential shapes, and any configured
  secret. It names the rule and the path, never the value.
- `pushPlanBranch` refuses force, delete, a suite that did not pass on this
  commit, a dirty secret scan, unapproved protected-path changes, `master` or
  `main`, a branch without the configured prefix, and a non-fast-forward. On
  success the remote, ref and commit are written to `truth_events` as
  `step.pushed`.
- `shouldCommit` and `shouldPush` read `config.git` (`autoCommit`,
  `autoPush`, `branchPrefix`, `protectedBranches`, `requireFullSuite`,
  `secretScan`); this repository runs `autoCommit: onStep` and `autoPush: off`.

Not wired yet: verification does not call `commitStep` itself, because the
runner still does not record a step's changed paths. The policy is the gate
the runner will call; the commit that carries this step was produced by the
same rules (declared paths, trailers, evidence hash).
