# Nx affected tests for Conductor

Decision record and measurement baseline. The decision is to use Nx 24.1.1 as the project graph and task cache. No custom selector, graph, preload or cache is written. The test target stays `bun test`.

## Why Nx

- Nx models each capability as a project and selects tasks from their declared inputs, not from a hand-written list.
- `nx affected -t test --base=<sha> --head=<sha>` selects only the projects whose inputs changed, and the tasks of the projects that consume their outputs.
- Nx hashes inputs, so a fixture, config, schema, lockfile or tsconfig change is visible instead of an invisible filesystem read.
- Nx caches successful results, so an unchanged project is a cache hit.
- `dependsOn` orders tasks but does not carry a change; the change crosses a boundary only through declared inputs such as `^production` or dependent outputs. This is the documented Nx rule and it is the main configuration risk.

Primary sources read on 2026-12-09:

- https://nx.dev/ci/features/affected — "nx affected selects and runs only the tasks that need to run for the given changes"; it uses Git, selects tasks whose inputs include a changed file, and selects tasks that read the outputs of a selected task.
- https://nx.dev/reference/project-configuration — project targets live in `project.json` or `package.json`, `nx:run-commands` runs a command, `cache: true` caches a target, and `inputs` / `namedInputs` / `dependsOn` are explicit.

## Current measurements

Measured on this workspace on 2026-12-09.

| Measurement | Value |
|---|---|
| Full serial suite | 97.04s wall, 1,480 tests / 228 files (junit run, 2026-12-09) |
| Local default pass, four workers | 12.9s (208 files, 120s ceiling) |
| Local heavy pass, four workers | 18.4s (20 files, 240s ceiling) |
| CI shard 1 / 2 / 3 / 4 | 1m4s / 1m10s / 42s / 1m5s |
| CI aggregate gate job | 29s |
| Slowest test files | conflict-resolver 5.24s, visual-assert 4.41s, recording-policy 4.23s, land-policy 3.77s, visual-capture 3.09s, visual-failure 2.97s, terminal-wiring 2.88s, truth-reconciler 2.40s, branch-cleanup 2.39s, visual-video 2.02s |
| Nx version to install | 24.1.1 |

The current CI runs the full suite in four native `--shard` jobs, about 57 files each, and the required `gate` job aggregates them. This is the baseline Nx must match or beat.

## Project model

One Nx project per capability under `src/capabilities`, plus one each for `src/engine`, `src/app`, `src/runtime`, `src/shared`, `src/agent`, and the test helpers and fixtures.

There are 15 capability projects and 6 root projects, 21 in total:

```
src/capabilities/approvals        src/capabilities/artifacts
src/capabilities/browser          src/capabilities/campaigns
src/capabilities/compaction       src/capabilities/computer
src/capabilities/events           src/capabilities/leases
src/capabilities/models           src/capabilities/plans
src/capabilities/runs             src/capabilities/sessions
src/capabilities/steward          src/capabilities/truth
src/capabilities/visual
src/engine  src/app  src/runtime  src/shared  src/agent  test
```

Each capability project owns the test files that exercise it. `test/` owns only the shared helpers and fixtures and is an input to every test target. The capability test command lists the files that belong to the project; it does not run `bun test` over the whole tree.

The import graph has 121 edges. It is dense in the roots: `src/engine` imports 15 projects, `test` imports 20, `src/app` imports 11, `src/capabilities/plans` imports 10, `src/capabilities/runs` imports 8. A change to `src/shared`, `src/engine` or `test` selects every project. That is the conservative, correct behavior and it is why affected alone is not the merge gate.

## Affected simulation over the last 30 commits

Nx is not installed in the planning phase, so these counts come from the import graph and the changed paths. They are a conservative simulation, not an `nx affected` result. The `nx-baseline` and `inputs-and-graph` plans replace this table with real Nx output.

| Result | Count |
|---|---|
| Commits analyzed | 30 |
| Commits where every project is affected | 13 |
| Commits where only the changed project or none is affected | 17 |
| Average affected projects | 9.17 of 21 |
| Minimum / maximum | 0 / 21 |

Examples: `6f2d3fa` changed only `scripts/default-suite.ts` and selected 1 of 21; `616044e` selected 1; the audit commits that touched `src/shared`, `src/engine` or `test` selected 21. The simulation over-approximates because it treats all of `test/` as one project; real Nx will map each test file to its capability and select fewer projects for capability-only changes.

The honest conclusion: affected is a large win for capability-only changes, and no win for shared/engine/test changes. The cache is what makes the broad changes cheaper after the first run.

## Inputs

Every test target declares:

- the project source;
- the project's test files;
- `test/` helpers and fixtures;
- `conductor.json`;
- `package.json` and `bun.lock`;
- `tsconfig.json` and `tsconfig.strict.json`;
- any gate baseline the project reads (`naming-baseline.json`, `naming-vocabulary.json`, `structure-baseline.json`, `eslint-suppressions.json`, `tsconfig.strict-baseline.json`).

A lockfile change is an input change. Nx's default is that a lockfile change affects every task; the model keeps that conservative default. Do not set `projectsAffectedByDependencyUpdates: "auto"` unless the real affected measurement proves it is safe.

A fixture change is an input change, not an invisible read. A fixture under `test/` selects every test target because `test` is a shared input. A fixture under a capability selects that capability and its dependents.

## Boundaries

- Step acceptance: `nx affected -t test --base=<step base>`.
- Plan final check: `nx run-many -t test`, with cache hits.
- PR CI: `nx run-many -t test`, with the Nx cache restored and saved.
- Merge queue: `nx run-many -t test --skip-nx-cache`, cold, on the combined tree.
- Nightly: `nx run-many -t test --skip-nx-cache` on master, to catch cache and graph drift.
- Never merge on the affected set alone.

The merge queue is deliberately cold. Affected and cache make the PR fast; the cold merge run is the proof that the cache did not hide a test.

## Cache

- Local cache: `.nx/cache`, ignored by git.
- CI cache: restore and save `.nx/cache`, keyed by the lockfile and the Nx version.
- Cache only successful tasks. A failed or timed-out task is never stored as a pass.
- Report cache hits and misses per run, so a suspiciously fast run is visible.
- `--skip-nx-cache` is mandatory for the merge queue and nightly.

## Risks

- **Dense roots.** `src/shared`, `src/engine` and `test` select every project. The win is capability-only changes, not root changes.
- **Test mapping.** The model must map each test file to its capability. A wrong mapping is a missed test; the validation plan includes capability, fixture, shared and no-change cases.
- **`dependsOn` is not an input.** The graph must declare `^production` or the dependent outputs, or a change will not reach the consuming project. The validation plan includes a shared-change case that must select dependents.
- **Lockfile default.** A lockfile change selects everything. That is correct, but it means dependency updates are full runs.
- **Cache drift.** A stale cache is a missed test. The merge queue and nightly cold runs are the backstop.
- **Gate approvals.** `package.json` and `conductor.json` are in `PROTECTED_GATE_FILES`; `nx.json` and the project files are not. The user rule requires the same approval for them. The `nx-baseline` plan's first step requests the approval for `package.json` and `conductor.json`, and the commit carries `Conductor-Gate-Work` naming `nx.json` and the project files. Closing the gap in `PROTECTED_GATE_FILES` is itself a gate change and belongs in that step.
- **Nx version.** 24.1.1 is the version measured by `npm view nx version` and the global `nx --version` on 2026-12-09. Pin it.

## Verdict

Not "way better" for this repository as it stands. Better, with real limits.

The hard evidence:

- 13 of the last 30 commits touch `src/shared`, `src/engine` or `test`, so they select all 21 projects. The average is 9.17 of 21.
- The graph has 121 edges. `src/engine` imports 15 projects, `test` imports 20, `src/app` imports 11, `plans` imports 10, `runs` imports 8. The hubs dominate.
- The current suite is 97s serial, 31s split, and about one minute per CI shard. An Nx cold run starts one `bun test` process per project; it may be slower than the current split. The cache is the win, not the cold run.
- The plan's PR CI uses `nx run-many -t test`, which still runs every project. It is faster only through cache hits. If the goal is "a PR tests only what it changed," the PR CI must use `nx affected` with the cold merge as the backstop. The plan does not do that yet.
- The `test/` helpers and fixtures are a shared input; any test change selects every test target. Splitting them by capability is the only way to reduce that.

What I would change:

1. Use `nx affected -t test --base=origin/main --head=HEAD` for PR CI, and keep `nx run-many -t test --skip-nx-cache` for the merge queue. The cold merge is the safety net, so the PR can be incremental.
2. Gate the program after `inputs-and-graph`. If the real affected set is more than half the projects for most code commits, stop and keep the current shards. Do not build cache and wiring on a graph that selects everything.
3. Split `test/` helpers and fixtures by capability, keeping a shared helper project only for genuinely shared code.
4. Measure the Nx cold run before claiming a win. If it is slower than the 31s split, keep the split for cold runs and use Nx only for affected and cache.
5. Strengthen the step acceptance: the cache step must assert a cache hit, the validation step must assert the selected set, and the affected step must run all 30 commits, not one.
6. The engine's `PROTECTED_GATE_FILES` covers `package.json` and `conductor.json`, not `nx.json` or the project files. The first plan's gate-approval step covers the two protected files; the nx files need the trailer and a recorded decision, or the protected list must be extended in that same approved change.

The first two plans are worth running. The remaining four should wait for the real affected numbers.

## Plan order

1. `nx-baseline` — install Nx, one project per capability, test targets, verify `nx run-many` equals the current suite.
2. `inputs-and-graph` — inputs, dependsOn, real affected counts on 30 commits.
3. `cache` — local and CI cache, hit reporting, cold merge.
4. `wiring` — step affected, plan run-many, merge cold, tests.
5. `validation` — capability, fixture, shared and no-change cases; cold equals full.
6. `full-proof` — measure the reduction, prove no missed tests, prove the merge is cold.

Every plan final check is `bun run gate`. The first plan is activated only because the board is clear; the rest stay drafts.

## Unverified

- The real `nx affected` counts on the 30 commits. The simulation is not Nx.
- The real cache hit rate and the cold-run cost after the project graph exists.
- The exact mapping of each test file to its capability.
- The Nx install cost and any lockfile change in this workspace.

These are the first measurements the plans must produce.

## Created plans

| Plan | Id | Status |
|---|---|---|
| nx-baseline | `01M9D7X0AT2QE9TWMA6PYGQP9E` | active |
| inputs-and-graph | `01M9D7X0C2YVXSK3NG9TBRTNEY` | draft |
| cache | `01M9D7X0D816QGNG01HJJ5SVHS` | draft, deferred |
| wiring | `01M9D7X0EGTBT63JY9MW6NSN86` | draft, deferred |
| validation | `01M9D7X0FRPA5CRZG974HYEN52` | draft, deferred |
| full-proof | `01M9D7X0GYDV4BP2WMZXB8GJQF` | draft, deferred |
