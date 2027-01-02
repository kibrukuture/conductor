<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.svg">
  <img alt="An agent says: Done. Everything works. Conductor says: No. Given -1 it says -1 and not 0." src="docs/images/hero-light.svg">
</picture>

An agent says “done” when something _looks_ finished. The next one reads an old note, believes it,
and starts in the wrong place.

**Conductor believes neither.** It reads the code, asks it, and answers with the place, the reason and
the way out. There is no setting, no comment and no script that switches a rule off.

## Start in a minute

You need [Bun](https://bun.sh) 1.5 and git.

```sh
git clone https://github.com/kibrukuture/conductor && cd conductor
bun install && bun run build                 # dist/conduct: one file, with everything in it
ln -s "$PWD/dist/conduct" ~/.bun/bin/conduct
```

Then, in your own project:

```sh
conduct connect --yes
```

From now on every commit and every push is judged, whoever makes it. Claude agents also hear from Conductor by
themselves, when they begin and when they want to stop; any other agent runs `conduct next` first. Then file the
first [proof](#proofs-instead-of-notes), or tell an agent to.

## How it goes

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/flow-dark.svg">
  <img alt="A session begins and is told where things stand. An agent works and says done. Conductor asks the code. What holds leaves the list, what does not is refused with the reason." src="docs/images/flow-light.svg">
</picture>

### “Where were we?”

Nobody writes a handover. Conductor looks and asks, at that moment, so it does not matter how the last
session ended. Only what was agreed can't be found in code, so that is one line: `conduct job "<line>"`.

```console
$ conduct next
Conductor asked the code just now: 11 of 12 proofs hold.
AGREED     Speed up the papers. Next: measure. Never touch the login.  (papers, you are on it, said 2026-12-30 18:02 UTC)
NOT SAVED  src/papers.ts
NOT JOINED late-night  (it mends login)
BROKEN     Other nuts are warned of  src/food/eye.ts:1
    given ["may contain nuts"] it says false and not true  [nuts]
WISHED     Read blood tests
```

### “Done.” “No.”

Every refusal says where, why, and what to write instead.

```text
src/orders/retry.ts:6:7 CTS-EMPTY-CATCH an empty `catch` is not allowed; the failure disappears and nobody learns of it
  6 | } catch (error) {
      ^
  fix: Say in code what a failure means here: return a value, record it, or throw.
  not this: try { save(); } catch {}
  but this: try { save(); } catch (error) { throw new Error("the order was not saved", { cause: error }); }
```

## Proofs instead of notes

A proof is a few lines of data: what the code is given, and what has to come.

```json
{
  "says": "Other nuts are warned of",
  "asks": "src/food/eye.ts#warns",
  "cases": [{ "gives": ["sugar and oats"], "wants": false }, { "gives": ["may contain nuts"], "wants": true }]
}
```

Nobody writes down whether it holds. **The code is asked, every time.** So nobody can finish something
and forget to say so, and nobody can say so without having done it.

| Somebody…                                | Conductor…                                                   |
| ---------------------------------------- | ------------------------------------------------------------ |
| deletes a proof or makes it easier       | wants it back, word for word                                 |
| learns the answers by heart              | asks cases that are sealed, and nobody has seen              |
| mends one thing and breaks its neighbour | shows the case that was right before                         |
| leaves a `HANDOFF.md`                    | refuses it, because nobody can tell whether it is still true |
| breaks off in the middle                 | tells the next one what lies there unsaved                   |

It is quick: only the few files a proof really touches are asked, and a proof nothing has touched is not
asked at all. More in **[docs/PROOFS.md](docs/PROOFS.md)**.

## What it is, and what it isn't

**It judges TypeScript:** servers, web pages and phone apps, each by what really exists where it runs. In
files of every other kind it looks for keys and passwords, and each answer says what was not judged.

**It writes no code**, makes no plans and merges nothing.

**It doesn't know everything.** It can't know of a fault nobody has filed, or tell a good made-up one from a real
one. And whoever owns the computer can get around what runs there.

## Commands

| Command                | What it does                                                           |
| ---------------------- | ---------------------------------------------------------------------- |
| `conduct next`         | Where the project stands                                               |
| `conduct job "<line>"` | What was agreed, told first to whoever goes on; `job done` ends it     |
| `conduct check`        | Judges the last commit from zero; `--work` the folder as it lies there |
| `conduct watch`        | Stays open, and speaks up as soon as a file is saved                   |
| `conduct seal <name>`  | Hides some cases of a proof from whoever mends the code                |
| `conduct prove`        | Breaks the code on purpose and shows what no test notices              |
| `conduct learn`        | Turns a bug into a rule of this project                                |
| `conduct fix`          | Writes the settings and import paths Conductor asks for                |
| `conduct rules`        | Every rule, and what to write instead                                  |
| `conduct connect`      | Plugs it into a repository, for all its branches                       |

<details>
<summary><b>What <code>conduct connect</code> sets up, and GitHub</b></summary>

Without `--yes` it only shows what it would write.

1. **When a Claude agent begins**, it is told where the project stands.
2. **When it wants to stop**, it gets the findings back and goes on as long as it mends something. When nothing
   is left, the lines it wrote are broken on purpose, and whatever its tests don't notice goes back to it as well.
3. **Before a commit** the folder is judged, by a git hook that all branches share.
4. **Before a push** each commit that leaves the computer is judged from zero.
5. **On GitHub** every pull request is judged as it would be after the merge. There the code is only read:
   nothing in it is run, so proofs are looked at and not asked.

The first four can be got around by whoever owns the computer. The last can't be got around from a branch:
GitHub takes that workflow from the default branch, and a change that would loosen it is a finding itself.
It always runs the newest Conductor, so a project has nothing to change when Conductor gets better.

Two things only the owner of the repository can do, in its settings on GitHub:

- **Make the check named `conductor` required**, or a pull request can still be merged without it. A private
  repository needs a paid plan for that. Without one the check still shows red, but the merge button stays open.
- **In a public repository, allow the workflow to start.** GitHub switches `pull_request_target` off there by
  default. Under Actions, Policies, add a policy for `.github/workflows/conductor.yml` that allows the events
  `pull_request_target`, `merge_group` and `push`.

</details>

<details>
<summary><b>Work on Conductor</b></summary>

```sh
bun test                 # the whole suite
bun run test:built       # the same commands with the one file
bun run check            # Conductor judges itself
bun run hostile:proofs   # 50 honest and dishonest changes, in each of twelve projects
bun run hostile <folder> # writes out the twelve projects that try to get past the rules
```

The one file carries the compiler and the formatter along and compares them with what it carries before
every use. On Linux, whatever runs a project's code needs `bubblewrap`. How it judges: [docs/CHECK.md](docs/CHECK.md).

</details>

---

Created by [Kibru Kuture](https://github.com/kibrukuture).
