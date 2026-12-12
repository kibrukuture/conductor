---

name: naming-and-structure
description: Naming a variable, type, file or folder in Conductor, or fixing a naming or dependency finding. Use when the check rejects a name or an import, or a new module is added.
---

# Naming and structure

- The check is `bun bin/conductor.ts check . --ref HEAD`, the same one every project gets. Each finding says what to do.
- These words say nothing and are refused: data, result, value, item, info, temp, obj, arr, cb, res, val, stuff, thing. Name what it is.
- A yes-or-no name reads as a question: `isOpen`, `hasLease`, `canRetry`, `shouldCompact`.
- A length of time as a number ends in its unit: `timeoutMs`, `delaySeconds`.
- A list is named in the plural: `orders: Order[]`.
- File names are small letters with dashes. No `utils`, `helpers`, `common`, `misc` or `lib`: name a file after what is in it.
- No two files import each other in a circle. A capability is used through its `index.ts`, its `domain` imports only itself, its `application` never its `adapters`, and `src/shared` knows none of its users.
- Not checked, still good: use the words of `docs/glossary.md`; keep pairs together (open/close, start/finish, create/delete, acquire/release); one file, one subject.
