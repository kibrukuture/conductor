# Per-run isolation: the fix for NEW-13

NEW-13 was not a binding bug. Every run shared the repository root, so one plan's
uncommitted files looked like another plan's work and the binding refused with
`run binding missing`. The fix is a real directory per run, a reaper on every
terminal path, and a binding that reads only the run's own tree.

## Audit (measured before the fix)

- `isolateWorktrees` was false.
- 233 runs had a `worktree_path`, and every one pointed at the repository root.
- The seats table had 0 rows.
- `deleteRunWorktree` was exported and called nowhere.
- Verification merged with `verifyAcceptance: false`.
- Binding read `HEAD`, `diff`, `status` and `ls-files` from the shared root.

## Unit: the run worktree, not the seat

The seat worktree is plan-scoped: one directory for every run of a plan. The run
worktree is attempt-scoped: its own branch from the plan branch, its own base
commit, and a linear merge. Two plans in flight need two directories even when
their steps never overlap, and a failed attempt must not contaminate the next.
The run worktree is the correct unit for cross-plan isolation, and it already
existed. Seats remain the right unit for "one plan, one agent" placement, but
they are unwired and not needed for this defect. Enabling the existing run path
is the structural fix; a seat rewrite would not isolate two runs of one plan.

## What changed

- Binding scopes every git read to `run.worktree_path` when it exists: `HEAD`,
  base ancestry, `diff`, `show`, untracked and dirty status. The shared root is
  never read for a run that owns a worktree.
- The reaper deletes the directory, its registration and its run branch on merge
  success, merge failure, step block, plan pause, plan cancel and run failure.
  It is idempotent by run id: a missing directory, a missing branch and a second
  call all succeed.
- A startup sweep removes every directory under the project's worktree folder
  (`worktreesDir`, outside the project) that no
  live run claims, and deletes the orphan branches.
- Only a path strictly under that folder, or under the
  `.conductor/worktrees` older versions used, is ever touched or killed.
  Legacy rows that point at the root are released without a filesystem effect.
- Processes whose working directory is inside a removed worktree are killed
  before the directory goes.
- A rebase changes the commit and the tree, so acceptance runs again on the
  rebased tree even when the caller passed `verifyAcceptance: false`. A
  fast-forward keeps the tested tree and does not re-run.
- `isolateWorktrees` is on by default. A workspace outside git keeps the old
  no-code-change path; a git adapter without worktree support blocks with
  `worktree_unsupported` and never falls back to the shared root.

## Measurements

| proof                              | count      | result                                                                 |
| ---------------------------------- | ---------- | ---------------------------------------------------------------------- |
| generated isolation scenarios      | 216        | 0 failures, 0 leftover worktrees, 0 leftover branches, 0 leftover pids |
| terminal transitions reaped        | 24         | 24 created, 24 reaped                                                  |
| crashed worktrees swept at startup | 30         | 30 removed, branches removed                                           |
| plan-level concurrency             | 2 plans    | both dispatched, both bound, each saw only its own file                |
| fallback adapter                   | 1          | blocked with `worktree_unsupported`                                    |
| fast gate with isolation on        | 1543 tests | 0 failures, 40.4 s                                                     |

The 216 scenarios cross 2, 3 and 6 concurrent plans, 1 to 52 files per plan,
eight dirty shapes (plain, staged, deleted, rename, collision, untracked,
node_modules, ignored), eight transitions (merge, conflict, acceptance failure,
block, pause, cancel, crash, live worker) and four reap shapes (live,
grandchild, double fork, setsid). Each one asserts no plan sees another plan's
marker, the expected verdict, and zero leftovers by `git worktree list`, the
filesystem and a ps scan.

## The two affected plans

- 01M9FY6F43MY is paused; its reap fix already landed in f9459b5.
- 01M9G1B49JE3 is blocked at `measure` on this defect; its stashed work can be
  resumed once isolation lands.

```json
{
  "worktreesCreated": 24,
  "worktreesReaped": 24,
  "orphansSwept": 30,
  "scenarios": 216,
  "gateTests": 1543,
  "survivors": 0
}
```
