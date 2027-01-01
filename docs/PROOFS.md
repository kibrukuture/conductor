# Proofs

A proof is `proofs/<name>.json`: what it `says` works, in one line; the function it `asks`, as
`src/file.ts#function`; and `cases`, each with what it `gives` and what it `wants`. A function that throws
answers `{"throws": true}`. `needs` names a program without which it can't be asked.

- **Nobody keeps a list.** A proof stays for good. Whether it holds is found out by asking, so finishing
  something and forgetting to say so is not possible, and neither is saying so without having done it.
- **Ways.** Code that can't be asked with plain data gets a small file in `proofs/ways/` that prepares the
  question. Conductor mutes the code behind it: if right answers still come, the way is refused.
- **Sealed cases.** `conduct seal <name>` takes some cases out and closes them with the key in
  `proofs/seal.pub`. The other half lies outside the project (`seals/` in Conductor's own folder, or
  `CONDUCTOR_SEAL_KEY`). So code that knows the visible answers by heart is found out.
- **Wishes** are lines in `WISHES.md`. One that is built names its proof, `- Read blood tests [blood-tests]`.
  A wish may have one page, `wishes/<name>.md`, for everything that was thought about it. It begins with `# ` and the
  first words of its line, and can't go while the wish stands. It says what is wanted and never what was done.
- **Bundles.** A heading with a number in `WISHES.md`, `## 2. The camera`, makes a bundle of what stands under it:
  built whole, tried from beginning to end, and only then the next one. `conduct next` says which one it is now. A
  bundle is open or done, and nothing between: done when the proof of everything in it holds.
- **The agreed job** is one line for each branch, `conduct job "<line>"`, until `conduct job done`. It says what is
  meant to happen and never what was done. It lies in git's own folder: every working copy on this computer shows
  it, and it is in no commit and not on GitHub.
- **Notes** have a place only as a README, as a dated reason in `decisions/`, or where the program reads
  them. Old ones may lie there until they are cleared away. They can't be written on.
- All of this begins with the first proof of a project. Until then none of it says anything, and with it the old
  notes and wishes may still be put in order.

## How it is fast

Only the files the asked function reaches are copied: 50 of 2,900 in one large project, 0.2 s where a
whole copy took 45. When none of them has changed, the proof is not asked at all. Answers are remembered under
a key made of everything they depend on. What leaves the computer is asked anew, and what was just mended is
asked six times and in the whole project.

## Where it is asked

Before a commit, before a push, when an agent stops, and with `conduct check --proofs`. **Not on GitHub:**
there the workflow runs with the rights of the main branch, so Conductor only reads, as before. It sees a proof that is
gone, changed or unreadable, and notes that have no place. It does not see code that is wrong.

## What it can't do

- Know of a fault nobody filed.
- Tell a fault that is made up from a real one, when it could be true.
- Catch code that was built to answer differently once the real program has started.
- Open the sealed cases on a machine without the key. They are then not asked, and `conduct next` says so.
- Keep out whoever owns the computer: hooks can be skipped, and the key can be read.

`bun run hostile:proofs` tries 50 honest and dishonest changes in each of twelve projects.
