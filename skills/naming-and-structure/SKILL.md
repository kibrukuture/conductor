---
name: naming-and-structure
description: Naming a variable, type, file or folder in Conductor, or fixing a failure from the naming gate. Use when lint:naming rejects a name or a new module is added.
---

# Naming and structure

- The gate is `bun run lint:naming`. A change may not turn a cohesive file into a drifting one. The base commit is the record, so drift that already existed there is not charged to you, and a new file must land with its folder in the majority of its commits. Size is not a criterion and there is no baseline file.
- The head noun carries the meaning. Use the glossary in `docs/glossary.md`; a head that is not a concept, a technical term or a glossary word fails.
- These words describe nothing and are banned: data, result, results, value, values, item, items, temp, obj, arr, cb, res, val, stuff, thing, info.
- A name must agree with its type: `step: StepRow`, `plans: PlanRow[]`, not `row` for both. An array takes the element head, plural.
- Booleans read as a question: `isOpen`, `hasLease`, `canRetry`, `shouldCompact`. No `flag`, no `status` for a boolean.
- Put units and clocks in the name: `timeoutMs`, `durationMs`, `bytes`, `now`, `startedAt`. A bare `timeout` is ambiguous.
- Collections are plural, one element is singular. `run` is a row; `runs` is a table.
- Symmetric pairs stay symmetric: open/close, start/finish, create/delete, acquire/release. Do not say begin here and start there.
- Ordinals are for facts, not siblings: `version 2`, `attempt 3` are facts; `first`/`second` for two values that differ by role means the role is missing from the name.
- Co-change is a naming rule too: inside a capability, a file must land with its own folder in the majority of its commits. A large file that keeps changing with its concept is fine; a small file that mostly changes for strangers is not. The gate compares the base commit with the head, so it judges the change, never the file's size.
- One head noun per file. If the file exports two unrelated concepts, it is two files.
- File names are kebab-case `feature.layer.ts`, and the folder is feature-first, never a `utils` or `helpers` dump.
