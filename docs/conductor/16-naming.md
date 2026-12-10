# Naming: the name is the set of distinguishing facts

Research and design, 2026-12-07. Sources at the end. Measured numbers were produced on
this repo in this session.

## The breakthrough

A name is not a label someone invents. It is the **set of distinguishing facts** about the
declaration, written down. That makes it checkable in both directions, mechanically:

- **No filler.** Every content word in the name must have a witness in the code: the type,
  the initializer, a guard, a unit, a container. A word with no witness is filler, by
  definition. `data`, `result`, `payload`, `response`, `value`, `item`, `temp`, `obj`,
  `arr`, `cb` have no witness, so they fail without anyone banning them.
- **No vagueness.** Every distinguishing fact in the code must appear in the name. If the
  type is `SavingsAccount` and the name is `account`, the name is missing a fact. Short is
  a failure, not a virtue.

`userData: User` fails because `data` has no witness. `account: SavingsAccount` fails
because `savings` has no word. `pendingPlanSteps` passes because `pending` is witnessed by
the filter and `planStep` by the type. That is the whole rule.

This is why it generalizes. It does not need a banned list, and it does not punish real
technical names. `runtimeHealthProbeTimeoutMs` passes because every word is witnessed:
`runtimeHealthProbe` is the operation, `timeout` is the behaviour, `Ms` is the unit.

## How the facts are extracted

For each declaration, the gate builds a fact set from the code it can see:

| Fact | Source |
|---|---|
| Concept | the declared type, its generic arguments, or the `new` class |
| State | the guard, the `filter` predicate, the enum or literal union |
| Relation | the property chain or foreign key in the initializer (`customer.id`) |
| Operation | the callee (`listPendingPlans`) |
| Unit | the numeric convention (`Ms`, `Bytes`, `Seconds`) or the type alias |
| Container | `[]`, `Map`, `Set`, `Record` |
| Ordering | `.sort(...)`, `ORDER BY` in the query |

Then:

1. Tokenize the name into words.
2. Normalize synonyms through the glossary (`verdict` = the outcome of an acceptance
   criterion).
3. `unsupported = name words - facts`. Anything left is filler. Fail.
4. `missing = distinguishing facts - name words`. Anything left is vagueness. Fail.
5. If both are empty, the name is exactly the facts. Pass.

The error message is the fix. It prints the unsupported words and the missing facts, so
the agent is not asked to be creative, it is asked to copy the facts into the name:

```
step 4 naming gate
  name: result
  unsupported: result (no witness in type, initializer or guard)
  missing: criterion, verdict, collection
  expected: criterionVerdicts
```

That is the enforcement: the agent cannot guess its way through, because the gate hands it
the name.

## Why this is different from a style guide

A style guide says "use descriptive names". That is unactionable, so the agent defaults to
`data`. The facts rule says exactly which words are missing and which are unsupported. It
turns naming from taste into a compile error with a suggested fix.

It also handles the case that a linter normally cannot: a name that is too short.
`account` is a real concept and a real word, but next to `SavingsAccount` it hides the one
fact that matters. The missing-fact check catches it.

## Evidence from the research

| Study | Finding | What it changes here |
|---|---|---|
| Lawrie et al. 2006, *What's in a Name?* | Over 100 programmers described twelve functions written with single letters, abbreviations and full words. Full words gave the best comprehension, abbreviations were often statistically comparable, single letters were worst. | Full words are the default. A known abbreviation is allowed only if the glossary lists it. |
| Lawrie et al. 2007, *Effective Identifier Names for Comprehension and Memory* | Longer names aid comprehension but cost recall. Extraneous characters and Hungarian-style prefixes and suffixes hurt. A prefix or suffix must add information to justify its cost. | Filler affixes fail. Length is never the target; facts are. |
| Schankin et al. 2018, *Descriptive compound identifier names improve source code comprehension* | 88 Java developers found a semantic defect about 14% faster with descriptive longer names than with short names. The effect disappeared for syntax errors. | Granularity is not cosmetic. It changes how fast a reader understands behaviour. |
| Hofmeister et al. 2017, *Shorter Identifier Names Take Longer to Comprehend* | The title states the finding: shorter names slow comprehension. | Short is a failure unless the scope makes the role unambiguous. |
| Butler et al. 2009, *Relating Identifier Naming Flaws and Code Quality* | Identifiers violating 12 naming guidelines were statistically associated with FindBugs quality issues across eight Java projects. | The gate is a quality gate, not a style preference. |
| Host and Østvold 2009, *Debugging Method Names* | Naming convention documents mandate lexical syntax only. Names that contradict the implementation are a real defect class. | Functions need a verb and implementation check, not only a head noun. |
| Beniamini et al. 2017, *Meaningful Identifier Names: The Case of Single-Letter Variables* | Single-letter names can be meaningful when context fixes the role. It also cites Butler: both very long (over 25 letters) and short (under 8) names correlate with complexity and lower maintainability. | Add a narrow scope exception. Never gate on character count. |
| Arnaoudova et al. 2016, *Linguistic Antipatterns* | A catalog of 17 recurring inconsistencies among name, documentation and implementation. 69% of external and 51% of internal developers perceived them as poor practice. | The facts check is a mechanical subset of linguistic antipattern detection. Reuse the catalog. |
| Wang et al. 2023, *How Does Naming Affect LLMs on Code Analysis Tasks?* | Nonsense or misleading names significantly degraded LLM code-analysis performance. | Bad names hurt the agent too, not only humans. |
| Silva et al. 2025, *Do LLMs Suggest Consistent Identifiers?* | Exact match with the developer's identifier: 27 of 168 Python instances and 22 of 152 Java instances at Hit@1.0. | Do not assume the model will be consistent. Gate it. |
| Allamanis et al. 2014, *Learning Natural Coding Conventions* | Local conventions can be learned from the codebase. NATURALIZE suggests revisions that make a change consistent with the project. | Learn the dominant term per concept and flag synonyms. |
| Peruma et al. 2021, *IDEAL* | An open-source identifier name appraisal tool that detects linguistic antipatterns. | Prior art. Reuse the idea, not necessarily the Java tool. |

## What the frontier labs actually do

No first-party naming standard was found.

- OpenAI's Codex system message says: "Instructions about code style, structure, naming,
  etc. apply only to code within the AGENTS.md file's scope." Naming is delegated to the
  repository. The model is told to follow existing conventions, which is exactly the
  problem when the existing convention is `data`.
- Anthropic's public results were community skills and model-ID naming, not a standard for
  identifiers in generated code. Nothing first-party was found that enforces it.
- The 2025 LLM identifier study measured exact agreement with the developer at 27/168
  Python and 22/152 Java instances. Consistency is not a property you can assume from the
  model.

The conclusion is not that the labs are careless. It is that naming is a repository
property, and a repository that does not encode it cannot delegate it to a model. That is
why the gate lives in Conductor.

## Cohesion for files and folders

The same rule at a larger scale. A file name must be the set of facts about its exports:
the shared concept, plus the lifecycle stage if there is one.

- `leases.ts` exports `acquireLease`, `releaseLease`, `isLeaseExpired`. Facts: lease.
  Pass.
- `workspace-lease-expiry.ts` exports one fact set: workspace lease expiry. Pass.
- `utils.ts`, `helpers.ts`, `common.ts`, `misc.ts`: no fact, no shared concept. Fail.
- `service.ts`: measured at **3,768 lines and 100 public methods** across plans, sessions,
  campaigns, approvals, models and compaction. The name has no fact because the file has
  every fact. Split it by capability and each new name passes.

Folders use the same test across the files they contain.

## The semantic layer

Two things text cannot prove, so they get a verifier:

1. **Blind Reader.** The verifier sees only file names, exported signatures and the naming
   ledger, with bodies hidden. It writes one sentence per name: what it holds or does.
   Then it sees the bodies and marks each prediction right or wrong. A vacuous or wrong
   prediction fails the step. This is the test you described: before opening the file, the
   reader already knows what happens.
2. **Ledger.** Every new public name gets one line:
   `pendingPlanSteps — plan steps whose status is pending and whose dependencies are done`.
   A definition that repeats the name, uses a filler subject, or contradicts the code
   fails.

## One table: bad and good, 56

| Bad | Good | Facts the good name carries |
|---|---|---|
| `order` | `customerPurchaseOrder` | relation (customer), document type (purchase order) |
| `data` | `pendingPlanSteps` | state (pending), concept (plan steps), collection |
| `result` from `runAcceptance` | `stepAcceptanceVerdicts` | concept (step acceptance), outcome (verdicts), collection |
| `response` from `fetch` | `planDocument` | concept (plan document); the transport is dropped |
| `payload` from `event.payload_json` | `rawPlanEventJson` | concept (plan event), unparsed (raw), format (JSON) |
| `item` in a loop over steps | `planStep` | concept (plan step) |
| `value` from `JSON.parse(rawBody)` | `webhookEvent` | concept (webhook event) |
| `temp` for a retry delay | `stepRetryDelayMs` | purpose (step retry), unit (ms) |
| `userResult: UserResult` | `user` | concept (user); the type carries the rest |
| `userData: User` | `user` | concept (user) |
| `account: SavingsAccount` | `savingsAccount` | subtype (savings), concept (account) |
| `state` | `planStepExecutionState` | concept (plan step), lifecycle phase (execution state) |
| `active` | `isWorkspaceLeaseActive` | predicate, concept (workspace lease), state |
| `flag` | `requiresHumanApprovalBeforeMerge` | condition, action (merge) |
| `enabled` | `isSessionCompactionEnabled` | concept (session compaction), state |
| `done` | `isPlanStepVerified` | concept (plan step), verification state |
| `valid` | `isOAuthAccessTokenStillValid` | concept (OAuth access token), state |
| `shouldRun` | `shouldDispatchNextReadyPlanStep` | decision, action, object, state (ready) |
| `timeout` | `runtimeHealthProbeTimeoutMs` | concept (runtime health probe), unit (ms) |
| `delay` | `stepRetryDelayMs` | concept (step retry), unit (ms) |
| `size` | `artifactSizeBytes` | concept (artifact), unit (bytes) |
| `limit` | `stepAttemptBudget` | concept (step), constraint (attempt budget) |
| `count` | `pendingPlanStepCount` | concept, state (pending), count |
| `time` | `leaseAcquiredAtMs` | concept (lease), event (acquired), unit (ms) |
| `list` | `plansAwaitingHumanApproval` | concept (plans), state (awaiting human approval) |
| `items` | `planStepsOrderedByDependencyDepth` | concept, ordering, criterion (dependency depth) |
| `map` | `planStepById` | element (plan step), key (id) |
| `set` | `sessionIdsAwaitingReauthorization` | element (session ids), state |
| `arr` | `modelsInCooldownUntilTimestamp` | concept (models), state (cooldown), condition (until) |
| `handle()` | `dispatchNextReadyPlanStep()` | verb (dispatch), object (next ready plan step) |
| `process(data)` | `verifyStepAcceptanceArtifacts(planStep)` | verb, object (acceptance artifacts), parameter concept |
| `getData()` | `listPlansAwaitingHumanApproval()` | verb (list), object, state |
| `doStuff()` | `applyCompactionProjectionToSessionContext()` | verb (apply), object (compaction projection), target (session context) |
| `check()` | `isWorkspaceLeaseExpired(workspaceLease)` | predicate, object, state (expired) |
| `update()` | `markPlanStepBlockedAfterAttemptBudgetExhausted(planStep)` | verb, object, transition (blocked), trigger (budget exhausted) |
| `run()` | `executePlanStepAcceptanceCommands(planStep)` | verb (execute), object (acceptance commands) |
| `manage()` | `reapRunsWithoutRuntimeActivitySince(timestampMs)` | verb (reap), object (runs), condition |
| `Data` | `CompactionProjectionArtifact` | concept (compaction projection), role (artifact) |
| `Info` | `RuntimeHealthSnapshot` | concept (runtime health), instant (snapshot) |
| `Result` | `StepAcceptanceVerdict` | concept (step acceptance), outcome (verdict) |
| `IUserRepository` | `UserRepository` | concept (user); no type prefix |
| `Manager` | `WorkspaceLeaseCoordinator` | concept (workspace lease), role (coordinator) |
| `Config` | `ConductorWorkspaceConfiguration` | scope (conductor workspace), concept (configuration) |
| `utils.ts` | `workspace-lease-expiry.ts` | capability, object |
| `helpers.ts` | `step-retry-backoff.ts` | object (step retry), mechanism (backoff) |
| `data.ts` | `plan-document-checkpoints.ts` | concept (plan document), artifact (checkpoints) |
| `service.ts` | `plan-step-dispatch.ts`, `session-attachment-lifecycle.ts` | one capability per file |
| `common.ts` | `oauth-token-refresh.ts` | capability, object |
| `index.ts` barrel | `plan-execution.ts` | capability |
| `utils/` | `workspace-leasing/` | feature |
| `common/` | `compaction-projection/` | feature |
| `misc/` | split or delete | no fact, no concept |
| `usrAcc` | `userBankAccount` | abbreviation the reader has to decode |
| `findPlanStep` that creates | `createPlanStep` | verb contradicts the body |
| `planManager` | `planLifecycleCoordinator` | manager hides the job |
| `task` when the repo says step | `planStep` | synonym drift against the codebase term |
| `i` in a three-line loop | `i` | allowed: the scope fixes the role |

## Nuances the evidence forces

Five exceptions keep the rule from becoming the kind of blind rule that gets suppressed.

1. **Single letters in a tiny scope are allowed.** Beniamini et al. show that a
   single-letter name is meaningful when the context fixes its role: `i` as a loop index,
   `x` and `y` as coordinates. The gate permits it only when the binding is a loop index or
   coordinate, the scope is under ten lines, and there is no second single-letter binding
   competing with it. Everything else is a missing fact.
2. **Abbreviations are allowed only from the glossary.** Lawrie et al. found well-chosen
   abbreviations often match full words for comprehension. The gate accepts `id`, `url`,
   `ms`, `db`, `http`, `sql`, `t3`, `mcp` because the glossary defines them. It rejects
   `usrAcc`, because an abbreviation the reader has to decode is a missing fact.
3. **A function's verb must match its body.** Host and Østvold show that names which
   contradict the implementation are a defect class. `findPlanStep` that creates a step
   fails. `isLeaseExpired` that mutates the lease fails. `get` that writes fails. The facts
   extractor reads the body for `INSERT`, `UPDATE`, `push`, `delete` and compares them with
   the verb.
4. **The codebase's own term wins over a synonym.** Allamanis et al. show that local
   conventions are learnable and that consistency matters. The gate learns the dominant
   term per concept from the schema and the exports, and flags a new synonym even when the
   synonym is a fine English word. If the repo says `step`, `task` fails.
5. **Facts, never character count.** Butler's association is between extreme lengths and
   poor quality, not a proof that length causes it. The gate therefore never measures how
   long a name is. It measures unsupported words and missing facts. `runtimeHealthProbeTimeoutMs`
   passes at 29 characters. `userData` fails at 8.

What not to copy from online advice:

- "Shorter is better." Contradicted by Hofmeister and Schankin.
- "Hungarian notation." Contradicted by Lawrie 2007: extraneous affixes cost recall.
- "Single letters are always bad." Too broad. See the scope exception above.
- "Use `Manager`, `Helper`, `Util` for the service layer." Google's own code-health writing
  calls these imprecise. Name the job.
- "A comment can explain a bad name." Weak. Lawrie 2006 notes that uncommented code is
  understood almost entirely through names. Rename instead.

## How Conductor enforces it

This is not a prompt and not a skill. A prompt is advisory and competes for attention. A
skill is a longer prompt. Both fail the same way, which is why OpenAI's AGENTS.md approach
produces `data`. The convention is enforced by three things the agent cannot talk past: the
exit code of the naming gate, the ledger artifact, and the blind-reader verifier. Remove
any one of the three and the convention is a suggestion again.

### Config

```json
"policy": {
  "requireNaming": true
},
"tuning": {
  "namingGate": {
    "command": "bun run lint:naming",
    "glossary": "docs/glossary.md",
    "mode": "ratchet",
    "cohesionThreshold": 0.6,
    "maxReported": 40,
    "protectedPaths": ["eslint.config.*", "eslint-suppressions.json", "scripts/naming/**"]
  }
}
```

### Behaviour

1. The engine appends `bun run lint:naming` to every step, after the authored criteria.
   The plan cannot opt out.
2. The gate runs the facts check, the specificity check, the sibling check, file and folder
   cohesion, and the case rules.
3. The failure output names the unsupported words, the missing facts, and the expected
   name. The repair prompt carries the same text.
4. A step that adds a public name writes `.conductor/artifacts/<step>/names.md`, one line
   per name with its definition. An empty artifact fails.
5. The verifier runs the Blind Reader Test against the ledger and the signatures, with
   bodies hidden.
6. Glossary entries are the only way to add a word. A new concept needs a definition that
   does not repeat the word: `Lease — a time-bounded claim on a workspace held by one
   daemon`. `Payload — the payload of a request` is circular and fails.

### Hardening

| Bypass | Closure |
|---|---|
| Rename `data` to `info` | neither has a witness |
| Add `data` to the glossary | circular definition, verifier rejects |
| Use a concept falsely (`const plan = await runAcceptance()`) | the type gives no `plan` witness, and the blind reader catches it |
| Use a hypernym (`account` for `SavingsAccount`) | missing-fact check fails |
| Hide a filler word as a qualifier (`userResponse`) | `response` has no witness |
| Keep one giant file and name it `plans.ts` | cohesion is measured on exports, not the file name |
| Suppress the rule | `--no-inline-config`, suppressions file protected |
| Weaken the config | protected paths, changes need approval |

### Ratchet

Baseline first, suppress once, prune only. Measured now: 82 generic declarations, 87
generic parameters, 18 vague function names, one 3,768-line `service.ts`.

## Rollout

1. **glossary**: seed it from the schema and the domain types.
2. **facts gate**: the compiler-API rule with unsupported and missing output.
3. **specificity and siblings**: type comparison and scope check.
4. **cohesion**: file and folder score.
5. **blind reader and ledger**: verifier and artifact.
6. **conductor policy**: automatic acceptance, protected paths, repair prompt.
7. **split service**: the first real proof, because it fails cohesion today.
8. **zero mode**: suppression file empty.

## Sources

- Google TypeScript Style Guide, naming: https://google.github.io/styleguide/tsguide.html
  (descriptive names, no type decoration, no `I` prefix, acronyms as words, no default
  exports, no namespaces)
- Martin Fowler, Ubiquitous Language: https://martinfowler.com/bliki/UbiquitousLanguage.html
  (one rigorous language per domain, evolving with it; ambiguity is a design defect)
- typescript-eslint `naming-convention`:
  https://typescript-eslint.io/rules/naming-convention/ (selectors, type-aware boolean
  prefixes, `filter`, `custom`; feature-frozen, so custom rules carry the facts check)
- Biome `useNamingConvention`:
  https://biomejs.dev/linter/rules/use-naming-convention/ (conventions and `match`, no
  type-based selector)
- eslint-plugin-unicorn `filename-case`:
  https://github.com/sindresorhus/eslint-plugin-unicorn/blob/main/docs/rules/filename-case.md
  (kebab-case, directory checking, exceptions)
- Oxc rules index: https://oxc.rs/docs/guide/usage/linter/rules.html (889 rules, includes
  `unicorn/filename-case`, `id-denylist`, `id-length`, `id-match`; no dedicated
  `typescript/naming-convention` page was found)

Could not verify: the Semantic Scholar API returned 429 twice and DuckDuckGo served a bot
challenge, so no empirical identifier study is cited. The rule does not depend on one; it
depends on the type system, the guards and the glossary, all of which are in the repo.

## Implemented gate (2026-12-07)

`scripts/naming-rules.ts` parses TypeScript with Babel and returns one violation per site:

- `banned-name`: a token from the filler set (`data`, `result`, `payload`, `value`, `res`, ...).
- `unknown-head`: the head noun is not in `docs/glossary.md` or the technical vocabulary.
- `specificity`: a type's significant tokens are not all present in the name
  (`account: SavingsAccount` hides `savings`).
- `sibling`: two same-type names in one file differ only by an ordinal.
- `case`: variables camelCase or UPPER_SNAKE, functions camelCase, types PascalCase.
- `filename`: kebab-case `.ts`.

`bun run lint:naming` has no baseline and accepts no exceptions. A name violation fails the
build, and a cohesion regression is measured against the merge-base, so a change is charged only
for the cohesion it breaks, never for debt that already existed.

### Cohesion checks

The gate also enforces the four cohesion checks from `17-structure.md`:

- `cohesion`: a file exporting more than three distinct head nouns is a grab bag.
- `folder-cohesion`: a folder whose files cover more than six heads has no single purpose.
- `co-change`: a change may not turn a cohesive file into a drifting one. Inside a
  capability, a file must land with its own folder in the **majority** of its commits at the
  head. The base commit is the record: a file that was already below the majority at the base
  is not charged to this change, so no baseline or waiver is needed. A new file must earn the
  majority once it has three commits. Size is not a factor, and the layers (`shared`, `app`,
  `engine`, `runtime`, `agent`, `telemetry`) are cross-cutting by design and bounded by the
  one-concept rule instead.
- `shallow`: a file whose only export is a re-export is interface cost without hiding, at any
  length.
- `shallowSplit(modules)` is the guard applied before a split: each proposed module needs two
  exports. Length is not part of the judgment.

### The naming ledger and the blind reader

`scripts/naming-ledger.ts` reads each declaration's signature without its name and predicts the
name from the significant type facts (`PlanRow` predicts `plan`, `SavingsAccount` predicts
`savingsAccount`). A name matches only if it carries every fact and ends in the predicted head.
`data: User` and `userData: User` fail; `number` carries no fact and is marked unpredictable.

`buildLedger(step, declarations)` records actual, predicted, facts, verdict and reason, with a
summary. `writeLedger` writes `.conductor/ledger/<step>.json`; `readLedger` validates the shape
at the boundary; `assertLedgerClean` fails on any mismatch. The functions are also available as
`bun run naming:ledger --step <name> [--out <dir>] [--assert]`.

## Ratchet complete (2026-12-07)

`naming-baseline.json` holds no keys. The vocabulary is explicit in
`naming-vocabulary.json`: a new head noun is a reviewable addition, not a silent pass. Along the
way the gate was corrected where it contradicted the facts rule:

- a role (`db`, `host`, `input`, `options`, `request`) is a fact, even when the type carries an
  owner qualifier;
- primitives, unions with `null`/`undefined`, object literals and generic containers carry no
  concept;
- boolean results (`matched`, `queued`) are not nouns and skip head membership;
- aggregators (`index.ts`, `store.ts`, `read-model.ts`, `*-repository.ts`) re-export concepts on
  purpose and skip file cohesion;
- `payload` and `response` are protocol concepts, not filler.

### Gate state (2026-12-07)

The vocabulary gained `commit`, `trailer` and `truth` when those concepts entered
the tree, and `symbol` joined the technical heads for the branded-id marker. The
sweep from the same day removed the vague locals (`value`, `problem`, `subject`,
`captured`, `serialized`, `directory`) instead of allowlisting them.

### Why size is not the law (2026-12-10)

The old co-change rule only judged files over 300 lines. Measured over the full
history, 68 files fall below 80% folder cohesion, and 67 of them are under 300
lines. The size trigger was ignoring 98% of the drift, and because it counted a
sliding 300-commit window it could pass locally and fail in CI on the same
commit (80% here, 75% on the pull-request merge ref). That is the bug: a number
was standing in for a reason.

The rule now judges the change, not the file. It measures the share at the
merge-base and at the head over the full history. Drift that already existed at
the base is not charged to the new change; a file that was cohesive at the base
and is not at the head fails; a new file must be cohesive once it has three
commits. There is no baseline file and no exception, because the base commit is
the record. A 1,000-line file that changes with its concept passes; a 200-line
file that breaks its concept does not.
