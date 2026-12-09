import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { ResearchRecord, ResearchTrigger } from "#src/agent/research.ts";
import {
  detectResearchTriggers,
  needsResearch,
  readResearch,
  researchArtifactPath,
  researchInstruction,
  saveResearch,
} from "#src/agent/research.ts";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { runAcceptance } from "#src/agent/verify.ts";
import { ensureResearchEvidence } from "#src/capabilities/plans/application/evidence/research-evidence.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime/fake.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { parseJson } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function record(overrides: Partial<ResearchRecord> = {}): ResearchRecord {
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
    expect(needsResearch("Rename the button label")).toBe(false);
    expect(needsResearch("The API for streaming is undocumented")).toBe(true);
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
    const steps = ensureResearchEvidence(
      [
        {
          key: "lookup",
          title: "Check the API",
          description: "Which version of the SDK supports the streaming endpoint?",
          acceptance: [{ kind: "command", command: "bun test lookup.test.ts" }],
        },
        { key: "rename", title: "Rename", description: "Change the label", acceptance: [] },
      ],
      true,
    );
    const lookup = steps[0];
    expect(lookup?.acceptance).toHaveLength(2);
    expect(lookup?.acceptance?.[1]).toEqual({
      kind: "artifact",
      path: researchArtifactPath("lookup"),
      mediaType: "application/json",
      minBytes: 64,
    });
    expect(steps[1]?.acceptance).toEqual([]);

    const again = ensureResearchEvidence(steps, true);
    expect(again[0]?.acceptance).toHaveLength(2);
    const disabled = ensureResearchEvidence(
      [{ key: "lookup", title: "Check", description: "Which version?", acceptance: [] }],
      false,
    );
    expect(disabled[0]?.acceptance).toEqual([]);
  });
});

describe("research artifact", () => {
  test("saves the citations with hashes and reads them back", () => {
    const root = workspace();
    const saved = saveResearch(record(), { outputRoot: root, stepKey: "lookup", now: NOW });
    expect(saved.path).toBe(join(root, ".conductor", "research", "lookup.json"));
    expect(saved.hash).toBe(sha256(readFileSync(saved.path, "utf8")));
    const stored = readResearch(saved.path);
    expect(stored.version).toBe(1);
    expect(stored.sources[0]?.sha256).toBe(sha256(stored.sources[0]?.excerpt ?? ""));
    expect(stored.triggers).toEqual(["version"]);
    expect(stored.savedAt).toBe(new Date(NOW).toISOString());
  });

  test("refuses a citation without a source, a URL or an excerpt", () => {
    const root = workspace();
    expect(() => saveResearch(record({ sources: [] }), { outputRoot: root })).toThrow("at least one citation");
    expect(() =>
      saveResearch(
        record({
          sources: [
            {
              url: "not-a-url",
              title: "x",
              excerpt: "this is a long enough excerpt",
              accessedAt: new Date(NOW).toISOString(),
            },
          ],
        }),
        { outputRoot: root },
      ),
    ).toThrow("not a URL");
    expect(() =>
      saveResearch(
        record({
          sources: [
            {
              url: "ftp://example.com/doc",
              title: "x",
              excerpt: "this is a long enough excerpt",
              accessedAt: new Date(NOW).toISOString(),
            },
          ],
        }),
        { outputRoot: root },
      ),
    ).toThrow("http(s)");
    expect(() =>
      saveResearch(
        record({
          sources: [
            { url: "https://example.com", title: "x", excerpt: "short", accessedAt: new Date(NOW).toISOString() },
          ],
        }),
        { outputRoot: root },
      ),
    ).toThrow("meaningful excerpt");
    expect(() => saveResearch(record({ findings: " " }), { outputRoot: root })).toThrow("findings");
    expect(() => saveResearch(record({ triggers: [] }), { outputRoot: root })).toThrow("trigger");
  });

  test("a step key cannot escape the research directory", () => {
    const root = workspace();
    const saved = saveResearch(record(), { outputRoot: root, stepKey: "../../etc", now: NOW });
    const base = resolve(root, ".conductor", "research");
    expect(saved.path.startsWith(base + sep)).toBe(true);
    expect(saved.path).not.toContain("..");
  });

  test("a malformed artifact is rejected", () => {
    const root = workspace();
    const path = join(root, "bad.json");
    writeFileSync(path, "{}");
    expect(() => readResearch(path)).toThrow("not a research artifact");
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
    const criteria = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []);
    expect(criteria.some((criterion) => criterion.kind === "artifact")).toBe(true);

    const prompt = conductor.composeForStep(step, plan);
    expect(prompt.text).toContain("## Research first");
    expect(prompt.text).toContain(researchArtifactPath("lookup"));

    const before = await runAcceptance(criteria, { workspaceRoot: root });
    expect(before.hasPassed).toBe(false);

    saveResearch(record(), { outputRoot: root, stepKey: "lookup", now: NOW });
    const after = await runAcceptance(criteria, { workspaceRoot: root });
    expect(after.hasPassed).toBe(true);
  });
});
