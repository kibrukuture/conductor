# Nx: removed

Nx was tried on 2026-12-09 and removed the same day. It is not used in this repository.

## Why it was removed

Real `nx affected` on 30 commits selected all 21 projects on 19 commits and none on 11. It never selected a partial set. Every source change reaches `root-engine` or `root-shared`, and Nx walks dependents through those hubs, so affected collapses to the full workspace. A selector that always selects everything is slower than the plain suite, not faster.

| Measurement              | Value |
| ------------------------ | ----- |
| Commits analyzed         | 30    |
| All 21 projects affected | 19    |
| No project affected      | 11    |
| Partial set              | 0     |

## What was removed

`nx.json`, the 21 `project.json` files, the `nx` dev dependency and its lock entries, the `.nx/` ignore, the four remaining Nx plans, and the plan manifests. The measurement is recorded here so the decision is not repeated.

The suite stays `bun test`, sharded in CI, and the gate stays `bun run gate`.

## File-level selection: also removed

`scripts/affected-tests.ts` selected test files by walking the import graph file by file instead of by Nx project. It was never wired into the gate or CI, and its only consumer was its own test, which ran the default suite inside a test to compare times and failed whenever other test workers ran beside it. It was removed on 2026-12-11 after this measurement over the last 39 first-parent commits that changed TypeScript:

| Measurement                                                       | Value |
| ----------------------------------------------------------------- | ----- |
| Test files                                                        | 243   |
| Median share of test files selected                               | 79%   |
| Commits selecting more than 95%                                   | 2     |
| Test files reached by `src/shared/core.ts` or `src/shared/ids.ts` | 230   |

Nearly every test reaches the shared hubs, so file-level selection saves about a fifth of the suite at the cost of a new way to miss a regression. Faster runs come from parallel workers and from running the static checks beside the tests instead.
