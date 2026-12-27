# Conductor: how it works, how it plugs in, and what I propose

Written 2026-12-28, after reading all 429 source files of version dde7506. I did not read its 257 test files one by one.

**Nothing in Conductor has been changed. This is only a proposal.**

Words used here:

- **Today**: how it is now.
- **Proposed**: does not exist yet.
- **Proven**: I ran it in a throwaway copy and saw it happen.
- **Read**: I saw it in the code but have not run it.

## 1. What Conductor is today

Conductor is two things in one program.

```
                         CONDUCTOR
        ┌───────────────────┴───────────────────┐
        │                                       │
   THE JUDGE                               THE BUILDER
   conduct check                           conduct
   Reads the code and says                 You say what you want. It plans,
   what is wrong, where,                   lets an AI agent write the code,
   and how to fix it.                      judges it, and merges what is good.
        │                                       │
        └───────── the same rules ──────────────┘
```

Brioela uses only the judge today. `bun run verify` calls it as its last step.

The rules are inside Conductor. A project cannot switch one off, and no comment in the code can either. That stays.

## 2. What the judge checks

It is far more than types. It can report 54 different things, in these groups:

| Group            | Examples                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Allowed language | Only listed TypeScript is allowed. No `enum`, `var`, `namespace`, `==`, `delete`                                                              |
| Types that lie   | `any`, `as`, `!`, hand-written type guards, `@ts-ignore`                                                                                      |
| Names            | `result`, `data` and `item` say nothing. Yes-or-no names start with `is` or `has`. Lists are plural. Times carry their unit, like `timeoutMs` |
| Hidden failures  | Empty `catch`, forgotten promises, a `switch` that misses a case, 0 treated as "missing"                                                      |
| Tests            | Switched-off tests, and tests that pass whatever the code does                                                                                |
| Structure        | No relative imports, no import circles, no layer reaching into another                                                                        |
| Leftovers        | Copied functions, exports nobody uses                                                                                                         |
| Off switches     | Comments that silence any checker                                                                                                             |

Every finding already has the five things you asked for: the rule, the file, the line, what is wrong, and how to fix it.

## 3. The flow today

**The judge:**

```
 saved commit ──► take exactly those files ──► rules on each file
                                                     │
                                               TypeScript check
                                                     │
                                          rules across all files
                                                     │
                                                     ▼
                              COMPLIANT   or   a list of findings
```

It judges a commit, not the files you are still editing. A full run on Brioela took 32 seconds just now.

**The builder:**

```
 your words ─► plan ─► step ─► agent writes in its own copy ─► judge + tests + reviewer
                        ▲                                            │
                        └────────── sent back, with reasons ◄── bad ─┤
                                                                     │ good
                                          next step, or the end ◄────┘
                                                     │
                                    whole project judged again ─► GitHub ─► merged
```

## 4. Proposed: one locked binary

**My judgment: both ideas make sense, but they do different jobs.**

- **Compiling** makes Conductor one file: easy to install, the same version everywhere, no loose parts. By itself it protects little.
- **Locking** is the real protection. It comes from where the file lives and from GitHub judging again.

If I had to choose only one thing, it would be GitHub judging again. It is the only place an agent on this Mac cannot reach around.

**Proven:** `bun build --compile` builds it, 158 MB. It starts, but `check` then stops, because it looks for its formatter as a separate file. Seven places in the code look for files beside themselves. Those files must go inside the binary.

### Why it needs a lock

Today Conductor is a folder of plain files that belongs to your user account. An AI agent on this Mac usually runs as you, so it can open that folder and change a rule.

I tested what compiling alone does:

| What I did to the binary                    | What happened                   |
| ------------------------------------------- | ------------------------------- |
| Changed a few letters inside                | macOS refused to start it. Good |
| Changed it and signed it again, one command | It started. **Not good**        |

So compiling alone is not a lock. It takes four layers:

```
 ┌─ 1. ONE BINARY ─────────────────────────────────────────────┐
 │  No loose rule files to edit.                               │
 │ ┌─ 2. SIGNED ─────────────────────────────────────────────┐ │
 │ │  With your Apple certificate, so a copy is recognisable.│ │
 │ │ ┌─ 3. OWNED BY THE SYSTEM ────────────────────────────┐ │ │
 │ │ │  Changing it needs your Mac password.               │ │ │
 │ │ │ ┌─ 4. JUDGED AGAIN ON GITHUB ─────────────────────┐ │ │ │
 │ │ │ │  GitHub downloads its own copy, compares the    │ │ │ │
 │ │ │ │  fingerprint and runs the same check.           │ │ │ │
 │ │ │ └─────────────────────────────────────────────────┘ │ │ │
 │ │ └─────────────────────────────────────────────────────┘ │ │
 │ └─────────────────────────────────────────────────────────┘ │
 └─────────────────────────────────────────────────────────────┘
```

**A correction to what I said in the chat:** a folder "only you can write to" is not enough, because agents run as you. It has to belong to the system.

**What the lock cannot do:**

- An agent can still read the rules inside a binary. It just cannot change them.
- An agent can skip the check on this Mac. Layer 4 catches that, if GitHub refuses to merge without it.
- Anyone who has your Mac password or can change your GitHub settings can get around it.

**The price:** an update needs your password once, and each kind of computer needs its own binary.

## 5. Proposed: how it plugs into any project

One command in the project, once: `conduct connect`

It looks at the project, shows what it found, and writes one small file:

```
 conductor.lock
   version      which Conductor judges this project
   fingerprint  so a swapped binary is noticed
   apps         the parts it found: server, website, phone
```

The file can only say **which** Conductor and **where** the apps are. It has no place for switching a rule off. Conductor also compares the list of apps with the real folders, so leaving one out is a finding.

Then the same judge speaks up at five moments:

```
   WRITING          AGENT ENDS A TURN     COMMIT           PUSH            MERGE
      │                     │                │               │               │
      ▼                     ▼                ▼               ▼               ▼
  live check         findings go back    changed files   whole project   GitHub judges
  on each save       to the agent        judged          judged          again
      │                     │                │               │               │
    tells                 tells            stops           stops         CANNOT BE
                                                                          SKIPPED
      └─────────────────────┴───── one judge, same rules ────┴───────────────┘
```

### The part that repeats by itself

`conduct watch` stays open while work goes on. It keeps the project in memory and re-checks after each save, only what the change can affect:

```
  Brioela                                    watching, 3 apps

  ✓ server       fine
  ✗ phone        2 findings
  ✓ website      fine

  apps/phone/src/talk/voice.ts : 41
     This promise is started and forgotten.
     Fix: write `await` before it, or handle its failure.
     New, 4 seconds ago.

  apps/phone/src/talk/line.ts : 12
     The name `data` says nothing.
     Fix: name what it is, such as `strokes`.

  Fixed in the last hour: 9
```

It speaks to three kinds of reader:

1. **You**, on the screen above.
2. **AI agents**, by handing them the findings when they finish a turn. The agent sees file, line and fix, and corrects it before you ever see it. Agents that offer no such moment are still caught at the commit.
3. **Code editors**, by underlining the exact spot. Editors share one common way to receive this, so one piece of work serves many.

The live check is for speed. The final word always stays with a full check of the commit, exactly as strict as today.

How fast that can be is in part 6.

### Making it general

| Today                                                               | Proposed                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------ |
| One set of settings for the whole repository                        | Each app judged for what it is: server, browser, phone |
| Only the main folder's packages reach an agent's copy. **Proven**   | Each app's own packages too                            |
| Swift, Python, HTML and others are silently passed over. **Proven** | The verdict says what was and was not looked at        |
| Tests always run with `bun test`                                    | Each app's own tests                                   |
| The builder only works on a Mac. **Read**                           | Linux too, with the same closed box around the agent   |

Other languages would come later, each as its own strict rule set. Until then Conductor says "not checked" instead of staying quiet.

## 6. Making it very fast

I measured before choosing. All of this is Brioela, about 1,300 files, on this Mac.

**Where the 33 seconds go today:**

```
 finding type errors                  about 23 s   ██████████████████████
 working out types for its own rules   about 6 s   ██████
 reading all files                     about 3 s   ███
 everything else                       about 1 s   █
```

**What I tried:**

| Idea                                                  | Measured                  | Verdict                                                                                     |
| ----------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------- |
| The newest TypeScript, version 7, for the type errors | 1.2 s instead of about 23 | Very promising. It reported 4 errors the old one does not, so each must be understood first |
| Stay open, and judge only the changed file            | About half a second       | Works for the rules that look at one file                                                   |
| Rules across all files, asked again after a change    | About 20 s                | Too slow like this. It works the same things out again each time                            |
| Split the work over four processes                    | 28 s                      | Hardly helps. Each one repeats the same work                                                |

**So this is what I would build:**

```
 file saved ──► changed file judged ──────────► about half a second
                      │
                      ▼
            a memory of who uses what
            (only this file's part is renewed) ─► rules across files

 commit or merge ──► everything judged from zero, trusting no memory
```

1. **Stay open**, so nothing is read twice.
2. **Remember who uses what**, for each file. Then "nobody uses this" and "this is a copy" need only the changed file.
3. **Use the new TypeScript** for type errors, after proving on real projects that it misses nothing the old one finds.
4. **Never judge the same files twice.** If exactly this version was already judged by this Conductor, the answer is there at once.

My aims are **under one second after a save** and **under ten seconds for everything**. The first is close to what I measured. The second is a hope: with the new TypeScript alone, Conductor's own rules still need close to 30 seconds, because today they reuse what the type check worked out.

Speed never decides the verdict. A fast answer is for whoever is writing. The merge always waits for the full one.

## 7. My own ideas

None of these is built or tested. Each makes Conductor stricter or smarter, never softer. Best first.

**1. Every bug becomes a rule.**
Each rule already carries code that must be caught and code that must be left alone. So when a bug is found, Conductor can write a new rule from it, try it on all your projects, and show you what it would have caught. You say yes or no. After a year it knows your mistakes, and no bought tool does.
_Cost: a bad rule would annoy, so it needs your yes._

**2. It breaks the code on purpose.**
A test can look fine and guard nothing. Conductor changes one thing in the new code, such as `>` to `<`, and runs the tests. If they still pass, they guard nothing there, and it shows you the line. An agent cannot fool this with pretty tests.
_Cost: many test runs, so only for changed lines, and in the background._

**3. It attacks itself.**
I found the five holes in part 8 by trying to sneak bad code past the judge. An agent can do that every week, in a throwaway copy. What gets through is a hole to close.
_Cost: some money for the model._

**4. It teaches before the mistake.**
Conductor already records why work was sent back. Before an agent starts, it gets the three mistakes agents make most in this part of the project, with the right way to write it.
_Cost: small._

**5. One cause, not forty findings.**
One wrong type can cause forty errors. Conductor finds the one that causes the others, puts it first and says "fix this, and 39 more go away".
_Cost: the guess can be wrong, so all findings stay listed below it._

**6. A receipt for each verdict.**
A small signed note: which files were judged, by which version, what was not looked at, which tests ran. Anyone can check it later, and "it passed" can no longer be claimed without it.
_Cost: small. It builds on bug 4 below._

I would start with 1 and 2. Together they are what I would call the breakthrough: a judge that learns from you, and tests that have to prove themselves.

## 8. Bugs I found

### Safety

| #   | What happens                                                                                                                                                                             | Fix                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 1   | **Proven.** The search for secrets before a commit missed 10 of 12 made-up keys, among them Stripe, Anthropic and a database address with its password. Files over 2 MB are not searched | One complete list. Refuse what it cannot search |
| 2   | **Proven.** The agent that writes code can read the project's `.env`, and it has internet                                                                                                | Close those files to it                         |
| 3   | **Read.** In a project only one GitHub file, `ci.yml`, is protected. Brioela has none of that name, so an agent could weaken its GitHub checks                                           | Protect every GitHub workflow                   |
| 4   | **Proven.** The record of what was proven can be partly changed, or its last line removed, unnoticed                                                                                     | Seal every field and the end                    |
| 5   | **Read.** Away from a Mac, a project's tests run with no closed box and no warning                                                                                                       | Refuse until there is one                       |

### Work that gets stuck

| #   | What happens                                                                                              | Fix                                                                |
| --- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 6   | **Proven.** If GitHub's check fails, the plan stops. After a simulated day nothing had tried to repair it | Send the failure back to the agent as a repair step                |
| 7   | **Proven.** On a merge conflict it tried the same merge 363 times in a simulated day                      | Connect the conflict solver that is already written but never used |
| 8   | **Proven.** An edited issue from Linear causes an error, and "low" comes before "urgent"                  | Update the issue, and turn the order round                         |
| 9   | **Read.** Issues from Linear, GitHub, Sentry, Slack and Notion are collected but never become work        | Offer them to you as work                                          |
| 10  | **Read.** A plan's own extra final checks run in your folder, not on the finished work                    | Run them on the finished work                                      |
| 11  | **Read.** Incoming messages from other services are always refused, because their key cannot be set       | Add the setting, or remove the feature                             |

### Holes in the rules

All **proven**: Conductor said "compliant, 0 findings" to each of these.

| #   | What gets through                                             | Fix                 |
| --- | ------------------------------------------------------------- | ------------------- |
| 12  | `any` hidden behind `Object.entries` and `Object.fromEntries` | Follow it through   |
| 13  | A promise put into a variable and never waited for            | Report it           |
| 14  | A `catch` that only does nothing in disguise                  | Treat it as empty   |
| 15  | A test that never compares anything                           | Demand a comparison |
| 16  | Code that only tests use                                      | Report it as unused |

These five make Conductor **stricter**. So a project that passes today may get new findings.

### Clean-up

- About 2,000 lines are never used by the running program. Connect the useful part (7), remove the rest.
- Three packages the program needs are listed as only needed for development.
- Some guides describe things that no longer exist.

## 9. What stays exactly as it is

- Every rule. None removed, none softened, no exceptions list.
- No project can switch anything off.
- Only "compliant" passes. A check that could not run never counts as a pass.
- A fresh judge reviews each step, not the agent that wrote it.
- The closed box around the agent.

## 10. Brioela, concretely

Today:

```
 bun run verify ──► conduct check     on this Mac only
 GitHub         ──► does not run Conductor at all
```

So Brioela is protected only while whoever works on it runs `verify`. Proposed:

```
 Brioela
  ├── server and web app ─┐
  ├── website             ├──► one locked Conductor ──► live, commit, push
  └── apps/phone          ┘                                   │
                                                              ▼
                                               GitHub judges again before a merge
```

The phone app can move in **without any change to Conductor**. In a copy it gave 11 findings, all fixable in our own code.

## 11. The order I propose

Each part would be a separate change you can read first. Before each one I tell you the exact files and lines.

1. **Safety**: bugs 1 to 5.
2. **Say what was looked at**, and judge each app for what it is.
3. **Close the holes**: 12 to 16, one at a time, with the new findings in Brioela shown to you.
4. **The locked binary**, and GitHub judging again.
5. **`connect` and `watch`**, with the speed work, so it speaks up while work goes on.
6. **Stuck work**: 6 to 11, then the clean-up.
7. **The new ideas**, beginning with 1 and 2.

Safety comes first because locking a binary with those bugs inside would only lock the bugs in.
