# File and folder organization: the tree is a hypothesis, the graph is the proof

Research and design, 2026-12-07. Sources at the end. Local numbers measured in this
session.

## Where Conductor is today

`src/` is flat: 38 files, no subdirectories. `src/index.ts` re-exports the whole surface.
The largest files are `service.ts` at 3,775 lines, `domain.ts` at 1,817, `runtime.ts` at
1,005. There is no dependency-cruiser config, no boundary rule, no folder test. The
`repo-structure` skill describes feature-first organization, but nothing executes it. A
skill is advisory, which is why the flat tree survived.

The result is the file-level version of `data`: `service.ts` contains plans, sessions,
runs, approvals, campaigns, models and compaction, and its name says none of that.

## The breakthrough

A folder tree is a **claim about cohesion**. The dependency graph and the git history are
the **evidence**. Right now nothing tests the claim, so the tree drifts into a pile.

Three ideas, taken from the research and combined:

1. **Organize by axis of change, not by kind.** Code that changes together lives
   together. Jimmy Bogard's vertical slices: minimize coupling between slices, maximize
   coupling inside a slice, and couple along the axis of change rather than across
   technical layers.
2. **Enforce edges, not folder names.** Folder names are naming, and naming already has
   its own gate. Structure is the import graph: which module may depend on which. A tree
   that looks right but imports across every boundary is not organized, it is decorated.
3. **Measure cohesion instead of asserting it.** A capability's internal imports should
   outnumber its external imports. Files that co-change in git should sit together. A
   folder whose files never change together is a false grouping, whatever its name.

The tree becomes readable when the graph is acyclic, the edges are one-way, each
capability exposes one door, and the change history agrees with the folders. That is what
makes it delightful to a human eye: not more nesting, but fewer surprises.

## What the research says

- **Screaming Architecture (Martin):** the top level should scream the use cases, not the
  framework. If the first thing a reader sees is `controllers`, `services`, `models`, the
  architecture is about the framework. Conductor's `src/` currently screams "technical
  modules", not "orchestration engine".
- **Feature-Sliced Design:** layers, slices and segments. Imports only go downward; slices
  on the same layer may not import each other; every slice has a public API; wildcard
  re-exports are an anti-pattern. It is a frontend methodology, but the three rules
  transfer directly: one-way layers, isolated slices, one public entry.
- **Vertical Slice Architecture (Bogard):** minimize coupling between slices, maximize
  coupling within. "New features only add code, you're not changing shared code." That is
  the property an agent needs: a task should touch one capability, not five layers.
- **Locality of Behaviour (Gross):** the behaviour of a unit should be obvious from that
  unit. Distant layers create "spooky action at a distance". This argues for keeping a
  capability's rules, its use cases and its adapter close together.
- **Presentation, Domain, Data layering (Fowler):** layering is good at small granularity,
  but once a layer grows, "you should split your top level into domain oriented modules
  which are internally layered." That is exactly the target: capabilities at the top,
  layers inside.
- **Architectural fitness functions (Thoughtworks):** an objective, automated assessment
  of an architectural characteristic. Structure is not a document, it is a test that
  fails the build.
- **dependency-cruiser:** forbidden, allowed and required dependency rules, circular
  detection, ancestor detection, orphan detection, reachability, folder-scope rules and
  group matching. It can express every edge rule below and exits non-zero on violation.
- **eslint-plugin-boundaries:** classifies files and folders into element types and
  policies, and reports the violation at the import site in the editor and in CI. Same
  rules, faster feedback.

## The model

### Top level: capabilities

The first level under `src/` is the product, not the technology.

```
src/
  app/                 composition root: wiring, CLI, HTTP, MCP, daemon entry
  capabilities/        one folder per product capability
    plans/
    steps/
    sessions/
    runs/
    approvals/
    leases/
    artifacts/
    events/
    compaction/
    models/
    campaigns/
  shared/              code with no product meaning, used by two or more capabilities
    db/
    config/
    errors/
    clock/
    logging/
    ids/
  index.ts             the package's only public entry
```

A capability is a noun the product already uses. If a folder cannot be named with a
glossary concept, it is not a capability.

### Inside a capability: layers, only where they earn their place

```
capabilities/plans/
  domain/
    plan.ts                    types and invariants, no I/O
    plan-step.ts
    acceptance-criterion.ts
  application/
    create-plan.ts             use cases, orchestrate the domain
    submit-plan.ts
    verify-plan-step.ts
    repair-blocked-step.ts
  adapters/
    plan-repository.ts         SQLite, HTTP, MCP, T3
  index.ts                     the only door
```

The dependency direction is fixed:

```
adapters -> application -> domain
```

`domain` imports nothing from the capability and nothing from `shared` except pure types.
`application` imports `domain` and `shared` ports. `adapters` implement the ports. `app`
composes capabilities. No arrows point the other way.

Not every capability needs all three. A small one may be a single file plus `index.ts`.
Layers are introduced when the capability has both rules and I/O, not before.

### One public entry per capability

`capabilities/plans/index.ts` exports exactly what other capabilities and `app` may use.
No `export *`. Internals are reachable only inside the capability. This is FSD's public
API rule and it is the single most effective structural constraint: it turns a folder into
a module with a contract.

### Shared only on the second consumer

The existing rule stays: do not pre-extract. `shared/` is allowed only when a second
capability needs the code. A shared module with one dependent is a capability that has not
found its name yet.

### Tests, docs and fixtures live with the capability

`capabilities/plans/test/` or `test/plans/`, `capabilities/compaction/docs/`. A test that
lives far from its subject drifts. The same for fixtures.

## The size rule: a trigger, not a guillotine

The research does not support a magic number.

- **Google** says 100 lines is usually reasonable for a CL and 1000 is usually too large, but there are no hard and fast rules. The unit is one self-contained change, not a line count.
- **Linux** says a function should fit one or two 80x24 screens, and the maximum length is inversely proportional to complexity.
- **SmartBear's Cisco study** says review 200 to 400 lines at a time, at under 500 lines per hour, for no more than 60 minutes. Beyond 400, defect discovery drops.
- **The Optimal Class Size for Object-Oriented Software** (IEEE TSE 2002) found no threshold effect. Class size and faults have a continuous relationship: smaller is better on average, but there is no cliff.
- **El Emam et al. 2001** found class size confounds object-oriented metrics. Size matters, but it is not the whole story.
- **Ousterhout** defines a deep module as a small interface hiding a lot of functionality, and a shallow module as a broad interface hiding little. Splitting a deep module into shallow ones adds interface cost without hiding anything.

So a line count is a review-capacity signal, not a design verdict. The rule is two-tier:

| Tier | File | Test | Public methods | Files per folder | Depth |
|---|---|---|---|---|---|
| Soft | 300 | 500 | 20 | 15 | 4 |
| Hard | 600 | 800 | 30 | 25 | 5 |

- A **soft** breach requires a cohesion proof. The file stays if the proof passes.
- A **hard** breach fails unless an exemption is recorded and approved.
- Never split a file merely to get under a number.

The cohesion proof is four checks, recorded in the structure ledger:

1. **One concept.** Every export's head noun is the same glossary concept, or a set the glossary defines as one. The naming gate already computes the head nouns.
2. **One reason to change.** Git co-change entropy is low: the file's commits are dominated by one capability, at least 0.8 by share.
3. **Deep interface.** The public exports are few relative to the implementation, and a caller needs to know little. A broad interface means the file is doing too much.
4. **No shallow split.** A proposed split would produce modules with at least two public exports and at least 80 lines each. If not, splitting adds interface cost without hiding anything.

A file that passes all four may stay at 450 lines. A 250-line file that fails check 1 splits, even though it is under the soft budget. That is the difference between a size rule and a design rule.

Exemptions: migrations, generated code, data tables, protocol codecs, and a cohesive monolith with a recorded proof. The exemption file is protected, each entry has a reason and an expiry, and any change to the file reopens the decision.

## The enforceable rules

| # | Rule | Checked by |
|---|---|---|
| S1 | Top level under `src/` is `app`, `capabilities`, `shared`, or a known file | custom script |
| S2 | Every capability has exactly one public entry | custom script |
| S3 | The public entry has explicit exports, never `export *` | custom script |
| S4 | Cross-capability imports go through the public entry only | dependency-cruiser + boundaries |
| S5 | `domain` imports no `application`, `adapters` or `app` | dependency-cruiser |
| S6 | `application` imports no `adapters` or `app` | dependency-cruiser |
| S7 | No dependency cycles, at file or folder level | dependency-cruiser |
| S8 | No imports from an ancestor folder | dependency-cruiser |
| S9 | No orphan modules | dependency-cruiser |
| S10 | `shared` has at least two dependents | custom script |
| S11 | Size is a trigger: 300 lines soft, 600 hard; class 20/30 public methods; folder 15/25 files; depth 4/5. A soft breach needs a cohesion proof. A hard breach fails unless exempt. | custom script |
| S12 | Tests may import production; production may not import tests | dependency-cruiser |
| S13 | Files that co-change in git belong to the same capability | custom script, advisory at first |
| S14 | A new capability is added to the capability list, not hidden in a generic folder | custom script |
| S15 | The tree passes the blind reader | verifier |

The first fourteen are exit codes. The fifteenth is the semantic test.

### Example dependency-cruiser rules

```js
export default {
  forbidden: [
    { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
    { name: "no-ancestor", severity: "error", from: {}, to: { ancestor: true } },
    { name: "no-orphans", severity: "error", from: { orphan: true }, to: {} },
    {
      name: "no-cross-capability-internals",
      severity: "error",
      from: { path: "^src/capabilities/([^/]+)/" },
      to: {
        path: "^src/capabilities/([^/]+)/",
        pathNot: "^src/capabilities/$1/|^src/capabilities/[^/]+/index\\.ts$",
      },
    },
    {
      name: "domain-imports-nothing",
      severity: "error",
      from: { path: "^src/capabilities/[^/]+/domain/" },
      to: { pathNot: "^src/capabilities/[^/]+/domain/" },
    },
    {
      name: "application-does-not-import-adapters",
      severity: "error",
      from: { path: "^src/capabilities/[^/]+/application/" },
      to: { path: "^src/capabilities/[^/]+/adapters/" },
    },
    {
      name: "production-does-not-import-tests",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "(^test/|\\.test\\.ts$)" },
    },
  ],
};
```

### Example boundary classification

```js
settings: {
  "boundaries/elements": [
    { type: "capability", pattern: "src/capabilities/*", capture: ["name"] },
    { type: "shared", pattern: "src/shared/*" },
    { type: "app", pattern: "src/app/*" },
  ],
},
rules: {
  "boundaries/dependencies": ["error", {
    default: "disallow",
    policies: [
      { from: { element: { type: "app" } }, allow: { to: { element: { types: ["capability", "shared"] } } } },
      { from: { element: { type: "capability" } }, allow: { to: { element: { type: "shared" } } } },
      { from: { element: { type: "capability" } }, allow: { to: { element: { type: "capability" } } } },
    ],
  }],
}
```

The cross-capability policy is refined by the dependency-cruiser public-entry rule. The
boundary plugin gives the error at the import site; dependency-cruiser gives the whole-graph
verdict.

### The custom structure script

`scripts/structure.ts` covers what the graph cannot see:

- file length, class method count, folder breadth, depth;
- public entry existence and explicit exports;
- shared dependents;
- co-change from `git log --name-only`: for each pair of files, Jaccard of commits,
  minimum three commits, threshold 0.6. A high pair that crosses capabilities is a
  boundary smell or a missing capability.

### The blind tree reader

Print the tree, no file contents, no README:

```
tree -L 4 src
```

The verifier must answer three questions:

1. What does this system do?
2. Where would you add a new step type?
3. Which capability owns workspace leases?

If it cannot answer, the tree is not readable, whatever the rules say. This is the
file-level equivalent of the naming blind reader, and it is the test that actually
measures "delightful to a human eye".

## How Conductor enforces it

```json
"policy": {
  "requireStructure": true
},
"tuning": {
  "structureGate": {
    "command": "bun run lint:structure",
    "mode": "ratchet",
    "maxFileLines": 300,
    "hardMaxFileLines": 600,
    "maxTestLines": 500,
    "hardMaxTestLines": 800,
    "maxPublicMethods": 20,
    "hardMaxPublicMethods": 30,
    "maxFilesPerFolder": 15,
    "hardMaxFilesPerFolder": 25,
    "maxDepth": 4,
    "hardMaxDepth": 5,
    "coChangeThreshold": 0.6,
    "sizeExemptions": ".conductor/size-exemptions.json",
    "protectedPaths": [
      ".dependency-cruiser.*",
      "eslint.config.*",
      "scripts/structure.ts",
      "structure-baseline.json"
    ]
  }
}
```

1. The engine appends `bun run lint:structure` to every step that touches `.ts`.
2. The failure output names the rule, the file, the edge, and the target layout, so the fix
   is mechanical.
3. A step that adds a file writes one line to a structure ledger: which capability, which
   layer, why there and not elsewhere.
4. The verifier runs the blind tree reader on the diff.
5. The config and the baseline are protected paths. Changes need approval.
6. The baseline can only shrink.

## Target layout for Conductor

```
src/
  app/
    bootstrap.ts
    cli.ts
    http.ts
    mcp.ts
    daemon.ts
  capabilities/
    plans/
      domain/ plan.ts plan-step.ts acceptance-criterion.ts
      application/ create-plan.ts submit-plan.ts verify-plan-step.ts repair-blocked-step.ts
      adapters/ plan-repository.ts
      index.ts
    sessions/
      domain/ session.ts
      application/ attach-session.ts detach-session.ts reauthorize-session.ts
      adapters/ session-repository.ts t3-session-gateway.ts
      index.ts
    runs/
      domain/ run.ts
      application/ dispatch-run.ts poll-run.ts reap-stalled-run.ts
      adapters/ run-repository.ts
      index.ts
    approvals/
    leases/
    artifacts/
    events/
    compaction/
    models/
    campaigns/
  shared/
    db/ migrations.ts connection.ts
    config/ schema.ts load.ts
    errors/ conductor-error.ts
    clock/ clock.ts
    logging/ logger.ts
    ids/ ulid.ts
  index.ts
```

`service.ts` disappears into the capabilities. `domain.ts` splits by capability. `db.ts`
becomes `shared/db` plus capability repositories. `mcp.ts` becomes `app/mcp` handlers that
call capability public entries. `verify.ts` becomes `capabilities/plans/application/
verify-plan-step.ts` plus a shared acceptance runner. `compaction.ts` becomes its own
capability.

## A larger worked example: Conductor at full size

The target layout above is the small version. This is the same model at full size: sixteen
capabilities, each with one door, layers only where they earn it, and a maximum folder
depth of four. The size comes from the number of capabilities and the explicit contracts,
not from deeper nesting.

```
src/
├── index.ts                          # the package's only public entry
├── app/                              # composition root, no product rules
│   ├── bootstrap.ts
│   ├── container.ts
│   ├── cli/
│   │   ├── conductor-cli.ts
│   │   ├── commands/
│   │   │   ├── plan-command.ts
│   │   │   ├── daemon-command.ts
│   │   │   ├── model-command.ts
│   │   │   ├── campaign-command.ts
│   │   │   └── selfcheck-command.ts
│   │   └── output/
│   │       ├── table-output.ts
│   │       └── json-output.ts
│   ├── http/
│   │   ├── http-server.ts
│   │   ├── routes/
│   │   │   ├── plan-routes.ts
│   │   │   ├── approval-routes.ts
│   │   │   ├── campaign-routes.ts
│   │   │   └── health-routes.ts
│   │   └── auth/
│   │       └── token-guard.ts
│   ├── mcp/
│   │   ├── mcp-server.ts
│   │   ├── tools/
│   │   │   ├── plan-tools.ts
│   │   │   ├── step-tools.ts
│   │   │   ├── model-tools.ts
│   │   │   ├── naming-tools.ts
│   │   │   ├── structure-tools.ts
│   │   │   └── selfcheck-tools.ts
│   │   └── session-registry.ts
│   └── daemon/
│       ├── daemon-loop.ts
│       ├── tick-scheduler.ts
│       ├── lease-guard.ts
│       └── shutdown.ts
├── capabilities/
│   ├── plans/
│   │   ├── domain/
│   │   │   ├── plan.ts
│   │   │   ├── plan-status.ts
│   │   │   ├── plan-step.ts
│   │   │   ├── step-status.ts
│   │   │   ├── step-dependency-graph.ts
│   │   │   ├── acceptance-criterion.ts
│   │   │   └── plan-document.ts
│   │   ├── application/
│   │   │   ├── create-plan.ts
│   │   │   ├── submit-plan.ts
│   │   │   ├── approve-plan.ts
│   │   │   ├── reject-plan.ts
│   │   │   ├── start-plan-step.ts
│   │   │   ├── verify-plan-step.ts
│   │   │   ├── block-plan-step.ts
│   │   │   ├── repair-blocked-step.ts
│   │   │   └── complete-plan.ts
│   │   ├── adapters/
│   │   │   ├── plan-repository.ts
│   │   │   ├── plan-step-repository.ts
│   │   │   ├── plan-document-store.ts
│   │   │   └── plan-event-publisher.ts
│   │   ├── test/
│   │   │   ├── create-plan.test.ts
│   │   │   ├── submit-plan.test.ts
│   │   │   ├── verify-plan-step.test.ts
│   │   │   ├── repair-blocked-step.test.ts
│   │   │   └── fixtures/
│   │   │       ├── plan-with-three-steps.json
│   │   │       └── plan-with-blocked-step.json
│   │   ├── docs/
│   │   │   ├── plan-lifecycle.md
│   │   │   └── acceptance-criteria.md
│   │   └── index.ts
│   ├── runs/
│   │   ├── domain/
│   │   │   ├── run.ts
│   │   │   ├── run-status.ts
│   │   │   └── run-attempt.ts
│   │   ├── application/
│   │   │   ├── dispatch-run.ts
│   │   │   ├── poll-run.ts
│   │   │   ├── reconcile-uncertain-run.ts
│   │   │   ├── reap-stalled-run.ts
│   │   │   └── settle-run-usage.ts
│   │   ├── adapters/
│   │   │   ├── run-repository.ts
│   │   │   ├── runtime-gateway.ts
│   │   │   └── run-event-publisher.ts
│   │   ├── test/
│   │   │   ├── dispatch-run.test.ts
│   │   │   ├── reap-stalled-run.test.ts
│   │   │   └── fixtures/
│   │   │       ├── running-run.json
│   │   │       └── stalled-run.json
│   │   ├── docs/
│   │   │   └── run-lifecycle.md
│   │   └── index.ts
│   ├── sessions/
│   │   ├── domain/
│   │   │   └── session.ts
│   │   ├── application/
│   │   │   ├── attach-session.ts
│   │   │   ├── detach-session.ts
│   │   │   └── reauthorize-session.ts
│   │   ├── adapters/
│   │   │   ├── session-repository.ts
│   │   │   └── t3-session-gateway.ts
│   │   ├── test/
│   │   │   └── attach-session.test.ts
│   │   └── index.ts
│   ├── approvals/
│   │   ├── domain/
│   │   │   └── approval.ts
│   │   ├── application/
│   │   │   ├── issue-approval.ts
│   │   │   └── consume-approval.ts
│   │   ├── adapters/
│   │   │   └── approval-repository.ts
│   │   ├── test/
│   │   │   └── consume-approval.test.ts
│   │   └── index.ts
│   ├── leases/
│   │   ├── domain/
│   │   │   └── workspace-lease.ts
│   │   ├── application/
│   │   │   ├── acquire-lease.ts
│   │   │   ├── release-lease.ts
│   │   │   └── expire-lease.ts
│   │   ├── adapters/
│   │   │   └── lease-repository.ts
│   │   ├── test/
│   │   │   └── acquire-lease.test.ts
│   │   └── index.ts
│   ├── artifacts/
│   │   ├── domain/
│   │   │   └── artifact.ts
│   │   ├── application/
│   │   │   ├── store-artifact.ts
│   │   │   └── digest-artifact.ts
│   │   ├── adapters/
│   │   │   └── artifact-store.ts
│   │   ├── test/
│   │   │   └── digest-artifact.test.ts
│   │   └── index.ts
│   ├── events/
│   │   ├── domain/
│   │   │   └── domain-event.ts
│   │   ├── application/
│   │   │   ├── append-event.ts
│   │   │   └── project-event-tape.ts
│   │   ├── adapters/
│   │   │   └── event-repository.ts
│   │   ├── test/
│   │   │   └── project-event-tape.test.ts
│   │   └── index.ts
│   ├── compaction/
│   │   ├── domain/
│   │   │   ├── compaction-policy.ts
│   │   │   ├── pressure-signals.ts
│   │   │   ├── compaction-projection.ts
│   │   │   └── canary-question.ts
│   │   ├── application/
│   │   │   ├── decide-compaction.ts
│   │   │   ├── project-session-tape.ts
│   │   │   ├── compact-session.ts
│   │   │   ├── verify-canary.ts
│   │   │   └── rehydrate-project-rules.ts
│   │   ├── adapters/
│   │   │   ├── compaction-repository.ts
│   │   │   └── projection-artifact-store.ts
│   │   ├── test/
│   │   │   ├── decide-compaction.test.ts
│   │   │   ├── verify-canary.test.ts
│   │   │   └── fixtures/
│   │   │       ├── pressure-signals.json
│   │   │       └── projected-tape.txt
│   │   ├── docs/
│   │   │   └── compaction-strategy.md
│   │   └── index.ts
│   ├── models/
│   │   ├── domain/
│   │   │   └── model-catalog.ts
│   │   ├── application/
│   │   │   ├── validate-model.ts
│   │   │   └── route-model.ts
│   │   ├── adapters/
│   │   │   └── model-catalog-gateway.ts
│   │   ├── test/
│   │   │   └── route-model.test.ts
│   │   └── index.ts
│   ├── campaigns/
│   │   ├── domain/
│   │   │   └── campaign.ts
│   │   ├── application/
│   │   │   ├── start-campaign.ts
│   │   │   └── advance-campaign.ts
│   │   ├── adapters/
│   │   │   └── campaign-repository.ts
│   │   ├── test/
│   │   │   └── advance-campaign.test.ts
│   │   └── index.ts
│   ├── naming/
│   │   ├── domain/
│   │   │   ├── naming-fact.ts
│   │   │   └── naming-rule.ts
│   │   ├── application/
│   │   │   ├── extract-facts.ts
│   │   │   ├── check-name.ts
│   │   │   └── build-naming-ledger.ts
│   │   ├── adapters/
│   │   │   ├── glossary-store.ts
│   │   │   └── name-repository.ts
│   │   ├── test/
│   │   │   ├── check-name.test.ts
│   │   │   └── extract-facts.test.ts
│   │   └── index.ts
│   ├── structure/
│   │   ├── domain/
│   │   │   └── structure-rule.ts
│   │   ├── application/
│   │   │   ├── check-dependency-graph.ts
│   │   │   ├── check-cohesion.ts
│   │   │   └── check-co-change.ts
│   │   ├── adapters/
│   │   │   ├── dependency-cruiser-gateway.ts
│   │   │   └── git-history-gateway.ts
│   │   ├── test/
│   │   │   └── check-dependency-graph.test.ts
│   │   └── index.ts
│   ├── visual-proof/
│   │   ├── domain/
│   │   │   └── screenshot.ts
│   │   ├── application/
│   │   │   ├── capture-screenshot.ts
│   │   │   └── compare-baseline.ts
│   │   ├── adapters/
│   │   │   └── browser-gateway.ts
│   │   ├── test/
│   │   │   └── compare-baseline.test.ts
│   │   └── index.ts
│   ├── research/
│   │   ├── domain/
│   │   │   └── source.ts
│   │   ├── application/
│   │   │   └── collect-sources.ts
│   │   ├── adapters/
│   │   │   └── web-search-gateway.ts
│   │   ├── test/
│   │   │   └── collect-sources.test.ts
│   │   └── index.ts
│   ├── takeover/
│   │   ├── domain/
│   │   │   └── priority-score.ts
│   │   ├── application/
│   │   │   ├── score-turn.ts
│   │   │   └── decide-takeover.ts
│   │   ├── test/
│   │   │   └── decide-takeover.test.ts
│   │   └── index.ts
│   ├── budget/
│   │   ├── domain/
│   │   │   └── model-price.ts
│   │   ├── application/
│   │   │   └── settle-token-usage.ts
│   │   ├── adapters/
│   │   │   └── model-price-repository.ts
│   │   ├── test/
│   │   │   └── settle-token-usage.test.ts
│   │   └── index.ts
│   └── telemetry/
│       ├── domain/
│       │   └── metric.ts
│       ├── application/
│       │   └── record-metric.ts
│       ├── adapters/
│       │   └── metric-exporter.ts
│       ├── test/
│       │   └── record-metric.test.ts
│       └── index.ts
├── shared/                           # no product nouns, two or more consumers
│   ├── db/
│   │   ├── connection.ts
│   │   ├── transaction.ts
│   │   └── migrations/
│   │       ├── 001-initial.ts
│   │       ├── 002-step-model.ts
│   │       ├── 003-events-session.ts
│   │       └── index.ts
│   ├── config/
│   │   ├── config-schema.ts
│   │   ├── load-config.ts
│   │   └── default-config.ts
│   ├── errors/
│   │   ├── conductor-error.ts
│   │   └── error-code.ts
│   ├── clock/
│   │   └── clock.ts
│   ├── logging/
│   │   ├── logger.ts
│   │   └── redact-secrets.ts
│   ├── ids/
│   │   └── ulid.ts
│   ├── result/
│   │   └── result.ts
│   ├── async/
│   │   ├── retry-with-backoff.ts
│   │   └── with-timeout.ts
│   ├── fs/
│   │   ├── atomic-write.ts
│   │   └── resolve-inside-workspace.ts
│   ├── crypto/
│   │   └── sha256-digest.ts
│   └── testing/
│       ├── fake-clock.ts
│       └── temp-workspace.ts
```

Repository root, outside `src/`:

```text
repo/
├── src/                  # the tree above
├── test/
│   ├── e2e/
│   │   ├── plan-lifecycle.e2e.ts
│   │   ├── daemon-restart.e2e.ts
│   │   └── mcp-round-trip.e2e.ts
│   ├── integration/
│   │   ├── sqlite-repositories.test.ts
│   │   └── t3-cli-gateway.test.ts
│   └── fixtures/
│       ├── workspaces/
│       └── transcripts/
├── docs/
│   ├── architecture/
│   │   ├── 00-context.md
│   │   ├── 01-capability-map.md
│   │   ├── 02-dependency-rules.md
│   │   └── 03-data-model.md
│   ├── adr/
│   │   ├── 0001-sqlite-and-bun.md
│   │   ├── 0002-capability-slices.md
│   │   └── 0003-gate-architecture.md
│   ├── runbooks/
│   │   ├── daemon-restart.md
│   │   └── oauth-recovery.md
│   └── glossary.md
├── scripts/
│   ├── gates/
│   │   ├── lint-structure.ts
│   │   ├── lint-naming.ts
│   │   └── lint-types.ts
│   ├── generators/
│   │   └── new-capability.ts
│   └── migrations/
│       └── verify-migrations.ts
├── bench/
│   ├── compaction/
│   │   ├── datasets/
│   │   └── compaction-fidelity.bench.ts
│   └── naming/
│       └── name-quality.bench.ts
└── deploy/
    ├── launchd/
    │   └── com.conductor.daemon.plist
    ├── systemd/
    │   └── conductor.service
    └── docker/
        └── Dockerfile
```

### How to read it

- The first level is the product. There is no `controllers/`, `services/`, `repositories/`,
  `utils/` or `common/`.
- Each capability has the same three layers. A reader who learns `plans` can navigate
  `runs`, `compaction` and `naming` without a map.
- `domain/` holds types and invariants and imports nothing outside itself. `application/`
  holds one file per use case. `adapters/` holds SQLite, HTTP, MCP and T3.
- Tests and docs sit inside the capability they describe. A change to `verify-plan-step`
  touches one folder.
- `app/` is the only place that knows CLI, HTTP, MCP and the daemon exist. A capability
  never imports `app/`.
- `shared/` has no product nouns. It has `db`, `config`, `errors`, `clock`, `logging`,
  `ids`, `result`, `async`, `fs`, `crypto`, `testing`.
- Depth never exceeds four folders below `src/`.

### Trace one request through the tree

A single MCP call, `conductor_step_verify`, crosses six modules and no forbidden edge:

```
app/mcp/tools/step-tools.ts
  -> capabilities/plans/index.ts                  # the only door
    -> capabilities/plans/application/verify-plan-step.ts
      -> capabilities/plans/domain/acceptance-criterion.ts
      -> capabilities/plans/adapters/plan-step-repository.ts
      -> capabilities/artifacts/index.ts          # another door
        -> capabilities/artifacts/application/digest-artifact.ts
```

A cross-capability call goes through a public entry. An internal file is never imported
from outside its capability. That is the rule the graph gate enforces.

### Why it is still disciplined

- **Wide, not deep.** The tree is large because the product has sixteen capabilities, not
  because folders nest eight levels.
- **Every folder has a verb or a noun from the glossary.** No residue folders.
- **Every capability has one contract.** The graph gate can tell an internal import from a
  public one.
- **Every layer has a direction.** `adapters -> application -> domain`, never back.
- **Every file has a home.** A new use case is an `application/` file in one capability. A
  new integration is an `adapters/` file. A new rule is a `domain/` file. The agent does
  not invent a location.
- **The tree answers the blind reader.** What does this system do? Where would you add a
  new step type? Which capability owns workspace leases? All three are answerable from the
  names alone.

## What the gate can and cannot do

The gate does not invent the tree. It rejects a tree that violates the model. The
difference matters:

| The gate can | The gate cannot |
|---|---|
| Reject a file in the wrong layer | Decide that `plans` should be split into `plans` and `steps` |
| Reject a cross-capability internal import | Notice that `service.ts` contains three capabilities |
| Reject a cycle or an ancestor import | Choose the right capability names |
| Reject a 3,000-line file or a 40-method class | Judge whether a capability is too broad |
| Reject a grab-bag folder by cohesion score | Invent a missing capability |
| Reject `export *` in a public entry | Decide the product's vocabulary |

So the gate is necessary and not sufficient. It is paired with three inputs:

1. **The capability map**: the product nouns, taken from the glossary and the schema. It is
   the list of allowed capabilities and their owners.
2. **The placement rule**: a new use case is an `application/` file in one capability, a new
   integration is an `adapters/` file, a new rule is a `domain/` file. The agent does not
   choose a location from scratch.
3. **The blind reader**: the semantic check that the tree is readable, not just legal.

Compliant is not the same as good. The gate makes bad structure impossible to merge. The
capability map makes the names right. The blind reader makes an unreadable tree fail.

## Bootstrapping a new project

A new project gets the same shape by seeding it, not by hoping the agent invents it:

1. Extract the product nouns from the domain, the glossary and the schema.
2. Group them into capabilities. One noun, one owner. If two nouns always change together,
   they are one capability.
3. Create the skeleton: `app/`, `capabilities/<name>/{domain,application,adapters,index.ts}`,
   `shared/`.
4. Add the gate in report mode and record the baseline.
5. Let the agent add files only inside the existing shape. A new capability requires a
   registered change to the capability map, not an ad hoc folder.
6. Switch the gate to error mode once the baseline is stable.

After that, a task lands in the right place because every other place fails.

## Bootstrapping on an existing codebase

A flat 3,775-line `service.ts` cannot be moved in one step. The sequence that does not lose
work:

0. **Freeze.** The tree must be clean and committed. Record the SHA and tag it
   `pre-structure`. A refactor that starts on a dirty tree attributes someone else's change
   to its first step.
1. **Report mode.** Add dependency-cruiser, boundaries and the structure script with
   warning severity and a baseline. No code moves. The first artifact is the violation map.
2. **Leaf first.** Extract `shared/`, then a small leaf capability (`artifacts`, `leases`,
   `approvals`) to prove the pattern, then the core (`plans`, `runs`, `sessions`), then
   `compaction` and `models`.
3. **One capability per step.** Move its domain, application and adapters, update imports,
   keep the public entry, run the suite. The step is done when `service.ts` is smaller by a
   recorded amount and the suite is green.
4. **Commit per step.** Even before the truth-sync gate exists, use the trailer format and
   the `conductor/<plan-id>` branch. A convention can be adopted before it is enforced.
5. **No shims.** This is a private package. Move the file and its importers in the same
   commit; TypeScript finds the rest. A temporary re-export is allowed only in
   `src/index.ts`, and it is deleted in the last step.
6. **Error mode last.** Switch the gate from warn to error only when the baseline is stable
   and the suite is green. Zero mode after that.
7. **Restart the daemon at the end.** The running process keeps the old modules in memory;
   wiring changes need a restart.

The line budget is part of the step acceptance: 300 lines for `src/**/*.ts`, 500 for tests,
20 public methods per class. Migrations and generated files are exempt. A file that is
still over budget after a move is not done, even if the tests pass.

## Migration, one capability at a time

1. **structure-gate-report**: add dependency-cruiser, boundaries and the custom script in
   report mode. Record the baseline. Do not fail yet.
2. **shared-first**: move `config`, `db` schema, `errors`, `clock`, `logging`, `ids` into
   `shared/`. Acceptance: tests green, no new cycles.
3. **plans**: extract plans from `service.ts` and `domain.ts`. Acceptance: `plans` has a
   public entry, no cross-capability internals, tests green.
4. **sessions and runs**: same. Acceptance: `service.ts` shrinks by a recorded number of
   lines each step.
5. **compaction, models, campaigns**: same.
6. **app**: move CLI, HTTP, MCP and daemon wiring into `app/`, importing only public
   entries.
7. **enforce**: switch the gate to error mode. Baseline only the remaining violations.
8. **zero mode**: baseline empty, blind tree reader passes, every capability under 400
   lines per file and 20 public methods per class.

Each step has a number that must decrease: `service.ts` line count, cross-capability
import count, cycle count, baseline size.

## What not to copy

- **Layer-first at the top.** `controllers/`, `services/`, `repositories/` screams the
  framework, not the product.
- **One folder per file.** Navigation noise. A folder needs at least two files or a real
  boundary.
- **Deep nesting.** Four levels is the practical limit. More is a maze.
- **`utils/`, `helpers/`, `common/`, `misc/`.** Residue folders. If the content has a
  concept, name it; if not, delete it.
- **Wildcard barrels.** `export *` hides the contract, creates cycles and breaks
  tree-shaking. Explicit exports only.
- **A folder per microservice.** A folder is not a deployable.
- **DDD ceremony for a CLI.** Not every capability needs entities, value objects and
  repositories. Layers are introduced when there is a second reason to change.
- **Folder equals team.** Conway's law is real, but Conductor is not organized by team.

## Sources

- Martin, Screaming Architecture:
  https://blog.cleancoder.com/uncle-bob/2011/09/30/Screaming-Architecture.html
- Feature-Sliced Design, overview:
  https://feature-sliced.design/docs/get-started/overview
- Feature-Sliced Design, slices and segments:
  https://feature-sliced.design/docs/reference/slices-segments
- Feature-Sliced Design, public API:
  https://feature-sliced.design/docs/reference/public-api
- Bogard, Vertical Slice Architecture:
  https://www.jimmybogard.com/vertical-slice-architecture/
- Gross, Locality of Behaviour: https://htmx.org/essays/locality-of-behaviour/
- Fowler, Presentation Domain Data Layering:
  https://martinfowler.com/bliki/PresentationDomainDataLayering.html
- Thoughtworks, Architectural fitness function:
  https://www.thoughtworks.com/radar/techniques/architectural-fitness-function
- dependency-cruiser rules reference:
  https://github.com/sverweij/dependency-cruiser/blob/main/doc/rules-reference.md
- eslint-plugin-boundaries:
  https://github.com/javierbrea/eslint-plugin-boundaries

Could not verify: a first-party naming or folder standard from OpenAI or Anthropic. Their
public guidance delegates code style and structure to `AGENTS.md`, which is a prompt, not a
gate. That is the same failure mode the naming doc records. The structure gate above is the
enforcement they do not provide.

## Implemented gate (2026-12-07)

`scripts/structure.ts` enforces the tiers directly:

- over 600 lines fails as a hard breach;
- 300 to 600 is allowed only when the file exports one concept, measured from
  its own call graph; several unrelated exports are a grab bag and fail;
- folders over 20 files, depth over 4, dependency violations and cycles fail;
- `structure-baseline.json` holds no keys and is committed.
