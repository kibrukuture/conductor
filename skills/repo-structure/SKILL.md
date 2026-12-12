---

name: repo-structure
description: Organizing files and folders, naming modules, or deciding where new code belongs. Use when creating a file or moving code.
---

# Repo structure

- Feature-first, not layer-first. Group code by what it does, not by the kind of file.
- Each feature has one public entry. Everything else is internal.
- Shared code lives in a shared module only when a second consumer exists. Do not pre-extract helpers.
- In a monorepo: `apps/` is wiring, `packages/` is logic, grouped by domain then typed (`feature`, `ui`, `data-access`, `util`).
- File names: `feature.layer.ts` (`plans.verify.ts`). Tests: `feature.layer.test.ts`, co-located.
- One concept per file. If a file needs "and" to describe it, split it.
- Docs live with the thing they describe.
- Delete dead code instead of commenting it out. Git remembers.
