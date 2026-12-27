import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storedAcceptance } from "#src/agent/acceptance.ts";
import type { ResearchTrigger } from "#src/agent/research.ts";
import {
  detectResearchTriggers,
  findResearchProblem,
  researchArtifactPath,
  researchInstruction,
} from "#src/agent/research.ts";
import { runAcceptance } from "#src/agent/verify.ts";
import { ensureResearchEvidence } from "#src/capabilities/plans/application/evidence/research-evidence.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime/fake.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    question: "Which version of Bun supports crypto.hasher?",
    triggers: ["version"],
    sources: [
      {
        url: "https://bun.sh/docs/api/hashing",
        title: "Bun hashing",
        excerpt: "Bun.hash and Bun.CryptoHasher are documented in the hashing API page.",
        accessedAt: new Date(NOW).toISOString(),
      },
    ],
    findings: "CryptoHasher is the documented API and is available in the pinned version.",
    ...overrides,
  };
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-research-"));
}

describe("research triggers", () => {
  test("each unknown fact names its trigger", () => {
    const cases: [string, ResearchTrigger][] = [
      ["Which API should I call for pagination?", "unknown_api"],
      ["I hit an unknown error ENOENT while opening the file", "unknown_error"],
      ["Which version of Bun supports this flag?", "version"],
      ["Is this compatible with Node 22?", "compatibility"],
      ["The service is down; the status page reports an outage", "outage"],
      ["We should upgrade to the next major", "upgrade"],
      ["The upstream library behaviour changed in this release", "dependency_behaviour"],
      ["Pin it to 1.2.3 and retry", "version"],
    ];
    for (const [text, trigger] of cases) {
      expect(detectResearchTriggers(text)).toContain(trigger);
    }
    expect(detectResearchTriggers("Rename the button label and update the screenshot")).toEqual([]);
  });

  test("the prompt block orders research, citations and the artifact", () => {
    const instruction = researchInstruction("lookup", ["unknown_error", "version"]);
    expect(instruction).toContain("## Research first");
    expect(instruction).toContain("Triggers: unknown_error, version.");
    expect(instruction).toContain(".conductor/research/lookup.json");
    expect(instruction).toContain("Cite every claim with the URL");
  });
});

describe("research evidence", () => {
  test("a triggered step gains one artifact criterion; other steps do not", () => {
    const steps = ensureResearchEvidence([
      {
        key: "lookup",
        title: "Check the API",
        description: "Which version of the SDK supports the streaming endpoint?",
        acceptance: [{ kind: "command", command: "bun test lookup.test.ts" }],
      },
      { key: "rename", title: "Rename", description: "Change the label", acceptance: [] },
    ]);
    const lookup = steps[0];
    expect(lookup?.acceptance).toHaveLength(2);
    expect(lookup?.acceptance?.[1]).toEqual({
      kind: "artifact",
      path: researchArtifactPath("lookup"),
      mediaType: "application/json",
      minBytes: 64,
    });
    expect(steps[1]?.acceptance).toEqual([]);

    const again = ensureResearchEvidence(steps);
    expect(again[0]?.acceptance).toHaveLength(2);
  });
});

describe("research artifact", () => {
  test("a record with a question, a citation and findings can be checked", () => {
    expect(findResearchProblem(JSON.stringify(record()))).toBeNull();
  });

  test("a record that proves nothing says what is missing", () => {
    const source = { url: "https://example.com/doc", title: "x", accessedAt: new Date(NOW).toISOString() };
    const excerpt = "this is a long enough excerpt";
    const cases: [string, unknown][] = [
      ["at least one citation", record({ sources: [] })],
      ["http(s) address", record({ sources: [{ ...source, excerpt, url: "not-a-url" }] })],
      ["http(s) address", record({ sources: [{ ...source, excerpt, url: "ftp://example.com/doc" }] })],
      ["sentence that supports it", record({ sources: [{ ...source, excerpt: "short" }] })],
      ["not a date", record({ sources: [{ ...source, excerpt, accessedAt: "yesterday-ish" }] })],
      ["research needs findings", record({ findings: " " })],
    ];
    for (const [reason, made] of cases) expect(findResearchProblem(JSON.stringify(made))).toContain(reason);
    expect(findResearchProblem("not json")).toContain("the record");
  });

  test("a step key cannot escape the research directory", () => {
    expect(researchArtifactPath("../../etc")).toBe(".conductor/research/etc.json");
  });
});

describe("research-first is enforced by plan and prompt", () => {
  test("a triggered plan step needs the artifact before acceptance passes", async () => {
    const db = openDatabase(":memory:");
    const root = workspace();
    const runtime = new FakeRuntime();
    const conductor = new Conductor({
      db,
      clock: { now: () => NOW },
      runtime,
      runtimes: { [runtime.id]: runtime },
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: DEFAULT_CONFIG,
    });
    const registered = conductor.registerWorkspace({ name: "research", rootPath: root });
    if (!registered) throw new Error("workspace was not registered");
    runtime.addSession("rt-1", registered.id);
    const session = conductor.ensureSession({ workspaceId: registered.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");

    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "Research",
      goal: "check the API",
      steps: [
        {
          key: "lookup",
          title: "Look up the endpoint",
          description: "Which version of the SDK supports the streaming endpoint?",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    const step = getPlanSteps(db, plan.id)[0];
    if (!step) throw new Error("step was not created");
    const criteria = storedAcceptance(step.acceptance_json);
    expect(criteria.some((criterion) => criterion.kind === "artifact")).toBe(true);

    const prompt = conductor.composeForStep(step, plan);
    expect(prompt.text).toContain("## Research first");
    expect(prompt.text).toContain(researchArtifactPath("lookup"));

    const before = await runAcceptance(criteria, { workspaceRoot: root });
    expect(before.hasPassed).toBe(false);

    mkdirSync(join(root, ".conductor", "research"), { recursive: true });
    const path = join(root, researchArtifactPath("lookup"));
    writeFileSync(path, JSON.stringify({ padding: "x".repeat(200) }));
    const guessed = await runAcceptance(criteria, { workspaceRoot: root });
    expect(guessed.hasPassed).toBe(false);

    writeFileSync(path, JSON.stringify(record()));
    const after = await runAcceptance(criteria, { workspaceRoot: root });
    expect(after.hasPassed).toBe(true);
  });
});
