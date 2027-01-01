# Conductor

Created by [Kibru Kuture](https://github.com/kibrukuture).

Conductor judges code. It never writes any.

It is made for projects in which AI agents write most of the code. An agent says
"done" when something looks finished; Conductor says whether it is. It reads a commit,
or the folder while someone is still working, and answers with the place, the line
itself, what is wrong there, and how the right code looks:

```
src/orders/retry.ts:6:7 CTS-EMPTY-CATCH an empty `catch` is not allowed; the failure disappears and nobody learns of it
  6 | } catch (error) {
      ^
  fix: Say in code what a failure means here: return a value, record it, or throw.
  not this: try { save(); } catch {}
  but this: try { save(); } catch (error) { throw new Error("the order was not saved", { cause: error }); }
```

Nothing in a project changes how it is judged: no settings file, no comment, no script,
no environment. There is no way to switch a rule off.

## Commands

| Command                    | What it does                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `conduct check [folder]`   | Judges the last commit, from zero. `--work` judges the folder as it lies there now |
| `conduct next [folder]`    | Where the project stands: what is broken, unsaved, not joined, wished for          |
| `conduct seal <name>`      | Hides some cases of a proof from whoever mends the code                            |
| `conduct watch [folder]`   | Stays open and says what is wrong as soon as a file is saved                       |
| `conduct connect [folder]` | Plugs Conductor into a repository, once for all its branches                       |
| `conduct prove [folder]`   | Breaks the code on purpose, in a copy, and shows what no test notices              |
| `conduct learn [folder]`   | Turns a bug into a rule of this project                                            |
| `conduct fix [folder]`     | Writes the compiler settings, import paths and layout Conductor asks for           |
| `conduct rules`            | Every rule, and what to write instead                                              |

`conduct help` lists the options.

## Where the work stands

Notes about what is done and what is open are wrong as soon as somebody forgets one. So
there are none. A project keeps **proofs**, which are data and no code:

```json
{
  "says": "Other nuts are warned of",
  "asks": "src/food/eye.ts#warns",
  "cases": [{ "gives": ["sugar and oats"], "wants": false }, { "gives": ["may contain nuts"], "wants": true }]
}
```

Nobody writes whether it holds. Conductor asks the code, in a closed box, and `conduct next`
says what came. An agent hears it when it begins, however the last session ended:

```
Conductor asked the code just now: 11 of 12 proofs hold.
NOT SAVED  src/papers.ts
BROKEN     Other nuts are warned of  src/food/eye.ts:1
    given ["may contain nuts"] it says false and not true  [nuts]
WISHED     Read blood tests
```

Before a commit, before a push and when an agent wants to stop, what was there is compared with
what is there now: a proof may not be lost or made easier, what was right may not be wrong now, and
what is mended has to be right for cases that are sealed as well. `docs/PROOFS.md` has the rest, and
what it can't do.

## Plug it into a project

```sh
conduct connect          # shows what it would write
conduct connect --yes    # writes it
```

It sets up four places, for every branch and working copy there is or will be:

1. **Before a commit** the folder is judged, by a git hook that all branches share.
2. **Before a push** each commit that leaves the computer is judged from zero.
3. **When a Claude agent wants to stop**, it gets the findings back and goes on as long as
   it mends something. When nothing is left, the lines it wrote are broken on purpose, and
   whatever its tests do not notice goes back to it as well.
4. **On GitHub** every pull request is judged as it would be after the merge.

The first three can be got around by whoever owns the computer. The last cannot be got
around from a branch: GitHub takes that workflow from the default branch, so a pull request
cannot change how it is judged, and a change that would loosen it for the next one is a
finding itself.

Two things only the owner of the repository can do, in its settings on GitHub:

- **Make the check named `conductor` required**, or a pull request can still be merged
  without it. A private repository needs a paid plan for that. Without one the check still
  runs and shows red, but the merge button stays open.
- **In a public repository, allow the workflow to start.** GitHub switches
  `pull_request_target` off there by default. Under Actions, Policies, add a policy for
  `.github/workflows/conductor.yml` that allows the events `pull_request_target`,
  `merge_group` and `push`.

On GitHub the code is only read. It is never checked out, and nothing in it is run.

## Install

```sh
bun install
bun run build            # makes dist/conduct, one file with everything in it
```

The file needs nothing else on the computer but git. It carries the compiler and the
formatter along, lays them out once, and compares them with what it carries before every use.

On Linux, running a project's own tests (`check --tests`, `prove`) needs `bubblewrap`.

## What it looks at

TypeScript: servers, web pages and phone apps, each judged by what really exists where it
runs. A `document` in a server or a `Bun` in a phone app is an error. Files in other
languages are not judged, and every answer says so, except that every file, whatever its
kind, is searched for keys and passwords.

More on the rules: [docs/CHECK.md](docs/CHECK.md).

## Work on Conductor

```sh
bun test                 # the whole suite
bun run test:built       # the same commands with the one file
bun run check            # Conductor judges itself
bun run hostile <folder> # writes out the twelve projects that try to get past it
```
